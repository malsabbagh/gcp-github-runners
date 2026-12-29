"""PowerShell thin wrapper syntax and smoke tests (cross-platform with pwsh)."""
import base64
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
CONFIG = dict(
    project_id="synthetic",
    zone="synthetic-a",
    instance_template_name="generated-template-abc",
    max_runner_vms=2,
    runner_count=8,
    webhook_handler_service_account="example-project",
    cloudbuild_service_account="example-project",
    github_repo_owner="example",
    github_repo_name="repo",
    machine_type="e2-medium",
    region="us-central1",
    webhook_handler_name="runner-webhook",
    service_accounts={"controller": "example-project"},
    required_runner_labels=["self-hosted", "linux"],
    runtime_environment={
        "GOOGLE_CLOUD_PROJECT": "synthetic",
        "DEFAULT_ZONE": "synthetic-a",
        "INSTANCE_TEMPLATE_NAME": "generated-template-abc",
        "MAX_RUNNER_VMS": "2",
        "RUNNERS_PER_VM": "1",
        "GITHUB_REPO_OWNER": "example",
        "GITHUB_REPO_NAME": "repo",
        "GITHUB_WEBHOOK_SECRET_VERSION": "projects/synthetic/secrets/github-webhook/versions/1",
        "CLOUDBUILD_SERVICE_ACCOUNT": "example-project",
    },
)
URL = "https://example.invalid/managed-trigger?key=synthetic-key&secret=synthetic%26secret"


def require_pwsh() -> str:
    runtime = os.environ.get("POWERSHELL_BIN") or shutil.which("pwsh")
    if not runtime:
        raise AssertionError("PowerShell (pwsh) is required for tests/powershell.")
    return runtime


class PowerShellWrapperTests(unittest.TestCase):
    def setUp(self):
        self.pwsh = require_pwsh()
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for path in ["scripts", "terraform", "cloud-functions/webhook-handler", "bin"]:
            (self.root / path).mkdir(parents=True)
        for name in [
            "operator_cli.py",
            "check-prerequisites.ps1",
            "setup.ps1",
            "setup-webhook.ps1",
            "sync-terraform-config.ps1",
            "sync-terraform-config.py",
        ]:
            shutil.copyfile(ROOT / "scripts" / name, self.root / "scripts" / name)
        (self.root / "terraform/main.tf").touch()
        self.env = dict(
            os.environ,
            PATH=str(self.root / "bin") + os.pathsep + os.environ["PATH"],
            FIXTURE_ROOT=str(self.root),
            FIXTURE_URL=URL,
            FIXTURE_CONFIG=json.dumps(CONFIG),
        )
        self.cli(
            "terraform",
            "import os,sys\n"
            "if 'infrastructure_config' in sys.argv: print(os.environ['FIXTURE_CONFIG'])\n"
            "elif 'webhook_url' in sys.argv: print(os.environ['FIXTURE_URL'])\n"
            "else: print('managed-trigger')",
        )
        self.cli(
            "gh",
            "import os,sys\n"
            "from pathlib import Path\n"
            "if 'api' in sys.argv:\n"
            " Path(os.environ['FIXTURE_ROOT']+'/request.json').write_text(sys.stdin.read())\n"
            " print('credential-bearing synthetic response')\n"
            " sys.exit(int(os.environ.get('FIXTURE_GH_EXIT','0')))\n",
        )
        self.cli("git", "pass")
        self.cli("node", "print(24)")
        self.cli("npm", "pass")
        self.cli("gcloud", "pass")

    def cli(self, name: str, body: str):
        script_path = self.root / "bin" / (f"{name}.py" if os.name == "nt" else name)
        script_path.write_text("#!/usr/bin/env python3\n" + body + "\n", encoding="utf-8")
        if os.name == "nt":
            cmd_path = self.root / "bin" / f"{name}.cmd"
            cmd_path.write_text(f'@echo off\r\n"{sys.executable}" "{script_path}" %*\r\n', encoding="utf-8")
        else:
            script_path.chmod(0o755)

    def run_ps1(self, name: str, *args: str, input: str = ""):
        return subprocess.run(
            [self.pwsh, "-NoLogo", "-NoProfile", "-File", str(self.root / "scripts" / name), *args],
            env=self.env,
            cwd=self.root / "terraform",
            input=input,
            text=True,
            capture_output=True,
            timeout=20,
        )

    def test_powershell_scripts_parse(self):
        checker = self.root / "parse.ps1"
        checker.write_text(
            "$failures = 0\n"
            "foreach ($path in $args) {\n"
            "  $tokens = $null; $errors = $null\n"
            "  $null = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)\n"
            "  foreach ($e in $errors) { Write-Output ($path + ': ' + $e.Message); $failures++ }\n"
            "}\n"
            "exit $failures\n",
            encoding="utf-8",
        )
        files = sorted((ROOT / "scripts").glob("*.ps1"))
        self.assertTrue(files)
        result = subprocess.run(
            [self.pwsh, "-NoLogo", "-NoProfile", "-File", str(checker), *map(str, files)],
            text=True,
            capture_output=True,
            timeout=20,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_check_prerequisites_wrapper(self):
        result = self.run_ps1("check-prerequisites.ps1")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("terraform: available", result.stdout)

    def test_setup_wrapper_creates_tfvars_and_rejects_deploy(self):
        rejected = self.run_ps1("setup.ps1", "-Deploy")
        self.assertNotEqual(rejected.returncode, 0)
        self.assertIn("Direct deployment is unsupported", rejected.stdout + rejected.stderr)
        result = self.run_ps1("setup.ps1", input="\n".join(["synthetic"] * 17) + "\n")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        tfvars = self.root / "terraform/terraform.tfvars"
        self.assertTrue(tfvars.is_file())
        self.assertIn('project_id = "synthetic"', tfvars.read_text(encoding="utf-8"))

    def test_sync_wrapper_preserves_contract_and_rejects_deploy(self):
        rejected = self.run_ps1("sync-terraform-config.ps1", "-Deploy")
        self.assertNotEqual(rejected.returncode, 0)
        result = self.run_ps1("sync-terraform-config.ps1")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        envfile = self.root / "cloud-functions/webhook-handler/.env.terraform.ps1"
        data = envfile.read_text(encoding="utf-8")
        encoded = re.search(r"REQUIRED_RUNNER_LABELS_B64='([A-Za-z0-9+/=]+)'", data).group(1)
        self.assertEqual(json.loads(base64.b64decode(encoded)), CONFIG["required_runner_labels"])

    def test_setup_webhook_wrapper_registers_and_hides_response(self):
        self.env["FIXTURE_GH_EXIT"] = "0"
        result = self.run_ps1("setup-webhook.ps1", input="example\nrepo\nsynthetic-webhook-secret\n")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn(URL, result.stdout + result.stderr)
        self.assertNotIn("credential-bearing", result.stdout + result.stderr)
        self.assertEqual(json.loads((self.root / "request.json").read_text())["config"]["url"], URL)
        self.env["FIXTURE_GH_EXIT"] = "1"
        failed = self.run_ps1("setup-webhook.ps1", input="example\nrepo\nsynthetic-webhook-secret\n")
        self.assertNotEqual(failed.returncode, 0)
        self.assertNotIn("credential-bearing", failed.stdout + failed.stderr)


if __name__ == "__main__":
    unittest.main()
