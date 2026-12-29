# Repository automation

Public pull-request validation runs on GitHub-hosted Ubuntu runners with read-only repository tokens, `persist-credentials: false`, and zero cloud secrets or OIDC deployment authority.

For full CI coverage details, Node 24 source-profile qualification (`scripts/qualify-source-profile.py`), PowerShell requirements, offline Terraform validation, and what green CI does **not** qualify, see [docs/CI_AND_QUALIFICATION.md](../docs/CI_AND_QUALIFICATION.md).
