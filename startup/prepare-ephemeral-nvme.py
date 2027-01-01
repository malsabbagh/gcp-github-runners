"""Prepare LUKS2-encrypted ephemeral local NVMe scratch storage at boot.

Runs as a root oneshot before one-job-worker.service and docker.service.
When no Google local NVMe SSD devices are attached, exits 0 immediately (<50ms)
with zero subprocess invocations. When devices exist, stripes multiple disks
into RAID0 via mdadm, formats LUKS2 using 32 random bytes piped exclusively
via stdin (never written to disk, argv, environment, or logs), formats ext4
without journaling, mounts at /var/lib/ephemeral-runner-nvme with
noatime,nosuid,nodev, and bind-mounts nvme/slots onto
/var/lib/ephemeral-runner/slots (0o700, runner:runner), nvme/work onto
/var/lib/ephemeral-runner/runner/_work (0o700, runner:runner), nvme/tmp onto
/var/lib/ephemeral-runner/tmp (0o700, runner:runner), and (when present)
nvme/ephemeral-docker onto /var/lib/ephemeral-docker (0o755 root traversal
with per-slot 0o700 runner-docker-* directories) while preserving boot-disk
runner/ and toolcache/.
"""
import grp
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys

NVME_BY_ID_DIR = Path('/dev/disk/by-id')
NVME_DEVICE_PATTERN = 'google-local-nvme-ssd-*'
NVME_WHOLE_DISK_RE = re.compile(r'^google-local-nvme-ssd-(\d+)$')
MD_DEVICE = '/dev/md/ephemeral-nvme'
MAPPER_NAME = 'ephemeral-runner-nvme'
MAPPER_DEVICE = Path('/dev/mapper') / MAPPER_NAME
NVME_MOUNT = Path('/var/lib/ephemeral-runner-nvme')
BASE_STATE = Path('/var/lib/ephemeral-runner')
DOCKER_STATE = Path('/var/lib/ephemeral-docker')
MAX_DOCKER_SLOTS = 16
RUNNER_USER = 'runner'
RUNNER_GROUP = 'runner'
PROC_MOUNTS = Path('/proc/mounts')
LUKS_KEY_BYTES = 32


def discover_nvme_devices(by_id_dir=NVME_BY_ID_DIR, pattern=NVME_DEVICE_PATTERN, stat_fn=os.stat):
    """Return numerically sorted whole local NVMe SSD block device paths."""
    if not by_id_dir.is_dir():
        return []
    found = []
    for candidate in by_id_dir.glob(pattern):
        match = NVME_WHOLE_DISK_RE.fullmatch(candidate.name)
        if not match:
            continue
        try:
            info = stat_fn(candidate)
        except OSError:
            continue
        if stat.S_ISBLK(info.st_mode):
            found.append((int(match.group(1)), candidate))
    found.sort(key=lambda item: item[0])
    return [item[1] for item in found]


def is_mounted(mount_point, proc_mounts=PROC_MOUNTS):
    """Return True if mount_point appears as a mount target in /proc/mounts."""
    target = str(mount_point)
    try:
        content = Path(proc_mounts).read_text(encoding='utf-8')
    except OSError:
        return False
    for line in content.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1] == target:
            return True
    return False


def _resolve_runner_ids(runner_user=RUNNER_USER, runner_group=RUNNER_GROUP):
    return pwd.getpwnam(runner_user).pw_uid, grp.getgrnam(runner_group).gr_gid


def _lookup_docker_slot_ids(slot_index):
    slot_name = f'runner-docker-{slot_index}'
    try:
        return pwd.getpwnam(slot_name).pw_uid, grp.getgrnam(slot_name).gr_gid
    except KeyError:
        return None


def _ensure_safe_dir(path, mode, owner_ids=None, chown_fn=os.chown, chmod_fn=os.chmod):
    if path.is_symlink():
        raise RuntimeError('NVME_PREP_UNSAFE_PATH')
    if not path.exists():
        path.mkdir(mode=mode, parents=True, exist_ok=True)
    if path.is_symlink() or not path.is_dir():
        raise RuntimeError('NVME_PREP_UNSAFE_PATH')
    if owner_ids is not None:
        uid, gid = owner_ids
        chown_fn(path, uid, gid)
    chmod_fn(path, mode)


def _ensure_docker_slot_dirs(docker_state, docker_slot_id_lookup_fn, chown_fn, chmod_fn):
    for slot_index in range(MAX_DOCKER_SLOTS):
        slot_ids = docker_slot_id_lookup_fn(slot_index)
        if slot_ids is None:
            continue
        _ensure_safe_dir(
            docker_state / f'slot-{slot_index}',
            0o700,
            owner_ids=slot_ids,
            chown_fn=chown_fn,
            chmod_fn=chmod_fn,
        )


def prepare_ephemeral_nvme(
    *,
    by_id_dir=NVME_BY_ID_DIR,
    md_device=MD_DEVICE,
    mapper_name=MAPPER_NAME,
    mapper_device=MAPPER_DEVICE,
    nvme_mount=NVME_MOUNT,
    base_state=BASE_STATE,
    docker_state=DOCKER_STATE,
    proc_mounts=PROC_MOUNTS,
    stat_fn=os.stat,
    run_fn=subprocess.run,
    key_fn=os.urandom,
    euid_fn=os.geteuid,
    id_lookup_fn=_resolve_runner_ids,
    docker_slot_id_lookup_fn=_lookup_docker_slot_ids,
    chown_fn=os.chown,
    chmod_fn=os.chmod,
):
    """Discover, encrypt, format, mount, and bind-mount local NVMe scratch."""
    devices = discover_nvme_devices(by_id_dir=by_id_dir, stat_fn=stat_fn)
    if not devices:
        return 0

    if base_state.is_symlink() or not base_state.is_dir():
        raise RuntimeError('NVME_PREP_UNSAFE_PATH')
    runner_dir = base_state / 'runner'
    if runner_dir.is_symlink() or not runner_dir.is_dir():
        raise RuntimeError('NVME_PREP_UNSAFE_PATH')
    if docker_state.is_symlink() or (docker_state.exists() and not docker_state.is_dir()):
        raise RuntimeError('NVME_PREP_UNSAFE_PATH')

    slots_target = base_state / 'slots'
    work_target = runner_dir / '_work'
    tmp_target = base_state / 'tmp'
    if slots_target.is_symlink() or work_target.is_symlink() or tmp_target.is_symlink() or nvme_mount.is_symlink():
        raise RuntimeError('NVME_PREP_UNSAFE_PATH')

    include_docker = docker_state.is_dir()
    active_targets = [slots_target, work_target, tmp_target]
    if include_docker:
        active_targets.append(docker_state)

    nvme_mounted = is_mounted(nvme_mount, proc_mounts=proc_mounts)
    mounted_map = {target: is_mounted(target, proc_mounts=proc_mounts) for target in active_targets}
    if nvme_mounted and all(mounted_map.values()):
        if include_docker:
            if euid_fn() != 0:
                raise RuntimeError('NVME_PREP_REQUIRES_ROOT')
            _ensure_docker_slot_dirs(docker_state, docker_slot_id_lookup_fn, chown_fn, chmod_fn)
        return 0

    if euid_fn() != 0:
        raise RuntimeError('NVME_PREP_REQUIRES_ROOT')
    if not nvme_mounted and any(mounted_map.values()):
        raise RuntimeError('NVME_PREP_PARTIAL_SLOTS_MOUNT')

    if not nvme_mounted:
        # On re-invocation after an interrupted prior run, close any unmounted
        # stale dm-crypt mapper or MD array rather than failing permanently or
        # formatting over an active mapping.
        if mapper_device.exists() or mapper_device.is_symlink():
            run_fn(
                ['cryptsetup', 'close', mapper_name],
                check=True,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )

        if len(devices) > 1:
            if Path(md_device).exists() or Path(md_device).is_symlink():
                run_fn(
                    ['mdadm', '--stop', str(md_device)],
                    check=True,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            run_fn(
                [
                    'mdadm',
                    '--create',
                    str(md_device),
                    '--level=0',
                    f'--raid-devices={len(devices)}',
                    '--force',
                    '--run',
                    *[str(d) for d in devices],
                ],
                check=True,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            block_target = str(md_device)
        else:
            block_target = str(devices[0])

        raw_key = key_fn(LUKS_KEY_BYTES)
        if not isinstance(raw_key, (bytes, bytearray)) or len(raw_key) != LUKS_KEY_BYTES:
            raise RuntimeError('NVME_PREP_KEY_INVALID')
        key_buf = bytearray(raw_key)
        del raw_key
        try:
            key_bytes = bytes(key_buf)
            run_fn(
                [
                    'cryptsetup',
                    'luksFormat',
                    '--type',
                    'luks2',
                    '--cipher',
                    'aes-xts-plain64',
                    '--key-size',
                    '512',
                    '--batch-mode',
                    '--key-file=-',
                    block_target,
                ],
                input=key_bytes,
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            run_fn(
                [
                    'cryptsetup',
                    'open',
                    '--key-file=-',
                    block_target,
                    mapper_name,
                ],
                input=key_bytes,
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        finally:
            for idx in range(len(key_buf)):
                key_buf[idx] = 0
            key_bytes = None
            del key_buf

        run_fn(
            [
                'mkfs.ext4',
                '-m',
                '0',
                '-O',
                '^has_journal',
                '-E',
                'lazy_itable_init=0',
                str(mapper_device),
            ],
            check=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        _ensure_safe_dir(nvme_mount, 0o755, owner_ids=None, chown_fn=chown_fn, chmod_fn=chmod_fn)
        run_fn(
            [
                'mount',
                '-t',
                'ext4',
                '-o',
                'noatime,nosuid,nodev',
                str(mapper_device),
                str(nvme_mount),
            ],
            check=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

    runner_ids = id_lookup_fn()
    bind_specs = [
        (nvme_mount / 'slots', slots_target, 0o700, runner_ids),
        (nvme_mount / 'work', work_target, 0o700, runner_ids),
        (nvme_mount / 'tmp', tmp_target, 0o700, runner_ids),
    ]
    if include_docker:
        bind_specs.append((nvme_mount / 'ephemeral-docker', docker_state, 0o755, (0, 0)))

    for src, target, mode, owner_ids in bind_specs:
        if mounted_map.get(target):
            continue
        _ensure_safe_dir(src, mode, owner_ids=owner_ids, chown_fn=chown_fn, chmod_fn=chmod_fn)
        _ensure_safe_dir(target, mode, owner_ids=owner_ids, chown_fn=chown_fn, chmod_fn=chmod_fn)
        run_fn(
            ['mount', '--bind', str(src), str(target)],
            check=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        chown_fn(target, owner_ids[0], owner_ids[1])
        chmod_fn(target, mode)

    if include_docker:
        _ensure_docker_slot_dirs(docker_state, docker_slot_id_lookup_fn, chown_fn, chmod_fn)
    return 0


def main():
    os.umask(0o077)
    return prepare_ephemeral_nvme()


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception:
        print('EPHEMERAL_NVME_PREP_FAILED', file=sys.stderr)
        raise SystemExit(1)
