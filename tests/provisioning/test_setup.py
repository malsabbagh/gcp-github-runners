"""Execute unified operator CLI and POSIX wrapper paths against isolated fixtures."""
import base64
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import shutil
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


def load_operator_cli():
    spec = importlib.util.spec_from_file_location("operator_cli", ROOT / "scripts/operator_cli.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for path in ["scripts", "terraform", "cloud-functions/webhook-handler", "bin"]:
            (self.root / path).mkdir(parents=True)
        for name in [
            "operator_cli.py",
            "check-prerequisites.sh",
            "setup.sh",
            "setup-clean.sh",
            "setup-webhook.sh",
            "sync-terraform-config.sh",
            "sync-terraform-config.py",
            "destroy-resources.sh",
            "management.py",
        ]:
            src = ROOT / "scripts" / name
            dst = self.root / "scripts" / name
            shutil.copyfile(src, dst)
            if name.endswith((".sh", ".py")):
                dst.chmod(0o755)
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
            "import os,sys,json\n"
            "from pathlib import Path\n"
            "if 'plan' in sys.argv:\n"
            " Path(os.environ['FIXTURE_ROOT']+'/terraform-plan.json').write_text(json.dumps(sys.argv[1:]))\n"
            "elif 'infrastructure_config' in sys.argv: print(os.environ['FIXTURE_CONFIG'])\n"
            "elif 'webhook_url' in sys.argv: print(os.environ['FIXTURE_URL'])\n"
            "else: print('managed-trigger')",
        )
        self.cli(
            "gcloud",
            "import os,sys,json\n"
            "from pathlib import Path\n"
            "Path(os.environ['FIXTURE_ROOT']+'/gcloud.json').write_text(json.dumps(sys.argv[1:]))",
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

    def cli(self, name, body):
        path = self.root / "bin" / name
        path.write_text("#!/usr/bin/env python3\n" + body + "\n")
        path.chmod(0o755)

    def run_shell(self, name, *args, input=""):
        return subprocess.run(
            ["bash", str(self.root / "scripts" / name), *args],
            env=self.env,
            cwd=self.root / "terraform",
            input=input,
            text=True,
            capture_output=True,
            timeout=20,
        )

    def run_cli(self, *args, input=""):
        return subprocess.run(
            ["python3", str(self.root / "scripts/operator_cli.py"), *args],
            env=self.env,
            cwd=self.root / "terraform",
            input=input,
            text=True,
            capture_output=True,
            timeout=20,
        )

    def sample_setup_input(self, value="synthetic-value"):
        return "\n".join([value] * 17) + "\n"

    def test_shell_webhook_uses_managed_authenticated_endpoint_and_hides_response(self):
        result = self.run_shell("setup-webhook.sh", input="example\nrepo\nsynthetic-webhook-secret\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        request = json.loads((self.root / "request.json").read_text())
        self.assertEqual(request["config"]["url"], URL)
        self.assertEqual(request["config"]["secret"], "synthetic-webhook-secret")
        self.assertEqual(request["events"], ["workflow_job"])
        self.assertNotIn(URL, result.stdout)
        self.assertNotIn("credential-bearing", result.stdout)

    def test_webhook_cli_failure_is_not_reported_successfully(self):
        self.env["FIXTURE_GH_EXIT"] = "1"
        result = self.run_shell("setup-webhook.sh", input="example\nrepo\nsynthetic-webhook-secret\n")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("credential-bearing", result.stdout + result.stderr)
        self.assertNotIn(URL, result.stdout + result.stderr)
        self.assertEqual(json.loads((self.root / "request.json").read_text())["config"]["url"], URL)

    def test_shell_missing_authenticated_output_fails_before_github_write(self):
        self.env["FIXTURE_URL"] = ""
        result = self.run_shell("setup-webhook.sh")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / "request.json").exists())

    def test_setup_webhook_rejects_deploy_flag(self):
        for flag in ("--deploy", "-Deploy"):
            result = self.run_shell("setup-webhook.sh", flag)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Direct deployment is unsupported", result.stderr)
            self.assertFalse((self.root / "request.json").exists())

    def test_setup_webhook_org_mode_posts_to_org_hooks_and_validates_org(self):
        self.cli(
            "gh",
            "import os,sys,json\n"
            "from pathlib import Path\n"
            "if 'api' in sys.argv:\n"
            " Path(os.environ['FIXTURE_ROOT']+'/gh-args.json').write_text(json.dumps(sys.argv[1:]))\n"
            " Path(os.environ['FIXTURE_ROOT']+'/request.json').write_text(sys.stdin.read())\n"
            " print('credential-bearing synthetic response')\n"
            " sys.exit(int(os.environ.get('FIXTURE_GH_EXIT','0')))\n",
        )
        result = self.run_shell("setup-webhook.sh", "--org", "example-org", input="synthetic-org-secret\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        gh_args = json.loads((self.root / "gh-args.json").read_text())
        self.assertIn("orgs/example-org/hooks", gh_args)
        request = json.loads((self.root / "request.json").read_text())
        self.assertEqual(request["config"]["url"], URL)
        self.assertEqual(request["config"]["secret"], "synthetic-org-secret")
        self.assertEqual(request["events"], ["workflow_job"])
        self.assertNotIn(URL, result.stdout)
        self.assertNotIn("credential-bearing", result.stdout)
        self.assertNotIn("synthetic-org-secret", result.stdout + result.stderr)
        # Invalid org login fails before invoking gh
        (self.root / "request.json").unlink()
        for bad_org in ("../evil", "bad org", "a" * 40, ""):
            bad = self.run_shell("setup-webhook.sh", "--org", bad_org, input="synthetic-org-secret\n")
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("Invalid organization login.", bad.stderr)
            self.assertFalse((self.root / "request.json").exists())

    def check_sync(self, *args, powershell=False):
        result = self.run_shell("sync-terraform-config.sh", *args)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        envfile = self.root / (
            "cloud-functions/webhook-handler/.env.terraform" + (".ps1" if powershell else "")
        )
        data = envfile.read_text(encoding="utf-8")
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(envfile.stat().st_mode), 0o600)
            yaml_file = self.root / "cloud-functions/webhook-handler/.env.terraform.yaml"
            self.assertEqual(stat.S_IMODE(yaml_file.stat().st_mode), 0o600)
        for expected in [
            "generated-template-abc",
            "example-project",
            "GITHUB_REPO_OWNER",
            "MAX_RUNNER_VMS",
            "GITHUB_WEBHOOK_SECRET_VERSION",
        ]:
            self.assertIn(expected, result.stdout + data)
        encoded = re.search(r"REQUIRED_RUNNER_LABELS_B64=[\"']([A-Za-z0-9+/=]+)[\"']", data).group(1)
        self.assertEqual(json.loads(base64.b64decode(encoded)), CONFIG["required_runner_labels"])

    def test_shell_sync_preserves_managed_contract(self):
        self.check_sync()

    def test_sync_powershell_format_without_pwsh_binary(self):
        self.check_sync("--powershell", powershell=True)
        self.assertFalse((self.root / "gcloud.json").exists())
        environment = json.loads((self.root / "cloud-functions/webhook-handler/.env.terraform.yaml").read_text())
        self.assertEqual(environment["GITHUB_REPO_OWNER"], "example")
        self.assertEqual(environment["RUNNERS_PER_VM"], "1")

    def test_sync_python_shim_exports_runtime_keys_and_runs(self):
        spec = importlib.util.spec_from_file_location("sync_shim", self.root / "scripts/sync-terraform-config.py")
        shim = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(shim)
        self.assertIn("PILOT_WORKER_MAX_RUNTIME_SECONDS", shim.RUNTIME_KEYS)
        proc = subprocess.run(
            ["python3", str(self.root / "scripts/sync-terraform-config.py")],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=20,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_sync_accepts_actual_terraform_runtime_key_contract(self):
        source = (ROOT / "terraform/main.tf").read_text()
        block = source[source.index("runtime_environment = merge({"):source.index("\n  provisioner_environment = merge({")]
        keys = re.findall(r"^\s+([A-Z][A-Z0-9_]*)\s*=", block, re.M)
        self.assertIn("GITHUB_APP_INSTALLATION_ID", keys)
        self.assertIn("WEBHOOK_ENABLED", keys)
        self.assertIn("PILOT_WORKER_MAX_RUNTIME_SECONDS", keys)
        config = json.loads(json.dumps(CONFIG))
        config["runtime_environment"] = {key: "synthetic" for key in keys}
        config["runtime_environment"]["RUNNERS_PER_VM"] = "1"
        config["runtime_environment"]["PILOT_WORKER_MAX_RUNTIME_SECONDS"] = "1800"
        self.env["FIXTURE_CONFIG"] = json.dumps(config)
        result = self.run_shell("sync-terraform-config.sh")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        output = json.loads((self.root / "cloud-functions/webhook-handler/.env.terraform.yaml").read_text())
        self.assertEqual(set(output), set(keys))

    def test_sync_refuses_secret_values_and_invalid_runner_counts_before_writing(self):
        for changes in [
            {"RUNNERS_PER_VM": "0"},
            {"RUNNERS_PER_VM": "17"},
            {"RUNNERS_PER_VM": "02"},
            {"GITHUB_TOKEN": "synthetic-token"},
        ]:
            config = json.loads(json.dumps(CONFIG))
            config["runtime_environment"].update(changes)
            self.env["FIXTURE_CONFIG"] = json.dumps(config)
            result = self.run_shell("sync-terraform-config.sh")
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((self.root / "cloud-functions/webhook-handler/.env.terraform").exists())
            self.assertNotIn("synthetic-token", result.stdout + result.stderr)

    def test_sync_accepts_bounded_multi_runner_counts(self):
        for count in ["1", "2", "4", "16"]:
            config = json.loads(json.dumps(CONFIG))
            config["runtime_environment"]["RUNNERS_PER_VM"] = count
            self.env["FIXTURE_CONFIG"] = json.dumps(config)
            result = self.run_shell("sync-terraform-config.sh")
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            output = json.loads((self.root / "cloud-functions/webhook-handler/.env.terraform.yaml").read_text())
            self.assertEqual(output["RUNNERS_PER_VM"], count)

    def test_sync_rejects_direct_deployment(self):
        for argument in ["--deploy", "-Deploy", "--deploy=true"]:
            result = self.run_shell("sync-terraform-config.sh", argument)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((self.root / "gcloud.json").exists())

    def test_setup_writes_restricted_tfvars_and_quotes_without_execution(self):
        value = 'synthetic"${operator-value}%{directive}$(touch "' + str(self.root / "sentinel") + '")'
        result = self.run_shell("setup.sh", input=self.sample_setup_input(value))
        self.assertEqual(result.returncode, 0, result.stderr)
        tfvars = self.root / "terraform/terraform.tfvars"
        self.assertTrue(tfvars.is_file())
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(tfvars.stat().st_mode), 0o600)
        data = tfvars.read_text(encoding="utf-8")
        literal = next(line.split(" = ", 1)[1] for line in data.splitlines() if line.startswith("webhook_secret_version = "))
        self.assertEqual(json.loads(literal), value.replace("${", "$${").replace("%{", "%%{"))
        self.assertFalse((self.root / "sentinel").exists())

    def test_setup_refuses_overwrite_and_rejects_deploy(self):
        tfvars = self.root / "terraform/terraform.tfvars"
        tfvars.write_text('existing = "kept"\n')
        for script in ("setup.sh", "setup-clean.sh"):
            result = self.run_shell(script, input=self.sample_setup_input("new"))
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(tfvars.read_text(), 'existing = "kept"\n')
        # Explicit --overwrite on setup-clean replaces atomically with mode 0600.
        result = self.run_shell("setup-clean.sh", "--overwrite", input=self.sample_setup_input("clean"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('project_id = "clean"', tfvars.read_text())
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(tfvars.stat().st_mode), 0o600)
        # --deploy and -Deploy are always rejected.
        for script in ("setup.sh", "setup-clean.sh"):
            for flag in ("--deploy", "-Deploy"):
                rejected = self.run_shell(script, flag)
                self.assertNotEqual(rejected.returncode, 0)
                self.assertIn("Direct deployment is unsupported", rejected.stderr)

    def test_setup_rejects_missing_or_whitespace_inputs(self):
        inputs = ["synthetic"] * 17
        inputs[4] = "   "
        result = self.run_shell("setup.sh", input="\n".join(inputs) + "\n")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Required input: repository_name", result.stderr)
        self.assertFalse((self.root / "terraform/terraform.tfvars").exists())

    def test_read_secret_reference_masks_default_and_round_trips(self):
        cli = load_operator_cli()
        seen_prompts = []

        def make_input(reply):
            def _fn(prompt):
                seen_prompts.append(prompt)
                return reply
            return _fn

        default_val = 'synthetic"${literal}%{literal}\\value'
        self.assertEqual(cli.read_secret_reference("Ref", default_val, input_fn=make_input("")), default_val)
        self.assertIn("***masked***", seen_prompts[-1])
        self.assertNotIn(default_val, seen_prompts[-1])
        self.assertEqual(
            cli.read_secret_reference("Ref", default_val, input_fn=make_input("replacement")),
            "replacement",
        )
        with self.assertRaisesRegex(ValueError, "Secret reference cannot be whitespace"):
            cli.read_secret_reference("Ref", default_val, input_fn=make_input(" \t "))
        with self.assertRaisesRegex(ValueError, "Secret reference is required"):
            cli.read_secret_reference("Ref", None, input_fn=make_input(""))

    def test_check_prerequisites_reports_available_and_missing(self):
        for cli_name in ("git", "node", "npm", "gcloud"):
            if cli_name == "node":
                self.cli("node", "print(24)")
            else:
                self.cli(cli_name, "pass")
        result = self.run_shell("check-prerequisites.sh")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("terraform: available", result.stdout)
        # Missing node >= 24 fails check.
        self.cli("node", "print(20)")
        old_node = self.run_shell("check-prerequisites.sh")
        self.assertNotEqual(old_node.returncode, 0)
        self.assertIn("Node.js 24 or newer is required.", old_node.stdout)
        # Reject --deploy flag directly at shim boundary.
        deploy_arg = self.run_shell("check-prerequisites.sh", "--deploy")
        self.assertNotEqual(deploy_arg.returncode, 0)
        self.assertIn("Direct deployment is disabled", deploy_arg.stderr)
        # Missing webhook_url output surfaces sanitized ValueError message.
        self.cli("terraform", "import sys; sys.stderr.write('Error: missing output https://secret.example/x\\n'); raise SystemExit(1)")
        failed_hook = self.run_shell("setup-webhook.sh")
        self.assertNotEqual(failed_hook.returncode, 0)
        self.assertIn("Terraform webhook_url output failed:", failed_hook.stderr)
        self.assertNotIn("secret.example", failed_hook.stderr)

    def test_prepare_destroy_plan_only_plans_and_rejects_args(self):
        result = self.run_shell("destroy-resources.sh")
        self.assertEqual(result.returncode, 0, result.stderr)
        recorded = json.loads((self.root / "terraform-plan.json").read_text())
        self.assertIn("plan", recorded)
        self.assertIn("-destroy", recorded)
        self.assertIn("-out=destroy.tfplan", recorded)
        self.assertNotIn("apply", recorded)
        bad_arg = self.run_shell("destroy-resources.sh", "--unexpected")
        self.assertNotEqual(bad_arg.returncode, 0)
        bad_deploy = self.run_shell("destroy-resources.sh", "--deploy")
        self.assertNotEqual(bad_deploy.returncode, 0)

    def test_management_delegation_and_validation(self):
        request = self.root / "request.local.json"
        request.write_text("{}")
        result = self.run_cli("management", "scheduled", "--request", str(request))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse((self.root / "gcloud.json").exists())
        self.assertFalse((self.root / "request.json").exists())

    def test_management_validation_does_not_invoke_cloud_or_authenticate(self):
        request = self.root / "request.local.json"
        request.write_text("{}")
        result = subprocess.run(
            ["python3", str(self.root / "scripts/management.py"), "scheduled", "--request", str(request)],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=20,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse((self.root / "gcloud.json").exists())
        self.assertFalse((self.root / "request.json").exists())

    def test_management_requires_exact_fenced_request(self):
        request = self.root / "request.local.json"
        request.write_text('{"request":{"name":"runner-example"}}')
        result = subprocess.run(
            ["python3", str(self.root / "scripts/management.py"), "retire", "--request", str(request)],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=20,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / "gcloud.json").exists())

    def test_management_execute_requires_existing_identity_token(self):
        request = self.root / "request.local.json"
        request.write_text("{}")
        result = subprocess.run(
            [
                "python3",
                str(self.root / "scripts/management.py"),
                "scheduled",
                "--request",
                str(request),
                "--execute",
                "--controller-url",
                "https://example.invalid",
            ],
            env=self.env,
            text=True,
            capture_output=True,
            timeout=20,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / "gcloud.json").exists())

    def test_management_preserves_terraform_function_url_base(self):
        spec = importlib.util.spec_from_file_location("management", ROOT / "scripts/management.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        url = "https://us-central1-example-project.cloudfunctions.net/runner-controller"
        self.assertEqual(module.endpoint(url, "scheduled"), url + "/management/scheduled")
        for suffix in ["/../other", "?key=synthetic", "#fragment", "/%2Fother"]:
            with self.assertRaises(ValueError):
                module.endpoint(url + suffix, "scheduled")

    def test_operator_cli_dispatches_bootstrap_app_and_rejects_deploy_flag(self):
        from unittest.mock import patch
        spec = importlib.util.spec_from_file_location("operator_cli", ROOT / "scripts/operator_cli.py")
        cli = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cli)
        with self.assertRaisesRegex(ValueError, "Direct deployment is unsupported"):
            cli.main(["bootstrap-app", "--deploy"], root=self.root)
        called = {}
        fake_mod = type("FakeBootstrap", (), {
            "run_bootstrap_app": staticmethod(lambda argv, root=None: called.update(argv=argv, root=root) or 0)
        })()
        with patch("importlib.util.module_from_spec", return_value=fake_mod), \
             patch("importlib.util.spec_from_file_location") as mock_spec:
            mock_spec.return_value.loader.exec_module = lambda m: None
            self.assertEqual(cli.main(["bootstrap-app", "--project", "example-project"], root=self.root), 0)
        self.assertEqual(called["argv"], ["--project", "example-project"])
        self.assertEqual(called["root"], self.root)

    def test_runtime_keys_includes_worker_egress_mode(self):
        cli = load_operator_cli()
        self.assertIn("WORKER_EGRESS_MODE", cli.RUNTIME_KEYS)


if __name__ == "__main__":
    unittest.main()
