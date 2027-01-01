"""Offline unit and config tests for per-slot rootless Docker isolation (PR-E1)."""
import hashlib
import importlib.util
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
UNIT_PATH = ROOT / 'startup' / 'docker-slot@.service'
BAKE_PATH = ROOT / 'cloudbuild' / 'bake-worker.sh'
WORKER_PATH = ROOT / 'startup' / 'one-job-worker.py'
CONTRACT_PATH = ROOT / 'packaging' / 'worker-image-source.json'
PLAN_PATH = ROOT / 'deployment' / 'qualification-plan.json'
DOCS_PATH = ROOT / 'docs' / 'WORKER_IMAGE.md'

ROOTLESS_SHA256_AMD64 = '0db2681d8825cfc0295033f282849b9aa4cfcc9178293061447ab5d1d8956fab'
ROOTLESS_SHA256_ARM64 = '9cd2f32f303fc8b1de8efe5956bff3f649a66c79068a19e0b4cc4978373e1104'


def load_worker():
    spec = importlib.util.spec_from_file_location('one_job_worker_rootless', WORKER_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_slot_capturing_env(worker, base, runner, docker_root, slot_index=0, runner_count=1):
    captured = []
    alloc_key = 'a' * 64
    res_token = '11111111-1111-4111-8111-111111111111'
    expires_ms = int(time.time() * 1000) + 60000
    runner_name = 'runner-vm-1' if runner_count == 1 else f'runner-vm-1-s{slot_index}'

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
            'instance/attributes/worker-pool': 'default',
            'instance/service-accounts/default/identity?audience=https%3A%2F%2Fcontroller.example.invalid%2Fbootstrap&format=full': 'tok',
        }
        return values[path]

    def fake_bounded(_opener, request, limit=131072):
        op = request.headers.get('X-bootstrap-operation')
        if op == 'readiness':
            return b'{"ok":true,"ready":true}'
        if op == 'slot-readiness':
            return json.dumps({
                'ok': True,
                'ready': True,
                'slotIndex': slot_index,
                'repositoryOwner': 'example',
                'repositoryName': 'repo',
                'profileName': 'default',
                'bootstrapExpiresAtMs': expires_ms,
                'allocationKey': alloc_key,
                'reservationToken': res_token,
                'runId': '1',
                'jobId': '2',
                'attempt': '1',
            }).encode()
        return json.dumps({
            'ok': True,
            'allocationKey': alloc_key,
            'instanceId': '12345',
            'encodedJitConfig': 'AAAA',
            'runnerId': 42 + slot_index,
            'runnerName': runner_name,
            'incarnation': '2026-10-05T00:00:00.000Z',
            'releaseBeforeMs': expires_ms,
        }).encode()

    def fake_popen(_cmd, *args, **kwargs):
        captured.append(kwargs['env'])
        return types.SimpleNamespace(pid=4242, wait=lambda: 0, poll=lambda: 0)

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
            patch.object(worker, 'TOOL_CACHE', base / 'nonexistent-toolcache'), \
            patch.object(worker, 'CARGO_HOME', base / 'nonexistent-cargo'), \
            patch.object(worker, 'RUSTUP_HOME', base / 'nonexistent-rustup'), \
            patch.object(worker, 'DOCKER_SLOTS_ROOT', docker_root), \
            patch.object(worker, 'DOCKER_CLI', base / 'no-docker'), \
            patch.object(worker, 'metadata', side_effect=fake_metadata), \
            patch.object(worker, 'bounded', side_effect=fake_bounded), \
            patch.object(worker.subprocess, 'Popen', side_effect=fake_popen), \
            patch.object(worker.signal, 'signal'), \
            patch.object(worker.importlib.util, 'spec_from_file_location', side_effect=fake_spec), \
            patch.object(worker.importlib.util, 'module_from_spec', side_effect=fake_mod):
        rc = worker.run_slot(slot_index, runner_count, threading.Event(), [], threading.Lock(), register_signals=False)
    return rc, captured[0]


class RootlessDockerUnitTests(unittest.TestCase):
    def test_docker_slot_template_unit_isolation_and_bounds(self):
        text = UNIT_PATH.read_text(encoding='utf-8')
        required_lines = (
            'StartLimitIntervalSec=60',
            'StartLimitBurst=3',
            'User=runner-docker-%i',
            'Group=runner-docker-%i',
            r'Slice=system-docker\x2dslot.slice',
            'RuntimeDirectory=ephemeral-docker/slot-%i',
            'RuntimeDirectoryMode=0750',
            'RuntimeDirectoryPreserve=no',
            'StateDirectory=ephemeral-docker/slot-%i',
            'StateDirectoryMode=0700',
            'Environment=HOME=/var/lib/ephemeral-docker/slot-%i',
            'Environment=XDG_RUNTIME_DIR=/run/ephemeral-docker/slot-%i/xdg',
            'Environment=DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK=true',
            'ExecStartPre=/usr/bin/install -d -m 0700 /run/ephemeral-docker/slot-%i/xdg',
            'ExecStart=/usr/local/bin/dockerd-rootless.sh',
            '--group=0',
            '--exec-opt native.cgroupdriver=cgroupfs',
            '--host=unix:///run/ephemeral-docker/slot-%i/docker.sock',
            'chgrp runner-docker-%i /run/ephemeral-docker/slot-%i/docker.sock',
            'chmod 0660 /run/ephemeral-docker/slot-%i/docker.sock',
            'Restart=on-failure',
            'RestartSec=5',
            'UMask=0007',
            'ProtectSystem=strict',
            'ReadWritePaths=-/var/lib/ephemeral-runner',
            'ProtectHome=yes',
            'PrivateTmp=yes',
            'TasksMax=512',
            'MemoryMax=4G',
            'KillMode=control-group',
            'TimeoutStopSec=60',
        )
        for token in required_lines:
            self.assertIn(token, text)
        self.assertNotIn('User=root', text)
        self.assertNotIn('SupplementaryGroups=docker', text)
        self.assertNotIn('/run/docker.sock', text)
        self.assertNotIn('/var/run/docker.sock', text)
        self.assertNotIn('NoNewPrivileges=yes', text)
        self.assertNotIn('RestrictSUIDSGID=yes', text)
        self.assertIn('does not provide cross-slot Unix DAC isolation', text)
        self.assertNotIn('blocks other slots', text)

    def test_bake_script_configures_rootless_docker_only_in_ci_docker_profile(self):
        syntax = subprocess.run(['bash', '-n', str(BAKE_PATH)], text=True, capture_output=True)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)

        bake = BAKE_PATH.read_text(encoding='utf-8')
        self.assertNotIn('usermod -aG docker runner', bake)
        self.assertNotIn('SupplementaryGroups=docker', bake)
        self.assertNotIn('systemctl enable docker.socket docker.service', bake)

        ci_prefix, rest = bake.split('if [ "$WORKER_TOOLCHAIN_PROFILE" = "base-docker" ] || [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ]; then', 1)
        ci_block, ci_suffix = rest.split('\nfi\n', 1)
        # Strip the later docker-cli.txt provenance block before checking outside_ci.
        prov_marker = 'if { [ "$WORKER_TOOLCHAIN_PROFILE" = "base-docker" ] || [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ]; } && [ -x /usr/local/bin/docker ]; then'
        prov_prefix, prov_rest = ci_suffix.split(prov_marker, 1)
        _, prov_suffix = prov_rest.split('\nfi\n', 1)
        outside_ci = ci_prefix + prov_prefix + prov_suffix
        for forbidden_outside in (
            'uidmap',
            'slirp4netns',
            'dbus-user-session',
            'docker-rootless-extras',
            'runner-docker-',
            'docker-slot@.service',
            'ci-docker.conf',
            'ephemeral-docker',
        ):
            self.assertNotIn(forbidden_outside, outside_ci)

        for required in (
            'uidmap',
            'slirp4netns',
            'dbus-user-session',
            f'DOCKER_ROOTLESS_EXTRAS_SHA256="{ROOTLESS_SHA256_AMD64}"',
            f'DOCKER_ROOTLESS_EXTRAS_SHA256="{ROOTLESS_SHA256_ARM64}"',
            'docker-rootless-extras-${DOCKER_CLI_VERSION}.tgz',
            'printf \'%s  %s\\n\' "$DOCKER_ROOTLESS_EXTRAS_SHA256" /tmp/docker-rootless-extras.tgz | sha256sum -c -',
            'for bin in rootlesskit dockerd-rootless.sh dockerd-rootless-setuptool.sh vpnkit; do',
            'for i in $(seq 0 15); do',
            'sub_start=$((100000 + i * 65536))',
            'useradd --system --user-group --home-dir "/var/lib/ephemeral-docker/slot-${i}" --shell /usr/sbin/nologin "$slot_user"',
            'usermod -aG "$slot_user" runner',
            'InaccessiblePaths=-/run/docker.sock -/var/run/docker.sock',
            'ReadWritePaths=/var/lib/ephemeral-runner -/run/ephemeral-docker',
            'install -m 0644 /tmp/worker-build/startup/docker-slot@.service /etc/systemd/system/docker-slot@.service',
        ):
            self.assertIn(required, ci_block)

        # Verify the 16 subuid/subgid ranges are strictly disjoint.
        ranges = [(100000 + i * 65536, 100000 + (i + 1) * 65536 - 1) for i in range(16)]
        for i in range(len(ranges) - 1):
            self.assertLess(ranges[i][1], ranges[i + 1][0])

    def test_worker_injects_docker_host_only_for_valid_per_slot_unix_socket(self):
        worker = load_worker()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Use a short path under /tmp to stay within AF_UNIX sun_path length limits.
            base = root / 's'
            base.mkdir(mode=0o700)
            runner_dir = base / 'runner'
            runner_dir.mkdir(mode=0o755)
            runner = runner_dir / 'run.sh'
            runner.write_text('#!/bin/sh\n')
            docker_root = root / 'd'
            docker_root.mkdir(mode=0o755)

            # Missing socket: DOCKER_HOST is omitted.
            rc, env = run_slot_capturing_env(worker, base, runner, docker_root, slot_index=0, runner_count=1)
            self.assertEqual(rc, 0)
            self.assertNotIn('DOCKER_HOST', env)

            # Real AF_UNIX socket for slot 0: single-runner mode injects DOCKER_HOST.
            slot0_dir = docker_root / 'slot-0'
            slot0_dir.mkdir(mode=0o750)
            sock0_path = slot0_dir / 'docker.sock'
            srv0 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                srv0.bind(str(sock0_path))
                base_single = root / 's1'
                base_single.mkdir(mode=0o700)
                (base_single / 'runner').mkdir(mode=0o755)
                runner1 = base_single / 'runner' / 'run.sh'
                runner1.write_text('#!/bin/sh\n')
                rc, env = run_slot_capturing_env(worker, base_single, runner1, docker_root, slot_index=0, runner_count=1)
                self.assertEqual(rc, 0)
                self.assertEqual(env.get('DOCKER_HOST'), f'unix://{sock0_path}')

                # Multi-runner slot 1 with missing slot-1 socket must NOT fall back to slot-0.
                base_multi_miss = root / 'sm'
                base_multi_miss.mkdir(mode=0o700)
                (base_multi_miss / 'runner').mkdir(mode=0o755)
                runner_m = base_multi_miss / 'runner' / 'run.sh'
                runner_m.write_text('#!/bin/sh\n')
                rc, env = run_slot_capturing_env(worker, base_multi_miss, runner_m, docker_root, slot_index=1, runner_count=2)
                self.assertEqual(rc, 0)
                self.assertNotIn('DOCKER_HOST', env)

                # Regular file at slot-1/docker.sock must NOT be accepted.
                slot1_dir = docker_root / 'slot-1'
                slot1_dir.mkdir(mode=0o750)
                sock1_path = slot1_dir / 'docker.sock'
                sock1_path.write_text('not-a-socket')
                base_reg = root / 'sr'
                base_reg.mkdir(mode=0o700)
                (base_reg / 'runner').mkdir(mode=0o755)
                runner_r = base_reg / 'runner' / 'run.sh'
                runner_r.write_text('#!/bin/sh\n')
                rc, env = run_slot_capturing_env(worker, base_reg, runner_r, docker_root, slot_index=1, runner_count=2)
                self.assertEqual(rc, 0)
                self.assertNotIn('DOCKER_HOST', env)

                # Symlink at slot-1/docker.sock pointing to slot-0 socket must be rejected.
                sock1_path.unlink()
                sock1_path.symlink_to(sock0_path)
                base_sym = root / 'sy'
                base_sym.mkdir(mode=0o700)
                (base_sym / 'runner').mkdir(mode=0o755)
                runner_y = base_sym / 'runner' / 'run.sh'
                runner_y.write_text('#!/bin/sh\n')
                rc, env = run_slot_capturing_env(worker, base_sym, runner_y, docker_root, slot_index=1, runner_count=2)
                self.assertEqual(rc, 0)
                self.assertNotIn('DOCKER_HOST', env)

                # Real AF_UNIX socket at slot-1 injects slot-1 DOCKER_HOST.
                sock1_path.unlink()
                srv1 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                try:
                    srv1.bind(str(sock1_path))
                    base_ok = root / 'so'
                    base_ok.mkdir(mode=0o700)
                    (base_ok / 'runner').mkdir(mode=0o755)
                    runner_o = base_ok / 'runner' / 'run.sh'
                    runner_o.write_text('#!/bin/sh\n')
                    rc, env = run_slot_capturing_env(worker, base_ok, runner_o, docker_root, slot_index=1, runner_count=2)
                    self.assertEqual(rc, 0)
                    self.assertEqual(env.get('DOCKER_HOST'), f'unix://{sock1_path}')
                finally:
                    srv1.close()
            finally:
                srv0.close()

    def test_source_contract_and_qualification_plan_updated_without_touching_history(self):
        contract = json.loads(CONTRACT_PATH.read_text(encoding='utf-8'))
        rows = {row['path']: row['mode'] for row in contract['files']}
        self.assertEqual(rows.get('startup/docker-slot@.service'), '0644')
        self.assertEqual(rows.get('startup/docker-slots-prep.service'), '0644')
        self.assertEqual(rows.get('startup/start-docker-slots.py'), '0644')

        actual_sha = hashlib.sha256(CONTRACT_PATH.read_bytes()).hexdigest()
        plan = json.loads(PLAN_PATH.read_text(encoding='utf-8'))
        self.assertEqual(plan['selected_source']['sha256']['packaging/worker-image-source.json'], actual_sha)
        self.assertEqual(len(plan['historical_source_evidence']), 5)
        for entry in plan['historical_source_evidence']:
            self.assertEqual(
                entry['sha256']['packaging/worker-image-source.json'],
                '28bc304974ca5a8f665ef6748db83e2f9981afe6b3b656486bff2ab27ca055f6',
            )

        docs = DOCS_PATH.read_text(encoding='utf-8')
        for token in (
            'docker-slot@.service',
            'runner-docker-0',
            'runner-docker-15',
            ROOTLESS_SHA256_AMD64,
            ROOTLESS_SHA256_ARM64,
            'DOCKER_HOST=unix:///run/ephemeral-docker/slot-<i>/docker.sock',
            r'Slice=system-docker\x2dslot.slice',
            'does **not** prevent a job in slot `i` from connecting to `/run/ephemeral-docker/slot-j/docker.sock`',
        ):
            self.assertIn(token, docs)
        self.assertNotIn('preventing cross-slot daemon access', docs)

    def test_docker_slots_prep_unit_and_launcher(self):
        prep_unit = (ROOT / 'startup' / 'docker-slots-prep.service').read_text(encoding='utf-8')
        for token in (
            'Type=oneshot',
            'RemainAfterExit=yes',
            'After=network-online.target ephemeral-nvme-prep.service apparmor.service',
            'Before=one-job-worker.service',
            'ExecStart=/usr/bin/python3 -I -B /opt/runner-bootstrap/start-docker-slots.py',
        ):
            self.assertIn(token, prep_unit)

        spec = importlib.util.spec_from_file_location('start_docker_slots', ROOT / 'startup' / 'start-docker-slots.py')
        launcher = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(launcher)

        self.assertEqual(launcher.parse_runner_count(None), 1)
        self.assertEqual(launcher.parse_runner_count(''), 1)
        self.assertEqual(launcher.parse_runner_count('4'), 4)
        for bad in ('0', '17', 'abc', '-1'):
            with self.assertRaises(RuntimeError):
                launcher.parse_runner_count(bad)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_dir = root / 'state'
            state_dir.mkdir(mode=0o700)
            docker_root = root / 'docker'
            docker_root.mkdir(mode=0o755)
            slot0 = docker_root / 'slot-0'
            slot0.mkdir(mode=0o750)
            sock0 = slot0 / 'docker.sock'
            srv0 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                srv0.bind(str(sock0))
                sock0.chmod(0o660)
                slot1 = docker_root / 'slot-1'
                slot1.mkdir(mode=0o750)
                sock1 = slot1 / 'docker.sock'
                srv1 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                try:
                    srv1.bind(str(sock1))
                    sock1.chmod(0o660)
                    started = []
                    chmods = []
                    chowns = []
                    sock_gid = sock0.lstat().st_gid
                    state_uid = state_dir.lstat().st_uid
                    rc = launcher.start_docker_slots(
                        runner_count=2,
                        state_dir=state_dir,
                        docker_root=docker_root,
                        run_fn=lambda cmd, **kw: started.append(cmd),
                        grnam_fn=lambda name: types.SimpleNamespace(gr_gid=sock_gid),
                        chown_fn=lambda p, u, g: chowns.append((p, u, g)),
                        chmod_fn=lambda p, m: chmods.append((p, m)),
                    )
                    self.assertEqual(rc, 0)
                    self.assertEqual(started, [['systemctl', 'start', '--no-block', 'docker-slot@0.service', 'docker-slot@1.service']])
                    self.assertIn((state_dir, 0o710), chmods)
                    self.assertTrue((state_dir / 'slots').is_dir())
                    self.assertIn((state_dir / 'slots', state_uid, sock_gid), chowns)
                    self.assertIn((state_dir / 'slots', 0o710), chmods)
                    # Reject socket with mismatched group ownership (e.g. subordinate docker GID).
                    self.assertFalse(launcher.is_valid_unix_socket(
                        docker_root,
                        0,
                        grnam_fn=lambda name: types.SimpleNamespace(gr_gid=sock_gid + 100000),
                    ))
                finally:
                    srv1.close()
            finally:
                srv0.close()

            # Reject symlink state directory.
            link_state = root / 'link-state'
            link_state.symlink_to(state_dir)
            with self.assertRaises(RuntimeError):
                launcher.ensure_traverse_dir(link_state)

            # Reject symlink socket.
            sym_root = root / 'sym-docker'
            sym_root.mkdir()
            sym_slot = sym_root / 'slot-0'
            sym_slot.mkdir()
            (sym_slot / 'docker.sock').symlink_to(root / 'nope')
            self.assertFalse(launcher.is_valid_unix_socket(sym_root, 0))

    def test_prepare_slot_docker_workspace_sets_traverse_only_parents(self):
        worker = load_worker()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            slots = root / 'slots'
            slots.mkdir(mode=0o700)
            slot_state = slots / 'slot-1'
            slot_state.mkdir(mode=0o700)
            runner_dir = slot_state / 'runner'
            runner_dir.mkdir(mode=0o700)
            chowns = []
            chmods = []
            cmds = []
            gids = {'runner-docker-1': 1101, 'runner-docker': 1100}
            fake_setfacl = root / 'setfacl'
            fake_setfacl.write_text('#!/bin/sh\nexit 0\n')
            fake_setfacl.chmod(0o755)
            ok = worker.prepare_slot_docker_workspace(
                slot_state,
                runner_dir,
                1,
                True,
                grnam_fn=lambda name: types.SimpleNamespace(gr_gid=gids[name]),
                chown_fn=lambda p, u, g: chowns.append((p, g)),
                chmod_fn=lambda p, m: chmods.append((p, m)),
                run_fn=lambda cmd, **kw: cmds.append(cmd),
                setfacl_path=str(fake_setfacl),
            )
            self.assertTrue(ok)
            self.assertNotIn((slots, 1100), chowns)
            self.assertNotIn((slots, 0o710), chmods)
            self.assertIn((slot_state, 1101), chowns)
            self.assertIn((slot_state, 0o710), chmods)
            self.assertIn((runner_dir, 1101), chowns)
            self.assertIn((runner_dir, 0o710), chmods)
            self.assertIn((runner_dir / '_work', 1101), chowns)
            self.assertIn((runner_dir / '_work', 0o775), chmods)
            self.assertTrue((runner_dir / '_work').is_dir())
            expected_acl = 'u::rwx,g::rwx,g:runner-docker-1:rwx,m::rwx,o::r-x'
            self.assertIn([str(fake_setfacl), '-m', expected_acl, str(runner_dir / '_work')], cmds)
            self.assertIn([str(fake_setfacl), '-d', '-m', expected_acl, str(runner_dir / '_work')], cmds)


if __name__ == '__main__':
    unittest.main()
