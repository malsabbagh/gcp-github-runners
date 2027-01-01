"""Local stop evidence only. Does not deregister/delete or mark job completed."""
import json
import os
from pathlib import Path
import sys
import time
import urllib.request

PREEMPTION_METADATA_URL = 'http://169.254.169.254/computeMetadata/v1/instance/preempted'


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError('METADATA_REDIRECT_REJECTED')


def is_preempted(metadata_url=PREEMPTION_METADATA_URL, timeout=2):
    """Best-effort GCE metadata preemption check during shutdown."""
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
        req = urllib.request.Request(metadata_url, headers={'Metadata-Flavor': 'Google'})
        with opener.open(req, timeout=timeout) as response:
            body = response.read(64).decode('utf-8', errors='ignore').strip().upper()
            return body == 'TRUE'
    except Exception:
        return False


def main():
    os.umask(0o077)
    if os.geteuid() == 0:
        raise RuntimeError('WORKER_STOP_UNAVAILABLE')
    directory = Path('/var/lib/ephemeral-runner')
    if directory.is_symlink() or directory.stat().st_uid != os.getuid() or directory.stat().st_mode & 0o067:
        raise RuntimeError('WORKER_STOP_UNAVAILABLE')
    path = directory / 'local-stop-requested.json'
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        return
    preempted = is_preempted()
    record = {
        'at_ms': int(time.time() * 1000),
        'completion_proof': False,
        'preempted': preempted,
        'shutdown_reason': 'spot_preempted' if preempted else 'controller_stop',
    }
    with os.fdopen(fd, 'w') as stream:
        json.dump(record, stream)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('WORKER_STOP_UNAVAILABLE', file=sys.stderr)
        raise SystemExit(1)
