"""Offline lifecycle, control and image-input regression tests."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import types
import unittest
import urllib.error
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


worker_module = load('one_job_worker', 'startup/one-job-worker.py')
control = load('worker_control', 'startup/worker-control.py')
installer = load('install_runner', 'docker/install-runner.py')


def worker_identity():
    return {'allocationKey': 'a' * 64, 'reservationToken': '00000000-0000-4000-8000-000000000001',
            'repositoryOwner': 'example', 'repositoryName': 'fixture', 'runId': '1',
            'jobId': '2', 'attempt': '1', 'instanceId': '3', 'runnerId': 4,
            'runnerName': 'fixture-worker', 'incarnation': '2026-10-05T00:00:00.000Z'}


def operation(phase='drain'):
    w = worker_identity()
    return {'version': 1, 'dispatchId': '00000000-0000-4000-8000-000000000002',
            'phase': phase, 'evidenceSha256': 'b' * 64, 'binding': {
                'key': w['allocationKey'], 'token': w['reservationToken'], 'name': w['runnerName'],
                'zone': 'example-region1-a', 'project': 'example-project', 'instanceId': '3',
                'instanceCreationTimestamp': w['incarnation'],
                'claimId': '00000000-0000-4000-8000-000000000003', 'runnerId': 4,
                'runnerName': w['runnerName'], 'labels': ['self-hosted', 'fixture-route'],
                'receiptSha256': 'c' * 64}}


class ControlTests(unittest.TestCase):
    def test_only_exited_quiescent_listener_acknowledges(self):
        for phase in ('drain', 'stop'):
            for exit_code in (0, 1, -15):
                ack = control.acknowledge(operation(phase), worker_identity(),
                    types.SimpleNamespace(poll=lambda: exit_code), quiet=lambda: True)
                self.assertEqual(set(ack), {'worker', 'operation', 'state'})
                self.assertEqual(ack['state'], 'drained' if phase == 'drain' else 'stopped')
                self.assertNotIn('authenticated', ack)
                self.assertNotIn('completion_proof', ack)
            self.assertIsNone(control.acknowledge(operation(phase), worker_identity(),
                types.SimpleNamespace(poll=lambda: None), quiet=lambda: True))
            self.assertIsNone(control.acknowledge(operation(phase), worker_identity(),
                types.SimpleNamespace(poll=lambda: 0), quiet=lambda: False))

    def test_incarnation_and_allocation_fences(self):
        for field in ('key', 'token', 'name', 'instanceId', 'instanceCreationTimestamp', 'runnerId', 'runnerName', 'claimId', 'receiptSha256'):
            op = operation()
            op['binding'][field] = 99 if field == 'runnerId' else 'wrong'
            with self.assertRaises(ValueError):
                control.acknowledge(op, worker_identity(), types.SimpleNamespace(poll=lambda: 0), quiet=lambda: True)
        for field, value in [('version', 2), ('phase', 'delete'), ('dispatchId', '../x'), ('evidenceSha256', 'x')]:
            op = operation()
            op[field] = value
            with self.assertRaises(ValueError):
                control.envelope(op, worker_identity())

    def test_cgroup_descendants_unknown_and_symlink_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proc = root / 'self.cgroup'
            proc.write_text('0::/service\n')
            group = root / 'service'
            group.mkdir()
            (group / 'cgroup.procs').write_text(str(os.getpid()))
            self.assertTrue(control.cgroup_quiet(proc, root))
            descendant = group / 'job'
            descendant.mkdir()
            (descendant / 'cgroup.procs').write_text(str(os.getpid() + 1))
            self.assertFalse(control.cgroup_quiet(proc, root))
            (descendant / 'cgroup.procs').unlink()
            self.assertFalse(control.cgroup_quiet(proc, root))
            descendant.rmdir()
            (group / 'job').symlink_to(root, target_is_directory=True)
            self.assertFalse(control.cgroup_quiet(proc, root))
            proc.write_text('1:name=systemd:/service\n')
            self.assertFalse(control.cgroup_quiet(proc, root))

    def test_poll_refreshes_identity_and_retries_only_same_ack(self):
        calls, markers, identity_calls = [], [], []
        op = operation()
        def bounded(opener, request):
            calls.append((request.full_url, json.loads(request.data), request.headers))
            if request.full_url.endswith('/poll'):
                return json.dumps({'ok': True, 'operation': op}).encode()
            if len(calls) == 2:
                raise OSError('synthetic lost response')
            return b'{"ok":true}'
        sleeps = 0
        def sleep(delay):
            nonlocal sleeps
            sleeps += 1
            if sleeps == 2:
                raise KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt):
            control.supervise(worker_identity(), types.SimpleNamespace(poll=lambda: 0),
                'https://broker.example.invalid/bootstrap',
                lambda path: identity_calls.append(path) or 'synthetic_assertion', bounded,
                object(), lambda name, value: markers.append((name, value)), sleep, lambda: True)
        self.assertEqual(len(markers), 1)
        self.assertEqual(calls[1][1], calls[3][1])
        tokens = [p for p in identity_calls if 'identity?' in p]
        self.assertEqual(len(tokens), 4)
        self.assertTrue(all('audience=https%3A%2F%2Fbroker.example.invalid%2Fbootstrap' in x for x in tokens))


class BootstrapTests(unittest.TestCase):
    def fixture(self, directory):
        state = Path(directory)
        state.chmod(0o700)
        runner = state / 'runner' / 'run.sh'
        runner.parent.mkdir()
        runner.write_text('#!/bin/sh\nexit 0\n')
        runner.chmod(0o755)
        identity = worker_identity()
        attrs = {'allocation-key': identity['allocationKey'], 'reservation-token': identity['reservationToken'],
            'repo-owner': 'example', 'repo-name': 'fixture', 'run-id': '1', 'job-id': '2', 'run-attempt': '1',
            'allocation-broker-url': 'https://broker.example.invalid/bootstrap', 'bootstrap-expires-at-ms': '200000',
            'runner-count': '1', 'warm-standby': 'false'}
        def metadata(path):
            if path.startswith('instance/attributes/'):
                return attrs[path.split('/')[-1]]
            if path == 'instance/id':
                return '3'
            if path == 'instance/name':
                return 'fixture-worker'
            return 'synthetic_assertion'
        result = {'ok': True, 'allocationKey': identity['allocationKey'], 'instanceId': '3',
            'encodedJitConfig': 'synthetic_jit_fixture', 'runnerId': 4, 'runnerName': 'fixture-worker',
            'incarnation': identity['incarnation'], 'releaseBeforeMs': 190000}
        return state, runner, metadata, result

    def test_lost_exchange_response_is_consumed_without_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            state, runner, metadata, _ = self.fixture(tmp)
            operations = []
            def bounded(opener, request):
                op = request.get_header('X-bootstrap-operation')
                operations.append(op)
                if op == 'readiness':
                    return b'{"ok":true,"ready":true}'
                raise urllib.error.URLError('synthetic lost exchange')
            with patch.object(worker_module, 'STATE', state), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'metadata', metadata), patch.object(worker_module, 'bounded', bounded), \
                    patch.object(worker_module.time, 'time', lambda: 100), patch.object(worker_module.sys, 'argv', ['worker']):
                with self.assertRaises(urllib.error.URLError):
                    worker_module.main()
                with self.assertRaises(FileExistsError):
                    worker_module.main()
            self.assertEqual(operations, ['readiness', 'exchange'])
            self.assertTrue((state / 'consumed-startup.json').exists())
            self.assertFalse((state / 'issued-runner.json').exists())

    def test_exactly_one_jit_listener_no_material_in_markers(self):
        class Done(Exception):
            pass
        with tempfile.TemporaryDirectory() as tmp:
            state, runner, metadata, result = self.fixture(tmp)
            operations, children, supervised = [], [], []
            def bounded(opener, request):
                op = request.get_header('X-bootstrap-operation')
                operations.append(op)
                return json.dumps({'ok': True, 'ready': True} if op == 'readiness' else result).encode()
            child = types.SimpleNamespace(wait=lambda: 0, poll=lambda: 0, pid=999999)
            def popen(argv, **kwargs):
                children.append((argv, kwargs))
                return child
            def supervise(*args):
                supervised.append(args)
                raise Done()
            control_module = types.SimpleNamespace(supervise=supervise)
            spec = types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda module: None))
            with patch.object(worker_module, 'STATE', state), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'TOOL_CACHE', Path(tmp) / 'no-toolcache'), \
                    patch.object(worker_module, 'metadata', metadata), patch.object(worker_module, 'bounded', bounded), \
                    patch.object(worker_module.time, 'time', lambda: 100), patch.object(worker_module.sys, 'argv', ['worker']), \
                    patch.object(worker_module.subprocess, 'Popen', popen), patch.object(worker_module.signal, 'signal'), \
                    patch.object(worker_module.importlib.util, 'spec_from_file_location', lambda *args: spec), \
                    patch.object(worker_module.importlib.util, 'module_from_spec', lambda *args: control_module):
                with self.assertRaises(Done):
                    worker_module.main()
            self.assertEqual(operations, ['readiness', 'exchange'])
            self.assertEqual(len(children), 1)
            self.assertEqual(children[0][0], [str(runner), '--jitconfig', 'synthetic_jit_fixture'])
            self.assertEqual(children[0][1]['env'], {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(state), 'LANG': 'C.UTF-8'})
            self.assertEqual(supervised[0][0], worker_identity())
            markers = '\n'.join(path.read_text() for path in state.glob('*.json'))
            self.assertNotIn('synthetic_jit_fixture', markers)
            self.assertNotIn('synthetic_assertion', markers)
            self.assertFalse(json.loads((state / 'local-exit.json').read_text())['completion_proof'])

    def test_tool_cache_env_export_requires_safe_owned_directory(self):
        class Done(Exception):
            pass
        def run_with_tool_cache(tmp, tool_cache):
            state, runner, metadata, result = self.fixture(tmp)
            children = []
            def bounded(opener, request):
                op = request.get_header('X-bootstrap-operation')
                return json.dumps({'ok': True, 'ready': True} if op == 'readiness' else result).encode()
            child = types.SimpleNamespace(wait=lambda: 0, poll=lambda: 0, pid=999999)
            def popen(argv, **kwargs):
                children.append((argv, kwargs))
                return child
            def supervise(*args):
                raise Done()
            control_module = types.SimpleNamespace(supervise=supervise)
            spec = types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda module: None))
            with patch.object(worker_module, 'STATE', state), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'TOOL_CACHE', tool_cache), \
                    patch.object(worker_module, 'metadata', metadata), patch.object(worker_module, 'bounded', bounded), \
                    patch.object(worker_module.time, 'time', lambda: 100), patch.object(worker_module.sys, 'argv', ['worker']), \
                    patch.object(worker_module.subprocess, 'Popen', popen), patch.object(worker_module.signal, 'signal'), \
                    patch.object(worker_module.importlib.util, 'spec_from_file_location', lambda *args: spec), \
                    patch.object(worker_module.importlib.util, 'module_from_spec', lambda *args: control_module):
                with self.assertRaises(Done):
                    worker_module.main()
            return state, children[0][1]['env']

        with tempfile.TemporaryDirectory() as tmp:
            safe_tc = Path(tmp) / 'hostedtoolcache-safe'
            safe_tc.mkdir(mode=0o755)
            state, env = run_with_tool_cache(tmp, safe_tc)
            self.assertEqual(env, {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(state), 'LANG': 'C.UTF-8', 'RUNNER_TOOL_CACHE': str(safe_tc)})
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / 'real-dir'
            target.mkdir(mode=0o755)
            link_tc = Path(tmp) / 'hostedtoolcache-link'
            link_tc.symlink_to(target)
            state, env = run_with_tool_cache(tmp, link_tc)
            self.assertEqual(env, {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(state), 'LANG': 'C.UTF-8'})
        with tempfile.TemporaryDirectory() as tmp:
            writable_tc = Path(tmp) / 'hostedtoolcache-writable'
            writable_tc.mkdir()
            writable_tc.chmod(0o777)
            state, env = run_with_tool_cache(tmp, writable_tc)
            self.assertEqual(env, {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(state), 'LANG': 'C.UTF-8'})

    def test_cargo_env_export_requires_safe_owned_directories(self):
        class Done(Exception):
            pass
        def run_with_cargo(tmp, cargo_home, rustup_home):
            state, runner, metadata, result = self.fixture(tmp)
            children = []
            def bounded(opener, request):
                op = request.get_header('X-bootstrap-operation')
                return json.dumps({'ok': True, 'ready': True} if op == 'readiness' else result).encode()
            child = types.SimpleNamespace(wait=lambda: 0, poll=lambda: 0, pid=999999)
            def popen(argv, **kwargs):
                children.append((argv, kwargs))
                return child
            def supervise(*args):
                raise Done()
            control_module = types.SimpleNamespace(supervise=supervise)
            spec = types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda module: None))
            with patch.object(worker_module, 'STATE', state), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'TOOL_CACHE', Path(tmp) / 'no-toolcache'), \
                    patch.object(worker_module, 'CARGO_HOME', cargo_home), \
                    patch.object(worker_module, 'RUSTUP_HOME', rustup_home), \
                    patch.object(worker_module, 'metadata', metadata), patch.object(worker_module, 'bounded', bounded), \
                    patch.object(worker_module.time, 'time', lambda: 100), patch.object(worker_module.sys, 'argv', ['worker']), \
                    patch.object(worker_module.subprocess, 'Popen', popen), patch.object(worker_module.signal, 'signal'), \
                    patch.object(worker_module.importlib.util, 'spec_from_file_location', lambda *args: spec), \
                    patch.object(worker_module.importlib.util, 'module_from_spec', lambda *args: control_module):
                with self.assertRaises(Done):
                    worker_module.main()
            return state, children[0][1]['env']

        with tempfile.TemporaryDirectory() as tmp:
            cargo_home = Path(tmp) / '.cargo'
            cargo_bin = cargo_home / 'bin'
            rustup_home = Path(tmp) / '.rustup'
            cargo_bin.mkdir(parents=True, mode=0o755)
            cargo_home.chmod(0o755)
            rustup_home.mkdir(mode=0o755)
            state, env = run_with_cargo(tmp, cargo_home, rustup_home)
            self.assertEqual(env, {
                'PATH': f'{cargo_bin}:/usr/local/bin:/usr/bin:/bin',
                'HOME': str(state),
                'LANG': 'C.UTF-8',
                'CARGO_HOME': str(cargo_home),
                'RUSTUP_HOME': str(rustup_home),
            })
        with tempfile.TemporaryDirectory() as tmp:
            real = Path(tmp) / 'real'
            real.mkdir(mode=0o755)
            cargo_home = Path(tmp) / '.cargo'
            cargo_home.symlink_to(real)
            rustup_home = Path(tmp) / '.rustup'
            rustup_home.mkdir(mode=0o755)
            state, env = run_with_cargo(tmp, cargo_home, rustup_home)
            self.assertEqual(env, {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(state), 'LANG': 'C.UTF-8'})
        with tempfile.TemporaryDirectory() as tmp:
            cargo_home = Path(tmp) / '.cargo'
            cargo_bin = cargo_home / 'bin'
            rustup_home = Path(tmp) / '.rustup'
            cargo_bin.mkdir(parents=True, mode=0o755)
            cargo_home.chmod(0o755)
            rustup_home.mkdir()
            rustup_home.chmod(0o777)
            state, env = run_with_cargo(tmp, cargo_home, rustup_home)
            self.assertEqual(env, {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(state), 'LANG': 'C.UTF-8'})
        with tempfile.TemporaryDirectory() as tmp:
            cargo_home = Path(tmp) / '.cargo'
            cargo_bin = cargo_home / 'bin'
            rustup_home = Path(tmp) / '.rustup'
            cargo_home.mkdir(mode=0o755)
            cargo_bin.mkdir(mode=0o777)
            cargo_bin.chmod(0o777)
            rustup_home.mkdir(mode=0o755)
            state, env = run_with_cargo(tmp, cargo_home, rustup_home)
            self.assertEqual(env, {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(state), 'LANG': 'C.UTF-8'})

    def test_private_marker_is_consumed_and_symlink_safe(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker_module, 'STATE', Path(tmp)):
            worker_module.private_marker('started.json', {'state': 'started'})
            path = Path(tmp) / 'started.json'
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                worker_module.private_marker('started.json', {})
            target = Path(tmp) / 'outside'
            target.write_text('untouched')
            (Path(tmp) / 'link.json').symlink_to(target)
            with self.assertRaises(FileExistsError):
                worker_module.private_marker('link.json', {})
            self.assertEqual(target.read_text(), 'untouched')

    def test_number_and_redirect_rejection(self):
        for value in ('0', '01', '-1', '１２', '1' * 21, '1\n'):
            with self.assertRaises(RuntimeError):
                worker_module.number(value)
        self.assertEqual(worker_module.number('3'), '3')
        with self.assertRaises(RuntimeError):
            worker_module.NoRedirect().redirect_request(None, None, 302, '', {}, 'https://other.invalid')

    def test_gcs_cache_token_file_mode_env_export_and_exit_purge(self):
        class Done(Exception):
            pass

        with tempfile.TemporaryDirectory() as tmp:
            state, runner, metadata, result = self.fixture(tmp)
            result['gcsCache'] = {
                'bucket': 'example-project-runner-cache-0123456789abcdef',
                'objectPrefix': 'repos/12345/',
                'accessToken': 'synthetic_cache_bearer_token',
                'expiresAtMs': 190000,
            }
            observed = {}

            def bounded(opener, request):
                op = request.get_header('X-bootstrap-operation')
                return json.dumps({'ok': True, 'ready': True} if op == 'readiness' else result).encode()

            child = types.SimpleNamespace(wait=lambda: 0, poll=lambda: 0, pid=999999)

            def popen(argv, **kwargs):
                token_path = Path(kwargs['env']['GCS_CACHE_TOKEN_FILE'])
                observed['argv'] = argv
                observed['env'] = kwargs['env']
                observed['token_path'] = token_path
                observed['token_mode'] = token_path.stat().st_mode & 0o777
                observed['token_content'] = token_path.read_text(encoding='utf-8')
                return child

            def supervise(*args):
                observed['exists_after_wait'] = observed['token_path'].exists()
                raise Done()

            control_module = types.SimpleNamespace(supervise=supervise)
            spec = types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda module: None))
            with patch.object(worker_module, 'STATE', state), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'TOOL_CACHE', Path(tmp) / 'no-tc'), \
                    patch.object(worker_module, 'CARGO_HOME', Path(tmp) / 'no-cargo'), \
                    patch.object(worker_module, 'RUSTUP_HOME', Path(tmp) / 'no-rustup'), \
                    patch.object(worker_module, 'metadata', metadata), patch.object(worker_module, 'bounded', bounded), \
                    patch.object(worker_module.time, 'time', lambda: 100), patch.object(worker_module.sys, 'argv', ['worker']), \
                    patch.object(worker_module.subprocess, 'Popen', popen), patch.object(worker_module.signal, 'signal'), \
                    patch.object(worker_module.importlib.util, 'spec_from_file_location', lambda *args: spec), \
                    patch.object(worker_module.importlib.util, 'module_from_spec', lambda *args: control_module):
                with self.assertRaises(Done):
                    worker_module.main()

            self.assertEqual(observed['token_path'], state / '.gcs-cache-token')
            self.assertEqual(observed['token_mode'], 0o600)
            self.assertEqual(observed['token_content'], 'synthetic_cache_bearer_token')
            self.assertEqual(observed['env']['GCS_CACHE_BUCKET'], 'example-project-runner-cache-0123456789abcdef')
            self.assertEqual(observed['env']['GCS_CACHE_OBJECT_PREFIX'], 'repos/12345/')
            self.assertFalse(observed['exists_after_wait'])
            self.assertNotIn('synthetic_cache_bearer_token', ' '.join(observed['argv']))
            self.assertNotIn('synthetic_cache_bearer_token', ' '.join(observed['env'].values()))

    def test_gcs_cache_token_purged_when_popen_fails_and_rejects_malformed(self):
        for bad_cache in (
            {'bucket': 'BAD', 'objectPrefix': 'repos/1/', 'accessToken': 'tok', 'expiresAtMs': 190000},
            {'bucket': 'valid-bucket-123', 'objectPrefix': '../other/', 'accessToken': 'tok', 'expiresAtMs': 190000},
            {'bucket': 'valid-bucket-123', 'objectPrefix': 'repos/1/', 'accessToken': 'bad\ntok', 'expiresAtMs': 190000},
            {'bucket': 'valid-bucket-123', 'objectPrefix': 'repos/1/', 'accessToken': 'tok', 'expiresAtMs': 190001},
        ):
            with tempfile.TemporaryDirectory() as tmp:
                state, runner, metadata, result = self.fixture(tmp)
                result['gcsCache'] = bad_cache

                def bounded(opener, request):
                    op = request.get_header('X-bootstrap-operation')
                    return json.dumps({'ok': True, 'ready': True} if op == 'readiness' else result).encode()

                with patch.object(worker_module, 'STATE', state), patch.object(worker_module, 'RUNNER', runner), \
                        patch.object(worker_module, 'metadata', metadata), patch.object(worker_module, 'bounded', bounded), \
                        patch.object(worker_module.time, 'time', lambda: 100), patch.object(worker_module.sys, 'argv', ['worker']):
                    with self.assertRaisesRegex(RuntimeError, 'WORKER_BOOTSTRAP_UNAVAILABLE'):
                        worker_module.main()
                self.assertFalse((state / '.gcs-cache-token').exists())

        with tempfile.TemporaryDirectory() as tmp:
            state, runner, metadata, result = self.fixture(tmp)
            result['gcsCache'] = {
                'bucket': 'valid-bucket-123',
                'objectPrefix': 'repos/9/',
                'accessToken': 'ephemeral_tok',
                'expiresAtMs': 190000,
            }

            def bounded(opener, request):
                op = request.get_header('X-bootstrap-operation')
                return json.dumps({'ok': True, 'ready': True} if op == 'readiness' else result).encode()

            def boom(*args, **kwargs):
                self.assertTrue((state / '.gcs-cache-token').exists())
                raise OSError('spawn failed')

            with patch.object(worker_module, 'STATE', state), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'metadata', metadata), patch.object(worker_module, 'bounded', bounded), \
                    patch.object(worker_module.time, 'time', lambda: 100), patch.object(worker_module.sys, 'argv', ['worker']), \
                    patch.object(worker_module.subprocess, 'Popen', boom):
                with self.assertRaises(OSError):
                    worker_module.main()
            self.assertFalse((state / '.gcs-cache-token').exists())


class ImageInstallerTests(unittest.TestCase):
    def node_archive(self, directory, *, name='externals/node24/bin/npm',
                     link='../lib/node_modules/npm/bin/npm-cli.js', omit_script=False,
                     omit_node=False, omit_parent_dir=False, node_mode=0o755,
                     kind=tarfile.SYMTYPE, nested_child=False, run_sh_dir=False,
                     link_after=False, regular_collision=False):
        archive = directory / 'upstream.tar.gz'
        with tarfile.open(archive, 'w:gz') as stream:
            if not omit_parent_dir:
                pdir = tarfile.TarInfo('./externals/node24/bin')
                pdir.type, pdir.mode = tarfile.DIRTYPE, 0o755
                stream.addfile(pdir)

            def add_link():
                member = tarfile.TarInfo('./' + name)
                member.type, member.linkname, member.mode = kind, link, 0o777
                stream.addfile(member)

            # Runner v2.338.2 places the CLI link before the target.
            if not link_after and not regular_collision:
                add_link()
            if nested_child:
                child = tarfile.TarInfo('./' + name + '/child')
                child.size, child.mode = 0, 0o644
                stream.addfile(child, io.BytesIO(b''))
            if run_sh_dir:
                rdir = tarfile.TarInfo('./run.sh')
                rdir.type, rdir.mode = tarfile.DIRTYPE, 0o755
                stream.addfile(rdir)
            files = {'bin/Runner.Listener': b'fixture'}
            if not run_sh_dir:
                files['run.sh'] = b'fixture'
            if not omit_node:
                files['externals/node24/bin/node'] = b'#!/bin/sh\nexec node "$@"\n'
            if not omit_script:
                files['externals/node24/lib/node_modules/npm/bin/npm-cli.js'] = (
                    b'process.stdout.write(JSON.stringify([__dirname, ...process.argv.slice(2)]))')
            if regular_collision:
                files[name] = b'not-a-symlink'
            for path, data in files.items():
                member = tarfile.TarInfo('./' + path)
                member.mode = node_mode if path == 'externals/node24/bin/node' else 0o755
                member.size = len(data)
                stream.addfile(member, io.BytesIO(data))
            if link_after and not regular_collision:
                add_link()
        lock = json.loads((ROOT / 'docker/runner-release.json').read_text())
        lock['sha256'] = hashlib.sha256(archive.read_bytes()).hexdigest()
        lock_path = directory / 'fixture.json'
        lock_path.write_text(json.dumps(lock))
        return lock_path, archive

    def test_verified_bundled_node_cli_runs_without_extracting_symlinks(self):
        for link_after in (False, True):
            with self.subTest(link_after=link_after), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                lock, archive = self.node_archive(root, link_after=link_after)
                target = root / 'runner with spaces'
                installer.install(lock, archive, target)
                launcher = target / 'externals/node24/bin/npm'
                self.assertTrue(launcher.is_file())
                self.assertFalse(any(p.is_symlink() for p in target.rglob('*')))
                args = ['--version', 'two words', 'literal-$HOME']
                actual = subprocess.check_output([str(launcher), *args], text=True, cwd=root)
                self.assertEqual(json.loads(actual), [
                    str((target / 'externals/node24/lib/node_modules/npm/bin').resolve()), *args])

    def test_only_exact_node_aliases_with_complete_regular_targets_are_accepted(self):
        for options in [
                {'link': '../lib/node_modules/npm/bin/npx-cli.js'},
                {'name': 'externals/node24/bin/other'},
                {'kind': tarfile.LNKTYPE},
                {'omit_script': True},
                {'omit_node': True},
                {'omit_parent_dir': True},
                {'regular_collision': True},
                {'node_mode': 0o644},
                {'nested_child': True},
                {'run_sh_dir': True}]:
            with self.subTest(options=options), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                lock, archive = self.node_archive(root, **options)
                target = root / 'runner'
                with self.assertRaisesRegex(ValueError, 'RUNNER_ARCHIVE_INVALID'):
                    installer.install(lock, archive, target)
                self.assertFalse(target.exists())

    def archive(self, directory, extra=None):
        archive = directory / 'runner.tar.gz'
        with tarfile.open(archive, 'w:gz') as stream:
            for name in ('run.sh', 'bin/Runner.Listener'):
                member = tarfile.TarInfo(name)
                member.size = 4
                member.mode = 0o755
                stream.addfile(member, io.BytesIO(b'test'))
            if extra:
                stream.addfile(extra, io.BytesIO(b''))
        lock = json.loads((ROOT / 'docker/runner-release.json').read_text())
        lock['sha256'] = hashlib.sha256(archive.read_bytes()).hexdigest()
        path = directory / 'lock.json'
        path.write_text(json.dumps(lock))
        return path, archive

    def test_verified_archive_install_and_no_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lock, archive = self.archive(root)
            target = root / 'runner'
            installer.install(lock, archive, target)
            self.assertEqual((target / 'run.sh').read_text(), 'test')
            self.assertTrue((target / 'release-provenance.json').exists())
            with self.assertRaises(ValueError):
                installer.install(lock, archive, target)

    def test_checksum_and_provenance_rejected_before_extract(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lock, archive = self.archive(root)
            archive.write_bytes(archive.read_bytes() + b'wrong')
            with self.assertRaisesRegex(ValueError, 'CHECKSUM'):
                installer.install(lock, archive, root / 'runner')
            self.assertFalse((root / 'runner').exists())
            value = json.loads(lock.read_text())
            value['url'] = 'https://other.invalid/runner'
            lock.write_text(json.dumps(value))
            with self.assertRaisesRegex(ValueError, 'RELEASE'):
                installer.install(lock, archive, root / 'runner')

    def test_traversal_link_device_setuid_and_credential_rejected(self):
        for name, kind, mode in [('../escape', tarfile.REGTYPE, 0o644),
                ('/escape', tarfile.REGTYPE, 0o644), ('link', tarfile.SYMTYPE, 0o644),
                ('device', tarfile.CHRTYPE, 0o644), ('privileged', tarfile.REGTYPE, 0o4755),
                ('.credentials', tarfile.REGTYPE, 0o600)]:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                member = tarfile.TarInfo(name)
                member.type, member.mode = kind, mode
                member.linkname = '../escape'
                lock, archive = self.archive(root, member)
                with self.assertRaises(ValueError):
                    installer.install(lock, archive, root / 'runner')
                self.assertFalse((root / 'runner').exists())


class MultiRunnerBootstrapTests(unittest.TestCase):
    def test_runner_count_and_slot_name_bounds(self):
        for raw, expected in [(None, 1), ('', 1), ('1', 1), ('2', 2), ('4', 4), ('16', 16)]:
            self.assertEqual(worker_module.parse_runner_count(raw), expected)
        for bad in ('0', '01', '17', '-1', '2.5', 'two'):
            with self.assertRaises(RuntimeError):
                worker_module.parse_runner_count(bad)
        self.assertEqual(worker_module.slot_runner_name('fixture-worker', 0, 1), 'fixture-worker')
        self.assertEqual(worker_module.slot_runner_name('fixture-worker', 0, 2), 'fixture-worker-s0')
        self.assertEqual(worker_module.slot_runner_name('fixture-worker', 15, 16), 'fixture-worker-s15')
        long_vm = 'runner-' + ('a' * 31) + '-' + ('b' * 24)
        self.assertEqual(len(long_vm), 63)
        slot_name = worker_module.slot_runner_name(long_vm, 12, 16)
        self.assertLessEqual(len(slot_name), 63)
        self.assertTrue(slot_name.endswith('-' + ('b' * 24) + '-s12'))

    def test_prepare_slot_dirs_isolates_state_and_rejects_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            base.chmod(0o700)
            runner = base / 'runner' / 'run.sh'
            runner.parent.mkdir()
            runner.write_text('#!/bin/sh\nexit 0\n')
            runner.chmod(0o755)
            s0, r0 = worker_module.prepare_slot_dirs(base, runner, 0)
            s1, r1 = worker_module.prepare_slot_dirs(base, runner, 1)
            self.assertNotEqual(s0, s1)
            self.assertTrue(r0.is_file() and r1.is_file())
            self.assertFalse(r0.is_symlink() or r1.is_symlink())
            self.assertEqual(s0.stat().st_mode & 0o777, 0o700)
            self.assertEqual(s1.stat().st_mode & 0o777, 0o700)
            (s0 / 'marker.txt').write_text('slot0')
            self.assertFalse((s1 / 'marker.txt').exists())
            with self.assertRaises(RuntimeError):
                worker_module.prepare_slot_dirs(base, runner, 0)

    def test_multi_runner_spawns_isolated_slots_with_distinct_jit_tokens(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            base.chmod(0o700)
            runner = base / 'runner' / 'run.sh'
            runner.parent.mkdir()
            runner.write_text('#!/bin/sh\nexit 0\n')
            runner.chmod(0o755)
            key0, key1 = 'a' * 64, 'd' * 64
            tok0 = '00000000-0000-4000-8000-000000000001'
            tok1 = '00000000-0000-4000-8000-000000000002'
            attrs = {
                'runner-count': '2',
                'allocation-key': key0,
                'reservation-token': tok0,
                'repo-owner': 'example',
                'repo-name': 'fixture',
                'run-id': '1',
                'job-id': '2',
                'run-attempt': '1',
                'allocation-broker-url': 'https://broker.example.invalid/bootstrap',
                'bootstrap-expires-at-ms': '200000',
            }
            def metadata(path):
                if path.startswith('instance/attributes/'):
                    key = path.split('/')[-1]
                    if key not in attrs:
                        raise urllib.error.HTTPError(path, 404, 'Not Found', {}, None)
                    return attrs[key]
                if path == 'instance/id':
                    return '3'
                if path == 'instance/name':
                    return 'fixture-worker'
                return 'synthetic_assertion'
            spawned = []
            supervised_calls = []
            def bounded(opener, request):
                op = request.get_header('X-bootstrap-operation')
                payload = json.loads(request.data)
                if op == 'readiness':
                    return json.dumps({'ok': True, 'ready': True}).encode()
                if op == 'slot-readiness':
                    self.assertEqual(payload, {'vmName': 'fixture-worker', 'instanceId': '3', 'slotIndex': 1})
                    return json.dumps({
                        'ok': True, 'ready': True, 'allocationKey': key1, 'reservationToken': tok1,
                        'repositoryOwner': 'example', 'repositoryName': 'fixture',
                        'runId': '1', 'jobId': '3', 'attempt': '1', 'slotIndex': 1,
                        'bootstrapExpiresAtMs': 200000,
                    }).encode()
                slot = payload['slotIndex']
                return json.dumps({
                    'ok': True,
                    'allocationKey': key0 if slot == 0 else key1,
                    'instanceId': '3',
                    'encodedJitConfig': f'synthetic_jit_slot_{slot}',
                    'runnerId': 10 + slot,
                    'runnerName': f'fixture-worker-s{slot}',
                    'incarnation': '2026-10-05T00:00:00.000Z',
                    'releaseBeforeMs': 190000,
                }).encode()
            def popen(argv, **kwargs):
                spawned.append((argv, kwargs))
                return types.SimpleNamespace(wait=lambda: 0, poll=lambda: 0, pid=900000 + len(spawned))
            def supervise(worker, child, broker_url, meta, bnd, opener, marker, **kwargs):
                supervised_calls.append((worker, kwargs))
                return None
            control_module = types.SimpleNamespace(supervise=supervise)
            spec = types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda module: None))
            with patch.object(worker_module, 'STATE', base), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'metadata', metadata), patch.object(worker_module, 'bounded', bounded), \
                    patch.object(worker_module.time, 'time', lambda: 100), patch.object(worker_module.sys, 'argv', ['worker']), \
                    patch.object(worker_module.subprocess, 'Popen', popen), patch.object(worker_module.signal, 'signal'), \
                    patch.object(worker_module.importlib.util, 'spec_from_file_location', lambda *args: spec), \
                    patch.object(worker_module.importlib.util, 'module_from_spec', lambda *args: control_module):
                self.assertEqual(worker_module.main(), 0)
            self.assertEqual(len(spawned), 2)
            dirs = {kwargs['cwd'] for _, kwargs in spawned}
            self.assertEqual(dirs, {str(base / 'slots/slot-0'), str(base / 'slots/slot-1')})
            jits = {argv[2] for argv, _ in spawned}
            self.assertEqual(jits, {'synthetic_jit_slot_0', 'synthetic_jit_slot_1'})
            self.assertTrue(all(call[1].get('slot_mode') is True for call in supervised_calls))
            for slot in (0, 1):
                slot_dir = base / 'slots' / f'slot-{slot}'
                self.assertTrue((slot_dir / 'consumed-startup.json').exists())
                self.assertTrue((slot_dir / 'issued-runner.json').exists())
                self.assertTrue((slot_dir / 'local-exit.json').exists())
                issued = json.loads((slot_dir / 'issued-runner.json').read_text())
                self.assertEqual(issued['runnerName'], f'fixture-worker-s{slot}')
                self.assertEqual(issued['slotIndex'], slot)
                markers = '\n'.join(p.read_text() for p in slot_dir.glob('*.json'))
                self.assertNotIn('synthetic_jit_slot', markers)

    def test_slot_mode_drain_checks_process_group_while_stop_checks_cgroup(self):
        with patch.object(control, 'process_group_quiet', return_value=True):
            # Drain succeeds even if shared VM cgroup is NOT quiet (sibling slot active).
            ack = control.acknowledge(operation('drain'), worker_identity(),
                types.SimpleNamespace(poll=lambda: 0, pid=999999), quiet=lambda: False, slot_mode=True)
            self.assertEqual(ack['state'], 'drained')
            # Stop STILL requires recursive cgroup_quiet().
            self.assertIsNone(control.acknowledge(operation('stop'), worker_identity(),
                types.SimpleNamespace(poll=lambda: 0, pid=999999), quiet=lambda: False, slot_mode=True))
            stop_ack = control.acknowledge(operation('stop'), worker_identity(),
                types.SimpleNamespace(poll=lambda: 0, pid=999999), quiet=lambda: True, slot_mode=True)
            self.assertEqual(stop_ack['state'], 'stopped')
        with patch.object(control, 'process_group_quiet', return_value=False):
            self.assertIsNone(control.acknowledge(operation('drain'), worker_identity(),
                types.SimpleNamespace(poll=lambda: 0, pid=999999), quiet=lambda: True, slot_mode=True))

    def test_process_group_quiet_scans_proc_even_when_leader_reaped(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc_root = Path(tmp)
            child_dir = proc_root / '43210'
            child_dir.mkdir()
            # Format: pid (comm) state ppid pgrp ...
            (child_dir / 'stat').write_text('43210 (job helper) S 1 12345 12345 0 -1 0\n')
            with patch.object(control.os, 'killpg', side_effect=ProcessLookupError):
                self.assertFalse(control.process_group_quiet(12345, proc_root=proc_root))
            (child_dir / 'stat').unlink()
            child_dir.rmdir()
            with patch.object(control.os, 'killpg', side_effect=ProcessLookupError):
                self.assertTrue(control.process_group_quiet(12345, proc_root=proc_root))
            self.assertFalse(control.process_group_quiet(1, proc_root=proc_root))
            self.assertFalse(control.process_group_quiet(True, proc_root=proc_root))

    def test_secondary_slot_rejects_expired_deadline_and_exits_on_poll_timeout(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            base.chmod(0o700)
            runner = base / 'runner' / 'run.sh'
            runner.parent.mkdir()
            runner.write_text('#!/bin/sh\nexit 0\n')
            runner.chmod(0o755)
            attrs = {
                'allocation-broker-url': 'https://broker.example.invalid/bootstrap',
                'repo-owner': 'example',
                'repo-name': 'fixture',
            }
            def metadata(path):
                if path.startswith('instance/attributes/'):
                    key = path.split('/')[-1]
                    if key not in attrs:
                        raise urllib.error.HTTPError(path, 404, 'Not Found', {}, None)
                    return attrs[key]
                if path == 'instance/id':
                    return '3'
                if path == 'instance/name':
                    return 'fixture-worker'
                return 'synthetic_assertion'
            # Expired bootstrapExpiresAtMs fails closed before exchange.
            ops = []
            def bounded_expired(opener, request):
                op = request.get_header('X-bootstrap-operation')
                ops.append(op)
                return json.dumps({
                    'ok': True, 'ready': True, 'allocationKey': 'd' * 64,
                    'reservationToken': '00000000-0000-4000-8000-000000000002',
                    'repositoryOwner': 'example', 'repositoryName': 'fixture',
                    'runId': '1', 'jobId': '3', 'attempt': '1', 'slotIndex': 1,
                    'bootstrapExpiresAtMs': 99000,
                }).encode()
            with patch.object(worker_module, 'STATE', base), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'metadata', metadata), \
                    patch.object(worker_module, 'bounded', bounded_expired), \
                    patch.object(worker_module.time, 'time', lambda: 100):
                with self.assertRaises(RuntimeError):
                    worker_module.run_slot(1, 2, None, [], worker_module.threading.Lock(), register_signals=False)
            self.assertEqual(ops, ['slot-readiness'])

        # Poll timeout returns 0 cleanly without calling exchange.
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            base.chmod(0o700)
            runner = base / 'runner' / 'run.sh'
            runner.parent.mkdir()
            runner.write_text('#!/bin/sh\nexit 0\n')
            runner.chmod(0o755)
            attrs = {
                'allocation-broker-url': 'https://broker.example.invalid/bootstrap',
                'repo-owner': 'example',
                'repo-name': 'fixture',
            }
            def metadata(path):
                if path.startswith('instance/attributes/'):
                    return attrs[path.split('/')[-1]]
                if path == 'instance/id':
                    return '3'
                if path == 'instance/name':
                    return 'fixture-worker'
                return 'synthetic_assertion'
            ops = []
            def bounded_idle(opener, request):
                ops.append(request.get_header('X-bootstrap-operation'))
                return json.dumps({'ok': True, 'ready': False}).encode()
            stop_event = worker_module.threading.Event()
            with patch.object(worker_module, 'STATE', base), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'metadata', metadata), \
                    patch.object(worker_module, 'bounded', bounded_idle):
                self.assertEqual(worker_module.run_slot(1, 2, stop_event, [], worker_module.threading.Lock(),
                    register_signals=False, slot_poll_timeout_ms=0), 0)
            self.assertEqual(ops, [])

    def test_secondary_slot_rejects_cross_repo_assignment_before_exchange(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            base.chmod(0o700)
            runner = base / 'runner' / 'run.sh'
            runner.parent.mkdir()
            runner.write_text('#!/bin/sh\nexit 0\n')
            runner.chmod(0o755)
            attrs = {
                'allocation-broker-url': 'https://broker.example.invalid/bootstrap',
                'repo-owner': 'org-one',
                'repo-name': 'repo-one',
            }
            def metadata(path):
                if path.startswith('instance/attributes/'):
                    return attrs[path.split('/')[-1]]
                if path == 'instance/id':
                    return '3'
                if path == 'instance/name':
                    return 'fixture-worker'
                return 'synthetic_assertion'
            ops = []
            def bounded_cross_repo(opener, request):
                op = request.get_header('X-bootstrap-operation')
                ops.append(op)
                return json.dumps({
                    'ok': True, 'ready': True, 'allocationKey': 'd' * 64,
                    'reservationToken': '00000000-0000-4000-8000-000000000002',
                    'repositoryOwner': 'personal', 'repositoryName': 'repo-two',
                    'runId': '1', 'jobId': '3', 'attempt': '1', 'slotIndex': 1,
                    'bootstrapExpiresAtMs': 200000,
                }).encode()
            with patch.object(worker_module, 'STATE', base), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'metadata', metadata), \
                    patch.object(worker_module, 'bounded', bounded_cross_repo), \
                    patch.object(worker_module.time, 'time', lambda: 100):
                with self.assertRaises(RuntimeError):
                    worker_module.run_slot(1, 2, None, [], worker_module.threading.Lock(), register_signals=False)
            self.assertEqual(ops, ['slot-readiness'])
            self.assertFalse((base / 'slots/slot-1/consumed-startup.json').exists())

        # Missing/non-string/empty/whitespace VM metadata or assignment repo attributes fail closed via RuntimeError.
        for bad_vm_owner, bad_assigned_owner in ((None, 'org-one'), ('', ''), ('   ', '   '), ('org-one', ''), ('org-one', ' org-one')):
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                base.chmod(0o700)
                runner = base / 'runner' / 'run.sh'
                runner.parent.mkdir()
                runner.write_text('#!/bin/sh\nexit 0\n')
                runner.chmod(0o755)
                def metadata_bad_repo(path, owner=bad_vm_owner):
                    if path == 'instance/attributes/allocation-broker-url':
                        return 'https://broker.example.invalid/bootstrap'
                    if path == 'instance/attributes/repo-owner':
                        return owner
                    if path == 'instance/attributes/repo-name':
                        return 'repo-one'
                    if path == 'instance/id':
                        return '3'
                    if path == 'instance/name':
                        return 'fixture-worker'
                    return 'synthetic_assertion'
                def bounded_bad_repo(opener, request, owner=bad_assigned_owner):
                    return json.dumps({
                        'ok': True, 'ready': True, 'allocationKey': 'd' * 64,
                        'reservationToken': '00000000-0000-4000-8000-000000000002',
                        'repositoryOwner': owner, 'repositoryName': 'repo-one',
                        'runId': '1', 'jobId': '3', 'attempt': '1', 'slotIndex': 1,
                        'bootstrapExpiresAtMs': 200000,
                    }).encode()
                with patch.object(worker_module, 'STATE', base), patch.object(worker_module, 'RUNNER', runner), \
                        patch.object(worker_module, 'metadata', metadata_bad_repo), \
                        patch.object(worker_module, 'bounded', bounded_bad_repo), \
                        patch.object(worker_module.time, 'time', lambda: 100):
                    with self.assertRaises(RuntimeError):
                        worker_module.run_slot(1, 2, None, [], worker_module.threading.Lock(), register_signals=False)
                self.assertFalse((base / 'slots/slot-1/consumed-startup.json').exists())

    def test_slot_mode_envelope_checks_vm_name_separately_from_runner_name(self):
        w = {**worker_identity(), 'runnerName': 'fixture-worker-s1'}
        op = operation('drain')
        op['binding']['name'] = 'fixture-worker'
        op['binding']['runnerName'] = 'fixture-worker-s1'
        with patch.object(control, 'process_group_quiet', return_value=True):
            ack = control.acknowledge(op, w, types.SimpleNamespace(poll=lambda: 0, pid=999999),
                quiet=lambda: False, slot_mode=True, vm_name='fixture-worker')
            self.assertEqual(ack['state'], 'drained')
            with self.assertRaises(ValueError):
                control.acknowledge(op, w, types.SimpleNamespace(poll=lambda: 0, pid=999999),
                    quiet=lambda: False, slot_mode=True, vm_name='other-worker')

    def test_detect_shutdown_reason_and_acknowledge_validation(self):
        self.assertEqual(
            control.detect_shutdown_reason(types.SimpleNamespace(poll=lambda: -15), lambda p: 'TRUE\n'),
            'spot_preempted',
        )
        self.assertEqual(
            control.detect_shutdown_reason(types.SimpleNamespace(poll=lambda: -15), lambda p: 'FALSE', stop_requested=True),
            'controller_stop',
        )
        self.assertEqual(
            control.detect_shutdown_reason(types.SimpleNamespace(poll=lambda: 0), lambda p: 'FALSE'),
            'normal_completion',
        )
        def boom(_path):
            raise OSError('metadata unreachable')
        self.assertEqual(
            control.detect_shutdown_reason(types.SimpleNamespace(poll=lambda: 2), boom),
            'unexpected_exit',
        )
        ack = control.acknowledge(operation('drain'), worker_identity(),
            types.SimpleNamespace(poll=lambda: -15), quiet=lambda: True, shutdown_reason='spot_preempted')
        self.assertEqual(ack['shutdownReason'], 'spot_preempted')
        with self.assertRaises(ValueError):
            control.acknowledge(operation('drain'), worker_identity(),
                types.SimpleNamespace(poll=lambda: 0), quiet=lambda: True, shutdown_reason='invalid_reason')

    def test_shutdown_worker_is_preempted_handles_true_false_and_error(self):
        shutdown = load('shutdown_worker', 'startup/shutdown-worker.py')
        class FakeResp:
            def __init__(self, data):
                self._data = data
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
            def read(self, _n):
                return self._data
        class FakeOpener:
            def __init__(self, data=None, exc=None):
                self._data, self._exc = data, exc
            def open(self, req, timeout=2):
                if self._exc:
                    raise self._exc
                return FakeResp(self._data)
        with patch.object(shutdown.urllib.request, 'build_opener', return_value=FakeOpener(b'TRUE\n')):
            self.assertTrue(shutdown.is_preempted())
        with patch.object(shutdown.urllib.request, 'build_opener', return_value=FakeOpener(b'FALSE\n')):
            self.assertFalse(shutdown.is_preempted())
        with patch.object(shutdown.urllib.request, 'build_opener', return_value=FakeOpener(exc=OSError('down'))):
            self.assertFalse(shutdown.is_preempted())

    def test_multi_runner_isolates_cargo_and_rustup_per_slot(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            state = base / 'state'
            state.mkdir(mode=0o700)
            base_cargo = base / '.cargo'
            (base_cargo / 'bin').mkdir(parents=True, mode=0o755)
            base_cargo.chmod(0o755)
            (base_cargo / 'bin' / 'cargo').write_text('#!/bin/sh\n')
            base_rustup = base / '.rustup'
            tc_file = base_rustup / 'toolchains' / 'stable' / 'bin' / 'rustc'
            tc_file.parent.mkdir(parents=True, mode=0o755)
            base_rustup.chmod(0o755)
            tc_file.write_text('binary')
            settings = base_rustup / 'settings.toml'
            settings.write_text('default_toolchain = "stable"\n')

            slot0 = state / 'slots' / 'slot-0'
            slot1 = state / 'slots' / 'slot-1'
            slot0.mkdir(parents=True, mode=0o700)
            slot1.mkdir(parents=True, mode=0o700)

            c0, r0 = worker_module.prepare_slot_rust_dirs(slot0, base_cargo, base_rustup)
            c1, r1 = worker_module.prepare_slot_rust_dirs(slot1, base_cargo, base_rustup)
            self.assertEqual(c0, slot0 / '.cargo')
            self.assertEqual(r0, slot0 / '.rustup')
            self.assertNotEqual(r0, r1)
            # Mutable settings.toml must be distinct inodes (copied, not hardlinked)
            self.assertNotEqual((r0 / 'settings.toml').stat().st_ino, settings.stat().st_ino)
            self.assertNotEqual((r0 / 'settings.toml').stat().st_ino, (r1 / 'settings.toml').stat().st_ino)
            (r0 / 'settings.toml').write_text('default_toolchain = "1.88.0"\n')
            self.assertEqual((r1 / 'settings.toml').read_text(), 'default_toolchain = "stable"\n')
            # Immutable toolchain binary is hardlinked to avoid 8x disk duplication
            self.assertEqual(
                (r0 / 'toolchains' / 'stable' / 'bin' / 'rustc').stat().st_ino,
                tc_file.stat().st_ino,
            )
            # Symlink or pre-existing dir in slot_state fails closed
            slot2 = state / 'slots' / 'slot-2'
            slot2.mkdir(parents=True, mode=0o700)
            (slot2 / '.rustup').symlink_to(base_rustup)
            with self.assertRaises(RuntimeError):
                worker_module.prepare_slot_rust_dirs(slot2, base_cargo, base_rustup)

    def test_multi_runner_run_slot_exports_isolated_cargo_and_rustup_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            state = base / 'state'
            runner = state / 'runner' / 'run.sh'
            runner.parent.mkdir(parents=True, mode=0o700)
            state.chmod(0o700)
            runner.write_text('#!/bin/sh\n')
            cargo_home = base / '.cargo'
            (cargo_home / 'bin').mkdir(parents=True, mode=0o755)
            cargo_home.chmod(0o755)
            rustup_home = base / '.rustup'
            rustup_home.mkdir(mode=0o755)
            (rustup_home / 'settings.toml').write_text('default_toolchain = "stable"\n')

            captured = []
            class Done(Exception):
                pass
            def metadata(path):
                return {
                    'instance/name': 'vm-multi',
                    'instance/id': '12345',
                    'instance/attributes/allocation-broker-url': 'https://example.invalid/bootstrap',
                    'instance/attributes/allocation-key': 'a' * 64,
                    'instance/attributes/reservation-token': 't' * 24,
                    'instance/attributes/repo-owner': 'owner',
                    'instance/attributes/repo-name': 'repo',
                    'instance/attributes/run-id': '10',
                    'instance/attributes/job-id': '20',
                    'instance/attributes/run-attempt': '1',
                    'instance/attributes/bootstrap-expires-at-ms': '900000',
                }.get(path, 'assertion')
            result = {
                'ok': True, 'allocationKey': 'a' * 64, 'instanceId': '12345',
                'encodedJitConfig': 'ZmFrZQ==', 'runnerId': 9, 'runnerName': 'vm-multi-s0',
                'incarnation': 'inc-1', 'releaseBeforeMs': 800000,
            }
            def bounded(opener, request, limit=worker_module.MAX_RESPONSE):
                op = request.get_header('X-bootstrap-operation')
                return json.dumps({'ok': True, 'ready': True} if op == 'readiness' else result).encode()
            child = types.SimpleNamespace(wait=lambda: 0, poll=lambda: 0, pid=999999)
            def popen(argv, **kwargs):
                captured.append(kwargs['env'])
                return child
            def supervise(*args, **kwargs):
                raise Done()
            control_module = types.SimpleNamespace(supervise=supervise)
            spec = types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda module: None))
            with patch.object(worker_module, 'STATE', state), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'TOOL_CACHE', base / 'no-toolcache'), \
                    patch.object(worker_module, 'CARGO_HOME', cargo_home), \
                    patch.object(worker_module, 'RUSTUP_HOME', rustup_home), \
                    patch.object(worker_module, 'metadata', metadata), patch.object(worker_module, 'bounded', bounded), \
                    patch.object(worker_module.time, 'time', lambda: 100), \
                    patch.object(worker_module.subprocess, 'Popen', popen), \
                    patch.object(worker_module.importlib.util, 'spec_from_file_location', lambda *args: spec), \
                    patch.object(worker_module.importlib.util, 'module_from_spec', lambda *args: control_module):
                with self.assertRaises(Done):
                    worker_module.run_slot(0, 2, None, [], worker_module.threading.Lock(), register_signals=False)
            slot_state = state / 'slots' / 'slot-0'
            self.assertEqual(captured[0]['CARGO_HOME'], str(slot_state / '.cargo'))
            self.assertEqual(captured[0]['RUSTUP_HOME'], str(slot_state / '.rustup'))
            self.assertTrue(captured[0]['PATH'].startswith(str(slot_state / '.cargo' / 'bin') + ':'))
            self.assertEqual(captured[0]['TMPDIR'], str(slot_state / 'tmp'))
            self.assertNotIn('RUNNER_TOOL_CACHE', captured[0])

    def test_multi_runner_isolates_toolcache_and_tmpdir_per_slot(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            state = base / 'state'
            state.mkdir(mode=0o700)
            base_tc = base / 'toolcache'
            py_bin = base_tc / 'Python' / '3.12.16' / 'x64' / 'bin' / 'python'
            py_bin.parent.mkdir(parents=True, mode=0o755)
            base_tc.chmod(0o755)
            py_bin.write_text('python-bin')
            (base_tc / 'Python' / '3.12.16' / 'x64.complete').write_text('')

            slot0 = state / 'slots' / 'slot-0'
            slot1 = state / 'slots' / 'slot-1'
            slot0.mkdir(parents=True, mode=0o700)
            slot1.mkdir(parents=True, mode=0o700)

            tc0 = worker_module.prepare_slot_toolcache(slot0, base_tc)
            tc1 = worker_module.prepare_slot_toolcache(slot1, base_tc)
            self.assertEqual(tc0, slot0 / 'toolcache')
            self.assertEqual(tc1, slot1 / 'toolcache')
            self.assertEqual(
                (tc0 / 'Python' / '3.12.16' / 'x64' / 'bin' / 'python').stat().st_ino,
                py_bin.stat().st_ino,
            )
            # Independent per-slot tool installs (e.g. actions/setup-node) do not collide
            node0 = tc0 / 'node' / '20.20.2' / 'x64' / 'bin' / 'node'
            node0.parent.mkdir(parents=True, mode=0o755)
            node0.write_text('slot0-node')
            self.assertFalse((tc1 / 'node').exists())
            self.assertFalse((base_tc / 'node').exists())

            tmp0 = worker_module.prepare_slot_tmp_dir(slot0)
            self.assertEqual(tmp0, slot0 / 'tmp')
            self.assertEqual(tmp0.stat().st_mode & 0o777, 0o700)
            with self.assertRaises(RuntimeError):
                worker_module.prepare_slot_tmp_dir(slot0)

            slot2 = state / 'slots' / 'slot-2'
            slot2.mkdir(parents=True, mode=0o700)
            (slot2 / 'toolcache').symlink_to(base_tc)
            with self.assertRaises(RuntimeError):
                worker_module.prepare_slot_toolcache(slot2, base_tc)
            (slot2 / 'tmp').symlink_to(base)
            with self.assertRaises(RuntimeError):
                worker_module.prepare_slot_tmp_dir(slot2)

    def test_multi_runner_run_slot_exports_isolated_toolcache_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            state = base / 'state'
            runner = state / 'runner' / 'run.sh'
            runner.parent.mkdir(parents=True, mode=0o700)
            state.chmod(0o700)
            runner.write_text('#!/bin/sh\n')
            base_tc = base / 'toolcache'
            (base_tc / 'Python' / '3.12.16' / 'x64').mkdir(parents=True, mode=0o755)
            base_tc.chmod(0o755)

            captured = []
            class Done(Exception):
                pass
            def metadata(path):
                return {
                    'instance/name': 'vm-multi',
                    'instance/id': '12345',
                    'instance/attributes/allocation-broker-url': 'https://example.invalid/bootstrap',
                    'instance/attributes/allocation-key': 'a' * 64,
                    'instance/attributes/reservation-token': 't' * 24,
                    'instance/attributes/repo-owner': 'owner',
                    'instance/attributes/repo-name': 'repo',
                    'instance/attributes/run-id': '10',
                    'instance/attributes/job-id': '20',
                    'instance/attributes/run-attempt': '1',
                    'instance/attributes/bootstrap-expires-at-ms': '900000',
                }.get(path, 'assertion')
            result = {
                'ok': True, 'allocationKey': 'a' * 64, 'instanceId': '12345',
                'encodedJitConfig': 'ZmFrZQ==', 'runnerId': 9, 'runnerName': 'vm-multi-s0',
                'incarnation': 'inc-1', 'releaseBeforeMs': 800000,
            }
            def bounded(opener, request, limit=worker_module.MAX_RESPONSE):
                op = request.get_header('X-bootstrap-operation')
                return json.dumps({'ok': True, 'ready': True} if op == 'readiness' else result).encode()
            child = types.SimpleNamespace(wait=lambda: 0, poll=lambda: 0, pid=999999)
            def popen(argv, **kwargs):
                captured.append(kwargs['env'])
                return child
            def supervise(*args, **kwargs):
                raise Done()
            control_module = types.SimpleNamespace(supervise=supervise)
            spec = types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda module: None))
            with patch.object(worker_module, 'STATE', state), patch.object(worker_module, 'RUNNER', runner), \
                    patch.object(worker_module, 'TOOL_CACHE', base_tc), \
                    patch.object(worker_module, 'CARGO_HOME', base / 'no-cargo'), \
                    patch.object(worker_module, 'RUSTUP_HOME', base / 'no-rustup'), \
                    patch.object(worker_module, 'metadata', metadata), patch.object(worker_module, 'bounded', bounded), \
                    patch.object(worker_module.time, 'time', lambda: 100), \
                    patch.object(worker_module.subprocess, 'Popen', popen), \
                    patch.object(worker_module.importlib.util, 'spec_from_file_location', lambda *args: spec), \
                    patch.object(worker_module.importlib.util, 'module_from_spec', lambda *args: control_module):
                with self.assertRaises(Done):
                    worker_module.run_slot(0, 2, None, [], worker_module.threading.Lock(), register_signals=False)
            slot_state = state / 'slots' / 'slot-0'
            self.assertEqual(captured[0]['RUNNER_TOOL_CACHE'], str(slot_state / 'toolcache'))
            self.assertEqual(captured[0]['TMPDIR'], str(slot_state / 'tmp'))


if __name__ == '__main__':
    unittest.main()
