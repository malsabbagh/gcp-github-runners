#!/usr/bin/env python3
"""Discover Python regression directories; fail on skipped core tests.

The optional tests/powershell suite runs automatically when pwsh is available,
or fails if absent when --require-pwsh / CI_REQUIRE_PWSH=1 is set.
"""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
CHILD = """
import sys, unittest
suite = unittest.TestLoader().discover(sys.argv[1], pattern='test_*.py')
result = unittest.TextTestRunner(verbosity=1).run(suite)
if result.skipped:
    print('Incomplete Python qualification: skipped tests are failures.', file=sys.stderr)
sys.exit(0 if result.wasSuccessful() and not result.skipped else 1)
"""


def run_suite(directory: Path) -> bool:
    print(f'Python suite: {directory.relative_to(ROOT)}', flush=True)
    result = subprocess.run([sys.executable, '-B', '-c', CHILD, str(directory)], cwd=ROOT)
    return result.returncode == 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--require-pwsh', action='store_true', help='Fail if pwsh is not available.')
    parser.add_argument('--skip-pwsh', action='store_true', help='Explicitly skip optional tests/powershell locally.')
    parser.add_argument('--only-powershell', action='store_true', help='Run only tests/powershell (requires pwsh).')
    args = parser.parse_args(argv)

    all_dirs = sorted({
        path.parent for path in (ROOT / 'tests').rglob('test_*.py')
        if not any(part in ('node_modules', '__pycache__') for part in path.parts)
    })
    if not all_dirs:
        print('No Python regression suites found.', file=sys.stderr)
        return 1

    ps_dir = ROOT / 'tests' / 'powershell'
    core_dirs = [d for d in all_dirs if d != ps_dir]
    has_ps_dir = ps_dir in all_dirs

    pwsh_bin = os.environ.get('POWERSHELL_BIN') or shutil.which('pwsh')
    require_pwsh = args.require_pwsh or args.only_powershell or os.environ.get('CI_REQUIRE_PWSH') == '1'
    if args.skip_pwsh and require_pwsh:
        print('--skip-pwsh cannot be combined with --require-pwsh, --only-powershell, or CI_REQUIRE_PWSH=1.', file=sys.stderr)
        return 2

    if args.only_powershell:
        if not has_ps_dir:
            print('tests/powershell directory not found.', file=sys.stderr)
            return 1
        if not pwsh_bin:
            print('PowerShell (pwsh) is required for --only-powershell.', file=sys.stderr)
            return 1
        return 0 if run_suite(ps_dir) else 1

    failures = 0
    for directory in core_dirs:
        if not run_suite(directory):
            failures += 1

    if has_ps_dir:
        if require_pwsh and not pwsh_bin:
            print('PowerShell (pwsh) is required when CI_REQUIRE_PWSH=1 or --require-pwsh is set.', file=sys.stderr)
            return 1
        if pwsh_bin and not args.skip_pwsh:
            if not run_suite(ps_dir):
                failures += 1
        else:
            reason = '--skip-pwsh requested' if args.skip_pwsh else 'pwsh not detected on POSIX'
            print(
                f'Notice: {reason}; skipping optional tests/powershell suite '
                '(set CI_REQUIRE_PWSH=1 to require it).',
                flush=True,
            )

    return int(failures != 0)


if __name__ == '__main__':
    raise SystemExit(main())
