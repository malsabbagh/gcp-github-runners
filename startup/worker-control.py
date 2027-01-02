"""Outbound authenticated mailbox for an already-consumed one-job worker.

Only local quiescence is reported. The broker authenticates Google Compute
identity and rechecks durable ownership/terminal evidence before accepting an
acknowledgement. Neither a signal nor local exit proves job completion/VM stop.
"""
import json
import os
from pathlib import Path
import re
import time
import urllib.parse
import urllib.request

UUID = r'[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
SHA = r'[a-f0-9]{64}'
SHUTDOWN_REASONS = ('spot_preempted', 'normal_completion', 'controller_stop', 'unexpected_exit')


def detect_shutdown_reason(child, metadata, stop_requested=False):
    """Classify termination cause using GCE metadata preemption flag without failing shutdown."""
    try:
        raw = metadata('instance/preempted')
        if isinstance(raw, str) and raw.strip().upper() == 'TRUE':
            return 'spot_preempted'
    except Exception:
        pass
    if stop_requested:
        return 'controller_stop'
    return 'normal_completion' if child.poll() == 0 else 'unexpected_exit'


def envelope(operation, worker, expected_vm_name=None):
    if not isinstance(operation, dict) or set(operation) != {'version', 'dispatchId', 'phase', 'binding', 'evidenceSha256'} or \
            operation['version'] != 1 or operation['phase'] not in ('drain', 'stop') or \
            not isinstance(operation['dispatchId'], str) or not re.fullmatch(UUID, operation['dispatchId']) or \
            not isinstance(operation['evidenceSha256'], str) or not re.fullmatch(SHA, operation['evidenceSha256']):
        raise ValueError('WORKER_CONTROL_REJECTED')
    bound = operation['binding']
    keys = {'key', 'token', 'name', 'zone', 'project', 'instanceId', 'instanceCreationTimestamp',
            'claimId', 'runnerId', 'runnerName', 'labels', 'receiptSha256'}
    if not isinstance(bound, dict) or set(bound) != keys:
        raise ValueError('WORKER_CONTROL_REJECTED')
    expected_name = expected_vm_name if expected_vm_name is not None else worker['runnerName']
    identity = {'key': 'allocationKey', 'token': 'reservationToken',
                'instanceId': 'instanceId', 'instanceCreationTimestamp': 'incarnation',
                'runnerId': 'runnerId', 'runnerName': 'runnerName'}
    if bound['name'] != expected_name or \
            any(bound[key] != worker[value] for key, value in identity.items()) or \
            not isinstance(bound['claimId'], str) or not re.fullmatch(UUID, bound['claimId']) or \
            not isinstance(bound['receiptSha256'], str) or not re.fullmatch(SHA, bound['receiptSha256']) or \
            not isinstance(bound['labels'], list) or not 2 <= len(bound['labels']) <= 16 or \
            any(not isinstance(v, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', v) for v in bound['labels']) or \
            len(set(bound['labels'])) != len(bound['labels']) or 'self-hosted' not in bound['labels'] or \
            not isinstance(bound['zone'], str) or not re.fullmatch(r'[a-z0-9-]+', bound['zone']) or \
            not isinstance(bound['project'], str) or not re.fullmatch(r'[a-z][a-z0-9-]{4,28}[a-z0-9]', bound['project']):
        raise ValueError('WORKER_CONTROL_REJECTED')
    return operation


def cgroup_quiet(proc=Path('/proc/self/cgroup'), root=Path('/sys/fs/cgroup')):
    """Require unified cgroup v2 and no process except this supervisor.

    Check subgroups recursively: checking only parent cgroup.procs misses job
    descendants. Unknown/unreadable state always refuses an acknowledgement.
    """
    try:
        rows = proc.read_text().splitlines()
        if len(rows) != 1 or not rows[0].startswith('0::/'):
            return False
        relative = rows[0][4:]
        if '..' in Path(relative).parts:
            return False
        directory = root / relative
        if directory.is_symlink() or not directory.is_dir():
            return False
        def walk_error(error):
            raise error
        for current, dirs, _ in os.walk(directory, onerror=walk_error, followlinks=False):
            if any((Path(current) / name).is_symlink() for name in dirs):
                return False
            path = Path(current) / 'cgroup.procs'
            if path.is_symlink():
                return False
            values = path.read_text().split()
            if any(not v.isascii() or not v.isdigit() or int(v) != os.getpid() for v in values):
                return False
        return True
    except (OSError, ValueError):
        return False


def process_group_quiet(pid, proc_root=Path('/proc')):
    """Ensure the runner child's own process group has no surviving processes."""
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 1:
        return False
    try:
        os.killpg(pid, 0)
        return False
    except ProcessLookupError:
        pass
    except OSError:
        return False
    try:
        if proc_root.is_dir():
            for entry in os.listdir(proc_root):
                if not entry.isascii() or not entry.isdigit():
                    continue
                try:
                    stat_text = (proc_root / entry / 'stat').read_text()
                except (FileNotFoundError, ProcessLookupError):
                    continue
                close = stat_text.rfind(')')
                if close == -1:
                    return False
                fields = stat_text[close + 2:].split()
                if len(fields) < 3:
                    return False
                if int(fields[2]) == pid:
                    return False
    except (OSError, ValueError):
        return False
    return True


def acknowledge(operation, worker, child, quiet=cgroup_quiet, slot_mode=False, vm_name=None, shutdown_reason=None):
    operation = envelope(operation, worker, expected_vm_name=vm_name)
    # No active-job graceful drain protocol is invented. A completed ephemeral
    # listener cannot pick up another job; live listeners and lingering job
    # processes must finish (or remain charged pending explicit recovery).
    if child.poll() is None:
        return None
    if slot_mode and operation['phase'] == 'drain':
        # On a shared multi-runner VM, sibling slots share the systemd cgroup.
        # Drain verifies this slot's own process group is empty; final stop still
        # gates on recursive cgroup_quiet() across the entire VM unit.
        if not process_group_quiet(child.pid):
            return None
    elif not quiet():
        return None
    payload = {'worker': worker, 'operation': operation,
               'state': 'drained' if operation['phase'] == 'drain' else 'stopped'}
    if shutdown_reason is not None:
        if shutdown_reason not in SHUTDOWN_REASONS:
            raise ValueError('WORKER_CONTROL_REJECTED')
        payload['shutdownReason'] = shutdown_reason
    return payload


def supervise(worker, child, broker_url, metadata, bounded, opener, marker,
              clock_sleep=time.sleep, quiet=cgroup_quiet, slot_mode=False, stop_event=None, vm_name=None,
              on_drained=None):
    url = urllib.parse.urlsplit(broker_url)
    if url.scheme != 'https' or not url.hostname or url.username or url.password or url.query or url.fragment:
        raise ValueError('WORKER_CONTROL_REJECTED')
    base = broker_url.rstrip('/') + '/worker-control/'
    def request(operation, body):
        # Refresh assertions per poll; the bootstrap assertion is never cached.
        assertion = metadata('instance/service-accounts/default/identity?audience=' +
            urllib.parse.quote(broker_url, safe='') + '&format=full')
        return json.loads(bounded(opener, urllib.request.Request(base + operation,
            data=json.dumps(body, separators=(',', ':')).encode(), method='POST',
            headers={'Authorization': 'Bearer ' + assertion, 'Content-Type': 'application/json'})))
    seen = {}
    drained_notified = False
    while stop_event is None or not stop_event.is_set():
        try:
            response = request('poll', worker)
            if not isinstance(response, dict) or set(response) != {'ok', 'operation'} or response['ok'] is not True:
                raise ValueError('WORKER_CONTROL_REJECTED')
            operation = response['operation']
            if operation is not None:
                phase = operation['phase']
                reason = None if phase in seen else detect_shutdown_reason(
                    child, metadata, stop_requested=bool(stop_event is not None and stop_event.is_set()))
                ack = acknowledge(operation, worker, child, quiet, slot_mode=slot_mode, vm_name=vm_name, shutdown_reason=reason)
                if ack:
                    if phase in seen and seen[phase]['operation'] != operation:
                        raise ValueError('WORKER_CONTROL_REJECTED')
                    if phase == 'stop' and ('drain' not in seen or
                            seen['drain']['operation']['binding'] != operation['binding']):
                        raise ValueError('WORKER_CONTROL_REJECTED')
                    if phase not in seen:
                        # Durable local evidence before submission. Lost responses
                        # retry the same operation acknowledgement, never an action.
                        marker('control-' + operation['dispatchId'] + '.json', ack)
                        seen[phase] = ack
                    else:
                        ack = seen[phase]
                    request('ack', ack)
                    if slot_mode and phase == 'drain' and on_drained is not None and not drained_notified:
                        on_drained()
                        drained_notified = True
        except (OSError, ValueError, RuntimeError):
            # Provider/HTTP errors may contain material. No exception text logs.
            pass
        if stop_event is not None and clock_sleep is time.sleep:
            stop_event.wait(5)
        else:
            clock_sleep(5)
