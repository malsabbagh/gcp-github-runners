"""Offline mocked unit tests for scripts/bootstrap_app.py."""
from __future__ import annotations

import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / 'scripts' / 'bootstrap_app.py'

SYNTHETIC_WEBHOOK_SECRET = 'whsec_synthetic_test_value_NEVER_LOG_OR_WRITE_123456'
SYNTHETIC_PEM = (
    '-----BEGIN RSA PRIVATE KEY-----\n'
    'MIIEowIBAAKCAQEAsyntheticTestKeyMaterialNEVERLOGORWRITE0000001\n'
    'MIIEowIBAAKCAQEAsyntheticTestKeyMaterialNEVERLOGORWRITE0000002\n'
    '-----END RSA PRIVATE KEY-----\n'
)


def load_bootstrap_app():
    spec = importlib.util.spec_from_file_location('bootstrap_app', SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


BOOTSTRAP = load_bootstrap_app()


class _FakeResponse:
    def __init__(self, body: bytes):
        self._body = body

    def read(self, amt: int = -1) -> bytes:
        return self._body if amt < 0 else self._body[:amt]

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class _FakeOpener:
    def __init__(self, payload: dict | None = None, *, error: Exception | None = None):
        self.payload = payload
        self.error = error
        self.requests: list[urllib.request.Request] = []

    def open(self, request: urllib.request.Request, timeout: int = 30):
        self.requests.append(request)
        if self.error is not None:
            raise self.error
        return _FakeResponse(json.dumps(self.payload).encode('utf-8'))


def _http_get(url: str) -> tuple[int, str, dict]:
    try:
        with urllib.request.urlopen(url, timeout=5) as resp:
            return resp.status, resp.read().decode('utf-8'), dict(resp.headers)
    except urllib.error.HTTPError as err:
        with err:
            return err.code, err.read().decode('utf-8'), dict(err.headers)


class BootstrapAppManifestTests(unittest.TestCase):
    def test_manifest_least_privilege_permissions_and_events(self):
        manifest = BOOTSTRAP.build_manifest(
            app_name='my-runner-app',
            app_url='https://github.com/example/workload',
            webhook_url='https://controller.example.invalid/webhook',
            redirect_url='http://127.0.0.1:43210/callback?state=abcdefghijklmnop',
        )
        self.assertEqual(manifest['default_permissions'], {'administration': 'write', 'metadata': 'read'})
        self.assertEqual(manifest['default_events'], ['workflow_job'])
        self.assertEqual(
            manifest['hook_attributes'],
            {'url': 'https://controller.example.invalid/webhook', 'active': True},
        )
        self.assertFalse(manifest['public'])
        self.assertFalse(manifest['request_oauth_on_install'])

    def test_manifest_rejects_insecure_webhook_and_non_loopback_redirect(self):
        with self.assertRaises(ValueError):
            BOOTSTRAP.build_manifest(
                app_name='app',
                app_url='https://github.com/example',
                webhook_url='http://controller.example.invalid/webhook',
                redirect_url='http://127.0.0.1:1234/callback?state=abcdefghijklmnop',
            )
        with self.assertRaises(ValueError):
            BOOTSTRAP.build_manifest(
                app_name='app',
                app_url='https://github.com/example',
                webhook_url='https://user:pass@controller.example.invalid/webhook',
                redirect_url='http://127.0.0.1:1234/callback?state=abcdefghijklmnop',
            )
        with self.assertRaises(ValueError):
            BOOTSTRAP.build_manifest(
                app_name='app',
                app_url='https://github.com/example',
                webhook_url='https://controller.example.invalid/webhook',
                redirect_url='http://0.0.0.0:1234/callback?state=abcdefghijklmnop',
            )

    def test_org_vs_personal_manifest_action_url_and_html_escape(self):
        self.assertEqual(BOOTSTRAP.manifest_action_url(), 'https://github.com/settings/apps/new')
        self.assertEqual(
            BOOTSTRAP.manifest_action_url('my-org'),
            'https://github.com/organizations/my-org/settings/apps/new',
        )
        with self.assertRaises(ValueError):
            BOOTSTRAP.manifest_action_url('../bad')
        page = BOOTSTRAP.render_manifest_page(
            action_url=BOOTSTRAP.manifest_action_url('my-org'),
            manifest={'name': 'a"b<c>', 'default_events': ['workflow_job']},
        )
        self.assertIn('action="https://github.com/organizations/my-org/settings/apps/new"', page)
        self.assertIn('id="manifest-form"', page)
        self.assertNotIn('<c>', page)
        self.assertIn('&lt;c&gt;', page)
        self.assertIn('method="post"', page)
        self.assertIn('Continue to GitHub', page)
        self.assertIn('.submit()', page)
        with self.assertRaises(ValueError):
            BOOTSTRAP.render_manifest_page(action_url='https://evil.example.invalid/', manifest={})

    def test_state_generation_and_constant_time_verification(self):
        state = BOOTSTRAP.generate_state()
        self.assertGreaterEqual(len(state), 32)
        self.assertTrue(BOOTSTRAP.verify_state(state, state))
        self.assertFalse(BOOTSTRAP.verify_state(state + 'x', state))
        self.assertFalse(BOOTSTRAP.verify_state('', state))
        self.assertFalse(BOOTSTRAP.verify_state(None, state))


class LoopbackServerTests(unittest.TestCase):
    def test_binds_strictly_to_loopback_and_random_port(self):
        with BOOTSTRAP.LoopbackManifestServer(
            app_name='test-app',
            app_url='https://github.com/example/repo',
            webhook_url='https://controller.example.invalid/webhook',
        ) as server:
            self.assertEqual(server.host, '127.0.0.1')
            self.assertGreater(server.port, 0)
            self.assertTrue(server.start_url.startswith(f'http://127.0.0.1:{server.port}/'))
            self.assertIn(f'state={urllib.parse.quote(server.state, safe="")}', server.redirect_url)
            status, body, headers = _http_get(server.start_url)
            self.assertEqual(status, 200)
            self.assertEqual(headers.get('Cache-Control'), 'no-store')
            self.assertIn('https://github.com/settings/apps/new', body)
            self.assertIn('workflow_job', body)

            status_404, _, _ = _http_get(f'http://127.0.0.1:{server.port}/unknown')
            self.assertEqual(status_404, 404)

    def test_rejects_missing_and_tampered_state_then_accepts_valid_state(self):
        with BOOTSTRAP.LoopbackManifestServer(
            app_name='test-app',
            app_url='https://github.com/example/repo',
            webhook_url='https://controller.example.invalid/webhook',
        ) as server:
            base = f'http://127.0.0.1:{server.port}/callback'
            # Missing state -> 400
            status, _, _ = _http_get(f'{base}?code=valid_code_1')
            self.assertEqual(status, 400)
            self.assertIsNone(server.received_code)

            # Tampered state -> 403
            status, _, _ = _http_get(f'{base}?code=valid_code_2&state=tampered-state')
            self.assertEqual(status, 403)
            self.assertIsNone(server.received_code)

            # Duplicate differing state -> 403
            status, _, _ = _http_get(f'{base}?code=valid_code_3&state={server.state}&state=evil')
            self.assertEqual(status, 403)
            self.assertIsNone(server.received_code)

            # Missing code with valid state -> 400
            status, _, _ = _http_get(f'{base}?state={server.state}')
            self.assertEqual(status, 400)
            self.assertIsNone(server.received_code)

            # Invalid code syntax with valid state -> 400
            status, _, _ = _http_get(f'{base}?state={server.state}&code=bad!code')
            self.assertEqual(status, 400)
            self.assertIsNone(server.received_code)

            # Valid state + code -> 200
            status, body, _ = _http_get(f'{base}?state={server.state}&code=good_code_123')
            self.assertEqual(status, 200)
            self.assertIn('Callback Received', body)
            self.assertEqual(server.wait_for_code(timeout=1), 'good_code_123')

            # Second callback -> 409
            status, _, _ = _http_get(f'{base}?state={server.state}&code=second_code')
            self.assertEqual(status, 409)
            self.assertEqual(server.received_code, 'good_code_123')


class ConversionAndSecretsTests(unittest.TestCase):
    def test_exchange_manifest_code_posts_to_github_api_and_sanitizes_errors(self):
        opener = _FakeOpener(payload={
            'id': 987654,
            'slug': 'example-runner-app',
            'owner': {'login': 'example-org'},
            'webhook_secret': SYNTHETIC_WEBHOOK_SECRET,
            'pem': SYNTHETIC_PEM,
        })
        result = BOOTSTRAP.exchange_manifest_code('one_time_code_abc', opener=opener)
        self.assertEqual(result['id'], '987654')
        self.assertEqual(result['webhook_secret'], SYNTHETIC_WEBHOOK_SECRET)
        self.assertEqual(result['pem'], SYNTHETIC_PEM)
        self.assertEqual(result['owner_login'], 'example-org')
        self.assertEqual(len(opener.requests), 1)
        req = opener.requests[0]
        self.assertEqual(req.full_url, 'https://api.github.com/app-manifests/one_time_code_abc/conversions')
        self.assertEqual(req.get_method(), 'POST')
        self.assertEqual(req.get_header('Accept'), 'application/vnd.github+json')

        # HTTP error does not leak code or body
        err_opener = _FakeOpener(error=urllib.error.HTTPError(
            'https://api.github.com/app-manifests/secret_code/conversions',
            422,
            'Unprocessable',
            {},
            io.BytesIO(SYNTHETIC_WEBHOOK_SECRET.encode('utf-8')),
        ))
        with self.assertRaises(ValueError) as ctx:
            BOOTSTRAP.exchange_manifest_code('secret_code', opener=err_opener)
        self.assertIn('HTTP 422', str(ctx.exception))
        self.assertNotIn(SYNTHETIC_WEBHOOK_SECRET, str(ctx.exception))
        self.assertNotIn('secret_code', str(ctx.exception))

    def test_parse_secret_version_reference_formats_and_rejections(self):
        self.assertEqual(
            BOOTSTRAP.parse_secret_version_reference(
                json.dumps({'name': 'projects/123456789/secrets/github-webhook/versions/7'}),
                project_id='example-proj',
                secret_name='github-webhook',
            ),
            'projects/example-proj/secrets/github-webhook/versions/7',
        )
        self.assertEqual(
            BOOTSTRAP.parse_secret_version_reference(
                'Created version [12] of the secret [github-app-key].',
                project_id='example-proj',
                secret_name='github-app-key',
            ),
            'projects/example-proj/secrets/github-app-key/versions/12',
        )
        for bad in ('', 'latest', 'projects/example-proj/secrets/foo/versions/latest', '0', 'not a version'):
            with self.assertRaises(ValueError):
                BOOTSTRAP.parse_secret_version_reference(bad, project_id='example-proj', secret_name='foo')

    def test_add_secret_version_pipes_via_stdin_only(self):
        calls = []

        def fake_run(cmd, *, input, stdout, stderr, check):
            calls.append((cmd, input))
            return subprocess.CompletedProcess(
                cmd,
                0,
                stdout=json.dumps({'name': 'projects/99999/secrets/github-webhook/versions/3'}).encode('utf-8'),
                stderr=b'',
            )

        ref = BOOTSTRAP.add_secret_version(
            project_id='example-proj',
            secret_name='github-webhook',
            secret_value=SYNTHETIC_WEBHOOK_SECRET,
            run_fn=fake_run,
        )
        self.assertEqual(ref, 'projects/example-proj/secrets/github-webhook/versions/3')
        cmd, stdin_bytes = calls[0]
        self.assertEqual(
            cmd[:7],
            ['gcloud', 'secrets', 'versions', 'add', 'github-webhook', '--project=example-proj', '--data-file=-'],
        )
        self.assertEqual(stdin_bytes, SYNTHETIC_WEBHOOK_SECRET.encode('utf-8'))
        self.assertNotIn(SYNTHETIC_WEBHOOK_SECRET, ' '.join(cmd))

        def failing_run(cmd, *, input, stdout, stderr, check):
            return subprocess.CompletedProcess(cmd, 1, stdout=b'', stderr=input)

        with self.assertRaises(ValueError) as ctx:
            BOOTSTRAP.add_secret_version(
                project_id='example-proj',
                secret_name='github-webhook',
                secret_value=SYNTHETIC_WEBHOOK_SECRET,
                run_fn=failing_run,
            )
        self.assertNotIn(SYNTHETIC_WEBHOOK_SECRET, str(ctx.exception))


class EndToEndMockedFlowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'terraform').mkdir(parents=True)

    def test_end_to_end_headless_flow_mode_0600_no_secret_leak_and_preset(self):
        opener = _FakeOpener(payload={
            'id': 424242,
            'slug': 'example-app',
            'owner': {'login': 'example-org'},
            'webhook_secret': SYNTHETIC_WEBHOOK_SECRET,
            'pem': SYNTHETIC_PEM,
        })
        gcloud_calls = []

        def fake_gcloud(cmd, *, input, stdout, stderr, check):
            gcloud_calls.append((cmd, input))
            version = len(gcloud_calls)
            secret_name = cmd[4]
            return subprocess.CompletedProcess(
                cmd,
                0,
                stdout=json.dumps({
                    'name': f'projects/111111/secrets/{secret_name}/versions/{version}',
                }).encode('utf-8'),
                stderr=b'',
            )

        out = io.StringIO()
        result_box = {}

        def run_cli():
            result_box['rc'] = BOOTSTRAP.run_bootstrap_app(
                [
                    '--project', 'example-proj',
                    '--webhook-url', 'https://controller.example.invalid/webhook',
                    '--org', 'example-org',
                    '--repo', 'runner-workload',
                    '--no-browser',
                    '--preset', 'fast-and-heavy',
                    '--callback-timeout', '5',
                ],
                root=self.root,
                opener=opener,
                run_fn=fake_gcloud,
                out=out,
            )

        worker = threading.Thread(target=run_cli)
        worker.start()

        # Poll printed output until the loopback URL appears.
        import time
        start_url = None
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            text = out.getvalue()
            for line in text.splitlines():
                if line.startswith('http://127.0.0.1:'):
                    start_url = line.strip()
                    break
            if start_url:
                break
            time.sleep(0.02)
        self.assertIsNotNone(start_url)

        # Fetch manifest form and extract redirect_url + state.
        status, form_html, _ = _http_get(start_url)
        self.assertEqual(status, 200)
        import html as html_lib
        import re
        match = re.search(r'name="manifest" value="([^"]+)"', form_html)
        self.assertIsNotNone(match)
        manifest = json.loads(html_lib.unescape(match.group(1)))
        self.assertEqual(manifest['default_permissions'], {'administration': 'write', 'metadata': 'read'})
        self.assertEqual(manifest['default_events'], ['workflow_job'])
        redirect_url = manifest['redirect_url']

        # First send a tampered state; verify 403 and zero conversion calls.
        parsed = urllib.parse.urlsplit(redirect_url)
        bad_url = f'{parsed.scheme}://{parsed.netloc}{parsed.path}?state=wrong&code=bad_code'
        bad_status, _, _ = _http_get(bad_url)
        self.assertEqual(bad_status, 403)
        self.assertEqual(len(opener.requests), 0)

        # Now send valid callback redirect.
        sep = '&' if parsed.query else '?'
        ok_status, _, _ = _http_get(f'{redirect_url}{sep}code=valid_conversion_code')
        self.assertEqual(ok_status, 200)

        worker.join(timeout=5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(result_box.get('rc'), 0)

        # Assert gcloud received webhook_secret and pem strictly via stdin.
        self.assertEqual(len(gcloud_calls), 2)
        self.assertEqual(gcloud_calls[0][1], SYNTHETIC_WEBHOOK_SECRET.encode('utf-8'))
        self.assertEqual(gcloud_calls[1][1], SYNTHETIC_PEM.encode('utf-8'))
        self.assertEqual(gcloud_calls[0][0][4], 'github-webhook')
        self.assertEqual(gcloud_calls[1][0][4], 'github-app-key')

        # Assert terraform.tfvars written with mode 0600 and zero secrets.
        tfvars_path = self.root / 'terraform' / 'terraform.tfvars'
        self.assertTrue(tfvars_path.exists())
        if os.name == 'posix':
            self.assertEqual(stat.S_IMODE(tfvars_path.stat().st_mode), 0o600)
        tfvars = tfvars_path.read_text(encoding='utf-8')
        self.assertIn('github_app_id = "424242"', tfvars)
        self.assertIn('webhook_secret_version = "projects/example-proj/secrets/github-webhook/versions/1"', tfvars)
        self.assertIn('github_app_private_key_secret_version = "projects/example-proj/secrets/github-app-key/versions/2"', tfvars)
        self.assertIn('repository_owner = "example-org"', tfvars)
        self.assertIn('repository_name = "runner-workload"', tfvars)
        self.assertIn('max_runner_vms = 1', tfvars)
        self.assertIn('scheduler_paused = true', tfvars)
        self.assertIn('runtime_readiness = {}', tfvars)
        # Preset fast-and-heavy scaffold present.
        self.assertIn('runner_profiles', tfvars)
        self.assertIn('default = {', tfvars)
        self.assertIn('heavy = {', tfvars)
        self.assertIn('arm64 = {', tfvars)
        self.assertIn('gcp-fast', tfvars)
        self.assertIn('gcp-heavy', tfvars)

        # Ensure secret material never touched tfvars or stdout.
        stdout_text = out.getvalue()
        for artifact in (tfvars, stdout_text):
            self.assertNotIn(SYNTHETIC_WEBHOOK_SECRET, artifact)
            self.assertNotIn('BEGIN RSA PRIVATE KEY', artifact)
            self.assertNotIn('syntheticTestKeyMaterial', artifact)

        # Ensure no stray temp files remain in terraform/.
        self.assertEqual([p.name for p in (self.root / 'terraform').iterdir()], ['terraform.tfvars'])

    def test_overwrite_refused_without_clean_and_allowed_with_clean(self):
        tfvars_path = self.root / 'terraform' / 'terraform.tfvars'
        tfvars_path.write_text('existing = true\n', encoding='utf-8')

        with self.assertRaises(ValueError) as ctx:
            BOOTSTRAP.write_tfvars_atomic(tfvars_path, 'new = true\n', overwrite=False)
        self.assertIn('--clean', str(ctx.exception))
        self.assertEqual(tfvars_path.read_text(encoding='utf-8'), 'existing = true\n')

        with self.assertRaises(ValueError):
            BOOTSTRAP.run_bootstrap_app(
                [
                    '--project', 'example-proj',
                    '--webhook-url', 'https://controller.example.invalid/webhook',
                    '--no-browser',
                ],
                root=self.root,
                opener=_FakeOpener(payload={}),
                run_fn=lambda *a, **kw: None,
                out=io.StringIO(),
            )

        BOOTSTRAP.write_tfvars_atomic(tfvars_path, 'new = true\n', overwrite=True)
        self.assertEqual(tfvars_path.read_text(encoding='utf-8'), 'new = true\n')
        if os.name == 'posix':
            self.assertEqual(stat.S_IMODE(tfvars_path.stat().st_mode), 0o600)

    def test_overwrite_refused_for_symlink_without_clean(self):
        if os.name != 'posix':
            return
        decoy = self.root / 'decoy.tfvars'
        decoy.write_text('decoy = true\n', encoding='utf-8')
        tfvars_path = self.root / 'terraform' / 'terraform.tfvars'
        tfvars_path.symlink_to(decoy)
        with self.assertRaises(ValueError):
            BOOTSTRAP.write_tfvars_atomic(tfvars_path, 'new = true\n', overwrite=False)
        self.assertEqual(decoy.read_text(encoding='utf-8'), 'decoy = true\n')

    def test_assert_no_secrets_in_text_blocks_partial_leak(self):
        with self.assertRaises(ValueError):
            BOOTSTRAP.assert_no_secrets_in_text(
                f'prefix {SYNTHETIC_WEBHOOK_SECRET} suffix',
                [SYNTHETIC_WEBHOOK_SECRET],
            )
        pem_line = SYNTHETIC_PEM.splitlines()[1]
        with self.assertRaises(ValueError):
            BOOTSTRAP.assert_no_secrets_in_text(f'leak={pem_line}', [SYNTHETIC_PEM])


if __name__ == '__main__':
    unittest.main()
