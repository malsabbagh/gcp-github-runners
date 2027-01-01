#!/usr/bin/env python3
"""Run the 11-scenario offline acceptance matrix without touching live cloud services."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
PROJECT = 'demo-gcp-runner-local'
DATABASE = 'runner-local-state'
HOST = '127.0.0.1'
PORT = 18080
WEBSOCKET_PORT = 18081
MIN_SCENARIOS = 11
FLAGS = (
    'WEBHOOK_ENABLED', 'MANAGEMENT_ENABLED', 'SCHEDULED_ENABLED',
    'JIT_PROVIDER_LIFETIME_QUALIFIED', 'APPROVED_QUIESCENCE', 'DISPATCH_ENABLED',
    'WORKER_DRAIN_QUALIFIED', 'WORKER_STOP_QUALIFIED',
)


def _load_state_launcher():
    spec = importlib.util.spec_from_file_location(
        'state_integration_launcher', Path(__file__).with_name('run-state-integration.py')
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def validate_environment(environment):
    for key in ('GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CREDENTIALS',
                'CLOUDSDK_AUTH_ACCESS_TOKEN', 'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE'):
        if environment.get(key):
            raise ValueError('Ambient cloud credentials are not allowed')
    for key, expected in {
        'FIRESTORE_EMULATOR_HOST': f'{HOST}:{PORT}',
        'GOOGLE_CLOUD_PROJECT': PROJECT,
        'FIRESTORE_DATABASE_ID': DATABASE,
    }.items():
        if environment.get(key, expected) != expected:
            raise ValueError('Only the fixed synthetic loopback target is allowed')
    if any(environment.get(flag, 'false') != 'false' for flag in FLAGS):
        raise ValueError('Deployment readiness must remain disabled')
    if environment.get('SCHEDULER_PAUSED', 'true') != 'true':
        raise ValueError('Recovery scheduler must remain paused')
    return {
        key: value for key, value in environment.items()
        if key in ('PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL')
    }


def parse_tap(output, returncode):
    totals = {}
    for key in ('tests', 'pass', 'fail', 'skipped', 'cancelled'):
        match = re.search(r'^# ' + key + r' (\d+)$', output, re.MULTILINE)
        totals[key] = int(match[1]) if match else None
    cases = [
        {'case': match[3], 'status': 'passed' if match[1] == 'ok' else 'failed'}
        for match in re.finditer(r'^(ok|not ok) (\d+) - (.+)$', output, re.MULTILINE)
    ]
    complete = (
        all(value is not None for value in totals.values())
        and totals['tests'] == len(cases)
        and totals['tests'] >= MIN_SCENARIOS
        and totals['skipped'] == 0
        and totals['cancelled'] == 0
        and totals['fail'] == 0
        and totals['pass'] == totals['tests']
        and all(case['status'] == 'passed' for case in cases)
        and returncode == 0
    )
    return {
        'total': totals['tests'],
        'passed': totals['pass'],
        'failed': totals['fail'],
        'skipped': totals['skipped'],
        'cancelled': totals['cancelled'],
        'exit_code': returncode,
        'complete': complete,
    }, cases


def select_backend(requested, environment):
    has_emulator = bool(environment.get('LOCAL_FIRESTORE_JAVA')) and bool(environment.get('LOCAL_FIRESTORE_JAR'))
    if requested == 'auto':
        return 'emulator' if has_emulator else 'in-memory'
    return requested


def run_in_memory(child_env):
    env = {
        **child_env,
        'ACCEPTANCE_BACKEND': 'in-memory',
        'GOOGLE_CLOUD_PROJECT': PROJECT,
        'FIRESTORE_DATABASE_ID': DATABASE,
        'SCHEDULER_PAUSED': 'true',
        **{flag: 'false' for flag in FLAGS},
    }
    proc = subprocess.run(
        ['node', '--test', '--test-concurrency=1', '--test-reporter=tap',
         'tests/integration/acceptance-matrix.cjs'],
        cwd=ROOT, env=env, capture_output=True, text=True, timeout=120,
    )
    return proc.stdout + proc.stderr, proc.returncode, {'owned_processes_reaped': True, 'errors': []}


def run_with_emulator(child_env, raw_env):
    state = _load_state_launcher()
    java = Path(raw_env.get('LOCAL_FIRESTORE_JAVA', '')).resolve()
    jar = Path(raw_env.get('LOCAL_FIRESTORE_JAR', '')).resolve()
    if not java.is_file() or not os.access(java, os.X_OK) or not jar.is_file():
        raise ValueError('Set LOCAL_FIRESTORE_JAVA and LOCAL_FIRESTORE_JAR to existing tools')
    if hashlib.sha256(jar.read_bytes()).hexdigest() != state.JAR_SHA256:
        raise ValueError('Expected official Firestore emulator 1.22.0 SHA-256')
    for port in (PORT, WEBSOCKET_PORT):
        with socket.socket() as probe:
            probe.bind((HOST, port))
    env = {
        **child_env,
        'ACCEPTANCE_BACKEND': 'emulator',
        'FIRESTORE_EMULATOR_HOST': f'{HOST}:{PORT}',
        'GOOGLE_CLOUD_PROJECT': PROJECT,
        'FIRESTORE_DATABASE_ID': DATABASE,
        'SCHEDULER_PAUSED': 'true',
        **{flag: 'false' for flag in FLAGS},
    }
    emulator = None
    node = None
    with tempfile.TemporaryDirectory(prefix='runner-acceptance-emu-') as tmpdir:
        log = Path(tmpdir) / 'emulator.log'
        cmd = [str(java), '-Duser.language=en', '-jar', str(jar), '--host', HOST,
               '--port', str(PORT), '--websocket_port', str(WEBSOCKET_PORT),
               '--project_id', PROJECT, '--single_project_mode', 'true']
        try:
            with log.open('w') as lf:
                emulator = subprocess.Popen(cmd, cwd=tmpdir, env=env, stdout=lf,
                                            stderr=subprocess.STDOUT, start_new_session=True)
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            deadline = time.monotonic() + 40
            while True:
                if emulator.poll() is not None:
                    raise RuntimeError('Owned emulator exited during startup')
                try:
                    with opener.open(f'http://{HOST}:{PORT}/', timeout=1):
                        break
                except Exception:
                    if time.monotonic() >= deadline:
                        raise RuntimeError('Owned emulator did not become ready')
                    time.sleep(0.1)
            node = subprocess.Popen(
                ['node', '--test', '--test-concurrency=1', '--test-reporter=tap',
                 'tests/integration/acceptance-matrix.cjs'],
                cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, start_new_session=True,
            )
            output, _ = node.communicate(timeout=180)
            return output, node.returncode, None
        finally:
            cleanup = state.cleanup_owned_processes(node, emulator)
            if cleanup['errors']:
                raise RuntimeError('Emulator cleanup failed: ' + ','.join(cleanup['errors']))


def main(argv=None):
    parser = argparse.ArgumentParser(description='Run offline 11-scenario lifecycle acceptance matrix')
    parser.add_argument('--backend', choices=('auto', 'in-memory', 'emulator'), default='auto')
    args = parser.parse_args(argv)
    child_env = validate_environment(os.environ)
    backend = select_backend(args.backend, os.environ)
    if backend == 'emulator':
        output, returncode, _ = run_with_emulator(child_env, os.environ)
    else:
        output, returncode, _ = run_in_memory(child_env)
    summary, cases = parse_tap(output, returncode)
    print(json.dumps({
        'backend': backend,
        'scope': 'offline-synthetic-no-cloud-calls',
        'results': summary,
        'cases': cases,
    }, indent=2))
    if not summary['complete']:
        sys.stderr.write(output)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
