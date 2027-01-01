#!/usr/bin/env python3
"""Guided local loopback GitHub App Manifest CLI (stdlib-only).

Binds strictly to 127.0.0.1 on an ephemeral port, verifies a cryptographic
CSRF state nonce via hmac.compare_digest before exchanging the one-time
manifest conversion code, pipes webhook_secret and PEM private key directly
to gcloud Secret Manager via stdin, and atomically writes mode-0600
terraform/terraform.tfvars containing only numbered secret version references
and portable placeholders.
"""
from __future__ import annotations

import argparse
import hmac
import html
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

DEFAULT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_WEBHOOK_SECRET_NAME = 'github-webhook'
DEFAULT_APP_KEY_SECRET_NAME = 'github-app-key'
DEFAULT_REGION = 'us-central1'
DEFAULT_ZONE = 'us-central1-a'
DEFAULT_BRANCH = 'main'
DEFAULT_APP_NAME = 'gcp-github-runners-app'
DEFAULT_CONTROLLER_ARCHIVE_PATH = '../dist/controller.zip'
GITHUB_API_BASE = 'https://api.github.com'
GITHUB_API_VERSION = '2022-11-28'
MAX_SAFE_INT = 9007199254740991
PRESETS = ('fast-and-heavy',)
MAX_CONVERSION_RESPONSE_BYTES = 65536
DEFAULT_CALLBACK_TIMEOUT_SECONDS = 300

_PROJECT_ID_RE = re.compile(r'^[a-z][a-z0-9-]{4,28}[a-z0-9]$')
_SECRET_NAME_RE = re.compile(r'^[A-Za-z0-9_-]{1,255}$')
_GITHUB_OWNER_RE = re.compile(r'^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$')
_GITHUB_REPO_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$')
_NUMERIC_ID_RE = re.compile(r'^[1-9][0-9]{0,15}$')
_ADMIN_SUBJECT_RE = re.compile(r'^[1-9][0-9]{5,30}$')
_REGION_RE = re.compile(r'^[a-z]+(?:-[a-z]+)+[0-9]$')
_ZONE_RE = re.compile(r'^[a-z]+(?:-[a-z]+)+[0-9]-[a-z]$')
_CODE_RE = re.compile(r'^[A-Za-z0-9_-]{1,256}$')
_VERSION_FULL_RE = re.compile(
    r'projects/[A-Za-z0-9-]+/secrets/[A-Za-z0-9_-]{1,255}/versions/([1-9][0-9]{0,17})(?:\b|$)'
)
_VERSION_CREATED_RE = re.compile(r'Created version \[([1-9][0-9]{0,17})\]')
_VERSION_BARE_RE = re.compile(r'^([1-9][0-9]{0,17})$')
_SECRET_REF_CANONICAL_RE = re.compile(
    r'^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/secrets/[A-Za-z0-9_-]{1,255}/versions/[1-9][0-9]{0,17}$'
)


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def hcl_string(value: str) -> str:
    """Serialize a literal string safely for HCL without interpolation."""
    return json.dumps(value.replace('${', '$${').replace('%{', '%%{'))


def _reject_control_chars(value: str, label: str) -> None:
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
        raise ValueError(f'Invalid {label}: control characters are not allowed.')


def validate_project_id(value: str) -> str:
    if not isinstance(value, str) or not _PROJECT_ID_RE.fullmatch(value):
        raise ValueError('Invalid GCP project ID.')
    return value


def validate_secret_name(value: str) -> str:
    if not isinstance(value, str) or not _SECRET_NAME_RE.fullmatch(value):
        raise ValueError('Invalid Secret Manager secret name.')
    return value


def validate_github_owner(value: str, label: str = 'owner') -> str:
    if not isinstance(value, str) or not _GITHUB_OWNER_RE.fullmatch(value):
        raise ValueError(f'Invalid GitHub {label}.')
    return value


def validate_github_repo(value: str) -> str:
    if not isinstance(value, str) or not _GITHUB_REPO_RE.fullmatch(value):
        raise ValueError('Invalid GitHub repository name.')
    return value


def validate_numeric_id(value: str | int, label: str) -> str:
    if isinstance(value, bool):
        raise ValueError(f'Invalid {label}: expected positive integer.')
    text = str(value).strip()
    if not _NUMERIC_ID_RE.fullmatch(text) or int(text) > MAX_SAFE_INT:
        raise ValueError(f'Invalid {label}: expected positive safe numeric ID.')
    return text


def validate_https_url(value: str, label: str = 'URL') -> str:
    if not isinstance(value, str) or not value or any(ch.isspace() for ch in value):
        raise ValueError(f'Invalid {label}: canonical HTTPS URL required.')
    _reject_control_chars(value, label)
    parsed = urllib.parse.urlsplit(value)
    if (
        parsed.scheme != 'https'
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.fragment
    ):
        raise ValueError(f'Invalid {label}: canonical HTTPS URL required.')
    return value


def manifest_action_url(org: str | None = None) -> str:
    """Return the GitHub App Manifest creation POST URL for an org or personal account."""
    if org is not None:
        validated = validate_github_owner(org, label='org')
        return f'https://github.com/organizations/{validated}/settings/apps/new'
    return 'https://github.com/settings/apps/new'


def generate_state() -> str:
    """Generate a cryptographic CSRF state nonce."""
    return secrets.token_urlsafe(32)


def verify_state(candidate: str | None, expected: str) -> bool:
    """Constant-time verification of the callback CSRF state nonce."""
    if not isinstance(candidate, str) or not isinstance(expected, str) or not candidate or not expected:
        return False
    return hmac.compare_digest(candidate.encode('utf-8'), expected.encode('utf-8'))


def build_manifest(
    *,
    app_name: str,
    app_url: str,
    webhook_url: str,
    redirect_url: str,
) -> dict:
    """Build a least-privilege GitHub App Manifest for one-job Spot runners."""
    if not isinstance(app_name, str) or not app_name.strip() or len(app_name.strip()) > 34:
        raise ValueError('Invalid GitHub App name (1-34 characters required).')
    _reject_control_chars(app_name, 'app_name')
    validated_app_url = validate_https_url(app_url, label='app_url')
    validated_webhook_url = validate_https_url(webhook_url, label='webhook_url')
    parsed_redirect = urllib.parse.urlsplit(redirect_url)
    if (
        parsed_redirect.scheme != 'http'
        or parsed_redirect.hostname != '127.0.0.1'
        or not parsed_redirect.port
        or parsed_redirect.path != '/callback'
        or 'state=' not in parsed_redirect.query
    ):
        raise ValueError('redirect_url must point to http://127.0.0.1:<port>/callback with state.')
    return {
        'name': app_name.strip(),
        'url': validated_app_url,
        'redirect_url': redirect_url,
        'public': False,
        'request_oauth_on_install': False,
        'hook_attributes': {
            'url': validated_webhook_url,
            'active': True,
        },
        'default_permissions': {
            'administration': 'write',
            'metadata': 'read',
        },
        'default_events': ['workflow_job'],
    }


def render_manifest_page(*, action_url: str, manifest: dict) -> str:
    """Render minimal loopback HTML page with auto-submitting and clickable manifest form."""
    parsed = urllib.parse.urlsplit(action_url)
    if parsed.scheme != 'https' or parsed.hostname != 'github.com' or parsed.username or parsed.password:
        raise ValueError('Manifest form action URL must target https://github.com.')
    nonce = secrets.token_urlsafe(16)
    escaped_action = html.escape(action_url, quote=True)
    escaped_manifest = html.escape(json.dumps(manifest, separators=(',', ':')), quote=True)
    return (
        '<!doctype html>\n'
        '<html lang="en">\n'
        '<head>\n'
        '  <meta charset="utf-8">\n'
        '  <title>Create GitHub App from Manifest</title>\n'
        f'  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
        f'script-src \'nonce-{nonce}\'; form-action https://github.com; style-src \'unsafe-inline\'">\n'
        '</head>\n'
        '<body>\n'
        '  <h1>Create GitHub App</h1>\n'
        '  <p>Submitting least-privilege GitHub App manifest '
        '(<code>administration: write</code>, <code>metadata: read</code>, '
        'event: <code>workflow_job</code>).</p>\n'
        f'  <form id="manifest-form" method="post" action="{escaped_action}">\n'
        f'    <input type="hidden" name="manifest" value="{escaped_manifest}">\n'
        '    <button type="submit">Continue to GitHub</button>\n'
        '  </form>\n'
        f'  <script nonce="{nonce}">\n'
        '    document.getElementById("manifest-form").submit();\n'
        '  </script>\n'
        '</body>\n'
        '</html>\n'
    )


class LoopbackManifestServer:
    """Loopback-only HTTP server serving the manifest form and validating callback state."""

    def __init__(
        self,
        *,
        app_name: str,
        app_url: str,
        webhook_url: str,
        org: str | None = None,
        state: str | None = None,
    ) -> None:
        self.state = generate_state() if state is None else state
        if not isinstance(self.state, str) or len(self.state) < 16:
            raise ValueError('CSRF state nonce must be at least 16 characters.')
        self.action_url = manifest_action_url(org)
        self._event = threading.Event()
        self._lock = threading.Lock()
        self.received_code: str | None = None
        self.rejected_count = 0
        self._thread: threading.Thread | None = None

        owner = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                # Suppress access logs so one-time codes and state are never printed.
                return

            def _send(self, status: int, body: str, content_type: str = 'text/plain; charset=utf-8') -> None:
                data = body.encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type', content_type)
                self.send_header('Content-Length', str(len(data)))
                self.send_header('Cache-Control', 'no-store')
                self.send_header('X-Content-Type-Options', 'nosniff')
                self.send_header('Referrer-Policy', 'no-referrer')
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self) -> None:  # noqa: N802
                parsed = urllib.parse.urlsplit(self.path)
                if parsed.path == '/':
                    page = render_manifest_page(action_url=owner.action_url, manifest=owner.manifest)
                    self._send(200, page, 'text/html; charset=utf-8')
                    return
                if parsed.path != '/callback':
                    self._send(404, 'Not found.\n')
                    return
                query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
                states = query.get('state')
                if not states:
                    with owner._lock:
                        owner.rejected_count += 1
                    self._send(400, 'Missing callback state.\n')
                    return
                if len(states) != 1 or not verify_state(states[0], owner.state):
                    with owner._lock:
                        owner.rejected_count += 1
                    self._send(403, 'State validation failed.\n')
                    return
                codes = query.get('code')
                if not codes or len(codes) != 1:
                    with owner._lock:
                        owner.rejected_count += 1
                    self._send(400, 'Missing callback code.\n')
                    return
                code = codes[0]
                if not _CODE_RE.fullmatch(code):
                    with owner._lock:
                        owner.rejected_count += 1
                    self._send(400, 'Invalid callback code.\n')
                    return
                with owner._lock:
                    if owner.received_code is not None:
                        self._send(409, 'Callback already processed.\n')
                        return
                    owner.received_code = code
                self._send(
                    200,
                    '<!doctype html><html lang="en"><head><meta charset="utf-8">'
                    '<title>Manifest Received</title></head><body>'
                    '<h1>GitHub App Manifest Callback Received</h1>'
                    '<p>You may close this tab and return to your terminal.</p>'
                    '</body></html>\n',
                    'text/html; charset=utf-8',
                )
                owner._event.set()

            def do_POST(self) -> None:  # noqa: N802
                self._send(405, 'Method not allowed.\n')

        # Validate manifest inputs before binding the loopback socket so invalid
        # CLI arguments never leak an open port, and close on any post-bind error.
        build_manifest(
            app_name=app_name,
            app_url=app_url,
            webhook_url=webhook_url,
            redirect_url='http://127.0.0.1:1/callback?state=preflight',
        )
        # Strictly bind to loopback IPv4 on an ephemeral port (0).
        self._httpd = http.server.HTTPServer(('127.0.0.1', 0), _Handler)
        try:
            self.host, self.port = self._httpd.server_address[:2]
            self.start_url = f'http://127.0.0.1:{self.port}/'
            encoded_state = urllib.parse.quote(self.state, safe='')
            self.redirect_url = f'http://127.0.0.1:{self.port}/callback?state={encoded_state}'
            self.manifest = build_manifest(
                app_name=app_name,
                app_url=app_url,
                webhook_url=webhook_url,
                redirect_url=self.redirect_url,
            )
        except Exception:
            self._httpd.server_close()
            raise

    def serve_in_thread(self) -> threading.Thread:
        if self._thread is None:
            self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
            self._thread.start()
        return self._thread

    def wait_for_code(self, timeout: float = DEFAULT_CALLBACK_TIMEOUT_SECONDS) -> str:
        if not self._event.wait(timeout=timeout):
            raise ValueError('Timed out waiting for GitHub App manifest callback.')
        with self._lock:
            if self.received_code is None:
                raise ValueError('No valid manifest callback code received.')
            return self.received_code

    def close(self) -> None:
        if self._thread is not None:
            self._httpd.shutdown()
            self._thread.join(timeout=5)
            self._thread = None
        self._httpd.server_close()

    def __enter__(self) -> 'LoopbackManifestServer':
        self.serve_in_thread()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()


def exchange_manifest_code(
    code: str,
    *,
    opener=None,
    api_base: str = GITHUB_API_BASE,
    timeout: int = 30,
) -> dict:
    """Exchange a one-time GitHub App Manifest code for App ID and credentials."""
    if not isinstance(code, str) or not _CODE_RE.fullmatch(code):
        raise ValueError('Invalid manifest conversion code.')
    base = validate_https_url(api_base, label='api_base').rstrip('/')
    target = f'{base}/app-manifests/{urllib.parse.quote(code, safe="")}/conversions'
    request = urllib.request.Request(
        target,
        data=b'',
        method='POST',
        headers={
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': GITHUB_API_VERSION,
            'User-Agent': 'gcp-github-runners-bootstrap-app',
        },
    )
    active_opener = opener if opener is not None else urllib.request.build_opener(_NoRedirects())
    try:
        with active_opener.open(request, timeout=timeout) as response:
            raw = response.read(MAX_CONVERSION_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as error:
        raise ValueError(f'GitHub manifest conversion failed with HTTP {error.code}.') from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise ValueError('GitHub manifest conversion request failed.') from None
    if len(raw) > MAX_CONVERSION_RESPONSE_BYTES:
        raise ValueError('GitHub manifest conversion response exceeded maximum size.')
    try:
        payload = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ValueError('GitHub manifest conversion returned invalid JSON.') from None
    if not isinstance(payload, dict):
        raise ValueError('GitHub manifest conversion returned unexpected payload.')
    app_id = validate_numeric_id(payload.get('id'), label='github_app_id')
    webhook_secret = payload.get('webhook_secret')
    pem = payload.get('pem')
    if not isinstance(webhook_secret, str) or not webhook_secret.strip():
        raise ValueError('GitHub manifest conversion response is missing webhook_secret.')
    if not isinstance(pem, str) or 'PRIVATE KEY' not in pem:
        raise ValueError('GitHub manifest conversion response is missing PEM private key.')
    owner_obj = payload.get('owner')
    owner_login = owner_obj.get('login') if isinstance(owner_obj, dict) and isinstance(owner_obj.get('login'), str) else None
    slug = payload.get('slug') if isinstance(payload.get('slug'), str) else None
    return {
        'id': app_id,
        'webhook_secret': webhook_secret,
        'pem': pem,
        'slug': slug,
        'owner_login': owner_login,
    }


def parse_secret_version_reference(output: str, *, project_id: str, secret_name: str) -> str:
    """Extract only the numeric version reference from gcloud stdout."""
    validate_project_id(project_id)
    validate_secret_name(secret_name)
    if not isinstance(output, str) or not output.strip():
        raise ValueError('Unable to parse numeric Secret Manager version reference.')
    text = output.strip()
    version_num: str | None = None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        parsed = None
    if isinstance(parsed, dict) and isinstance(parsed.get('name'), str):
        match = _VERSION_FULL_RE.search(parsed['name'])
        if match:
            version_num = match.group(1)
    if version_num is None:
        match = _VERSION_FULL_RE.search(text) or _VERSION_CREATED_RE.search(text) or _VERSION_BARE_RE.fullmatch(text)
        if match:
            version_num = match.group(1)
    if version_num is None:
        raise ValueError('Unable to parse numeric Secret Manager version reference.')
    ref = f'projects/{project_id}/secrets/{secret_name}/versions/{version_num}'
    if not _SECRET_REF_CANONICAL_RE.fullmatch(ref):
        raise ValueError('Parsed Secret Manager version reference is invalid.')
    return ref


def add_secret_version(
    *,
    project_id: str,
    secret_name: str,
    secret_value: str,
    run_fn=None,
) -> str:
    """Pipe a secret directly via stdin to gcloud secrets versions add."""
    validate_project_id(project_id)
    validate_secret_name(secret_name)
    if not isinstance(secret_value, str) or not secret_value:
        raise ValueError(f'Secret value for {secret_name} cannot be empty.')
    if run_fn is None:
        gcloud_bin = shutil.which('gcloud')
        if gcloud_bin is None:
            raise ValueError('Missing prerequisite: gcloud')
        runner = subprocess.run
    else:
        gcloud_bin = 'gcloud'
        runner = run_fn
    cmd = [
        gcloud_bin,
        'secrets',
        'versions',
        'add',
        secret_name,
        f'--project={project_id}',
        '--data-file=-',
        '--format=json',
    ]
    try:
        result = runner(
            cmd,
            input=secret_value.encode('utf-8'),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
    except OSError:
        raise ValueError(f'Failed to invoke gcloud for secret {secret_name}.') from None
    if result.returncode != 0:
        raise ValueError(f'gcloud failed to add version for secret {secret_name} (exit {result.returncode}).')
    stdout = result.stdout.decode('utf-8', errors='replace') if isinstance(result.stdout, (bytes, bytearray)) else str(result.stdout or '')
    return parse_secret_version_reference(stdout, project_id=project_id, secret_name=secret_name)


def store_app_secrets(
    *,
    project_id: str,
    conversion: dict,
    webhook_secret_name: str = DEFAULT_WEBHOOK_SECRET_NAME,
    app_key_secret_name: str = DEFAULT_APP_KEY_SECRET_NAME,
    run_fn=None,
) -> tuple[str, str]:
    """Store webhook_secret and PEM private key in Secret Manager via stdin only."""
    webhook_ref = add_secret_version(
        project_id=project_id,
        secret_name=webhook_secret_name,
        secret_value=conversion['webhook_secret'],
        run_fn=run_fn,
    )
    app_key_ref = add_secret_version(
        project_id=project_id,
        secret_name=app_key_secret_name,
        secret_value=conversion['pem'],
        run_fn=run_fn,
    )
    return webhook_ref, app_key_ref


def render_fast_and_heavy_preset(project_id: str) -> str:
    """Scaffold a ready-to-review runner_profiles HCL block for fast-and-heavy pools."""
    validate_project_id(project_id)
    fast_image = f'projects/{project_id}/global/images/REPLACE_WITH_FAST_WORKER_IMAGE'
    heavy_image = f'projects/{project_id}/global/images/REPLACE_WITH_HEAVY_WORKER_IMAGE'
    arm64_image = f'projects/{project_id}/global/images/REPLACE_WITH_ARM64_WORKER_IMAGE'
    lines = [
        '',
        '# Preset: fast-and-heavy (review image resources and uncomment when runner_profiles is enabled)',
        '# runner_profiles = {',
        '#   default = {',
        '#     runners_per_vm      = 4',
        '#     machine_type        = "e2-standard-4"',
        '#     routing_label       = "gcp-fast"',
        '#     required_labels     = ["self-hosted", "gcp-fast"]',
        '#     registered_labels   = ["self-hosted", "linux", "x64", "gcp-fast"]',
        '#     max_vms             = 2',
        '#     worker_disk_size_gb = 30',
        f'#     worker_image        = {hcl_string(fast_image)}',
        '#   }',
        '#   heavy = {',
        '#     runners_per_vm      = 1',
        '#     machine_type        = "e2-standard-8"',
        '#     routing_label       = "gcp-heavy"',
        '#     required_labels     = ["self-hosted", "gcp-heavy"]',
        '#     registered_labels   = ["self-hosted", "linux", "x64", "gcp-heavy"]',
        '#     max_vms             = 1',
        '#     worker_disk_size_gb = 60',
        f'#     worker_image        = {hcl_string(heavy_image)}',
        '#   }',
        '#   # Optional ARM64 pool (enable after baking an arm64 worker image):',
        '#   # arm64 = {',
        '#   #   runners_per_vm      = 2',
        '#   #   machine_type        = "t2a-standard-2"',
        '#   #   routing_label       = "gcp-arm64"',
        '#   #   required_labels     = ["self-hosted", "gcp-arm64"]',
        '#   #   registered_labels   = ["self-hosted", "linux", "arm64", "gcp-arm64"]',
        '#   #   max_vms             = 1',
        '#   #   worker_disk_size_gb = 30',
        f'#   #   worker_image        = {hcl_string(arm64_image)}',
        '#   # }',
        '# }',
    ]
    return '\n'.join(lines) + '\n'


def render_tfvars(
    *,
    project_id: str,
    app_id: str,
    webhook_secret_version: str,
    app_key_secret_version: str,
    region: str = DEFAULT_REGION,
    zone: str = DEFAULT_ZONE,
    repository_owner: str = 'REPLACE_WITH_REPO_OWNER',
    repository_name: str = 'REPLACE_WITH_REPO_NAME',
    repository_branch: str = DEFAULT_BRANCH,
    worker_image: str | None = None,
    builder_image: str | None = None,
    controller_archive_path: str = DEFAULT_CONTROLLER_ARCHIVE_PATH,
    function_build_service_account: str | None = None,
    installation_id: str = 'REPLACE_WITH_INSTALLATION_ID',
    repository_id: str = 'REPLACE_WITH_REPOSITORY_ID',
    admin_subject: str = 'REPLACE_WITH_ADMIN_SUBJECT',
    preset: str | None = None,
) -> str:
    """Render non-secret terraform.tfvars using numbered secret version references only."""
    validate_project_id(project_id)
    validated_app_id = validate_numeric_id(app_id, label='github_app_id')
    if not _REGION_RE.fullmatch(region):
        raise ValueError('Invalid GCP region.')
    if not _ZONE_RE.fullmatch(zone):
        raise ValueError('Invalid GCP zone.')
    if not _SECRET_REF_CANONICAL_RE.fullmatch(webhook_secret_version):
        raise ValueError('Invalid webhook_secret_version reference.')
    if not _SECRET_REF_CANONICAL_RE.fullmatch(app_key_secret_version):
        raise ValueError('Invalid github_app_private_key_secret_version reference.')
    if not webhook_secret_version.startswith(f'projects/{project_id}/secrets/'):
        raise ValueError('webhook_secret_version must belong to the target project.')
    if not app_key_secret_version.startswith(f'projects/{project_id}/secrets/'):
        raise ValueError('github_app_private_key_secret_version must belong to the target project.')
    if installation_id != 'REPLACE_WITH_INSTALLATION_ID':
        installation_id = validate_numeric_id(installation_id, label='github_app_installation_id')
    if repository_id != 'REPLACE_WITH_REPOSITORY_ID':
        repository_id = validate_numeric_id(repository_id, label='github_repository_id')
    if admin_subject != 'REPLACE_WITH_ADMIN_SUBJECT' and not _ADMIN_SUBJECT_RE.fullmatch(admin_subject):
        raise ValueError('Invalid admin_subject.')
    if preset is not None and preset not in PRESETS:
        raise ValueError(f'Unsupported preset: {preset}')

    resolved_worker_image = worker_image or f'projects/{project_id}/global/images/REPLACE_WITH_WORKER_IMAGE'
    resolved_builder_image = (
        builder_image
        or 'example.invalid/build/provisioner@sha256:0000000000000000000000000000000000000000000000000000000000000000'
    )
    resolved_builder_sa = (
        function_build_service_account
        or f'function-builder@{project_id}.iam.gserviceaccount.com'
    )

    lines = [
        '# Generated by scripts/bootstrap_app.py. Never commit operator tfvars.',
        '# Replace any REPLACE_WITH_* placeholders before running terraform plan.',
        f'project_id = {hcl_string(project_id)}',
        f'region = {hcl_string(region)}',
        f'zone = {hcl_string(zone)}',
        f'repository_owner = {hcl_string(repository_owner)}',
        f'repository_name = {hcl_string(repository_name)}',
        f'repository_branch = {hcl_string(repository_branch)}',
        f'worker_image = {hcl_string(resolved_worker_image)}',
        f'builder_image = {hcl_string(resolved_builder_image)}',
        f'controller_archive_path = {hcl_string(controller_archive_path)}',
        f'function_build_service_account = {hcl_string(resolved_builder_sa)}',
        f'webhook_secret_version = {hcl_string(webhook_secret_version)}',
        f'github_app_private_key_secret_version = {hcl_string(app_key_secret_version)}',
        f'github_app_id = {hcl_string(validated_app_id)}',
        f'github_app_installation_id = {hcl_string(installation_id)}',
        f'github_repository_id = {hcl_string(repository_id)}',
        f'admin_subject = {hcl_string(admin_subject)}',
        'max_runner_vms = 1',
        '# Conservative defaults remain paused/false until qualification evidence is reviewed.',
        'scheduler_paused = true',
        'runtime_readiness = {}',
    ]
    content = '\n'.join(lines) + '\n'
    if preset == 'fast-and-heavy':
        content += render_fast_and_heavy_preset(project_id)
    return content


def assert_no_secrets_in_text(text: str, secret_values: list[str]) -> None:
    """Defense-in-depth check ensuring no secret material appears in rendered output."""
    for secret in secret_values:
        if not secret:
            continue
        if secret in text:
            raise ValueError('Refusing to write output containing secret material.')
        for line in secret.splitlines():
            stripped = line.strip()
            if len(stripped) >= 16 and stripped in text:
                raise ValueError('Refusing to write output containing secret material.')


def write_tfvars_atomic(path: Path, content: str, *, overwrite: bool = False) -> None:
    """Atomically write UTF-8 text with POSIX mode 0600 and O_NOFOLLOW protection."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    if (target.exists() or target.is_symlink()) and not overwrite:
        raise ValueError('terraform.tfvars exists; pass --clean to overwrite it.')
    temp_name = f'.{target.name}.{secrets.token_hex(8)}.tmp'
    temp_path = target.parent / temp_name
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if os.name == 'posix':
        flags |= getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(temp_path, flags, 0o600)
    unlink_temp = True
    try:
        if os.name == 'posix' and hasattr(os, 'fchmod'):
            os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            fd = -1
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        if overwrite:
            os.replace(temp_path, target)
            unlink_temp = False
        else:
            try:
                os.link(temp_path, target)
            except FileExistsError:
                raise ValueError('terraform.tfvars exists; pass --clean to overwrite it.') from None
    finally:
        if fd != -1:
            os.close(fd)
        if unlink_temp:
            temp_path.unlink(missing_ok=True)
    if os.name == 'posix':
        os.chmod(target, 0o600)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog='bootstrap_app.py',
        description='Guided local loopback GitHub App Manifest bootstrap CLI.',
    )
    parser.add_argument('--project', required=True, help='Target GCP project ID.')
    parser.add_argument('--webhook-url', required=True, help='Deployed HTTPS controller /webhook URL.')
    parser.add_argument('--org', help='Optional GitHub organization slug for org-owned App creation.')
    parser.add_argument('--owner', help='GitHub repository owner for terraform.tfvars.')
    parser.add_argument('--repo', help='GitHub repository name for terraform.tfvars.')
    parser.add_argument('--branch', default=DEFAULT_BRANCH, help='Repository branch (default: main).')
    parser.add_argument('--app-name', default=DEFAULT_APP_NAME, help='GitHub App name (1-34 characters).')
    parser.add_argument('--app-url', help='HTTPS homepage URL for the GitHub App.')
    parser.add_argument('--region', default=DEFAULT_REGION, help='GCP region (default: us-central1).')
    parser.add_argument('--zone', default=DEFAULT_ZONE, help='GCP zone (default: us-central1-a).')
    parser.add_argument(
        '--webhook-secret-name',
        default=DEFAULT_WEBHOOK_SECRET_NAME,
        help='Secret Manager secret name for the webhook HMAC payload.',
    )
    parser.add_argument(
        '--app-key-secret-name',
        default=DEFAULT_APP_KEY_SECRET_NAME,
        help='Secret Manager secret name for the GitHub App PEM private key.',
    )
    parser.add_argument('--installation-id', help='Optional verified numeric GitHub App installation ID.')
    parser.add_argument('--repository-id', help='Optional verified numeric GitHub repository ID.')
    parser.add_argument('--admin-subject', help='Optional verified numeric administrator OIDC subject.')
    parser.add_argument('--worker-image', help='Optional exact worker image resource.')
    parser.add_argument('--builder-image', help='Optional SHA256-pinned builder image.')
    parser.add_argument('--function-build-service-account', help='Optional function build service account email.')
    parser.add_argument(
        '--controller-archive-path',
        default=DEFAULT_CONTROLLER_ARCHIVE_PATH,
        help='Path to screened controller deployment ZIP.',
    )
    parser.add_argument('--preset', choices=PRESETS, help='Optional runner_profiles HCL preset scaffold.')
    parser.add_argument('--clean', action='store_true', help='Overwrite an existing terraform/terraform.tfvars.')
    parser.add_argument('--no-browser', action='store_true', help='Headless mode: print the local URL instead of opening a browser.')
    parser.add_argument(
        '--callback-timeout',
        type=float,
        default=DEFAULT_CALLBACK_TIMEOUT_SECONDS,
        help='Seconds to wait for the loopback manifest callback.',
    )
    return parser


def run_bootstrap_app(
    argv: list[str] | None = None,
    *,
    root: Path | None = None,
    opener=None,
    run_fn=None,
    browser_open=None,
    out=None,
    err=None,
) -> int:
    """Execute the guided loopback GitHub App Manifest flow."""
    stdout = sys.stdout if out is None else out
    parser = _build_parser()
    args = parser.parse_args(argv)

    project_id = validate_project_id(args.project)
    webhook_url = validate_https_url(args.webhook_url, label='webhook_url')
    org = validate_github_owner(args.org, label='org') if args.org else None
    repo_owner = validate_github_owner(args.owner, label='owner') if args.owner else org
    repo_name = validate_github_repo(args.repo) if args.repo else None
    webhook_secret_name = validate_secret_name(args.webhook_secret_name)
    app_key_secret_name = validate_secret_name(args.app_key_secret_name)

    app_url = args.app_url
    if app_url is None:
        if repo_owner and repo_name:
            app_url = f'https://github.com/{repo_owner}/{repo_name}'
        elif repo_owner:
            app_url = f'https://github.com/{repo_owner}'
        else:
            app_url = 'https://github.com/apps'
    app_url = validate_https_url(app_url, label='app_url')

    repo_root = DEFAULT_ROOT if root is None else Path(root)
    tfvars_path = repo_root / 'terraform' / 'terraform.tfvars'
    if (tfvars_path.exists() or tfvars_path.is_symlink()) and not args.clean:
        raise ValueError('terraform.tfvars exists; pass --clean to overwrite it.')

    open_browser = webbrowser.open if browser_open is None else browser_open

    with LoopbackManifestServer(
        app_name=args.app_name,
        app_url=app_url,
        webhook_url=webhook_url,
        org=org,
    ) as server:
        if args.no_browser:
            print(f'Open this local URL in your browser to create the GitHub App:\n{server.start_url}', file=stdout, flush=True)
        else:
            print(f'Opening local GitHub App manifest form: {server.start_url}', file=stdout, flush=True)
            open_browser(server.start_url)
        code = server.wait_for_code(timeout=args.callback_timeout)

    conversion = exchange_manifest_code(code, opener=opener)
    webhook_ref, app_key_ref = store_app_secrets(
        project_id=project_id,
        conversion=conversion,
        webhook_secret_name=webhook_secret_name,
        app_key_secret_name=app_key_secret_name,
        run_fn=run_fn,
    )
    resolved_owner = repo_owner or conversion.get('owner_login') or 'REPLACE_WITH_REPO_OWNER'
    content = render_tfvars(
        project_id=project_id,
        app_id=conversion['id'],
        webhook_secret_version=webhook_ref,
        app_key_secret_version=app_key_ref,
        region=args.region,
        zone=args.zone,
        repository_owner=resolved_owner,
        repository_name=repo_name or 'REPLACE_WITH_REPO_NAME',
        repository_branch=args.branch,
        worker_image=args.worker_image,
        builder_image=args.builder_image,
        controller_archive_path=args.controller_archive_path,
        function_build_service_account=args.function_build_service_account,
        installation_id=args.installation_id or 'REPLACE_WITH_INSTALLATION_ID',
        repository_id=args.repository_id or 'REPLACE_WITH_REPOSITORY_ID',
        admin_subject=args.admin_subject or 'REPLACE_WITH_ADMIN_SUBJECT',
        preset=args.preset,
    )
    assert_no_secrets_in_text(content, [conversion['webhook_secret'], conversion['pem']])
    write_tfvars_atomic(tfvars_path, content, overwrite=args.clean)

    print(
        f'Created mode-0600 terraform/terraform.tfvars for GitHub App ID {conversion["id"]}.',
        file=stdout,
        flush=True,
    )
    print(f'Webhook secret version reference: {webhook_ref}', file=stdout, flush=True)
    print(f'App key secret version reference: {app_key_ref}', file=stdout, flush=True)
    print('Review placeholders and run terraform plan deliberately. No secrets were written to disk.', file=stdout, flush=True)
    return 0


def main(argv: list[str] | None = None, *, root: Path | None = None) -> int:
    return run_bootstrap_app(argv, root=root)


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except ValueError as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
    except (OSError, subprocess.CalledProcessError):
        print('GitHub App manifest bootstrap failed. No credentials or provider responses are printed.', file=sys.stderr)
        raise SystemExit(1)
