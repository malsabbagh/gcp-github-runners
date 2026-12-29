#!/usr/bin/env python3
"""Compatibility shim delegating to scripts/operator_cli.py sync-terraform-config."""
from pathlib import Path
import json
import subprocess
import sys

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from operator_cli import RUNTIME_KEYS, main as _operator_main, run_sync_terraform_config  # noqa: E402,F401


def main() -> int:
    return _operator_main(['sync-terraform-config', *sys.argv[1:]])


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (ValueError, KeyError, OSError, json.JSONDecodeError, subprocess.CalledProcessError) as error:
        print(str(error) if isinstance(error, ValueError) else 'Configuration command failed.', file=sys.stderr)
        raise SystemExit(1)
