"""Offline unit tests for multi-arch (x64 + arm64) worker image pipeline."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
EXPECTED_LOCK_KEYS = {'version', 'architecture', 'url', 'sha256', 'provenance'}
EXPECTED_NODE_CLI = {
    f'externals/{runtime}/bin/{command}': f'../lib/node_modules/{script}'
    for runtime in ('node20', 'node24')
    for command, script in {
        'npm': 'npm/bin/npm-cli.js',
        'npx': 'npm/bin/npx-cli.js',
        'corepack': 'corepack/dist/corepack.js',
    }.items()
}


def load_module(name, relative_path):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


installer = load_module('install_runner_arm64', 'docker/install-runner.py')


class RunnerLockfileTests(unittest.TestCase):
    def test_x64_and_arm64_lockfiles_match_schema_and_pinned_version(self):
        x64 = json.loads((ROOT / 'docker/runner-release.json').read_text())
        arm64 = json.loads((ROOT / 'docker/runner-release-arm64.json').read_text())

        for lock, expected_arch in ((x64, 'linux-x64'), (arm64, 'linux-arm64')):
            self.assertEqual(set(lock), EXPECTED_LOCK_KEYS)
            self.assertEqual(lock['architecture'], expected_arch)
            self.assertRegex(lock['version'], r'^2\.[0-9]+\.[0-9]+$')
            self.assertRegex(lock['sha256'], r'^[a-f0-9]{64}$')
            self.assertEqual(
                lock['url'],
                f"https://github.com/actions/runner/releases/download/v{lock['version']}/"
                f"actions-runner-{expected_arch}-{lock['version']}.tar.gz",
            )
            self.assertEqual(
                lock['provenance'],
                f"https://github.com/actions/runner/releases/tag/v{lock['version']}",
            )

        self.assertEqual(x64['version'], arm64['version'])
        self.assertNotEqual(x64['sha256'], arm64['sha256'])
        self.assertEqual(installer.release(ROOT / 'docker/runner-release.json'), x64)
        self.assertEqual(installer.release(ROOT / 'docker/runner-release-arm64.json'), arm64)

    def test_release_rejects_unknown_arch_mismatched_url_and_bad_schema(self):
        base = json.loads((ROOT / 'docker/runner-release-arm64.json').read_text())
        cases = [
            {**base, 'architecture': 'linux-s390x'},
            {**base, 'architecture': 'darwin-arm64'},
            {**base, 'architecture': 'arm64'},
            {**base, 'architecture': 'x64'},
            {**base, 'architecture': ''},
            {**base, 'architecture': 123},
            {**base, 'architecture': ['linux-arm64']},
            {**base, 'url': base['url'].replace('linux-arm64', 'linux-x64')},
            {**base, 'architecture': 'linux-x64'},  # url still linux-arm64
            {**base, 'sha256': base['sha256'].upper()},
            {**base, 'sha256': 'abc'},
            {**base, 'version': '1.0.0'},
            {**base, 'extra': 'unexpected'},
            {k: v for k, v in base.items() if k != 'provenance'},
            ['not', 'a', 'dict'],
        ]
        with tempfile.TemporaryDirectory() as tmp:
            lock_path = Path(tmp) / 'lock.json'
            for index, payload in enumerate(cases):
                with self.subTest(case=index, payload=payload):
                    lock_path.write_text(json.dumps(payload))
                    with self.assertRaisesRegex(ValueError, 'RUNNER_RELEASE_INVALID'):
                        installer.release(lock_path)


class Arm64InstallRunnerTests(unittest.TestCase):
    def build_archive(self, directory, include_all_node_cli=False, extra_member=None):
        archive = directory / 'runner-arm64.tar.gz'
        with tarfile.open(archive, 'w:gz') as stream:
            for name, content in (('run.sh', b'#!/bin/sh\n'), ('bin/Runner.Listener', b'bin')):
                info = tarfile.TarInfo(name)
                info.size = len(content)
                info.mode = 0o755
                stream.addfile(info, io.BytesIO(content))
            if include_all_node_cli:
                for runtime in ('node20', 'node24'):
                    for rel in (
                        f'externals/{runtime}',
                        f'externals/{runtime}/bin',
                        f'externals/{runtime}/lib',
                        f'externals/{runtime}/lib/node_modules',
                    ):
                        d = tarfile.TarInfo(rel)
                        d.type = tarfile.DIRTYPE
                        d.mode = 0o755
                        stream.addfile(d)
                    node_bin = tarfile.TarInfo(f'externals/{runtime}/bin/node')
                    node_data = b'#!/bin/sh\necho "$@"\n'
                    node_bin.size = len(node_data)
                    node_bin.mode = 0o755
                    stream.addfile(node_bin, io.BytesIO(node_data))
                    for script in (
                        'npm/bin/npm-cli.js',
                        'npm/bin/npx-cli.js',
                        'corepack/dist/corepack.js',
                    ):
                        s_info = tarfile.TarInfo(f'externals/{runtime}/lib/node_modules/{script}')
                        s_data = b'console.log("ok")'
                        s_info.size = len(s_data)
                        s_info.mode = 0o644
                        stream.addfile(s_info, io.BytesIO(s_data))
                for link_path, target in installer.NODE_CLI.items():
                    link = tarfile.TarInfo(link_path)
                    link.type = tarfile.SYMTYPE
                    link.linkname = target
                    link.size = 0
                    link.mode = 0o777
                    stream.addfile(link)
            if extra_member is not None:
                stream.addfile(extra_member, io.BytesIO(b''))
        lock = json.loads((ROOT / 'docker/runner-release-arm64.json').read_text())
        lock['sha256'] = hashlib.sha256(archive.read_bytes()).hexdigest()
        lock_path = directory / 'runner-release-arm64.json'
        lock_path.write_text(json.dumps(lock))
        return lock_path, archive

    def test_arm64_install_preserves_all_six_node_cli_wrappers_without_symlinks(self):
        self.assertEqual(installer.NODE_CLI, EXPECTED_NODE_CLI)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lock, archive = self.build_archive(root, include_all_node_cli=True)
            target = root / 'runner'
            installer.install(lock, archive, target)
            self.assertFalse(any(p.is_symlink() for p in target.rglob('*')))
            for rel, expected_target in installer.NODE_CLI.items():
                launcher = target / rel
                self.assertTrue(launcher.is_file(), rel)
                text = launcher.read_text(encoding='ascii')
                self.assertTrue(text.startswith('#!/bin/sh\nset -eu\n'), rel)
                self.assertIn(f'exec "$bin_dir/node" "$bin_dir/{expected_target}" "$@"', text)
                self.assertEqual(launcher.stat().st_mode & 0o777, 0o755)
            prov = json.loads((target / 'release-provenance.json').read_text())
            self.assertEqual(prov['architecture'], 'linux-arm64')

    def test_arm64_digest_mismatch_fails_closed_before_creating_destination(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lock, archive = self.build_archive(root)
            tampered = json.loads(lock.read_text())
            tampered['sha256'] = '0' * 64
            lock.write_text(json.dumps(tampered))
            target = root / 'runner'
            with self.assertRaisesRegex(ValueError, 'RUNNER_CHECKSUM_MISMATCH'):
                installer.install(lock, archive, target)
            self.assertFalse(target.exists())


class MultiArchPipelineConfigTests(unittest.TestCase):
    def test_packer_defines_worker_arch_and_arm64_builder_profiles(self):
        pkr = (ROOT / 'cloudbuild/worker.pkr.hcl').read_text()
        self.assertIn('variable "worker_arch"', pkr)
        self.assertIn('default = "amd64"', pkr)
        self.assertIn('contains(["amd64", "arm64"], var.worker_arch)', pkr)
        self.assertIn('bounded-on-demand-e2-1h', pkr)
        self.assertIn('bounded-on-demand-t2a-1h', pkr)
        self.assertIn('bounded-on-demand-c4a-1h', pkr)
        self.assertIn('builder_profile_key = "${var.worker_arch}:${var.image_builder_profile}"', pkr)
        self.assertIn('"amd64:repository-default"       = null', pkr)
        self.assertIn('"amd64:bounded-on-demand-e2-1h"  = "e2-standard-2"', pkr)
        self.assertIn('"arm64:bounded-on-demand-t2a-1h" = "t2a-standard-2"', pkr)
        self.assertIn('"arm64:bounded-on-demand-c4a-1h" = "c4a-standard-2"', pkr)
        self.assertIn('"amd64:bounded-on-demand-e2-1h"  = "pd-balanced"', pkr)
        self.assertIn('"arm64:bounded-on-demand-t2a-1h" = "pd-balanced"', pkr)
        self.assertIn('"arm64:bounded-on-demand-c4a-1h" = "hyperdisk-balanced"', pkr)
        self.assertNotIn('"arm64:repository-default"', pkr)
        self.assertIn('local.builder_machine_types[local.builder_profile_key]', pkr)
        self.assertIn('local.builder_disk_types[local.builder_profile_key]', pkr)
        self.assertIn('worker-arch      = var.worker_arch', pkr)
        self.assertIn("WORKER_ARCH='${var.worker_arch}'", pkr)

    def test_cloudbuild_yaml_propagates_and_validates_worker_arch_and_profile(self):
        cb = (ROOT / 'cloudbuild/cloudbuild-worker-image.yaml').read_text()
        self.assertIn('_WORKER_ARCH: amd64', cb)
        self.assertIn('PKR_VAR_worker_arch=${_WORKER_ARCH}', cb)

        # Extract the shell script block under args and execute it with a packer shim.
        match = re.search(r'- \|\n((?:        .*\n)+)', cb)
        self.assertIsNotNone(match)
        template = '\n'.join(line[8:] for line in match.group(1).splitlines())

        digest_img = 'example.invalid/packer@sha256:' + ('a' * 64)
        with tempfile.TemporaryDirectory() as tmp:
            shim_dir = Path(tmp)
            packer = shim_dir / 'packer'
            packer.write_text('#!/bin/sh\nexit 0\n')
            packer.chmod(0o755)
            env = {**os.environ, 'PATH': str(shim_dir) + os.pathsep + os.environ['PATH']}

            for arch, profile, ok in (
                ('amd64', 'repository-default', True),
                ('arm64', 'repository-default', False),
                ('amd64', 'bounded-on-demand-e2-1h', True),
                ('arm64', 'bounded-on-demand-t2a-1h', True),
                ('arm64', 'bounded-on-demand-c4a-1h', True),
                ('arm64', 'bounded-on-demand-e2-1h', False),
                ('amd64', 'bounded-on-demand-t2a-1h', False),
                ('amd64', 'bounded-on-demand-c4a-1h', False),
                ('s390x', 'repository-default', False),
            ):
                with self.subTest(arch=arch, profile=profile):
                    script = (
                        template
                        .replace('${_PACKER_BUILDER_IMAGE}', digest_img)
                        .replace('${_WORKER_ARCH}', arch)
                        .replace('${_WORKER_OS}', 'debian-12')
                        .replace('${_IMAGE_BUILDER_PROFILE}', profile)
                    )
                    res = subprocess.run(['sh', '-ec', script], env=env, text=True, capture_output=True)
                    if ok:
                        self.assertEqual(res.returncode, 0, res.stderr)
                    else:
                        self.assertNotEqual(res.returncode, 0)
            for worker_os, ok in (('debian-12', True), ('ubuntu-24.04', True), ('unsupported-os', False)):
                with self.subTest(worker_os=worker_os):
                    script = (
                        template
                        .replace('${_PACKER_BUILDER_IMAGE}', digest_img)
                        .replace('${_WORKER_ARCH}', 'amd64')
                        .replace('${_WORKER_OS}', worker_os)
                        .replace('${_IMAGE_BUILDER_PROFILE}', 'bounded-on-demand-e2-1h')
                    )
                    res = subprocess.run(['sh', '-ec', script], env=env, text=True, capture_output=True)
                    if ok:
                        self.assertEqual(res.returncode, 0, res.stderr)
                    else:
                        self.assertNotEqual(res.returncode, 0)

    def test_bake_script_syntax_debian_pinning_and_arm64_digests(self):
        bake_path = ROOT / 'cloudbuild/bake-worker.sh'
        syntax = subprocess.run(['bash', '-n', str(bake_path)], text=True, capture_output=True)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)

        bake = bake_path.read_text()
        self.assertIn('WORKER_ARCH="${WORKER_ARCH:-amd64}"', bake)
        self.assertIn('https://snapshot.debian.org/archive/debian/${APT_SNAPSHOT}/ bookworm main', bake)
        self.assertIn('https://snapshot.debian.org/archive/debian-security/${APT_SNAPSHOT}/ bookworm-security main', bake)
        self.assertIn('EXPECTED_UNAME_M="aarch64"', bake)
        self.assertIn('RUNNER_LOCKFILE="/tmp/worker-build/docker/runner-release-arm64.json"', bake)
        self.assertIn('/usr/share/one-job-worker/worker-arch.txt', bake)

        for digest in (
            '9e4f82996ab790724094475ebed33a736434bfe5d45231b676fef22ffb80044d',
            'e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce',
            '05c88e0f9152825e609a1cdb391faf14d5f94d23d071eaecb87bae69d98da8b8',
            '377068f63325422b75679c9c1b3f9a73d5630ea545b289cfe4bc6b969dfd1c20',
            '62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125',
        ):
            self.assertIn(digest, bake)
            self.assertRegex(digest, r'^[a-f0-9]{64}$')

    def test_image_source_cli_supports_worker_arch_and_rejects_mismatch(self):
        script = ROOT / 'packaging/worker-image-source.py'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            stage = root / 'arm64-stage'
            res = subprocess.run(
                [sys.executable, '-B', str(script), 'stage', '--worker-arch', 'arm64', '--output', str(stage)],
                text=True,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            manifest = json.loads((stage / 'worker-image-source-manifest.json').read_text())
            self.assertEqual(manifest['workerArch'], 'arm64')

            ok = subprocess.run(
                [sys.executable, '-B', str(script), 'verify', '--output', str(stage)],
                env={**os.environ, '_WORKER_ARCH': 'arm64'},
                text=True,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(ok.returncode, 0, ok.stderr)

            mismatch = subprocess.run(
                [sys.executable, '-B', str(script), 'verify', '--worker-arch', 'amd64', '--output', str(stage)],
                text=True,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(mismatch.returncode, 1)

            bad = subprocess.run(
                [sys.executable, '-B', str(script), 'stage', '--worker-arch', 'mips', '--output', str(root / 'bad')],
                text=True,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(bad.returncode, 1)

    def test_docs_cover_arm64_and_hyperdisk_balanced(self):
        docs = (ROOT / 'docs/WORKER_IMAGE.md').read_text()
        for token in (
            '_WORKER_ARCH',
            'bounded-on-demand-t2a-1h',
            'bounded-on-demand-c4a-1h',
            'hyperdisk-balanced',
            'docker/runner-release-arm64.json',
        ):
            self.assertIn(token, docs)


if __name__ == '__main__':
    unittest.main()
