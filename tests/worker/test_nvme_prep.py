"""Offline unit tests for startup/prepare-ephemeral-nvme.py and its systemd unit."""
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / 'startup' / 'prepare-ephemeral-nvme.py'
UNIT_PATH = ROOT / 'startup' / 'ephemeral-nvme-prep.service'
BAKE_PATH = ROOT / 'cloudbuild' / 'bake-worker.sh'
CONTRACT_PATH = ROOT / 'packaging' / 'worker-image-source.json'


def load_nvme_module():
    spec = importlib.util.spec_from_file_location('prepare_ephemeral_nvme', SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


nvme = load_nvme_module()


def fake_blk_stat(_path):
    return types.SimpleNamespace(st_mode=stat.S_IFBLK | 0o660)


def fake_reg_stat(_path):
    return types.SimpleNamespace(st_mode=stat.S_IFREG | 0o644)


class EphemeralNvmePrepTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.by_id = self.root / 'by-id'
        self.by_id.mkdir()
        self.base_state = self.root / 'ephemeral-runner'
        self.base_state.mkdir(mode=0o700)
        (self.base_state / 'runner').mkdir(mode=0o755)
        (self.base_state / 'runner' / 'run.sh').write_text('#!/bin/sh\n', encoding='utf-8')
        (self.base_state / 'toolcache').mkdir(mode=0o755)
        (self.base_state / 'toolcache' / 'marker.txt').write_text('keep-me', encoding='utf-8')
        self.nvme_mount = self.root / 'ephemeral-runner-nvme'
        self.docker_state = self.root / 'ephemeral-docker'
        self.mapper_device = self.root / 'mapper-ephemeral-runner-nvme'
        self.proc_mounts = self.root / 'proc_mounts'
        self.proc_mounts.write_text('tmpfs /run tmpfs rw 0 0\n', encoding='utf-8')

    def _run_prep(self, devices, *, key=None, euid=0, stat_fn=fake_blk_stat, mounts_text=None,
                  docker_state=None, docker_slot_id_lookup_fn=None):
        for name in devices:
            (self.by_id / name).touch()
        if mounts_text is not None:
            self.proc_mounts.write_text(mounts_text, encoding='utf-8')
        calls = []
        chowns = []
        chmods = []
        test_key = b'\xab' * 32 if key is None else key

        def fake_run(argv, **kwargs):
            calls.append((list(argv), dict(kwargs)))
            return subprocess.CompletedProcess(argv, 0)

        rc = nvme.prepare_ephemeral_nvme(
            by_id_dir=self.by_id,
            md_device='/dev/md/ephemeral-nvme',
            mapper_name='ephemeral-runner-nvme',
            mapper_device=self.mapper_device,
            nvme_mount=self.nvme_mount,
            base_state=self.base_state,
            docker_state=self.docker_state if docker_state is None else docker_state,
            proc_mounts=self.proc_mounts,
            stat_fn=stat_fn,
            run_fn=fake_run,
            key_fn=lambda n: test_key if n == 32 else b'',
            euid_fn=lambda: euid,
            id_lookup_fn=lambda: (999, 998),
            docker_slot_id_lookup_fn=(
                (lambda i: (2000 + i, 2000 + i) if i < 2 else None)
                if docker_slot_id_lookup_fn is None
                else docker_slot_id_lookup_fn
            ),
            chown_fn=lambda p, u, g: chowns.append((Path(p), u, g)),
            chmod_fn=lambda p, m: chmods.append((Path(p), m)),
        )
        return rc, calls, chowns, chmods, test_key

    def test_absent_nvme_is_noop(self):
        rc, calls, chowns, chmods, _ = self._run_prep([])
        self.assertEqual(rc, 0)
        self.assertEqual(calls, [])
        self.assertEqual(chowns, [])
        self.assertEqual(chmods, [])

    def test_missing_by_id_dir_is_noop(self):
        missing = self.root / 'does-not-exist'
        calls = []
        rc = nvme.prepare_ephemeral_nvme(
            by_id_dir=missing,
            nvme_mount=self.nvme_mount,
            base_state=self.base_state,
            proc_mounts=self.proc_mounts,
            run_fn=lambda argv, **kw: calls.append(argv),
        )
        self.assertEqual(rc, 0)
        self.assertEqual(calls, [])

    def test_ignores_partitions_and_non_block_devices(self):
        rc, calls, _, _, _ = self._run_prep(['google-local-nvme-ssd-0-part1'])
        self.assertEqual(rc, 0)
        self.assertEqual(calls, [])

        rc2, calls2, _, _, _ = self._run_prep(['google-local-nvme-ssd-0'], stat_fn=fake_reg_stat)
        self.assertEqual(rc2, 0)
        self.assertEqual(calls2, [])

    def test_single_nvme_skips_mdadm_encrypts_mounts_and_preserves_boot_dirs(self):
        # Absent docker_state (minimal image) skips Docker bind-mount cleanly.
        rc, calls, chowns, chmods, key = self._run_prep(['google-local-nvme-ssd-0'])
        self.assertEqual(rc, 0)
        dev = str(self.by_id / 'google-local-nvme-ssd-0')
        self.assertEqual(len(calls), 7)
        self.assertEqual(calls[0][0], [
            'cryptsetup', 'luksFormat', '--type', 'luks2', '--cipher', 'aes-xts-plain64',
            '--key-size', '512', '--batch-mode', '--key-file=-', dev,
        ])
        self.assertEqual(calls[1][0], ['cryptsetup', 'open', '--key-file=-', dev, 'ephemeral-runner-nvme'])
        self.assertEqual(calls[0][1]['input'], key)
        self.assertEqual(calls[1][1]['input'], key)
        self.assertEqual(calls[0][1]['stdout'], subprocess.DEVNULL)
        self.assertEqual(calls[0][1]['stderr'], subprocess.DEVNULL)
        self.assertEqual(calls[1][1]['stdout'], subprocess.DEVNULL)
        self.assertEqual(calls[1][1]['stderr'], subprocess.DEVNULL)
        self.assertNotIn('stdin', calls[0][1])
        self.assertNotIn('stdin', calls[1][1])
        # Key never appears in any argv or on disk.
        for argv, _ in calls:
            joined = ' '.join(argv)
            self.assertNotIn(key.hex(), joined)
        for path in self.root.rglob('*'):
            if path.is_file() and path != self.proc_mounts:
                self.assertNotIn(key, path.read_bytes())

        self.assertEqual(calls[2][0], [
            'mkfs.ext4', '-m', '0', '-O', '^has_journal', '-E', 'lazy_itable_init=0',
            str(self.mapper_device),
        ])
        self.assertEqual(calls[3][0], [
            'mount', '-t', 'ext4', '-o', 'noatime,nosuid,nodev',
            str(self.mapper_device), str(self.nvme_mount),
        ])
        self.assertEqual(calls[4][0], [
            'mount', '--bind', str(self.nvme_mount / 'slots'), str(self.base_state / 'slots'),
        ])
        self.assertEqual(calls[5][0], [
            'mount', '--bind', str(self.nvme_mount / 'work'), str(self.base_state / 'runner' / '_work'),
        ])
        self.assertEqual(calls[6][0], [
            'mount', '--bind', str(self.nvme_mount / 'tmp'), str(self.base_state / 'tmp'),
        ])
        for src, target in (
            (self.nvme_mount / 'slots', self.base_state / 'slots'),
            (self.nvme_mount / 'work', self.base_state / 'runner' / '_work'),
            (self.nvme_mount / 'tmp', self.base_state / 'tmp'),
        ):
            self.assertIn((src, 999, 998), chowns)
            self.assertIn((target, 999, 998), chowns)
            self.assertIn((src, 0o700), chmods)
            self.assertIn((target, 0o700), chmods)
        self.assertFalse(self.docker_state.exists())
        self.assertTrue((self.base_state / 'runner' / 'run.sh').is_file())
        self.assertEqual((self.base_state / 'toolcache' / 'marker.txt').read_text(encoding='utf-8'), 'keep-me')

    def test_bind_mounts_ephemeral_docker_and_creates_slot_dirs(self):
        self.docker_state.mkdir(mode=0o755)
        rc, calls, chowns, chmods, _ = self._run_prep(['google-local-nvme-ssd-0'])
        self.assertEqual(rc, 0)
        self.assertEqual(len(calls), 8)
        self.assertEqual(calls[7][0], [
            'mount', '--bind', str(self.nvme_mount / 'ephemeral-docker'), str(self.docker_state),
        ])
        self.assertIn((self.nvme_mount / 'ephemeral-docker', 0, 0), chowns)
        self.assertIn((self.docker_state, 0, 0), chowns)
        self.assertIn((self.nvme_mount / 'ephemeral-docker', 0o755), chmods)
        self.assertIn((self.docker_state, 0o755), chmods)
        for i in (0, 1):
            slot_dir = self.docker_state / f'slot-{i}'
            self.assertTrue(slot_dir.is_dir())
            self.assertIn((slot_dir, 2000 + i, 2000 + i), chowns)
            self.assertIn((slot_dir, 0o700), chmods)
        self.assertFalse((self.docker_state / 'slot-2').exists())

    def test_multiple_nvme_creates_raid0_in_numeric_order(self):
        self.docker_state.mkdir(mode=0o755)
        rc, calls, _, _, _ = self._run_prep([
            'google-local-nvme-ssd-10',
            'google-local-nvme-ssd-2',
            'google-local-nvme-ssd-0',
        ])
        self.assertEqual(rc, 0)
        self.assertEqual(len(calls), 9)
        self.assertEqual(calls[0][0], [
            'mdadm', '--create', '/dev/md/ephemeral-nvme', '--level=0', '--raid-devices=3',
            '--force', '--run',
            str(self.by_id / 'google-local-nvme-ssd-0'),
            str(self.by_id / 'google-local-nvme-ssd-2'),
            str(self.by_id / 'google-local-nvme-ssd-10'),
        ])
        self.assertEqual(calls[1][0][-1], '/dev/md/ephemeral-nvme')
        self.assertEqual(calls[2][0][-2], '/dev/md/ephemeral-nvme')

    def test_already_mounted_is_idempotent_noop(self):
        self.docker_state.mkdir(mode=0o755)
        mounts = (
            f'/dev/mapper/ephemeral-runner-nvme {self.nvme_mount} ext4 rw,noatime 0 0\n'
            f'/dev/mapper/ephemeral-runner-nvme {self.base_state / "slots"} ext4 rw,noatime 0 0\n'
            f'/dev/mapper/ephemeral-runner-nvme {self.base_state / "runner" / "_work"} ext4 rw,noatime 0 0\n'
            f'/dev/mapper/ephemeral-runner-nvme {self.base_state / "tmp"} ext4 rw,noatime 0 0\n'
            f'/dev/mapper/ephemeral-runner-nvme {self.docker_state} ext4 rw,noatime 0 0\n'
        )
        rc, calls, chowns, chmods, _ = self._run_prep(['google-local-nvme-ssd-0'], mounts_text=mounts)
        self.assertEqual(rc, 0)
        self.assertEqual(calls, [])
        # RS-C33A36 / RS-120438: per-slot Docker dir invariants are enforced even on idempotent re-run.
        for i in (0, 1):
            slot_dir = self.docker_state / f'slot-{i}'
            self.assertTrue(slot_dir.is_dir())
            self.assertIn((slot_dir, 2000 + i, 2000 + i), chowns)
            self.assertIn((slot_dir, 0o700), chmods)
        # Non-root fails closed when docker_state is included on an already-mounted re-run.
        with self.assertRaisesRegex(RuntimeError, 'NVME_PREP_REQUIRES_ROOT'):
            self._run_prep(['google-local-nvme-ssd-0'], mounts_text=mounts, euid=1000)

    def test_recovers_stale_mapper_and_partial_nvme_mount(self):
        # Unmounted stale mapper is closed before formatting instead of failing permanently.
        self.mapper_device.write_text('stale', encoding='utf-8')
        rc, calls, _, _, _ = self._run_prep(['google-local-nvme-ssd-0'])
        self.assertEqual(rc, 0)
        self.assertEqual(calls[0][0], ['cryptsetup', 'close', 'ephemeral-runner-nvme'])
        self.assertEqual(calls[1][0][:2], ['cryptsetup', 'luksFormat'])
        self.mapper_device.unlink()

        # If nvme_mount and slots are already mounted, only missing bind-mounts execute.
        self.docker_state.mkdir(mode=0o755)
        partial_mounts = (
            f'/dev/mapper/ephemeral-runner-nvme {self.nvme_mount} ext4 rw,noatime 0 0\n'
            f'/dev/mapper/ephemeral-runner-nvme {self.base_state / "slots"} ext4 rw,noatime 0 0\n'
        )
        rc2, calls2, chowns2, chmods2, _ = self._run_prep(['google-local-nvme-ssd-0'], mounts_text=partial_mounts)
        self.assertEqual(rc2, 0)
        expected_kw = {'check': True, 'stdin': subprocess.DEVNULL, 'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL}
        self.assertEqual(calls2, [
            (['mount', '--bind', str(self.nvme_mount / 'work'), str(self.base_state / 'runner' / '_work')], expected_kw),
            (['mount', '--bind', str(self.nvme_mount / 'tmp'), str(self.base_state / 'tmp')], expected_kw),
            (['mount', '--bind', str(self.nvme_mount / 'ephemeral-docker'), str(self.docker_state)], expected_kw),
        ])
        self.assertIn((self.nvme_mount / 'work', 999, 998), chowns2)
        self.assertIn((self.base_state / 'tmp', 0o700), chmods2)
        self.assertIn((self.docker_state, 0o755), chmods2)

        # Multiple devices with an existing stale md device stop the array before recreating.
        stale_md = self.root / 'md-ephemeral-nvme'
        stale_md.write_text('stale-md', encoding='utf-8')
        (self.by_id / 'google-local-nvme-ssd-0').touch()
        (self.by_id / 'google-local-nvme-ssd-1').touch()
        self.proc_mounts.write_text('tmpfs /run tmpfs rw 0 0\n', encoding='utf-8')
        md_calls = []
        rc3 = nvme.prepare_ephemeral_nvme(
            by_id_dir=self.by_id,
            md_device=str(stale_md),
            mapper_name='ephemeral-runner-nvme',
            mapper_device=self.mapper_device,
            nvme_mount=self.nvme_mount,
            base_state=self.base_state,
            docker_state=self.root / 'absent-docker',
            proc_mounts=self.proc_mounts,
            stat_fn=fake_blk_stat,
            run_fn=lambda argv, **kw: md_calls.append(list(argv)) or subprocess.CompletedProcess(argv, 0),
            key_fn=lambda n: b'\xcd' * n,
            euid_fn=lambda: 0,
            id_lookup_fn=lambda: (999, 998),
            chown_fn=lambda p, u, g: None,
            chmod_fn=lambda p, m: None,
        )
        self.assertEqual(rc3, 0)
        self.assertEqual(md_calls[0], ['mdadm', '--stop', str(stale_md)])
        self.assertEqual(md_calls[1][:3], ['mdadm', '--create', str(stale_md)])

    def test_negative_guards_fail_closed(self):
        with self.assertRaisesRegex(RuntimeError, 'NVME_PREP_REQUIRES_ROOT'):
            self._run_prep(['google-local-nvme-ssd-0'], euid=1000)

        for partial_target in (
            self.base_state / 'slots',
            self.base_state / 'runner' / '_work',
            self.base_state / 'tmp',
        ):
            partial_mount = f'/dev/sdb1 {partial_target} ext4 rw,noatime 0 0\n'
            with self.assertRaisesRegex(RuntimeError, 'NVME_PREP_PARTIAL_SLOTS_MOUNT'):
                self._run_prep(['google-local-nvme-ssd-0'], mounts_text=partial_mount)

        self.docker_state.mkdir(mode=0o755)
        docker_only_mount = f'/dev/sdb1 {self.docker_state} ext4 rw,noatime 0 0\n'
        with self.assertRaisesRegex(RuntimeError, 'NVME_PREP_PARTIAL_SLOTS_MOUNT'):
            self._run_prep(['google-local-nvme-ssd-0'], mounts_text=docker_only_mount)
        self.docker_state.rmdir()

        with self.assertRaisesRegex(RuntimeError, 'NVME_PREP_KEY_INVALID'):
            self._run_prep(['google-local-nvme-ssd-0'], key=b'short', mounts_text='tmpfs /run tmpfs rw 0 0\n')

        for link_target in (
            self.base_state / 'slots',
            self.base_state / 'runner' / '_work',
            self.base_state / 'tmp',
            self.docker_state,
            self.nvme_mount,
        ):
            link_target.symlink_to(self.root)
            with self.assertRaisesRegex(RuntimeError, 'NVME_PREP_UNSAFE_PATH'):
                self._run_prep(['google-local-nvme-ssd-0'])
            link_target.unlink()

        # Non-directory docker_state fails closed.
        docker_file = self.root / 'docker-file'
        docker_file.write_text('not-a-dir', encoding='utf-8')
        with self.assertRaisesRegex(RuntimeError, 'NVME_PREP_UNSAFE_PATH'):
            self._run_prep(['google-local-nvme-ssd-0'], docker_state=docker_file)

    def test_stat_oserror_is_skipped_and_missing_proc_mounts_returns_false(self):
        def failing_stat(_path):
            raise OSError('gone')

        rc, calls, _, _, _ = self._run_prep(['google-local-nvme-ssd-0'], stat_fn=failing_stat)
        self.assertEqual(rc, 0)
        self.assertEqual(calls, [])
        self.assertFalse(nvme.is_mounted(self.nvme_mount, proc_mounts=self.root / 'no-mounts'))

    def test_main_uses_default_umask_and_unit_contract(self):
        with patch.object(nvme, 'prepare_ephemeral_nvme', return_value=0) as mock_prep:
            self.assertEqual(nvme.main(), 0)
            mock_prep.assert_called_once()

        unit = UNIT_PATH.read_text(encoding='utf-8')
        for expected in (
            'Before=docker-slots-prep.service docker-slot@.service one-job-worker.service docker.service',
            'RequiredBy=docker-slots-prep.service one-job-worker.service',
            'Type=oneshot',
            'RemainAfterExit=yes',
            'NoNewPrivileges=yes',
            'PrivateMounts=no',
            'LockPersonality=yes',
            'MemoryDenyWriteExecute=yes',
            'RestrictRealtime=yes',
            'RestrictSUIDSGID=yes',
            'CapabilityBoundingSet=CAP_SYS_ADMIN CAP_MKNOD CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE CAP_SYS_RAWIO',
            'ExecStart=/usr/bin/python3 -I -B /opt/runner-bootstrap/prepare-ephemeral-nvme.py',
        ):
            self.assertIn(expected, unit)
        # Mount-namespace-isolating directives (including PrivateNetwork=yes in
        # systemd v254+) hide host mounts from downstream services.
        for forbidden in ('PrivateNetwork=yes', 'PrivateMounts=yes', 'PrivateTmp=yes', 'ProtectHome=yes', 'ProtectSystem='):
            self.assertNotIn(forbidden, unit)

        bake = BAKE_PATH.read_text(encoding='utf-8')
        for expected in ('cryptsetup', 'mdadm', 'ephemeral-nvme-prep.service', 'systemctl enable ephemeral-nvme-prep.service'):
            self.assertIn(expected, bake)

        contract = json.loads(CONTRACT_PATH.read_text(encoding='utf-8'))
        rows = {row['path']: row['mode'] for row in contract['files']}
        self.assertEqual(rows.get('startup/ephemeral-nvme-prep.service'), '0644')
        self.assertEqual(rows.get('startup/prepare-ephemeral-nvme.py'), '0644')


if __name__ == '__main__':
    unittest.main()
