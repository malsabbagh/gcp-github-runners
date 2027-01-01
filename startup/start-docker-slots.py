"""Boot-time launcher for per-slot rootless Docker daemons.

Runs as root before one-job-worker.service. Reads runner-count from GCE
metadata (default 1 on HTTP 404 or empty), grants traverse-only (0o710) access
on the runner state directory to the runner-docker group so per-slot rootless
Docker daemons can bind-mount their own slot workspaces, starts
docker-slot@0..N-1.service in parallel, and waits until every slot socket
exists as a real AF_UNIX socket.
"""
import grp
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request

METADATA_RUNNER_COUNT_URL = (
    'http://169.254.169.254/computeMetadata/v1/instance/attributes/runner-count'
)
STATE_DIR = Path('/var/lib/ephemeral-runner')
DOCKER_SLOTS_ROOT = Path('/run/ephemeral-docker')
TRAVERSE_GROUP = 'runner-docker'
MAX_RUNNERS_PER_VM = 16
SOCKET_WAIT_SECONDS = 60.0
POLL_INTERVAL_SECONDS = 0.5


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError('METADATA_REDIRECT_REJECTED')


def parse_runner_count(raw):
    if raw is None or raw == '':
        return 1
    if not isinstance(raw, str) or not re.fullmatch(r'[1-9][0-9]*', raw):
        raise RuntimeError('INVALID_RUNNER_COUNT')
    count = int(raw)
    if not 1 <= count <= MAX_RUNNERS_PER_VM:
        raise RuntimeError('INVALID_RUNNER_COUNT')
    return count


def read_runner_count(metadata_url=METADATA_RUNNER_COUNT_URL, timeout=15):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    req = urllib.request.Request(metadata_url, headers={'Metadata-Flavor': 'Google'})
    try:
        with opener.open(req, timeout=timeout) as response:
            raw = response.read(65)
            if len(raw) > 64:
                raise RuntimeError('INVALID_RUNNER_COUNT')
            return parse_runner_count(raw.decode('utf-8').strip())
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return 1
        raise RuntimeError('RUNNER_COUNT_METADATA_UNAVAILABLE') from error


def ensure_traverse_dir(path, group_name=TRAVERSE_GROUP, create_owner_uid=None,
                        grnam_fn=grp.getgrnam, chown_fn=os.chown, chmod_fn=os.chmod):
    if path.is_symlink():
        raise RuntimeError('DOCKER_SLOTS_UNSAFE_PATH')
    try:
        gid = grnam_fn(group_name).gr_gid
    except KeyError:
        return False
    if not path.exists():
        if create_owner_uid is None:
            return False
        path.mkdir(mode=0o710, exist_ok=False)
        chown_fn(path, create_owner_uid, gid)
        chmod_fn(path, 0o710)
        return True
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode):
        raise RuntimeError('DOCKER_SLOTS_UNSAFE_PATH')
    chown_fn(path, -1, gid)
    chmod_fn(path, 0o710)
    return True


def is_valid_unix_socket(docker_root, slot_index, grnam_fn=grp.getgrnam):
    if docker_root.is_symlink():
        return False
    slot_dir = docker_root / f'slot-{slot_index}'
    sock_path = slot_dir / 'docker.sock'
    if slot_dir.is_symlink() or sock_path.is_symlink():
        return False
    try:
        info = sock_path.lstat()
        if not stat.S_ISSOCK(info.st_mode) or (info.st_mode & 0o660) != 0o660:
            return False
        try:
            expected_gid = grnam_fn(f'runner-docker-{slot_index}').gr_gid
        except KeyError:
            return True
        return info.st_gid == expected_gid
    except OSError:
        return False


def _log_unit_diagnostics(slot_index, run_fn=subprocess.run):
    try:
        result = run_fn(
            ['journalctl', '-u', f'docker-slot@{slot_index}.service', '--no-pager', '-n', '30'],
            text=True,
            capture_output=True,
            timeout=10,
            check=False,
        )
        output = (result.stdout or '') + (result.stderr or '')
        if output:
            sys.stderr.write(f'=== docker-slot@{slot_index}.service journal ===\n{output}\n')
    except Exception:
        pass


def start_docker_slots(
    *,
    runner_count=None,
    state_dir=STATE_DIR,
    docker_root=DOCKER_SLOTS_ROOT,
    timeout_seconds=SOCKET_WAIT_SECONDS,
    poll_interval=POLL_INTERVAL_SECONDS,
    read_count_fn=read_runner_count,
    run_fn=subprocess.run,
    grnam_fn=grp.getgrnam,
    chown_fn=os.chown,
    chmod_fn=os.chmod,
    clock_fn=time.monotonic,
    sleep_fn=time.sleep,
):
    count = read_count_fn() if runner_count is None else parse_runner_count(str(runner_count))
    ensure_traverse_dir(state_dir, grnam_fn=grnam_fn, chown_fn=chown_fn, chmod_fn=chmod_fn)
    owner_uid = None
    if state_dir.exists() and not state_dir.is_symlink():
        owner_uid = state_dir.lstat().st_uid
    ensure_traverse_dir(
        state_dir / 'slots',
        create_owner_uid=owner_uid,
        grnam_fn=grnam_fn,
        chown_fn=chown_fn,
        chmod_fn=chmod_fn,
    )

    units = [f'docker-slot@{i}.service' for i in range(count)]
    run_fn(['systemctl', 'start', '--no-block', *units], check=True, timeout=30)

    deadline = clock_fn() + timeout_seconds
    pending = set(range(count))
    while pending:
        ready = {i for i in pending if is_valid_unix_socket(docker_root, i, grnam_fn=grnam_fn)}
        pending -= ready
        if not pending:
            return 0
        if clock_fn() >= deadline:
            break
        sleep_fn(poll_interval)

    for i in sorted(pending):
        _log_unit_diagnostics(i, run_fn=run_fn)
    raise RuntimeError(f'DOCKER_SLOTS_NOT_READY: {sorted(pending)}')


def main():
    if os.geteuid() != 0:
        raise RuntimeError('DOCKER_SLOTS_REQUIRES_ROOT')
    return start_docker_slots()


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
