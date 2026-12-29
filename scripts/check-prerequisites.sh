#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do
  case "$(printf '%s' "$arg" | tr '[:upper:]' '[:lower:]')" in
    --deploy|-deploy|--deploy=*|--deploy:*|-deploy=*|-deploy:*)
      echo "Direct deployment is disabled. Apply Terraform separately after review." >&2
      exit 1
      ;;
  esac
done
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
exec python3 "$root/scripts/operator_cli.py" check-prerequisites "$@"
