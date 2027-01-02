"""Ephemeral private worker bootstrap. No PAT/App key, state writes or cloud management.

Runs as the unprivileged image user. Default runner-count=1 preserves strict
one-job-per-VM isolation; runner-count=2..16 runs concurrent isolated per-slot
ephemeral runners, each exchanging its own single-use GitHub App JIT token.
Provider material exists in memory and the required upstream runner argv only;
that argv exposure is a qualification limit, not a claim of secret erasure.
"""
import grp
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import signal
import ssl
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

STATE = Path('/var/lib/ephemeral-runner')
# Image provisioning installs the verified runner into this private writable
# per-VM directory; upstream runner config/diagnostics also need writes here.
RUNNER = STATE / 'runner/run.sh'
TOOL_CACHE = Path('/var/lib/ephemeral-runner/toolcache')
CARGO_HOME = STATE / '.cargo'
RUSTUP_HOME = STATE / '.rustup'
DOCKER_SLOTS_ROOT = Path('/run/ephemeral-docker')
DOCKER_CLI = Path('/usr/local/bin/docker')
DOCKER_PRUNE_TIMEOUT_SECONDS = 15
GCS_CACHE_TOKEN_FILENAME = '.gcs-cache-token'
GCS_BUCKET_RE = re.compile(r'^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$')
GCS_PREFIX_RE = re.compile(r'^repos/[1-9][0-9]{0,15}/$')


def write_gcs_cache_token(slot_state, token):
    token_path = slot_state / GCS_CACHE_TOKEN_FILENAME
    if token_path.is_symlink() or token_path.exists():
        fail()
    fd = os.open(token_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write(token)
            stream.flush()
            os.fsync(stream.fileno())
    except Exception:
        try:
            token_path.unlink()
        except OSError:
            pass
        raise
    return token_path


def remove_gcs_cache_token(slot_state):
    token_path = slot_state / GCS_CACHE_TOKEN_FILENAME
    try:
        if not token_path.is_symlink() and token_path.exists():
            token_path.unlink()
    except OSError:
        pass


def _safe_owned_dir(path):
    if path.is_symlink() or not path.is_dir():
        return False
    info = path.stat()
    return info.st_uid == os.getuid() and not (info.st_mode & 0o022)
METADATA = 'http://169.254.169.254/computeMetadata/v1/'
MAX_RESPONSE = 131072
MAX_RUNNERS_PER_VM = 16
SLOT_POLL_TIMEOUT_MS = 21600000


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError('WORKER_TRANSPORT_REJECTED')


def fail():
    raise RuntimeError('WORKER_BOOTSTRAP_UNAVAILABLE')


def bounded(opener, request, limit=MAX_RESPONSE):
    with opener.open(request, timeout=15) as response:
        raw = response.read(limit + 1)
        if len(raw) > limit:
            fail()
        return raw


def metadata(path):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request(METADATA + path, headers={'Metadata-Flavor': 'Google'})
    return bounded(opener, request, 16384).decode('utf-8').strip()


def number(value):
    if not value.isascii() or not value.isdigit() or value.startswith('0') or len(value) > 20:
        fail()
    return value


def parse_runner_count(raw):
    if raw is None or raw == '':
        return 1
    if not isinstance(raw, str) or not re.fullmatch(r'[1-9][0-9]*', raw):
        fail()
    count = int(raw)
    if not 1 <= count <= MAX_RUNNERS_PER_VM:
        fail()
    return count


def slot_runner_name(vm_name, slot_index, runner_count):
    if runner_count == 1:
        return vm_name
    suffix = f'-s{slot_index}'
    if len(vm_name) + len(suffix) <= 63:
        return vm_name + suffix
    match = re.search(r'-[a-f0-9]{24}$', vm_name)
    if match:
        base = vm_name[:63 - len(match.group(0)) - len(suffix)].rstrip('-')
        return base + match.group(0) + suffix
    return vm_name[:63 - len(suffix)].rstrip('-') + suffix


def private_marker(name, value, directory=None):
    target_dir = STATE if directory is None else directory
    fd = os.open(target_dir / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as stream:
        json.dump(value, stream, sort_keys=True)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())
    dir_fd = os.open(target_dir, os.O_RDONLY)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)


def _runner_copy_fn(base_dir):
    def copy_file(src, dst):
        rel_parts = Path(src).relative_to(base_dir).parts
        if rel_parts and rel_parts[0] in ('bin', 'externals'):
            try:
                os.link(src, dst)
                return dst
            except OSError:
                pass
        return shutil.copy2(src, dst)
    return copy_file


def prepare_slot_dirs(base_state, base_runner, slot_index):
    slots_root = base_state / 'slots'
    if slots_root.is_symlink():
        fail()
    if not slots_root.exists():
        slots_root.mkdir(mode=0o700, exist_ok=True)
    slots_root_stat = slots_root.stat()
    if not stat.S_ISDIR(slots_root_stat.st_mode) or slots_root_stat.st_uid != os.getuid() or slots_root_stat.st_mode & 0o067:
        fail()
    slot_state = slots_root / f'slot-{slot_index}'
    if slot_state.is_symlink():
        fail()
    if not slot_state.exists():
        slot_state.mkdir(mode=0o700, exist_ok=False)
    s = slot_state.stat()
    if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o067:
        fail()
    slot_runner_dir = slot_state / 'runner'
    if slot_runner_dir.is_symlink() or slot_runner_dir.exists():
        fail()
    shutil.copytree(base_runner.parent, slot_runner_dir, symlinks=False,
                    copy_function=_runner_copy_fn(base_runner.parent))
    slot_runner = slot_runner_dir / 'run.sh'
    if slot_runner.is_symlink() or not slot_runner.is_file():
        fail()
    if any((slot_runner_dir / name).exists() for name in ('.runner', '.credentials', '.credentials_rsaparams')):
        fail()
    return slot_state, slot_runner


def _copy_rustup_file(src, dst):
    # Hardlink immutable toolchain binaries/libs to avoid duplicating disk usage across
    # slots while copying mutable metadata (settings.toml, update-hashes, tmp) per slot.
    parts = Path(src).parts
    if 'toolchains' in parts:
        try:
            os.link(src, dst)
            return dst
        except OSError:
            pass
    return shutil.copy2(src, dst)


def prepare_slot_rust_dirs(slot_state, base_cargo, base_rustup):
    slot_cargo = slot_state / '.cargo'
    slot_rustup = slot_state / '.rustup'
    if slot_cargo.is_symlink() or slot_cargo.exists() or slot_rustup.is_symlink() or slot_rustup.exists():
        fail()
    shutil.copytree(base_cargo, slot_cargo, symlinks=False)
    shutil.copytree(base_rustup, slot_rustup, symlinks=False, copy_function=_copy_rustup_file)
    if not (_safe_owned_dir(slot_cargo) and _safe_owned_dir(slot_rustup) and _safe_owned_dir(slot_cargo / 'bin')):
        fail()
    return slot_cargo, slot_rustup


def _link_or_copy(src, dst):
    try:
        os.link(src, dst)
        return dst
    except OSError:
        return shutil.copy2(src, dst)


def prepare_slot_toolcache(slot_state, base_toolcache):
    slot_toolcache = slot_state / 'toolcache'
    if slot_toolcache.is_symlink() or slot_toolcache.exists():
        fail()
    shutil.copytree(base_toolcache, slot_toolcache, symlinks=False, copy_function=_link_or_copy)
    if not _safe_owned_dir(slot_toolcache):
        fail()
    return slot_toolcache


def _prune_slot_docker(slot_index, docker_slots_root=DOCKER_SLOTS_ROOT,
                       docker_cli=DOCKER_CLI, run_fn=subprocess.run,
                       timeout=DOCKER_PRUNE_TIMEOUT_SECONDS, slot_state=None):
    if not isinstance(slot_index, int) or isinstance(slot_index, bool) or slot_index < 0:
        return
    if docker_slots_root.is_symlink():
        return
    slot_dir = docker_slots_root / f'slot-{slot_index}'
    sock_path = slot_dir / 'docker.sock'
    if slot_dir.is_symlink() or sock_path.is_symlink():
        return
    try:
        if not stat.S_ISSOCK(sock_path.lstat().st_mode):
            return
    except OSError:
        return
    cli_path = Path(docker_cli)
    if cli_path.is_symlink() or not cli_path.is_file() or not os.access(cli_path, os.X_OK):
        return
    prune_env = {
        'HOME': str(slot_state) if slot_state is not None else '/tmp',
        'PATH': '/usr/local/bin:/usr/bin:/bin',
    }
    try:
        run_fn(
            [str(cli_path), '--host', f'unix://{sock_path}', 'system', 'prune', '-af', '--volumes'],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=prune_env,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def cleanup_slot_mutable_dirs(slot_state, slot_index=None, docker_slots_root=DOCKER_SLOTS_ROOT,
                              docker_cli=DOCKER_CLI, run_fn=subprocess.run,
                              prune_timeout=DOCKER_PRUNE_TIMEOUT_SECONDS):
    remove_gcs_cache_token(slot_state)
    targets = [slot_state / '_work', slot_state / 'tmp']
    slot_runner_dir = slot_state / 'runner'
    if not slot_runner_dir.is_symlink():
        targets.append(slot_runner_dir / '_work')
    for target in targets:
        if target.is_symlink() or not target.exists():
            continue
        if target.is_dir():
            shutil.rmtree(target, ignore_errors=True)
    if slot_index is not None:
        _prune_slot_docker(
            slot_index,
            docker_slots_root=docker_slots_root,
            docker_cli=docker_cli,
            run_fn=run_fn,
            timeout=prune_timeout,
            slot_state=slot_state,
        )


def read_worker_pool():
    try:
        raw = metadata('instance/attributes/worker-pool')
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return 'default'
        fail()
    if not raw:
        return 'default'
    if not isinstance(raw, str) or not re.fullmatch(r'default|[a-z][a-z0-9-]{1,15}', raw):
        fail()
    return raw


def prepare_slot_tmp_dir(slot_state):
    slot_tmp = slot_state / 'tmp'
    if slot_tmp.is_symlink() or slot_tmp.exists():
        fail()
    slot_tmp.mkdir(mode=0o700, exist_ok=False)
    s = slot_tmp.stat()
    if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o077:
        fail()
    return slot_tmp


def prepare_slot_docker_workspace(slot_state, runner_dir, slot_index, is_multi,
                                  grnam_fn=grp.getgrnam, chown_fn=os.chown, chmod_fn=os.chmod,
                                  run_fn=subprocess.run, setfacl_path='/usr/bin/setfacl'):
    """Grant the slot's rootless Docker daemon traverse access to its own _work directory.

    Parent directories are set to traverse-only (0o710) so private runner
    credentials and bootstrap markers outside _work remain inaccessible (0o600).
    """
    try:
        slot_gid = grnam_fn(f'runner-docker-{slot_index}').gr_gid
    except KeyError:
        return False
    if is_multi:
        if slot_state.is_symlink():
            fail()
        chown_fn(slot_state, -1, slot_gid)
        chmod_fn(slot_state, 0o710)
    if runner_dir.is_symlink():
        fail()
    chown_fn(runner_dir, -1, slot_gid)
    chmod_fn(runner_dir, 0o710)
    work_dir = runner_dir / '_work'
    if work_dir.is_symlink():
        fail()
    if not work_dir.exists():
        work_dir.mkdir(mode=0o775, exist_ok=True)
    if work_dir.is_symlink() or not work_dir.is_dir():
        fail()
    chown_fn(work_dir, -1, slot_gid)
    chmod_fn(work_dir, 0o775)
    acl_spec = f'u::rwx,g::rwx,g:runner-docker-{slot_index}:rwx,m::rwx,o::r-x'
    if os.path.isfile(setfacl_path) and os.access(setfacl_path, os.X_OK):
        run_fn([setfacl_path, '-m', acl_spec, str(work_dir)],
               check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        run_fn([setfacl_path, '-d', '-m', acl_spec, str(work_dir)],
               check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return True


def validate_base_dirs():
    if os.geteuid() == 0 or len(sys.argv) != 1 or STATE.is_symlink() or RUNNER.is_symlink():
        fail()
    s = STATE.stat()
    if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o067:
        fail()
    if not RUNNER.is_file() or RUNNER.stat().st_uid != os.getuid() or RUNNER.stat().st_mode & 0o022:
        fail()
    if any((RUNNER.parent / name).exists() for name in ('.runner', '.credentials', '.credentials_rsaparams')):
        fail()


def validated_broker_url(broker_url):
    url = urllib.parse.urlsplit(broker_url)
    if url.scheme != 'https' or not url.hostname or url.username or url.password or url.query or url.fragment:
        fail()
    return broker_url


def make_opener():
    return urllib.request.build_opener(urllib.request.ProxyHandler({}),
        urllib.request.HTTPSHandler(context=ssl.create_default_context()), NoRedirect())


def run_slot(slot_index, runner_count, stop_event, active_children, children_lock, register_signals=True,
             slot_poll_timeout_ms=SLOT_POLL_TIMEOUT_MS, warm_standby=False):
    is_multi = runner_count > 1
    if is_multi:
        slot_state, slot_runner = prepare_slot_dirs(STATE, RUNNER, slot_index)
    else:
        slot_state, slot_runner = STATE, RUNNER
    marker = lambda name, value: private_marker(name, value, slot_state)
    vm_name = metadata('instance/name')
    instance_id = number(metadata('instance/id'))
    broker_url = validated_broker_url(metadata('instance/attributes/allocation-broker-url'))
    expected_runner_name = slot_runner_name(vm_name, slot_index, runner_count)
    opener = make_opener()

    def fresh_assertion():
        return metadata('instance/service-accounts/default/identity?audience=' +
            urllib.parse.quote(broker_url, safe='') + '&format=full')

    def broker_request(operation, payload, assertion):
        return urllib.request.Request(broker_url, method='POST',
            data=json.dumps(payload, separators=(',', ':')).encode(),
            headers={'Authorization': 'Bearer ' + assertion, 'Content-Type': 'application/json',
                'X-Bootstrap-Operation': operation})

    # Write durable consumed marker before any exchange for cold slot 0 / single-runner.
    # For secondary slots (1..N-1) and warm-standby slot 0, poll slot-readiness first
    # and write consumed-startup.json immediately before the single exchange (zero
    # pre-minted JIT tokens on warm standby boot).
    if slot_index == 0 and not warm_standby:
        marker('consumed-startup.json', {'state': 'started', 'at_ms': int(time.time() * 1000)})
        attrs = {key: metadata('instance/attributes/' + key) for key in (
            'allocation-key', 'reservation-token', 'repo-owner', 'repo-name',
            'run-id', 'job-id', 'run-attempt', 'bootstrap-expires-at-ms')}
        deadline = int(number(attrs['bootstrap-expires-at-ms']))
        now_ms = int(time.time() * 1000)
        if not now_ms < deadline <= now_ms + 900000:
            fail()
        body = {
            'allocationKey': attrs['allocation-key'], 'reservationToken': attrs['reservation-token'],
            'repositoryOwner': attrs['repo-owner'], 'repositoryName': attrs['repo-name'],
            'runId': number(attrs['run-id']), 'jobId': number(attrs['job-id']),
            'attempt': number(attrs['run-attempt']), 'instanceId': instance_id}
        if is_multi:
            body['slotIndex'] = slot_index
        assertion = fresh_assertion()
        ready = False
        while int(time.time() * 1000) < deadline and (stop_event is None or not stop_event.is_set()):
            try:
                readiness = json.loads(bounded(opener, broker_request('readiness', body, assertion)))
                if readiness == {'ok': True, 'ready': True}:
                    ready = True
                    break
                fail()
            except urllib.error.HTTPError as error:
                if error.code != 503:
                    fail()
            except (urllib.error.URLError, TimeoutError):
                pass
            time.sleep(2)
        if not ready:
            if stop_event is not None and stop_event.is_set():
                return 0
            fail()
    else:
        slot_query = {'vmName': vm_name, 'instanceId': instance_id, 'slotIndex': slot_index}
        poll_deadline = int(time.time() * 1000) + slot_poll_timeout_ms
        assigned = None
        while (stop_event is None or not stop_event.is_set()) and int(time.time() * 1000) < poll_deadline:
            try:
                assertion = fresh_assertion()
                response = json.loads(bounded(opener, broker_request('slot-readiness', slot_query, assertion)))
                if isinstance(response, dict) and response.get('ok') is True:
                    if response.get('ready') is True:
                        assigned = response
                        break
                    if response.get('ready') is not False:
                        fail()
                else:
                    fail()
            except urllib.error.HTTPError as error:
                if error.code != 503:
                    fail()
            except (urllib.error.URLError, TimeoutError):
                pass
            if stop_event is not None:
                stop_event.wait(2)
            else:
                time.sleep(2)
        if assigned is None:
            return 0
        if assigned.get('slotIndex') != slot_index:
            fail()
        vm_repo_owner = metadata('instance/attributes/repo-owner')
        vm_repo_name = metadata('instance/attributes/repo-name')
        assigned_owner = assigned.get('repositoryOwner')
        assigned_name = assigned.get('repositoryName')
        if not all(isinstance(v, str) and v and v.strip() == v
                   for v in (vm_repo_owner, vm_repo_name, assigned_owner, assigned_name)) or \
                assigned_owner.lower() != vm_repo_owner.lower() or \
                assigned_name.lower() != vm_repo_name.lower():
            fail()
        vm_worker_pool = read_worker_pool()
        assigned_pool = assigned.get('profileName') or 'default'
        if not isinstance(assigned_pool, str) or assigned_pool != vm_worker_pool:
            fail()
        deadline = int(number(str(assigned['bootstrapExpiresAtMs'])))
        now_ms = int(time.time() * 1000)
        if not now_ms < deadline <= now_ms + 900000:
            fail()
        marker('consumed-startup.json', {'state': 'started', 'slotIndex': slot_index, 'at_ms': now_ms})
        body = {
            'allocationKey': assigned['allocationKey'], 'reservationToken': assigned['reservationToken'],
            'repositoryOwner': assigned['repositoryOwner'], 'repositoryName': assigned['repositoryName'],
            'runId': number(str(assigned['runId'])), 'jobId': number(str(assigned['jobId'])),
            'attempt': number(str(assigned['attempt'])), 'instanceId': instance_id}
        if is_multi:
            body['slotIndex'] = slot_index
        assertion = fresh_assertion()

    request = broker_request('exchange', body, assertion)
    # Exactly one submission, including if response is lost. No blind remint.
    raw = bounded(opener, request)
    result = json.loads(raw)
    if not isinstance(result, dict) or result.get('ok') is not True or \
            result.get('allocationKey') != body['allocationKey'] or \
            result.get('instanceId') != body['instanceId'] or \
            not isinstance(result.get('encodedJitConfig'), str) or \
            not 0 < len(result['encodedJitConfig']) <= 65536 or \
            type(result.get('runnerId')) is not int or result['runnerId'] < 1 or \
            result.get('runnerName') != expected_runner_name or \
            not isinstance(result.get('incarnation'), str) or len(result['incarnation']) > 128 or \
            type(result.get('releaseBeforeMs')) is not int or \
            int(time.time() * 1000) >= min(deadline, result['releaseBeforeMs']):
        fail()
    if not re.fullmatch(r'[A-Za-z0-9+/=_-]+', result['encodedJitConfig']):
        fail()
    marker('issued-runner.json', {'allocationKey': body['allocationKey'],
        'instanceId': body['instanceId'], 'runnerId': result['runnerId'],
        'runnerName': result['runnerName'], 'incarnation': result['incarnation'],
        **({'slotIndex': slot_index} if is_multi else {})})
    material = result.pop('encodedJitConfig')
    gcs_cache_raw = result.pop('gcsCache', None)
    gcs_cache_bucket = None
    gcs_cache_prefix = None
    gcs_cache_token_value = None
    if gcs_cache_raw is not None:
        # Absent gcsCache degrades gracefully (cache disabled or broker STS
        # unavailable/timed out). Present-but-malformed gcsCache fails closed
        # as defense-in-depth against invalid prefixes, tokens, or deadlines.
        if (isinstance(gcs_cache_raw, dict)
                and isinstance(gcs_cache_raw.get('bucket'), str)
                and GCS_BUCKET_RE.fullmatch(gcs_cache_raw['bucket'])
                and isinstance(gcs_cache_raw.get('objectPrefix'), str)
                and GCS_PREFIX_RE.fullmatch(gcs_cache_raw['objectPrefix'])
                and isinstance(gcs_cache_raw.get('accessToken'), str)
                and 0 < len(gcs_cache_raw['accessToken']) <= 16384
                and not any(c.isspace() for c in gcs_cache_raw['accessToken'])
                and type(gcs_cache_raw.get('expiresAtMs')) is int
                and int(time.time() * 1000) < gcs_cache_raw['expiresAtMs'] <= result['releaseBeforeMs']):
            gcs_cache_bucket = gcs_cache_raw['bucket']
            gcs_cache_prefix = gcs_cache_raw['objectPrefix']
            gcs_cache_token_value = gcs_cache_raw['accessToken']
        else:
            fail()
    gcs_cache_raw = None
    assertion = None
    raw = None
    request = None
    # The upstream interface requires argv. Never print argv/material/environment.
    # JIT is one ephemeral runner; shared labels do not prove assigned job identity.
    path_entries = ['/usr/local/bin', '/usr/bin', '/bin']
    child_env = {'HOME': str(slot_state), 'LANG': 'C.UTF-8'}
    if _safe_owned_dir(CARGO_HOME) and _safe_owned_dir(RUSTUP_HOME) and _safe_owned_dir(CARGO_HOME / 'bin'):
        if is_multi:
            slot_cargo, slot_rustup = prepare_slot_rust_dirs(slot_state, CARGO_HOME, RUSTUP_HOME)
        else:
            slot_cargo, slot_rustup = CARGO_HOME, RUSTUP_HOME
        path_entries.insert(0, str(slot_cargo / 'bin'))
        child_env['CARGO_HOME'] = str(slot_cargo)
        child_env['RUSTUP_HOME'] = str(slot_rustup)
    child_env['PATH'] = ':'.join(path_entries)
    if is_multi:
        child_env['TMPDIR'] = str(prepare_slot_tmp_dir(slot_state))
    else:
        single_tmp = slot_state / 'tmp'
        if not single_tmp.is_symlink() and single_tmp.is_dir():
            try:
                tmp_stat = single_tmp.stat()
                if tmp_stat.st_uid == os.getuid() and not (tmp_stat.st_mode & 0o077):
                    child_env['TMPDIR'] = str(single_tmp)
            except OSError:
                pass
    if _safe_owned_dir(TOOL_CACHE):
        if is_multi:
            child_env['RUNNER_TOOL_CACHE'] = str(prepare_slot_toolcache(slot_state, TOOL_CACHE))
        else:
            child_env['RUNNER_TOOL_CACHE'] = str(TOOL_CACHE)
    slot_docker_sock = DOCKER_SLOTS_ROOT / f'slot-{slot_index}' / 'docker.sock'
    if not DOCKER_SLOTS_ROOT.is_symlink() and not slot_docker_sock.parent.is_symlink() and \
            not slot_docker_sock.is_symlink():
        is_docker_sock = False
        try:
            is_docker_sock = stat.S_ISSOCK(slot_docker_sock.stat().st_mode)
        except OSError:
            is_docker_sock = False
        if is_docker_sock:
            child_env['DOCKER_HOST'] = f'unix://{slot_docker_sock}'
            prepare_slot_docker_workspace(slot_state, slot_runner.parent, slot_index, is_multi)
    if gcs_cache_token_value is not None:
        token_path = write_gcs_cache_token(slot_state, gcs_cache_token_value)
        gcs_cache_token_value = None
        child_env['GCS_CACHE_BUCKET'] = gcs_cache_bucket
        child_env['GCS_CACHE_OBJECT_PREFIX'] = gcs_cache_prefix
        child_env['GCS_CACHE_TOKEN_FILE'] = str(token_path)
    try:
        child = subprocess.Popen([str(slot_runner), '--jitconfig', material], cwd=str(slot_state),
            env=child_env,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True)
        material = None
        with children_lock:
            active_children.append(child)
        if register_signals:
            def stop(signum, frame):
                if stop_event is not None:
                    stop_event.set()
                try:
                    if child.poll() is None:
                        os.killpg(child.pid, signal.SIGTERM)
                    else:
                        raise SystemExit(0)
                except ProcessLookupError:
                    pass
            signal.signal(signal.SIGTERM, stop)
            signal.signal(signal.SIGINT, stop)
        code = child.wait()
    finally:
        material = None
        gcs_cache_token_value = None
        remove_gcs_cache_token(slot_state)
    marker('local-exit.json', {'state': 'exited', 'exit_code': code,
        'at_ms': int(time.time() * 1000), 'completion_proof': False})
    # No second run, deregistration, poweroff, capacity change, or retirement claim.
    # Controller must correlate signed actual-job completion with issued runner.
    # Remain supervised for outbound control acknowledgement after the single
    # listener exits. This never starts a replacement listener or remints a JIT.
    module_path = Path(__file__).with_name('worker-control.py')
    spec = importlib.util.spec_from_file_location('worker_control', module_path)
    control = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(control)
    worker = {**body, 'runnerId': result['runnerId'], 'runnerName': result['runnerName'],
        'incarnation': result['incarnation']}
    if is_multi:
        cleaned = False
        def cleanup_once():
            nonlocal cleaned
            if not cleaned:
                cleaned = True
                cleanup_slot_mutable_dirs(slot_state, slot_index=slot_index)
        if getattr(control, 'process_group_quiet', None) is not None and control.process_group_quiet(child.pid):
            cleanup_once()
        try:
            control.supervise(worker, child, broker_url, metadata, bounded,
                opener, marker, slot_mode=True, stop_event=stop_event, vm_name=vm_name,
                on_drained=cleanup_once)
        finally:
            cleanup_once()
    else:
        control.supervise(worker, child, broker_url, metadata, bounded,
            opener, marker)
    return 0 if code == 0 else 1


def read_runner_count():
    try:
        raw = metadata('instance/attributes/runner-count')
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return 1
        fail()
    return parse_runner_count(raw)


def read_warm_standby():
    try:
        raw = metadata('instance/attributes/warm-standby')
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return False
        fail()
    if not raw or raw == 'false':
        return False
    if raw == 'true':
        return True
    fail()


def main():
    os.umask(0o077)
    validate_base_dirs()
    runner_count = read_runner_count()
    warm_standby = read_warm_standby()
    stop_event = threading.Event()
    active_children = []
    children_lock = threading.Lock()
    if runner_count == 1:
        return run_slot(0, 1, None, active_children, children_lock, register_signals=True,
                        warm_standby=warm_standby)

    def stop_all(signum, frame):
        stop_event.set()
        with children_lock:
            for child in list(active_children):
                try:
                    if child.poll() is None:
                        os.killpg(child.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass

    signal.signal(signal.SIGTERM, stop_all)
    signal.signal(signal.SIGINT, stop_all)

    results = {}
    errors = []
    results_lock = threading.Lock()

    def worker_thread(index):
        try:
            code = run_slot(index, runner_count, stop_event, active_children, children_lock,
                            register_signals=False, warm_standby=warm_standby)
            with results_lock:
                results[index] = code
        except Exception as error:
            with results_lock:
                errors.append((index, error))
                results[index] = 1

    threads = [threading.Thread(target=worker_thread, args=(i,), name=f'runner-slot-{i}')
               for i in range(runner_count)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    if errors:
        raise errors[0][1]
    return 0 if all(results.get(i, 1) == 0 for i in range(runner_count)) else 1


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception:
        print('WORKER_BOOTSTRAP_UNAVAILABLE', file=sys.stderr)
        raise SystemExit(1)
