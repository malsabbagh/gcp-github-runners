"""Install a SHA-verified upstream archive. Runs only during image baking.

No registration, provider credential, cloud API, or startup exchange occurs here.
"""
import hashlib
import json
from pathlib import Path
import posixpath
import re
import sys
import tarfile


# Official Linux x64/arm64 tarballs include these six relative Node CLI aliases.
# Never extract archive links. Generate ordinary launchers using fixed paths so
# the CLI scripts still resolve their modules relative to the original script.
SUPPORTED_ARCHITECTURES = ('linux-x64', 'linux-arm64')
NODE_CLI = {
    f'externals/{runtime}/bin/{command}': f'../lib/node_modules/{script}'
    for runtime in ('node20', 'node24')
    for command, script in {
        'npm': 'npm/bin/npm-cli.js',
        'npx': 'npm/bin/npx-cli.js',
        'corepack': 'corepack/dist/corepack.js',
    }.items()
}


def release(lock):
    value = json.loads(Path(lock).read_text())
    keys = {'version', 'architecture', 'url', 'sha256', 'provenance'}
    if not isinstance(value, dict) or set(value) != keys or \
            not all(isinstance(value[k], str) for k in keys) or \
            not re.fullmatch(r'2\.[0-9]+\.[0-9]+', value['version']) or \
            value['architecture'] not in SUPPORTED_ARCHITECTURES or \
            not re.fullmatch(r'[a-f0-9]{64}', value['sha256']):
        raise ValueError('RUNNER_RELEASE_INVALID')
    base = 'https://github.com/actions/runner/releases/'
    arch = value['architecture']
    if value['url'] != base + 'download/v' + value['version'] + '/actions-runner-' + arch + '-' + value['version'] + '.tar.gz' or \
            value['provenance'] != base + 'tag/v' + value['version']:
        raise ValueError('RUNNER_RELEASE_INVALID')
    return value


def install(lock, archive, destination):
    locked = release(lock)
    archive = Path(archive)
    with archive.open('rb') as stream:
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1048576), b''):
            digest.update(chunk)
        digest = digest.hexdigest()
    if digest != locked['sha256']:
        raise ValueError('RUNNER_CHECKSUM_MISMATCH')
    target = Path(destination)
    if target.exists():
        raise ValueError('RUNNER_DESTINATION_EXISTS')
    # Inspect every member before creating anything, including forward links.
    with tarfile.open(archive, 'r:gz') as stream:
        members = stream.getmembers()
        if not members or len(members) > 50000 or sum(m.size for m in members) > 2000000000:
            raise ValueError('RUNNER_ARCHIVE_INVALID')
        seen = set()
        dirs = set()
        regular = {}
        unpack = []
        launchers = {}
        for member in members:
            parts = Path(member.name).parts
            if member.name in ('.', './') and member.isdir():
                continue
            normalized = '/'.join(parts)
            if not parts or normalized in seen or Path(member.name).is_absolute() or '..' in parts or \
                    member.mode & 0o6000:
                raise ValueError('RUNNER_ARCHIVE_INVALID')
            seen.add(normalized)
            if member.issym() and normalized in NODE_CLI and member.size == 0 and \
                    member.linkname == NODE_CLI[normalized]:
                launchers[normalized] = NODE_CLI[normalized]
            elif (member.isfile() or member.isdir()) and normalized not in NODE_CLI:
                unpack.append(member)
                if member.isfile():
                    regular[normalized] = member.mode
                else:
                    dirs.add(normalized)
            else:
                raise ValueError('RUNNER_ARCHIVE_INVALID')
        for name, script in launchers.items():
            parent = posixpath.dirname(name)
            binary = posixpath.join(parent, 'node')
            target_script = posixpath.normpath(posixpath.join(parent, script))
            if parent not in dirs or \
                    not re.fullmatch(r'\.\./lib/node_modules/[A-Za-z0-9._/-]+', script) or \
                    not regular.get(binary, 0) & 0o111 or target_script not in regular or \
                    any(other.startswith(name + '/') for other in seen):
                raise ValueError('RUNNER_ARCHIVE_INVALID')
        if not {'run.sh', 'bin/Runner.Listener'}.issubset(regular):
            raise ValueError('RUNNER_ARCHIVE_INVALID')
        if any(name in seen for name in ('.runner', '.credentials', '.credentials_rsaparams')):
            raise ValueError('RUNNER_ALREADY_CONFIGURED')
        target.mkdir(mode=0o700)
        # We prevalidated every member; Python 3.11's tarfile lacks filter=data.
        stream.extractall(target, members=unpack)
    for name, script in launchers.items():
        launcher = target / name
        with launcher.open('x', encoding='ascii') as handle:
            # Omit '--' before "$@" intentionally so upstream npm/npx/corepack flags pass through.
            handle.write('#!/bin/sh\nset -eu\n'
                         'bin_dir=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)\n'
                         f'exec "$bin_dir/node" "$bin_dir/{script}" "$@"\n')
        launcher.chmod(0o755)
    (target / 'release-provenance.json').write_text(json.dumps(locked, sort_keys=True) + '\n')


if __name__ == '__main__':
    if len(sys.argv) != 4:
        raise SystemExit('usage: install-runner.py LOCK ARCHIVE NEW_DIRECTORY')
    install(*sys.argv[1:])
