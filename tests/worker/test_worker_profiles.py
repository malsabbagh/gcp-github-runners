"""Unit tests for multi-profile worker startup hardlinking, pool checks, and slot cleanup."""
import importlib.util
import json
from pathlib import Path
import stat
import subprocess
import tempfile
import threading
import time
import types
import unittest
import urllib.error
from unittest.mock import patch

WORKER_PATH = Path(__file__).resolve().parents[2] / 'startup' / 'one-job-worker.py'


def load_worker():
    spec = importlib.util.spec_from_file_location('one_job_worker_profiles', WORKER_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class WorkerProfileTests(unittest.TestCase):
    def test_prepare_slot_dirs_hardlinks_bin_and_externals_and_copies_mutable_files(self):
        worker = load_worker()
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            runner_dir = base / 'runner'
            (runner_dir / 'bin').mkdir(parents=True)
            (runner_dir / 'externals').mkdir(parents=True)
            run_sh = runner_dir / 'run.sh'
            bin_file = runner_dir / 'bin' / 'Runner.Listener'
            ext_file = runner_dir / 'externals' / 'node'
            run_sh.write_text('#!/bin/sh\necho ok\n')
            bin_file.write_bytes(b'immutable-bin')
            ext_file.write_bytes(b'immutable-ext')

            slot_state, slot_runner = worker.prepare_slot_dirs(base, run_sh, 0)
            self.assertEqual(stat.S_IMODE(slot_state.stat().st_mode), 0o700)
            self.assertNotEqual(slot_runner.stat().st_ino, run_sh.stat().st_ino)
            self.assertEqual((slot_state / 'runner' / 'bin' / 'Runner.Listener').stat().st_ino, bin_file.stat().st_ino)
            self.assertEqual((slot_state / 'runner' / 'externals' / 'node').stat().st_ino, ext_file.stat().st_ino)

    def test_read_worker_pool_defaults_legacy_and_rejects_invalid(self):
        worker = load_worker()
        with patch.object(worker, 'metadata', side_effect=urllib.error.HTTPError('u', 404, 'nf', {}, None)):
            self.assertEqual(worker.read_worker_pool(), 'default')
        with patch.object(worker, 'metadata', return_value=''):
            self.assertEqual(worker.read_worker_pool(), 'default')
        with patch.object(worker, 'metadata', return_value='fast'):
            self.assertEqual(worker.read_worker_pool(), 'fast')
        with patch.object(worker, 'metadata', return_value='INVALID!'):
            with self.assertRaises(RuntimeError):
                worker.read_worker_pool()

    def test_cleanup_slot_mutable_dirs_purges_work_and_tmp_and_preserves_tombstones(self):
        worker = load_worker()
        with tempfile.TemporaryDirectory() as tmp:
            slot_state = Path(tmp)
            outside = slot_state / 'outside'
            outside.mkdir()
            (outside / 'keep.txt').write_text('keep')
            work = slot_state / '_work'
            work.mkdir()
            (work / 'artifact.bin').write_bytes(b'1234')
            runner_work = slot_state / 'runner' / '_work'
            runner_work.mkdir(parents=True)
            (runner_work / 'build.obj').write_bytes(b'5678')
            tmp_dir = slot_state / 'tmp'
            tmp_dir.mkdir()
            (tmp_dir / 'scratch').write_text('temp')
            consumed = slot_state / 'consumed-startup.json'
            exited = slot_state / 'local-exit.json'
            issued = slot_state / 'issued-runner.json'
            for marker in (consumed, exited, issued):
                marker.write_text('{"ok":true}\n')

            worker.cleanup_slot_mutable_dirs(slot_state)
            self.assertFalse(work.exists())
            self.assertFalse(runner_work.exists())
            self.assertFalse(tmp_dir.exists())
            self.assertTrue(consumed.is_file())
            self.assertTrue(exited.is_file())
            self.assertTrue(issued.is_file())

            # Symlink _work / runner/_work must not follow and delete target outside slot.
            work.symlink_to(outside)
            runner_work.symlink_to(outside)
            worker.cleanup_slot_mutable_dirs(slot_state)
            self.assertTrue((outside / 'keep.txt').is_file())

    def test_cleanup_slot_mutable_dirs_prunes_rootless_docker_best_effort(self):
        import socket
        worker = load_worker()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            slot_state = root / 'slot-2'
            slot_state.mkdir()
            docker_root = root / 'run-docker'
            sock_dir = docker_root / 'slot-2'
            sock_dir.mkdir(parents=True)
            sock_path = sock_dir / 'docker.sock'
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                srv.bind(str(sock_path))
                fake_cli = root / 'docker'
                fake_cli.write_text('#!/bin/sh\nexit 0\n')
                fake_cli.chmod(0o755)
                calls = []

                def fake_run(argv, **kwargs):
                    calls.append((list(argv), dict(kwargs)))
                    return subprocess.CompletedProcess(argv, 0)

                worker.cleanup_slot_mutable_dirs(
                    slot_state,
                    slot_index=2,
                    docker_slots_root=docker_root,
                    docker_cli=fake_cli,
                    run_fn=fake_run,
                    prune_timeout=15,
                )
                self.assertEqual(len(calls), 1)
                self.assertEqual(
                    calls[0][0],
                    [str(fake_cli), '--host', f'unix://{sock_path}', 'system', 'prune', '-af', '--volumes'],
                )
                self.assertEqual(calls[0][1]['timeout'], 15)
                self.assertFalse(calls[0][1]['check'])
                self.assertEqual(calls[0][1]['env'], {
                    'HOME': str(slot_state),
                    'PATH': '/usr/local/bin:/usr/bin:/bin',
                })

                # TimeoutExpired and OSError are swallowed cleanly.
                def raising_timeout(argv, **kwargs):
                    raise subprocess.TimeoutExpired(argv, 15)

                worker.cleanup_slot_mutable_dirs(
                    slot_state, slot_index=2, docker_slots_root=docker_root,
                    docker_cli=fake_cli, run_fn=raising_timeout,
                )

                # Symlinked docker CLI is skipped.
                cli_link = root / 'docker-link'
                cli_link.symlink_to(fake_cli)
                calls.clear()
                worker.cleanup_slot_mutable_dirs(
                    slot_state, slot_index=2, docker_slots_root=docker_root,
                    docker_cli=cli_link, run_fn=fake_run,
                )
                self.assertEqual(calls, [])

                # Missing socket is skipped.
                calls.clear()
                worker.cleanup_slot_mutable_dirs(
                    slot_state, slot_index=3, docker_slots_root=docker_root,
                    docker_cli=fake_cli, run_fn=fake_run,
                )
                self.assertEqual(calls, [])

                # Symlinked socket is skipped.
                sym_dir = docker_root / 'slot-4'
                sym_dir.mkdir()
                (sym_dir / 'docker.sock').symlink_to(sock_path)
                calls.clear()
                worker.cleanup_slot_mutable_dirs(
                    slot_state, slot_index=4, docker_slots_root=docker_root,
                    docker_cli=fake_cli, run_fn=fake_run,
                )
                self.assertEqual(calls, [])
            finally:
                srv.close()

    def test_single_runner_exports_tmpdir_only_when_safe_tmp_exists(self):
        worker = load_worker()
        now_ms = int(time.time() * 1000)
        expires_ms = now_ms + 60000
        alloc_key = 'c' * 64
        res_token = '33333333-3333-4333-8333-333333333333'

        def run_case(setup_tmp):
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                base.chmod(0o700)
                runner_dir = base / 'runner'
                runner_dir.mkdir(mode=0o755)
                runner = runner_dir / 'run.sh'
                runner.write_text('#!/bin/sh\n')
                setup_tmp(base)
                captured = []

                def fake_metadata(path):
                    values = {
                        'instance/name': 'runner-vm-1',
                        'instance/id': '12345',
                        'instance/attributes/allocation-broker-url': 'https://controller.example.invalid/bootstrap',
                        'instance/attributes/allocation-key': alloc_key,
                        'instance/attributes/reservation-token': res_token,
                        'instance/attributes/repo-owner': 'example',
                        'instance/attributes/repo-name': 'repo',
                        'instance/attributes/run-id': '1',
                        'instance/attributes/job-id': '2',
                        'instance/attributes/run-attempt': '1',
                        'instance/attributes/bootstrap-expires-at-ms': str(expires_ms),
                        'instance/service-accounts/default/identity?audience=https%3A%2F%2Fcontroller.example.invalid%2Fbootstrap&format=full': 'tok',
                    }
                    return values[path]

                def fake_bounded(_opener, request, limit=131072):
                    op = request.headers.get('X-bootstrap-operation')
                    if op == 'readiness':
                        return b'{"ok":true,"ready":true}'
                    return json.dumps({
                        'ok': True, 'allocationKey': alloc_key, 'instanceId': '12345',
                        'encodedJitConfig': 'AAAA', 'runnerId': 77, 'runnerName': 'runner-vm-1',
                        'incarnation': '2026-10-05T00:00:00.000Z', 'releaseBeforeMs': expires_ms,
                    }).encode()

                fake_control = types.SimpleNamespace(supervise=lambda *a, **kw: None)
                orig_spec_from_file = importlib.util.spec_from_file_location
                orig_module_from_spec = importlib.util.module_from_spec

                def fake_spec(name, location, *args, **kwargs):
                    if name == 'worker_control':
                        return types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda m: None))
                    return orig_spec_from_file(name, location, *args, **kwargs)

                def fake_mod(spec):
                    if hasattr(spec, 'loader') and spec.loader is not None and not hasattr(spec, 'name'):
                        return fake_control
                    return orig_module_from_spec(spec)

                with patch.object(worker, 'STATE', base), \
                        patch.object(worker, 'RUNNER', runner), \
                        patch.object(worker, 'TOOL_CACHE', base / 'no-tc'), \
                        patch.object(worker, 'CARGO_HOME', base / 'no-cargo'), \
                        patch.object(worker, 'RUSTUP_HOME', base / 'no-rustup'), \
                        patch.object(worker, 'DOCKER_SLOTS_ROOT', base / 'no-docker'), \
                        patch.object(worker, 'metadata', side_effect=fake_metadata), \
                        patch.object(worker, 'bounded', side_effect=fake_bounded), \
                        patch.object(worker.subprocess, 'Popen', side_effect=lambda _cmd, **kw: captured.append(kw['env']) or types.SimpleNamespace(pid=1, wait=lambda: 0, poll=lambda: 0)), \
                        patch.object(worker.signal, 'signal'), \
                        patch.object(worker.importlib.util, 'spec_from_file_location', side_effect=fake_spec), \
                        patch.object(worker.importlib.util, 'module_from_spec', side_effect=fake_mod):
                    rc = worker.run_slot(0, 1, None, [], threading.Lock(), register_signals=False)
                self.assertEqual(rc, 0)
                return base, captured[0]

        _, env_absent = run_case(lambda b: None)
        self.assertNotIn('TMPDIR', env_absent)

        safe_base, env_safe = run_case(lambda b: (b / 'tmp').mkdir(mode=0o700))
        self.assertEqual(env_safe.get('TMPDIR'), str(safe_base / 'tmp'))

        _, env_world = run_case(lambda b: ((b / 'tmp').mkdir(mode=0o700), (b / 'tmp').chmod(0o777)))
        self.assertNotIn('TMPDIR', env_world)

        def setup_sym(b):
            t = b / 'real-tmp'
            t.mkdir(mode=0o700)
            (b / 'tmp').symlink_to(t)

        _, env_sym = run_case(setup_sym)
        self.assertNotIn('TMPDIR', env_sym)

    def test_secondary_slot_rejects_mismatched_worker_pool_before_exchange(self):
        worker = load_worker()
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            base.chmod(0o700)
            runner_dir = base / 'runner'
            runner_dir.mkdir(mode=0o755)
            runner = runner_dir / 'run.sh'
            runner.write_text('#!/bin/sh\n')
            operations = []

            def fake_metadata(path):
                values = {
                    'instance/name': 'runner-vm-1',
                    'instance/id': '12345',
                    'instance/attributes/allocation-broker-url': 'https://controller.example.invalid/bootstrap',
                    'instance/attributes/repo-owner': 'example',
                    'instance/attributes/repo-name': 'repo',
                    'instance/attributes/worker-pool': 'fast',
                    'instance/service-accounts/default/identity?audience=https%3A%2F%2Fcontroller.example.invalid%2Fbootstrap&format=full': 'tok',
                }
                return values[path]

            def fake_bounded(_opener, request, limit=131072):
                op = request.headers.get('X-bootstrap-operation')
                operations.append(op)
                return b'{"ok":true,"ready":true,"slotIndex":1,"repositoryOwner":"example","repositoryName":"repo","profileName":"heavy","bootstrapExpiresAtMs":9999999999999,"allocationKey":"' + b'a' * 64 + b'","reservationToken":"11111111-1111-4111-8111-111111111111","runId":"1","jobId":"2","attempt":"1"}'

            with patch.object(worker, 'STATE', base), \
                    patch.object(worker, 'RUNNER', runner), \
                    patch.object(worker, 'metadata', side_effect=fake_metadata), \
                    patch.object(worker, 'bounded', side_effect=fake_bounded):
                with self.assertRaises(RuntimeError):
                    worker.run_slot(1, 2, threading.Event(), [], threading.Lock(), register_signals=False)

            self.assertEqual(operations, ['slot-readiness'])
            self.assertFalse((base / 'slots' / 'slot-1' / 'consumed-startup.json').exists())

    def test_broker_inspect_slot_named_profile_passes_worker_run_slot(self):
        worker = load_worker()
        repo_root = Path(__file__).resolve().parents[2]
        now_ms = int(time.time() * 1000)
        expires_ms = now_ms + 60000
        alloc_key = 'a' * 64
        res_token = '11111111-1111-4111-8111-111111111111'
        js = f"""
const {{ createAllocationBootstrapBroker }} = require('./cloud-functions/webhook-handler/bootstrap/allocation-bootstrap-broker');
(async () => {{
  const assignment = {{
    allocationKey: '{alloc_key}',
    reservationToken: '{res_token}',
    repositoryOwner: 'example',
    repositoryName: 'repo',
    runId: '1',
    jobId: '2',
    attempt: '1',
    slotIndex: 1,
    profileName: 'fast',
    bootstrapExpiresAtMs: {expires_ms},
    incarnation: '2026-10-05T00:00:00.000Z',
    instanceId: '12345',
    name: 'runner-vm-1',
  }};
  const broker = createAllocationBootstrapBroker({{
    store: {{
      readBootstrapAllocation: async () => null,
      readSlotAssignment: async () => assignment,
      claimBootstrap: async () => null,
      recordBootstrapMintEvidence: async () => null,
      commitBootstrapReceipt: async () => null,
    }},
    verifyIdentity: async (_assertion, a) => ({{ incarnation: a.incarnation, instanceId: a.instanceId, name: a.name }}),
    github: {{ mintJit: async () => {{ throw new Error('unused'); }} }},
    jitProviderLifetimeQualified: true,
    clock: () => {now_ms},
  }});
  const out = await broker.inspectSlot({{ vmName: 'runner-vm-1', instanceId: '12345', slotIndex: 1 }}, 'tok');
  process.stdout.write(JSON.stringify(out));
}})().catch(err => {{ console.error(err); process.exit(1); }});
"""
        raw_slot = subprocess.check_output(['node', '-e', js], cwd=repo_root)
        parsed_slot = json.loads(raw_slot.decode())
        self.assertEqual(parsed_slot.get('profileName'), 'fast')

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            base.chmod(0o700)
            runner_dir = base / 'runner'
            runner_dir.mkdir(mode=0o755)
            runner = runner_dir / 'run.sh'
            runner.write_text('#!/bin/sh\n')
            operations = []

            def fake_metadata(path):
                values = {
                    'instance/name': 'runner-vm-1',
                    'instance/id': '12345',
                    'instance/attributes/allocation-broker-url': 'https://controller.example.invalid/bootstrap',
                    'instance/attributes/repo-owner': 'example',
                    'instance/attributes/repo-name': 'repo',
                    'instance/attributes/worker-pool': 'fast',
                    'instance/service-accounts/default/identity?audience=https%3A%2F%2Fcontroller.example.invalid%2Fbootstrap&format=full': 'tok',
                }
                return values[path]

            def fake_bounded(_opener, request, limit=131072):
                op = request.headers.get('X-bootstrap-operation')
                operations.append(op)
                if op == 'slot-readiness':
                    return raw_slot
                return json.dumps({
                    'ok': True,
                    'allocationKey': alloc_key,
                    'instanceId': '12345',
                    'encodedJitConfig': 'AAAA',
                    'runnerId': 99,
                    'runnerName': 'runner-vm-1-s1',
                    'incarnation': '2026-10-05T00:00:00.000Z',
                    'releaseBeforeMs': expires_ms,
                }).encode()

            fake_child = types.SimpleNamespace(pid=4242, wait=lambda: 0, poll=lambda: 0)
            fake_control = types.SimpleNamespace(supervise=lambda *a, **kw: None)
            orig_spec_from_file = importlib.util.spec_from_file_location
            orig_module_from_spec = importlib.util.module_from_spec

            def fake_spec(name, location, *args, **kwargs):
                if name == 'worker_control':
                    return types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda m: None))
                return orig_spec_from_file(name, location, *args, **kwargs)

            def fake_mod(spec):
                if hasattr(spec, 'loader') and spec.loader is not None and not hasattr(spec, 'name'):
                    return fake_control
                return orig_module_from_spec(spec)

            with patch.object(worker, 'STATE', base), \
                    patch.object(worker, 'RUNNER', runner), \
                    patch.object(worker, 'DOCKER_CLI', base / 'no-docker'), \
                    patch.object(worker, 'metadata', side_effect=fake_metadata), \
                    patch.object(worker, 'bounded', side_effect=fake_bounded), \
                    patch.object(worker.subprocess, 'Popen', return_value=fake_child), \
                    patch.object(worker.importlib.util, 'spec_from_file_location', side_effect=fake_spec), \
                    patch.object(worker.importlib.util, 'module_from_spec', side_effect=fake_mod), \
                    patch.object(worker, 'cleanup_slot_mutable_dirs', wraps=worker.cleanup_slot_mutable_dirs) as mock_cleanup:
                rc = worker.run_slot(1, 2, threading.Event(), [], threading.Lock(), register_signals=False)

            self.assertEqual(rc, 0)
            mock_cleanup.assert_called_once_with(base / 'slots' / 'slot-1', slot_index=1)
            self.assertEqual(operations, ['slot-readiness', 'exchange'])
            self.assertTrue((base / 'slots' / 'slot-1' / 'consumed-startup.json').is_file())

    def test_read_warm_standby_defaults_false_and_rejects_invalid(self):
        worker = load_worker()
        with patch.object(worker, 'metadata', side_effect=urllib.error.HTTPError('u', 404, 'nf', {}, None)):
            self.assertFalse(worker.read_warm_standby())
        with patch.object(worker, 'metadata', return_value=''):
            self.assertFalse(worker.read_warm_standby())
        with patch.object(worker, 'metadata', return_value='false'):
            self.assertFalse(worker.read_warm_standby())
        with patch.object(worker, 'metadata', return_value='true'):
            self.assertTrue(worker.read_warm_standby())
        with patch.object(worker, 'metadata', return_value='maybe'):
            with self.assertRaises(RuntimeError):
                worker.read_warm_standby()

    def test_warm_standby_slot_zero_polls_slot_readiness_without_boot_job_metadata(self):
        worker = load_worker()
        alloc_key = 'a' * 64
        res_token = '11111111-1111-4111-8111-111111111111'
        expires_ms = int(time.time() * 1000) + 60000
        for runner_count in (1, 2):
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                base.chmod(0o700)
                runner_dir = base / 'runner'
                runner_dir.mkdir(mode=0o755)
                runner = runner_dir / 'run.sh'
                runner.write_text('#!/bin/sh\n')
                operations = []
                payloads = {}
                expected_runner = 'warm-fast-0123456789abcdef' if runner_count == 1 else 'warm-fast-0123456789abcdef-s0'

                def fake_metadata(path):
                    # Deliberately omit allocation-key, reservation-token, run-id, job-id, run-attempt, bootstrap-expires-at-ms
                    values = {
                        'instance/name': 'warm-fast-0123456789abcdef',
                        'instance/id': '54321',
                        'instance/attributes/allocation-broker-url': 'https://controller.example.invalid/bootstrap',
                        'instance/attributes/repo-owner': 'example',
                        'instance/attributes/repo-name': 'repo',
                        'instance/attributes/worker-pool': 'fast',
                        'instance/attributes/runner-count': str(runner_count),
                        'instance/attributes/warm-standby': 'true',
                        'instance/service-accounts/default/identity?audience=https%3A%2F%2Fcontroller.example.invalid%2Fbootstrap&format=full': 'tok',
                    }
                    return values[path]

                def fake_bounded(_opener, request, limit=131072):
                    op = request.headers.get('X-bootstrap-operation')
                    operations.append(op)
                    payloads[op] = json.loads(request.data.decode())
                    if op == 'slot-readiness':
                        return json.dumps({
                            'ok': True,
                            'ready': True,
                            'slotIndex': 0,
                            'repositoryOwner': 'example',
                            'repositoryName': 'repo',
                            'profileName': 'fast',
                            'bootstrapExpiresAtMs': expires_ms,
                            'allocationKey': alloc_key,
                            'reservationToken': res_token,
                            'runId': '10',
                            'jobId': '20',
                            'attempt': '1',
                        }).encode()
                    return json.dumps({
                        'ok': True,
                        'allocationKey': alloc_key,
                        'instanceId': '54321',
                        'encodedJitConfig': 'AAAA',
                        'runnerId': 123,
                        'runnerName': expected_runner,
                        'incarnation': '2026-10-05T00:00:00.000Z',
                        'releaseBeforeMs': expires_ms,
                    }).encode()

                fake_child = types.SimpleNamespace(pid=4242, wait=lambda: 0, poll=lambda: 0)
                fake_control = types.SimpleNamespace(supervise=lambda *a, **kw: None)
                orig_spec_from_file = importlib.util.spec_from_file_location
                orig_module_from_spec = importlib.util.module_from_spec

                def fake_spec(name, location, *args, **kwargs):
                    if name == 'worker_control':
                        return types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda m: None))
                    return orig_spec_from_file(name, location, *args, **kwargs)

                def fake_mod(spec):
                    if hasattr(spec, 'loader') and spec.loader is not None and not hasattr(spec, 'name'):
                        return fake_control
                    return orig_module_from_spec(spec)

                with patch.object(worker, 'STATE', base), \
                        patch.object(worker, 'RUNNER', runner), \
                        patch.object(worker, 'metadata', side_effect=fake_metadata), \
                        patch.object(worker, 'bounded', side_effect=fake_bounded), \
                        patch.object(worker.subprocess, 'Popen', return_value=fake_child), \
                        patch.object(worker.signal, 'signal'), \
                        patch.object(worker.importlib.util, 'spec_from_file_location', side_effect=fake_spec), \
                        patch.object(worker.importlib.util, 'module_from_spec', side_effect=fake_mod):
                    rc = worker.run_slot(0, runner_count, threading.Event(), [], threading.Lock(),
                                         register_signals=False, warm_standby=True)

                self.assertEqual(rc, 0)
                self.assertEqual(operations, ['slot-readiness', 'exchange'])
                self.assertEqual(payloads['slot-readiness']['slotIndex'], 0)
                if runner_count == 1:
                    self.assertNotIn('slotIndex', payloads['exchange'])
                    self.assertTrue((base / 'consumed-startup.json').is_file())
                else:
                    self.assertEqual(payloads['exchange']['slotIndex'], 0)
                    self.assertTrue((base / 'slots' / 'slot-0' / 'consumed-startup.json').is_file())

    def test_supervise_on_drained_runs_once_after_slot_mode_drain_ack_succeeds(self):
        control_path = Path(__file__).resolve().parents[2] / 'startup' / 'worker-control.py'
        spec = importlib.util.spec_from_file_location('worker_control_on_drained_test', control_path)
        control = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(control)

        alloc_key = 'a' * 64
        res_token = '11111111-1111-4111-8111-111111111111'
        dispatch_id = '22222222-2222-4222-8222-222222222222'
        claim_id = '33333333-3333-4333-8333-333333333333'
        op = {
            'version': 1,
            'dispatchId': dispatch_id,
            'phase': 'drain',
            'binding': {
                'key': alloc_key,
                'token': res_token,
                'name': 'runner-vm-1-s1',
                'zone': 'us-central1-a',
                'project': 'sample-project-1',
                'instanceId': '12345',
                'instanceCreationTimestamp': '2026-10-05T00:00:00.000Z',
                'claimId': claim_id,
                'runnerId': 99,
                'runnerName': 'runner-vm-1-s1',
                'labels': ['self-hosted', 'linux'],
                'receiptSha256': 'b' * 64,
            },
            'evidenceSha256': 'c' * 64,
        }
        worker_body = {
            'allocationKey': alloc_key,
            'reservationToken': res_token,
            'instanceId': '12345',
            'incarnation': '2026-10-05T00:00:00.000Z',
            'runnerId': 99,
            'runnerName': 'runner-vm-1-s1',
        }

        def run_case(slot_mode, fail_first_ack):
            drained_calls = []
            ack_attempts = 0
            sleeps = 0

            def fake_bounded(_opener, request):
                nonlocal ack_attempts
                if request.full_url.endswith('/poll'):
                    return json.dumps({'ok': True, 'operation': op}).encode()
                ack_attempts += 1
                if fail_first_ack and ack_attempts == 1:
                    raise OSError('transient ack failure')
                return b'{"ok":true}'

            def fake_sleep(_delay):
                nonlocal sleeps
                sleeps += 1
                if sleeps == 3:
                    raise KeyboardInterrupt()

            with patch.object(control, 'process_group_quiet', return_value=True):
                with self.assertRaises(KeyboardInterrupt):
                    control.supervise(
                        worker_body,
                        types.SimpleNamespace(pid=4242, poll=lambda: 0),
                        'https://broker.example.invalid/bootstrap',
                        lambda _path: 'synthetic_assertion',
                        fake_bounded,
                        object(),
                        lambda _name, _value: None,
                        clock_sleep=fake_sleep,
                        quiet=lambda: True,
                        slot_mode=slot_mode,
                        on_drained=lambda: drained_calls.append(ack_attempts),
                    )
            return drained_calls, ack_attempts

        # slot_mode=True retries failed ack without firing callback, then fires exactly once on success.
        drained_calls, ack_attempts = run_case(slot_mode=True, fail_first_ack=True)
        self.assertEqual(ack_attempts, 3)
        self.assertEqual(drained_calls, [2])

        # slot_mode=False never invokes on_drained.
        drained_calls_single, ack_attempts_single = run_case(slot_mode=False, fail_first_ack=False)
        self.assertEqual(ack_attempts_single, 3)
        self.assertEqual(drained_calls_single, [])

        # If on_drained raises OSError on first call, it is retried after the next successful ack.
        retry_calls = []
        retry_acks = 0
        retry_sleeps = 0

        def retry_bounded(_opener, request):
            nonlocal retry_acks
            if request.full_url.endswith('/poll'):
                return json.dumps({'ok': True, 'operation': op}).encode()
            retry_acks += 1
            return b'{"ok":true}'

        def retry_sleep(_delay):
            nonlocal retry_sleeps
            retry_sleeps += 1
            if retry_sleeps == 3:
                raise KeyboardInterrupt()

        def flaky_on_drained():
            retry_calls.append(retry_acks)
            if len(retry_calls) == 1:
                raise OSError('transient cleanup failure')

        with patch.object(control, 'process_group_quiet', return_value=True):
            with self.assertRaises(KeyboardInterrupt):
                control.supervise(
                    worker_body,
                    types.SimpleNamespace(pid=4242, poll=lambda: 0),
                    'https://broker.example.invalid/bootstrap',
                    lambda _path: 'synthetic_assertion',
                    retry_bounded,
                    object(),
                    lambda _name, _value: None,
                    clock_sleep=retry_sleep,
                    quiet=lambda: True,
                    slot_mode=True,
                    on_drained=flaky_on_drained,
                )
        self.assertEqual(retry_acks, 3)
        self.assertEqual(retry_calls, [1, 2])

    def test_multi_runner_on_drained_cleans_slot_immediately_and_only_once(self):
        worker = load_worker()
        alloc_key = 'a' * 64
        res_token = '11111111-1111-4111-8111-111111111111'
        expires_ms = int(time.time() * 1000) + 60000
        raw_slot = json.dumps({
            'ok': True,
            'ready': True,
            'slotIndex': 1,
            'repositoryOwner': 'example',
            'repositoryName': 'repo',
            'profileName': 'fast',
            'bootstrapExpiresAtMs': expires_ms,
            'allocationKey': alloc_key,
            'reservationToken': res_token,
            'runId': '10',
            'jobId': '20',
            'attempt': '1',
        }).encode()
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            base.chmod(0o700)
            runner_dir = base / 'runner'
            runner_dir.mkdir(mode=0o755)
            runner = runner_dir / 'run.sh'
            runner.write_text('#!/bin/sh\n')
            events = []

            def fake_metadata(path):
                return {
                    'instance/name': 'runner-vm-1',
                    'instance/id': '12345',
                    'instance/attributes/allocation-broker-url': 'https://controller.example.invalid/bootstrap',
                    'instance/attributes/repo-owner': 'example',
                    'instance/attributes/repo-name': 'repo',
                    'instance/attributes/worker-pool': 'fast',
                    'instance/service-accounts/default/identity?audience=https%3A%2F%2Fcontroller.example.invalid%2Fbootstrap&format=full': 'tok',
                }[path]

            def fake_bounded(_opener, request, limit=131072):
                if request.headers.get('X-bootstrap-operation') == 'slot-readiness':
                    return raw_slot
                return json.dumps({
                    'ok': True,
                    'allocationKey': alloc_key,
                    'instanceId': '12345',
                    'encodedJitConfig': 'AAAA',
                    'runnerId': 99,
                    'runnerName': 'runner-vm-1-s1',
                    'incarnation': '2026-10-05T00:00:00.000Z',
                    'releaseBeforeMs': expires_ms,
                }).encode()

            def fake_supervise(*args, **kwargs):
                events.append('before_on_drained')
                self.assertTrue(callable(kwargs.get('on_drained')))
                kwargs['on_drained']()
                events.append('after_on_drained')
                # Calling twice must also be idempotent.
                kwargs['on_drained']()

            fake_child = types.SimpleNamespace(pid=4242, wait=lambda: 0, poll=lambda: 0)
            fake_control = types.SimpleNamespace(supervise=fake_supervise)
            fake_spec_obj = types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda m: None))
            orig_spec_from_file = importlib.util.spec_from_file_location
            orig_module_from_spec = importlib.util.module_from_spec

            def fake_spec(name, location, *args, **kwargs):
                if name == 'worker_control':
                    return fake_spec_obj
                return orig_spec_from_file(name, location, *args, **kwargs)

            def fake_mod(spec):
                if spec is fake_spec_obj:
                    return fake_control
                return orig_module_from_spec(spec)

            def fake_cleanup(slot_state, slot_index=None):
                events.append(('cleanup', slot_state, slot_index))

            with patch.object(worker, 'STATE', base), \
                    patch.object(worker, 'RUNNER', runner), \
                    patch.object(worker, 'DOCKER_CLI', base / 'no-docker'), \
                    patch.object(worker, 'metadata', side_effect=fake_metadata), \
                    patch.object(worker, 'bounded', side_effect=fake_bounded), \
                    patch.object(worker.subprocess, 'Popen', return_value=fake_child), \
                    patch.object(worker.importlib.util, 'spec_from_file_location', side_effect=fake_spec), \
                    patch.object(worker.importlib.util, 'module_from_spec', side_effect=fake_mod), \
                    patch.object(worker, 'cleanup_slot_mutable_dirs', side_effect=fake_cleanup) as mock_cleanup:
                rc = worker.run_slot(1, 2, threading.Event(), [], threading.Lock(), register_signals=False)

            self.assertEqual(rc, 0)
            mock_cleanup.assert_called_once_with(base / 'slots' / 'slot-1', slot_index=1)
            self.assertEqual(events, [
                'before_on_drained',
                ('cleanup', base / 'slots' / 'slot-1', 1),
                'after_on_drained',
            ])

    def test_multi_runner_cleans_immediately_when_process_group_quiet_and_defers_otherwise(self):
        worker = load_worker()
        alloc_key = 'a' * 64
        res_token = '11111111-1111-4111-8111-111111111111'
        expires_ms = int(time.time() * 1000) + 60000
        raw_slot = json.dumps({
            'ok': True,
            'ready': True,
            'slotIndex': 1,
            'repositoryOwner': 'example',
            'repositoryName': 'repo',
            'profileName': 'fast',
            'bootstrapExpiresAtMs': expires_ms,
            'allocationKey': alloc_key,
            'reservationToken': res_token,
            'runId': '10',
            'jobId': '20',
            'attempt': '1',
        }).encode()

        def run_case(is_quiet):
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                base.chmod(0o700)
                runner_dir = base / 'runner'
                runner_dir.mkdir(mode=0o755)
                runner = runner_dir / 'run.sh'
                runner.write_text('#!/bin/sh\n')
                events = []

                def fake_metadata(path):
                    return {
                        'instance/name': 'runner-vm-1',
                        'instance/id': '12345',
                        'instance/attributes/allocation-broker-url': 'https://controller.example.invalid/bootstrap',
                        'instance/attributes/repo-owner': 'example',
                        'instance/attributes/repo-name': 'repo',
                        'instance/attributes/worker-pool': 'fast',
                        'instance/service-accounts/default/identity?audience=https%3A%2F%2Fcontroller.example.invalid%2Fbootstrap&format=full': 'tok',
                    }[path]

                def fake_bounded(_opener, request, limit=131072):
                    if request.headers.get('X-bootstrap-operation') == 'slot-readiness':
                        return raw_slot
                    return json.dumps({
                        'ok': True,
                        'allocationKey': alloc_key,
                        'instanceId': '12345',
                        'encodedJitConfig': 'AAAA',
                        'runnerId': 99,
                        'runnerName': 'runner-vm-1-s1',
                        'incarnation': '2026-10-05T00:00:00.000Z',
                        'releaseBeforeMs': expires_ms,
                    }).encode()

                def fake_supervise(*args, **kwargs):
                    events.append('supervise_start')
                    kwargs['on_drained']()
                    events.append('supervise_end')

                fake_child = types.SimpleNamespace(pid=4242, wait=lambda: 0, poll=lambda: 0)
                fake_control = types.SimpleNamespace(
                    supervise=fake_supervise,
                    process_group_quiet=lambda pid: is_quiet and pid == 4242,
                )
                fake_spec_obj = types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda m: None))
                orig_spec_from_file = importlib.util.spec_from_file_location
                orig_module_from_spec = importlib.util.module_from_spec

                def fake_spec(name, location, *args, **kwargs):
                    if name == 'worker_control':
                        return fake_spec_obj
                    return orig_spec_from_file(name, location, *args, **kwargs)

                def fake_mod(spec):
                    if spec is fake_spec_obj:
                        return fake_control
                    return orig_module_from_spec(spec)

                def fake_cleanup(slot_state, slot_index=None):
                    events.append(('cleanup', slot_index))

                with patch.object(worker, 'STATE', base), \
                        patch.object(worker, 'RUNNER', runner), \
                        patch.object(worker, 'DOCKER_CLI', base / 'no-docker'), \
                        patch.object(worker, 'metadata', side_effect=fake_metadata), \
                        patch.object(worker, 'bounded', side_effect=fake_bounded), \
                        patch.object(worker.subprocess, 'Popen', return_value=fake_child), \
                        patch.object(worker.importlib.util, 'spec_from_file_location', side_effect=fake_spec), \
                        patch.object(worker.importlib.util, 'module_from_spec', side_effect=fake_mod), \
                        patch.object(worker, 'cleanup_slot_mutable_dirs', side_effect=fake_cleanup) as mock_cleanup:
                    rc = worker.run_slot(1, 2, threading.Event(), [], threading.Lock(), register_signals=False)

                self.assertEqual(rc, 0)
                mock_cleanup.assert_called_once_with(base / 'slots' / 'slot-1', slot_index=1)
                return events

        self.assertEqual(run_case(True), [('cleanup', 1), 'supervise_start', 'supervise_end'])
        self.assertEqual(run_case(False), ['supervise_start', ('cleanup', 1), 'supervise_end'])


if __name__ == '__main__':
    unittest.main()
