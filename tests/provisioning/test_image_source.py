"""Public CLI and build-source boundary regressions; no cloud operations."""
import hashlib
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
SCRIPT = ROOT / 'packaging/worker-image-source.py'
CONTRACT = ROOT / 'packaging/worker-image-source.json'
REQUIRED = {
    'LICENSE', 'NOTICE.md', 'cloudbuild/bake-worker.sh',
    'cloudbuild/cloudbuild-worker-image.yaml', 'cloudbuild/worker.pkr.hcl',
    'docker/install-runner.py', 'docker/runner-release-arm64.json',
    'docker/runner-release.json',
    'startup/docker-slot@.service',
    'startup/docker-slots-prep.service',
    'startup/ephemeral-nvme-prep.service',
    'startup/one-job-worker.py', 'startup/one-job-worker.service',
    'startup/prepare-ephemeral-nvme.py',
    'startup/shutdown-worker.py', 'startup/start-docker-slots.py',
    'startup/worker-control.py',
}


class ImageSourceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name).resolve()
        self.source = self.directory / 'source'
        self.source.mkdir()
        for name in REQUIRED:
            target = self.source / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, target)
            target.chmod(0o644)
        self.stage = self.directory / 'output'

    def cli(self, command='stage', success=True, script=SCRIPT, output=None):
        result = subprocess.run([sys.executable, '-B', str(script), command,
                                 '--source-root', str(self.source), '--output', str(output or self.stage)],
                                text=True, capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 0 if success else 1, result.stdout + result.stderr)
        return result

    def test_exact_transitive_inputs_hashes_modes_and_notices(self):
        self.assertEqual({row['path'] for row in json.loads(CONTRACT.read_text())['files']}, REQUIRED)
        self.cli()
        receipt = json.loads((self.stage / 'worker-image-source-manifest.json').read_text())
        self.assertEqual({row['path'] for row in receipt['files']}, REQUIRED | {'.gcloudignore'})
        for row in receipt['files']:
            file = self.stage / row['path']
            self.assertEqual(hashlib.sha256(file.read_bytes()).hexdigest(), row['sha256'])
            self.assertEqual(file.stat().st_mode & 0o7777, int(row['mode'], 8))
        for name in REQUIRED:
            self.assertEqual((self.stage / name).read_bytes(), (ROOT / name).read_bytes())
        self.cli('verify')

    def test_ambient_credentials_state_and_unrelated_files_never_staged(self):
        canaries = ['.env', '.env.prod', 'key.pem', 'private.key', 'terraform.tfstate',
                    'prod.tfvars', 'coverage/report.json', 'unrelated.txt',
                    'cloudbuild/credentials.json', 'docker/unrelated.py', 'startup/.env']
        for name in canaries:
            file = self.source / name
            file.parent.mkdir(exist_ok=True, parents=True)
            file.write_text('SECRET_CANARY')
        (self.source / 'unrelated-link').symlink_to(self.source / '.env')
        self.cli()
        files = {file.relative_to(self.stage).as_posix() for file in self.stage.rglob('*') if file.is_file()}
        self.assertEqual(files, REQUIRED | {'.gcloudignore', 'worker-image-source-manifest.json'})
        self.assertFalse(any(b'SECRET_CANARY' in file.read_bytes() for file in self.stage.rglob('*') if file.is_file()))

    def test_every_required_input_is_required_before_destination_creation(self):
        for name in sorted(REQUIRED):
            with self.subTest(name=name):
                file = self.source / name
                original = file.read_bytes()
                file.unlink()
                self.cli(success=False)
                self.assertFalse(self.stage.exists())
                file.write_bytes(original)

    def test_symlink_input_and_parent_and_nonregular_input_are_rejected(self):
        file = self.source / 'LICENSE'
        file.unlink()
        file.symlink_to(ROOT / 'LICENSE')
        self.cli(success=False)
        file.unlink()
        os.mkfifo(file)
        self.cli(success=False)
        file.unlink()
        shutil.copyfile(ROOT / 'LICENSE', file)
        shutil.rmtree(self.source / 'startup')
        (self.source / 'startup').symlink_to(ROOT / 'startup', target_is_directory=True)
        self.cli(success=False)
        self.assertFalse(self.stage.exists())

    def test_existing_destination_and_symlink_parent_are_rejected_without_overwrite(self):
        self.stage.mkdir()
        marker = self.stage / 'operator.txt'
        marker.write_text('preserve')
        self.cli(success=False)
        self.assertEqual(marker.read_text(), 'preserve')
        alias = self.directory / 'alias'
        alias.symlink_to(self.stage, target_is_directory=True)
        self.cli(success=False, output=alias / 'new')
        self.cli(success=False, output=alias)
        self.assertFalse((self.stage / 'new').exists())

    def test_contract_traversal_absolute_duplicate_and_unsafe_modes_rejected(self):
        script = self.directory / 'worker-image-source.py'
        shutil.copyfile(SCRIPT, script)
        baseline = json.loads(CONTRACT.read_text())
        for row in [{'path': '../LICENSE', 'mode': '0644'}, {'path': '/LICENSE', 'mode': '0644'},
                    {'path': 'startup/../LICENSE', 'mode': '0644'}, {'path': 'LICENSE', 'mode': '0644'},
                    {'path': 'extra', 'mode': '4755'}, {'path': '.env', 'mode': '0644'}]:
            with self.subTest(row=row):
                script.with_suffix('.json').write_text(json.dumps({**baseline, 'files': baseline['files'] + [row]}))
                self.cli(success=False, script=script)
                self.assertFalse(self.stage.exists())
        self.cli(success=False, output=self.directory / 'output' / '..' / 'escape')

    def test_verification_rejects_content_mode_receipt_extra_and_symlink_changes(self):
        self.cli()
        file = self.stage / 'LICENSE'
        original = file.read_bytes()
        file.write_text('changed')
        self.cli('verify', success=False)
        file.write_bytes(original)
        file.chmod(0o600)
        self.cli('verify', success=False)
        file.chmod(0o644)
        extra = self.stage / 'unexpected'
        extra.mkdir()
        self.cli('verify', success=False)
        extra.rmdir()
        extra.symlink_to(self.source / 'LICENSE')
        self.cli('verify', success=False)
        extra.unlink()
        receipt = self.stage / 'worker-image-source-manifest.json'
        receipt.write_text('{}')
        self.cli('verify', success=False)

    def test_ignore_rules_exclude_late_canaries_but_keep_every_staged_file(self):
        self.cli()
        rules = (self.stage / '.gcloudignore').read_text().splitlines()
        # gcloud's directory re-inclusion admits children unless explicitly excluded again.
        # Preserve the rules verified with the real CLI's local list-files-for-upload command.
        for directory in ('cloudbuild', 'docker', 'startup'):
            self.assertIn('/' + directory + '/*', rules)
            self.assertLess(rules.index('!/' + directory + '/'), rules.index('/' + directory + '/*'))
        # Git and gcloud use the same documented basic ignore/negation syntax.
        shutil.copyfile(self.stage / '.gcloudignore', self.stage / '.gitignore')
        subprocess.run(['git', 'init', '-q', str(self.stage)], check=True, capture_output=True)
        canaries = ['private.key', 'cloudbuild/private.key', 'docker/.env', 'startup/extra.py']
        result = subprocess.run(['git', '-C', str(self.stage), 'check-ignore', '--no-index', '--stdin'],
                                input='\n'.join(sorted(REQUIRED) + canaries) + '\n', text=True, capture_output=True)
        self.assertEqual(set(result.stdout.splitlines()), set(canaries))

    def test_cloud_build_step_resolves_staged_packer_and_bake_inputs_with_shim(self):
        self.cli()
        config = (self.stage / 'cloudbuild/cloudbuild-worker-image.yaml').read_text()
        commands = [line.strip() for line in config.splitlines() if line.strip().startswith('packer ')]
        self.assertEqual(commands, ['packer init cloudbuild/worker.pkr.hcl',
                                    'packer validate cloudbuild/worker.pkr.hcl',
                                    'packer build cloudbuild/worker.pkr.hcl'])
        shim = self.directory / 'bin'
        shim.mkdir()
        executable = shim / 'packer'
        executable.write_text('#!/usr/bin/env python3\n' +
                              'from pathlib import Path\nimport sys, re\n' +
                              'assert Path(sys.argv[2]).is_file()\n' +
                              'text = Path(sys.argv[2]).read_text()\n' +
                              'assert re.search(r\'sources\\s*=\\s*\\["startup", "docker", "cloudbuild"\\]\', text)\n' +
                              'assert Path("cloudbuild/bake-worker.sh").is_file()\n' +
                              'assert Path("docker/install-runner.py").is_file()\n' +
                              'assert Path("docker/runner-release.json").is_file()\n' +
                              'assert Path("docker/runner-release-arm64.json").is_file()\n' +
                              'assert len(list(Path("startup").glob("*.py"))) == 5\n' +
                              'assert Path("startup/docker-slot@.service").is_file()\n' +
                              'assert Path("startup/docker-slots-prep.service").is_file()\n' +
                              'assert Path("startup/start-docker-slots.py").is_file()\n' +
                              'assert Path("startup/ephemeral-nvme-prep.service").is_file()\n' +
                              'assert Path("startup/prepare-ephemeral-nvme.py").is_file()\n' +
                              'assert Path("startup/one-job-worker.service").is_file()\n')
        executable.chmod(0o755)
        result = subprocess.run(['sh', '-ec', '\n'.join(commands)], cwd=self.stage,
                                env={**os.environ, 'PATH': str(shim) + os.pathsep + os.environ['PATH']},
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_documented_submit_targets_stage_config_and_ignore_file_with_shim(self):
        self.cli()
        docs = (ROOT / 'docs/WORKER_IMAGE.md').read_text()
        command = re.search(r'```sh\n(gcloud builds submit .*?)\n```', docs, re.S).group(1)
        shim = self.directory / 'bin'
        shim.mkdir()
        executable = shim / 'gcloud'
        executable.write_text('#!/usr/bin/env python3\nimport sys\nfrom pathlib import Path\n' +
                              'args = sys.argv[1:]\nassert args[:2] == ["builds", "submit"]\n' +
                              'stage = Path(args[-1])\nassert stage.is_dir()\n' +
                              'assert "--config=" + str(stage / "cloudbuild/cloudbuild-worker-image.yaml") in args\n' +
                              'assert "--ignore-file=" + str(stage / ".gcloudignore") in args\n' +
                              'assert (stage / "worker-image-source-manifest.json").is_file()\n')
        executable.chmod(0o755)
        result = subprocess.run(['sh', '-ec', command], cwd=ROOT, capture_output=True, text=True,
                                env={**os.environ, 'PATH': str(shim) + os.pathsep + os.environ['PATH'],
                                     'IMAGE_SOURCE': str(self.stage)})
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_worker_toolchain_profile_defaults_to_minimal_and_gates_ci_docker_packages(self):
        self.cli()
        pkr = (self.stage / 'cloudbuild/worker.pkr.hcl').read_text()
        self.assertIn('variable "worker_arch"', pkr)
        self.assertIn('contains(["amd64", "arm64"], var.worker_arch)', pkr)
        self.assertIn("WORKER_ARCH='${var.worker_arch}'", pkr)
        self.assertIn('variable "worker_os"', pkr)
        self.assertIn('contains(["debian-12", "ubuntu-24.04"], var.worker_os)', pkr)
        self.assertIn("WORKER_OS='${var.worker_os}'", pkr)
        self.assertIn('worker-os        = replace(var.worker_os, ".", "-")', pkr)
        self.assertIn('variable "worker_toolchain_profile"', pkr)
        self.assertIn('contains(["minimal", "base-docker", "ci-docker"], var.worker_toolchain_profile)', pkr)
        self.assertIn("WORKER_TOOLCHAIN_PROFILE='${var.worker_toolchain_profile}'", pkr)

        cb = (self.stage / 'cloudbuild/cloudbuild-worker-image.yaml').read_text()
        self.assertIn('_WORKER_ARCH: amd64', cb)
        self.assertIn('PKR_VAR_worker_arch=${_WORKER_ARCH}', cb)
        self.assertIn('_WORKER_OS: debian-12', cb)
        self.assertIn('PKR_VAR_worker_os=${_WORKER_OS}', cb)
        self.assertIn("case '${_WORKER_OS}' in debian-12|ubuntu-24.04)", cb)
        self.assertIn('_WORKER_TOOLCHAIN_PROFILE: minimal', cb)
        self.assertIn('PKR_VAR_worker_toolchain_profile=${_WORKER_TOOLCHAIN_PROFILE}', cb)

        bake = (self.stage / 'cloudbuild/bake-worker.sh').read_text()
        self.assertIn('WORKER_ARCH="${WORKER_ARCH:-amd64}"', bake)
        self.assertIn('WORKER_OS="${WORKER_OS:-debian-12}"', bake)
        self.assertIn('WORKER_TOOLCHAIN_PROFILE="${WORKER_TOOLCHAIN_PROFILE:-minimal}"', bake)
        self.assertIn('minimal|base-docker|ci-docker) ;;', bake)
        self.assertIn('test -r /etc/os-release', bake)
        self.assertIn('https://snapshot.ubuntu.com/ubuntu/${APT_SNAPSHOT}/ noble main universe', bake)
        self.assertIn('ubuntu-archive-keyring.gpg', bake)
        self.assertIn('libicu74 libssl3t64 zlib1g libkrb5-3 liblttng-ust1t64 cryptsetup mdadm', bake)
        self.assertIn('if [ "$WORKER_TOOLCHAIN_PROFILE" = "base-docker" ] || [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ]; then', bake)
        self.assertIn('if [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ]; then', bake)
        base_docker_block = bake.split(
            'if [ "$WORKER_TOOLCHAIN_PROFILE" = "base-docker" ] || [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ]; then', 1
        )[1].split('\nfi\n', 1)[0]
        ci_block = bake.split('if [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ]; then', 1)[1].split('\nfi\n', 1)[0]
        for pkg in (
            'docker.io',
            'uidmap',
            'slirp4netns',
            'dbus-user-session',
            'jq',
            'gh',
            'wget',
            'python-is-python3',
        ):
            self.assertIn(pkg, base_docker_block)
        # Generic base-docker must not pull in native compilers, C headers, or Rust.
        for extra_pkg in (
            'build-essential',
            'protobuf-compiler',
            'librocksdb-dev',
            'libsecp256k1-dev',
            'libsodium-dev',
            'rustup-init',
            'skopeo',
        ):
            self.assertNotIn(extra_pkg, base_docker_block)
        for token in (
            '/etc/apparmor.d/usr.local.bin.rootlesskit',
            'userns,',
            'one-job-worker.service.d/ci-docker.conf',
            'InaccessiblePaths=-/run/docker.sock -/var/run/docker.sock',
            'ReadWritePaths=/var/lib/ephemeral-runner -/run/ephemeral-docker',
            'startup/docker-slot@.service',
            '/etc/systemd/system/docker-slot@.service',
            '0db2681d8825cfc0295033f282849b9aa4cfcc9178293061447ab5d1d8956fab',
            '9cd2f32f303fc8b1de8efe5956bff3f649a66c79068a19e0b4cc4978373e1104',
            'docker-rootless-extras',
            'DOCKER_CLI_VERSION="28.5.2"',
            'ea90cfd12e1eeb12aa1c971741adb8bd4ed88e2a574eaac13f5029a1dbc6300d',
            '9e4f82996ab790724094475ebed33a736434bfe5d45231b676fef22ffb80044d',
            '/usr/local/bin/docker',
            '/usr/local/lib/docker/cli-plugins',
            'DOCKER_COMPOSE_VERSION="v5.8.1"',
            'cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359',
            'e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce',
            '/usr/local/lib/docker/cli-plugins/docker-compose',
            '/usr/local/bin/docker compose version',
            'DOCKER_BUILDX_VERSION="v0.39.1"',
            '903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4',
            'DOCKER_BUILDX_SHA256="05c88e0f9152825e609a1cdb391faf14d5f94d23d071eaecb87bae69d98da8b8"',
            '/usr/local/lib/docker/cli-plugins/docker-buildx',
            '/usr/local/bin/docker buildx version',
            '482ab7e324d42b0701f9ae88a8a86e9591b84a9a89d69e91d760796474609aad',
            '377068f63325422b75679c9c1b3f9a73d5630ea545b289cfe4bc6b969dfd1c20',
            'dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13',
            '62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125',
        ):
            self.assertIn(token, base_docker_block)
        for pkg in (
            'python3-yaml',
            'protobuf-compiler',
            'libprotobuf-dev',
            'libsodium-dev',
            'libsecp256k1-dev',
            'libusb-1.0-0-dev',
            'skopeo',
            'llvm',
            'librocksdb-dev',
            'cmake',
            'shellcheck',
        ):
            self.assertIn(pkg, ci_block)
        for token in (
            'if [ "$WORKER_OS" = "debian-12" ]; then',
            'PYTHON_TOOLCACHE_VERSION="3.12.16"',
            'sha256sum -c -',
            '/var/lib/ephemeral-runner/toolcache/Python/',
            '${PYTHON_TOOLCACHE_ARCH}.complete',
            'chown -R runner:runner /var/lib/ephemeral-runner/toolcache',
            'RUSTUP_INIT_VERSION="1.29.4"',
            'CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup',
            'chown -R runner:runner /var/lib/ephemeral-runner/.cargo /var/lib/ephemeral-runner/.rustup',
        ):
            self.assertIn(token, ci_block)
        self.assertNotIn('usermod -aG docker runner', bake)
        self.assertNotIn('SupplementaryGroups=docker', base_docker_block)
        self.assertNotIn('SupplementaryGroups=docker', ci_block)
        self.assertNotIn('systemctl enable docker.socket docker.service', bake)
        self.assertIn('cryptsetup mdadm', bake)
        self.assertIn('systemctl enable ephemeral-nvme-prep.service', bake)
        self.assertIn('rm -rf /var/lib/docker/*', bake)
        self.assertNotIn('download.docker.com/linux/debian', bake)
        self.assertNotIn('curl -fsSL https://sh.rustup.rs', bake)
        self.assertIn('worker-os.txt', bake)
        self.assertIn('toolchain-profile.txt', bake)
        self.assertIn('python-toolcache.txt', bake)
        self.assertIn('rustup-toolchain.txt', bake)
        self.assertIn('docker-cli.txt', bake)
        self.assertIn('CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup /var/lib/ephemeral-runner/.cargo/bin/cargo --version', bake)
        self.assertIn('CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup /var/lib/ephemeral-runner/.cargo/bin/rustc --version', bake)
        base_unit = (self.stage / 'startup/one-job-worker.service').read_text()
        self.assertNotIn('SupplementaryGroups=docker', base_unit)
        self.assertIn('InaccessiblePaths=-/run/docker.sock -/var/run/docker.sock', base_unit)

    def test_rejects_malformed_at_paths_in_manifest(self):
        script = self.directory / 'worker-image-source.py'
        shutil.copyfile(SCRIPT, script)
        baseline = json.loads(CONTRACT.read_text())
        for bad_path in (
            'startup/foo@bar.service',
            'startup/@.service',
            'startup/a@b/c',
            'startup/docker-slot@@.service',
            'startup/docker-slot@.txt',
        ):
            with self.subTest(bad_path=bad_path):
                script.with_suffix('.json').write_text(
                    json.dumps({**baseline, 'files': baseline['files'] + [{'path': bad_path, 'mode': '0644'}]})
                )
                self.cli(success=False, script=script)
                self.assertFalse(self.stage.exists())


if __name__ == '__main__':
    unittest.main()
