#!/usr/bin/env python3
"""Unified stdlib Python CLI for local operator setup and configuration.

Local helpers generate ignored configuration inputs (mode 0600 on POSIX) and
never deploy infrastructure or print secret values or provider responses.
"""
import argparse
import base64
import getpass
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import urllib.parse

DEFAULT_ROOT = Path(__file__).resolve().parents[1]

DEPLOY_REJECT_MESSAGE = (
    'Direct deployment is unsupported. Terraform owns controller deployment; '
    'review terraform plan before applying it.'
)

SETUP_FIELDS = (
    ('project_id', 'Google Cloud project ID'),
    ('region', 'Region'),
    ('zone', 'Zone'),
    ('repository_owner', 'GitHub repository owner'),
    ('repository_name', 'GitHub repository name'),
    ('repository_branch', 'Repository branch'),
    ('worker_image', 'Exact worker image resource (projects/.../global/images/...)'),
    ('builder_image', 'Builder image pinned to @sha256 digest'),
    ('function_build_service_account', 'Existing function deployment builder service account email'),
    ('controller_archive_path', 'Path to assembled controller deployment ZIP'),
    ('webhook_secret_version', 'Numbered webhook Secret Manager version reference'),
    ('github_app_private_key_secret_version', 'Numbered GitHub App private key Secret Manager version reference'),
    ('github_app_id', 'GitHub App ID'),
    ('github_app_installation_id', 'GitHub App installation ID'),
    ('github_repository_id', 'Verified GitHub repository numeric ID'),
    ('runner_group_id', 'Verified repository runner group ID'),
    ('admin_subject', 'Verified numeric administrator OIDC subject'),
)

RUNTIME_KEYS = set('''GOOGLE_CLOUD_PROJECT DEFAULT_ZONE RUNNER_ZONES_JSON INSTANCE_TEMPLATE_NAME MAX_RUNNER_VMS RUNNERS_PER_VM
FIRESTORE_DATABASE_ID VM_CREATION_TIMEOUT_SECONDS GITHUB_WEBHOOK_SECRET_VERSION GITHUB_APP_PRIVATE_KEY_VERSION
BUILDER_IMAGE WORKER_SERVICE_ACCOUNT WORKER_SERVICE_ACCOUNT_UNIQUE_ID ALLOCATION_BROKER_URL GITHUB_REPO_OWNER
GITHUB_REPO_NAME CLOUDBUILD_SERVICE_ACCOUNT RUNNER_LABELS_JSON REQUIRED_RUNNER_LABELS_B64 RUNNER_ROUTING_LABEL
GITHUB_APP_ID GITHUB_APP_INSTALLATION_ID GITHUB_REPOSITORY_ID RUNNER_GROUP_ID JIT_RELEASE_WINDOW_MS CONTROLLER_AUDIENCE
ADMIN_SERVICE_ACCOUNT_UNIQUE_ID SCHEDULER_SERVICE_ACCOUNT_UNIQUE_ID WEBHOOK_ENABLED MANAGEMENT_ENABLED SCHEDULED_ENABLED
JIT_PROVIDER_LIFETIME_QUALIFIED APPROVED_QUIESCENCE DISPATCH_ENABLED WORKER_DRAIN_QUALIFIED WORKER_STOP_QUALIFIED
BOOTSTRAP_TTL_MS RECONCILIATION_BATCH_SIZE PILOT_WORKER_MAX_RUNTIME_SECONDS
PROVISIONING_TRANSPORT PROVISIONER_URL CLOUD_TASKS_QUEUE_PATH CONTROLLER_SERVICE_ACCOUNT ALLOWED_REPOS_JSON RUNNER_PROFILES_JSON
GITHUB_ORG_LOGIN GITHUB_ORG_ID ORG_ADMISSION_MODE ORG_RUNNER_REGISTRATION GCS_BUILD_CACHE_BUCKET WORKER_EGRESS_MODE'''.split())


def hcl_string(value: str) -> str:
    """Serialize a literal string safely for HCL without interpolation."""
    return json.dumps(value.replace('${', '$${').replace('%{', '%%{'))


def write_restricted_file(path: Path, content: str, *, exclusive: bool = False) -> None:
    """Write UTF-8 text atomically with mode 0600 on POSIX."""
    path.parent.mkdir(parents=True, exist_ok=True)
    flags = os.O_WRONLY | os.O_CREAT | (os.O_EXCL if exclusive else os.O_TRUNC)
    if os.name == 'posix':
        flags |= getattr(os, 'O_NOFOLLOW', 0)
    descriptor = os.open(path, flags, 0o600)
    if os.name == 'posix' and hasattr(os, 'fchmod'):
        try:
            os.fchmod(descriptor, 0o600)
        except Exception:
            os.close(descriptor)
            raise
    with os.fdopen(descriptor, 'w', encoding='utf-8') as handle:
        handle.write(content)
    if os.name == 'posix':
        os.chmod(path, 0o600)


def _sanitize_stderr(stderr: str | None) -> str:
    if not stderr:
        return ''
    for line in stderr.splitlines():
        cleaned = line.strip()
        if not cleaned:
            continue
        cleaned = re.sub(r'https?://\S+', '[redacted-url]', cleaned)
        cleaned = re.sub(r'(?i)(bearer|token|secret|password|key)\s*[:=]\s*\S+', r'\1=[redacted]', cleaned)
        cleaned = re.sub(r'\x1b\[[0-9;]*m', '', cleaned)
        return cleaned[:160]
    return ''


def _prompt_line(prompt: str, *, secret: bool = False, input_fn=None) -> str:
    if input_fn is not None:
        return input_fn(prompt)
    if sys.stdin.isatty():
        if secret:
            return getpass.getpass(prompt)
        return input(prompt)
    line = sys.stdin.readline()
    if not line:
        return ''
    return line.rstrip('\r\n')


def read_secret_reference(prompt: str, default_value: str | None = None, *, input_fn=None) -> str:
    """Read a secret version reference without echoing an existing default."""
    label = f'{prompt} [***masked***]: ' if default_value else f'{prompt}: '
    value = _prompt_line(label, secret=True, input_fn=input_fn)
    if value == '' and default_value is not None:
        value = default_value
    if not value:
        raise ValueError('Secret reference is required')
    if not value.strip():
        raise ValueError('Secret reference cannot be whitespace')
    return value


def reject_deploy_flag(argv: list[str]) -> None:
    for token in argv:
        low = token.lower()
        if low in ('--deploy', '-deploy') or low.startswith(('--deploy=', '--deploy:', '-deploy=', '-deploy:')):
            raise ValueError(DEPLOY_REJECT_MESSAGE)


def _resolve_root(root: Path | None) -> Path:
    return DEFAULT_ROOT if root is None else Path(root)


def _resolve_cli(name: str) -> str:
    resolved = shutil.which(name)
    if resolved is None and name == 'python3':
        resolved = shutil.which('python')
    if resolved is None:
        raise ValueError(f'Missing prerequisite: {name}')
    return resolved


def run_check_prerequisites(argv: list[str] | None = None) -> int:
    """Inspect local CLI availability and minimum runtimes without cloud calls."""
    if argv:
        reject_deploy_flag(argv)
        raise ValueError('check-prerequisites accepts no arguments.')
    missing = 0
    for cli in ('git', 'node', 'npm', 'python3', 'terraform', 'gcloud', 'gh'):
        if cli == 'python3' and shutil.which('python3') is None and shutil.which('python') is not None:
            print('python3: available (via python)')
            continue
        if shutil.which(cli) is not None:
            print(f'{cli}: available')
        else:
            print(f'{cli}: missing')
            missing = 1
    node_bin = shutil.which('node')
    if node_bin is not None:
        result = subprocess.run(
            [node_bin, '-p', 'Number(process.versions.node.split(".")[0])'],
            capture_output=True,
            text=True,
        )
        try:
            major = int(result.stdout.strip())
        except ValueError:
            major = 0
        if result.returncode != 0 or major < 24:
            print('Node.js 24 or newer is required.')
            missing = 1
    if sys.version_info < (3, 10):
        print('Python 3.10 or newer is required.')
        missing = 1
    return missing


def render_tfvars(values: dict[str, str]) -> str:
    lines = []
    for key, _label in SETUP_FIELDS:
        raw = values.get(key, '')
        if not raw or not raw.strip():
            raise ValueError(f'Required input: {key}')
        lines.append(f'{key} = {hcl_string(raw)}')
    return '\n'.join(lines) + '\n'


def run_setup(argv: list[str], *, allow_clean_flag: bool = False, root: Path | None = None, input_fn=None) -> int:
    """Generate ignored terraform/terraform.tfvars with mode 0600."""
    reject_deploy_flag(argv)
    parser = argparse.ArgumentParser(prog='operator_cli.py setup-clean' if allow_clean_flag else 'operator_cli.py setup')
    if allow_clean_flag:
        parser.add_argument('--overwrite', action='store_true', help='Explicitly replace an existing terraform.tfvars.')
    args = parser.parse_args(argv)
    overwrite = bool(allow_clean_flag and args.overwrite)
    tfvars_path = _resolve_root(root) / 'terraform' / 'terraform.tfvars'
    if tfvars_path.exists() and not overwrite:
        raise ValueError('terraform.tfvars exists; edit it deliberately or move it aside first.')
    values: dict[str, str] = {}
    for key, label in SETUP_FIELDS:
        raw = _prompt_line(f'{label}: ', secret=False, input_fn=input_fn)
        if not raw or not raw.strip():
            raise ValueError(f'Required input: {key}')
        values[key] = raw
    content = render_tfvars(values)
    try:
        write_restricted_file(tfvars_path, content, exclusive=not overwrite)
    except FileExistsError:
        raise ValueError('terraform.tfvars exists; edit it deliberately or move it aside first.') from None
    print('Created ignored terraform/terraform.tfvars with restrictive permissions.')
    print('Review it, then run terraform init and terraform plan deliberately. Nothing was deployed.')
    return 0


def run_sync_terraform_config(argv: list[str], *, root: Path | None = None) -> int:
    """Export only non-secret runtime settings from Terraform; deployment is rejected."""
    reject_deploy_flag(argv)
    parser = argparse.ArgumentParser(prog='operator_cli.py sync-terraform-config')
    parser.add_argument('--powershell', action='store_true')
    args = parser.parse_args(argv)
    repo_root = _resolve_root(root)
    try:
        result = subprocess.run(
            [_resolve_cli('terraform'), f'-chdir={repo_root / "terraform"}', 'output', '-json', 'infrastructure_config'],
            check=True,
            capture_output=True,
            text=True,
        )
    except subprocess.CalledProcessError as error:
        detail = _sanitize_stderr(error.stderr)
        message = f'Terraform output command failed: {detail}' if detail else 'Terraform output command failed.'
        raise ValueError(message) from None
    try:
        cfg = json.loads(result.stdout)
    except json.JSONDecodeError:
        raise ValueError('Terraform infrastructure_config output is not valid JSON.') from None
    env = cfg.get('runtime_environment')
    if not isinstance(env, dict) or not env:
        raise ValueError('Terraform infrastructure_config.runtime_environment is required; use the current Terraform module.')
    runners_per_vm = env.get('RUNNERS_PER_VM')
    if not isinstance(runners_per_vm, str) or not re.fullmatch(r'[1-9][0-9]*', runners_per_vm) or not 1 <= int(runners_per_vm) <= 16:
        raise ValueError('RUNNERS_PER_VM must be an integer from 1 to 16.')
    for key, value in env.items():
        if key not in RUNTIME_KEYS or not isinstance(value, str) or chr(0) in value or '\n' in value or '\r' in value:
            raise ValueError('Invalid runtime environment entry.')
        # Secret *references* are allowed; plaintext authentication material is not.
        if re.search(r'(TOKEN|PASSWORD|PRIVATE_KEY|SECRET|API_KEY)$', key):
            raise ValueError('Plaintext authentication settings cannot be exported.')
    labels = cfg.get('required_runner_labels')
    if labels is not None:
        env['REQUIRED_RUNNER_LABELS_B64'] = base64.b64encode(
            json.dumps(labels, separators=(',', ':')).encode('utf-8')
        ).decode('ascii')
    destination = repo_root / 'cloud-functions' / 'webhook-handler'
    destination.mkdir(parents=True, exist_ok=True)
    shell = destination / ('.env.terraform.ps1' if args.powershell else '.env.terraform')
    lines = []
    for key, value in sorted(env.items()):
        if args.powershell:
            lines.append('$env:' + key + "='" + value.replace("'", "''") + "'")
        elif key == 'REQUIRED_RUNNER_LABELS_B64':
            lines.append(f'export {key}="{value}"')
        else:
            lines.append(f'export {key}={shlex.quote(value)}')
    # JSON is valid YAML and preserves commas in label arrays safely.
    envfile = destination / '.env.terraform.yaml'
    for path, content in [(shell, '\n'.join(lines) + '\n'), (envfile, json.dumps(env, indent=2) + '\n')]:
        write_restricted_file(path, content, exclusive=False)
    print('Generated local runtime configuration (secret references only).')
    print(DEPLOY_REJECT_MESSAGE)
    return 0


def _validate_webhook_url(url: str) -> None:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('A deployed HTTPS webhook_url output is required.')


def run_setup_webhook(argv: list[str], *, root: Path | None = None, input_fn=None) -> int:
    """Register the deployed HTTPS workflow_job webhook without printing secrets or responses."""
    reject_deploy_flag(argv)
    parser = argparse.ArgumentParser(prog='operator_cli.py setup-webhook')
    parser.add_argument(
        '--org',
        help='Register an organization-level workflow_job webhook at orgs/<org>/hooks.',
    )
    args = parser.parse_args(argv)
    terraform_bin = _resolve_cli('terraform')
    gh_bin = _resolve_cli('gh')
    repo_root = _resolve_root(root)
    try:
        url_proc = subprocess.run(
            [terraform_bin, f'-chdir={repo_root / "terraform"}', 'output', '-raw', 'webhook_url'],
            check=True,
            capture_output=True,
            text=True,
        )
    except subprocess.CalledProcessError as error:
        detail = _sanitize_stderr(error.stderr)
        message = f'Terraform webhook_url output failed: {detail}' if detail else 'Terraform webhook_url output failed.'
        raise ValueError(message) from None
    url = url_proc.stdout.strip()
    if not url:
        raise ValueError('A deployed HTTPS webhook_url output is required.')
    _validate_webhook_url(url)
    if args.org is not None:
        org = args.org
        if not re.fullmatch(r'[A-Za-z0-9-]{1,39}', org):
            raise ValueError('Invalid organization login.')
        endpoint = f'orgs/{org}/hooks'
        success_message = 'GitHub organization workflow_job webhook registered.'
    else:
        owner = _prompt_line('GitHub repository owner: ', secret=False, input_fn=input_fn)
        repo = _prompt_line('GitHub repository name: ', secret=False, input_fn=input_fn)
        if not re.fullmatch(r'[A-Za-z0-9-]+', owner) or not re.fullmatch(r'[A-Za-z0-9_.-]+', repo):
            raise ValueError('Invalid repository coordinates.')
        endpoint = f'repos/{owner}/{repo}/hooks'
        success_message = 'GitHub workflow_job webhook registered.'
    secret = _prompt_line('Webhook secret matching the deployed secret version: ', secret=True, input_fn=input_fn)
    if not secret or not secret.strip():
        raise ValueError('Webhook secret is required.')
    payload = json.dumps({
        'name': 'web',
        'active': True,
        'events': ['workflow_job'],
        'config': {
            'url': url,
            'content_type': 'json',
            'secret': secret,
            'insecure_ssl': '0',
        },
    })
    # Pipe via stdin and suppress stdout/stderr because responses can contain credentials.
    result = subprocess.run(
        [gh_bin, 'api', '--method', 'POST', endpoint, '--input', '-'],
        input=payload,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if result.returncode != 0:
        raise ValueError('GitHub webhook registration failed.')
    print(success_message)
    return 0


def run_prepare_destroy_plan(argv: list[str], *, root: Path | None = None) -> int:
    """Create a reviewable ignored terraform/destroy.tfplan without applying it."""
    reject_deploy_flag(argv)
    if argv:
        raise ValueError('This command only prepares a destroy plan and accepts no arguments.')
    terraform_bin = _resolve_cli('terraform')
    repo_root = _resolve_root(root)
    previous_umask = os.umask(0o077) if os.name == 'posix' else None
    try:
        subprocess.run(
            [terraform_bin, f'-chdir={repo_root / "terraform"}', 'plan', '-destroy', '-out=destroy.tfplan'],
            check=True,
        )
    except subprocess.CalledProcessError as error:
        raise ValueError(f'Terraform destroy plan failed (exit {error.returncode}); review Terraform diagnostics above.') from None
    finally:
        if previous_umask is not None:
            os.umask(previous_umask)
    print('Prepared ignored terraform/destroy.tfplan. Review ownership, active workers and retained data before separately approving/applying it.')
    return 0


def run_bootstrap_app(argv: list[str], *, root: Path | None = None) -> int:
    """Delegate GitHub App manifest bootstrap to scripts/bootstrap_app.py."""
    reject_deploy_flag(argv)
    import importlib.util
    spec = importlib.util.spec_from_file_location('bootstrap_app', Path(__file__).resolve().parent / 'bootstrap_app.py')
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module.run_bootstrap_app(argv, root=root)


def run_management(argv: list[str], *, root: Path | None = None) -> int:
    """Delegate management requests to scripts/management.py."""
    reject_deploy_flag(argv)
    script = _resolve_root(root) / 'scripts' / 'management.py'
    result = subprocess.run([sys.executable, str(script), *argv])
    return result.returncode


def main(argv: list[str] | None = None, *, root: Path | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] in ('-h', '--help'):
        print(
            'usage: operator_cli.py {check-prerequisites,setup,setup-clean,'
            'sync-terraform-config,setup-webhook,bootstrap-app,prepare-destroy-plan,management} [args...]'
        )
        return 0
    command, rest = args[0], args[1:]
    if command == 'check-prerequisites':
        return run_check_prerequisites(rest)
    if command == 'setup':
        return run_setup(rest, allow_clean_flag=False, root=root)
    if command == 'setup-clean':
        return run_setup(rest, allow_clean_flag=True, root=root)
    if command == 'sync-terraform-config':
        return run_sync_terraform_config(rest, root=root)
    if command == 'setup-webhook':
        return run_setup_webhook(rest, root=root)
    if command == 'bootstrap-app':
        return run_bootstrap_app(rest, root=root)
    if command == 'prepare-destroy-plan':
        return run_prepare_destroy_plan(rest, root=root)
    if command == 'management':
        return run_management(rest, root=root)
    raise ValueError(f'Unknown operator command: {command}')


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (ValueError, KeyError, OSError, json.JSONDecodeError, subprocess.CalledProcessError) as error:
        # Provider output can contain sensitive data. Report only controlled messages.
        print(str(error) if isinstance(error, ValueError) else 'Operator command failed.', file=sys.stderr)
        raise SystemExit(1)
