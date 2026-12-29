# CI and offline qualification

This guide documents repository automation, offline source-profile qualification, and the boundary between automated checks and live cloud acceptance.

## Repository automation

Public pull-request validation uses GitHub-hosted Ubuntu runners (`ubuntu-24.04`) and read-only repository tokens (`contents: read`). Checkout credentials are not persisted (`persist-credentials: false`). Tests receive no cloud/provider secrets, GitHub App credentials, or OIDC deployment authority.

The core CI workflow ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs:

- **Node 24 regression suites:** built-in Node fixtures (`tests/*.test.js`), full `webhook-handler` Jest suite, and full `cleanup-function` Jest suite via `npm ci --ignore-scripts --no-audit --no-fund && npm test`.
- **Coverage gate:** `npm run test:coverage-check` enforcing at least **81% per production JavaScript file** across lines, branches, functions, and statements (including unexecuted production files).
- **Python regression suites:** `scripts/test-python.py`, which discovers all core Python regression directories (including `scripts/operator_cli.py` tests) and treats skipped core suites as failures. PowerShell (`pwsh`) is optional on POSIX developer machines; CI sets `CI_REQUIRE_PWSH=1` on `ubuntu-24.04` and runs `.ps1` wrapper smoke tests on `windows-latest`.
- **Syntax, dependency, and archive checks:** JavaScript, Python, Bash, and PowerShell syntax checks, `npm run check:dependencies`, `npm run check:archive`, and `npm run check:state-observations`.
- **Terraform validation:** `terraform init -backend=false -input=false -lockfile=readonly`, `fmt -check -recursive`, `validate`, and mocked `terraform test`. No backend state is accessed and nothing is deployed.

## Source-profile qualification

Core CI also runs `python3 scripts/qualify-source-profile.py` on Node 24. It:

1. Materializes a temporary offline qualification tree with synthetic inputs outside the repository.
2. Independently installs the supported standalone deployment lock and both retained reference locks (`source-compatible/` and `hybrid-cleanup-handler`).
3. Runs reference regression and coverage checks using synthetic clients and loopback transports with zero provider operations.

Coverage reports are generated locally during checks; no coverage report publisher or artifact upload is configured.

## Local start-here commands

Use Node 24, npm, Python 3, and Bash for the core local regression suite on POSIX (PowerShell `pwsh` is optional locally and required only for `tests/powershell` or when `CI_REQUIRE_PWSH=1`). Terraform 1.9.8 validates infrastructure modules; Packer is needed only for image qualification or building.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

Local testing requires no cloud credentials. See [validation instructions](../TEST_SCRIPTS_README.md) for individual commands, inventory regeneration, packaging receipts, and coverage limits.

## What offline CI does not qualify

Successful fixtures, static checks, offline Terraform validation, and passing source-profile qualification are source evidence only. They do **not** establish:

- Effective live IAM boundaries, impersonation policies, or secret access controls.
- Worker image provenance, boot behavior, guest-agent metadata, or post-start runner auto-update state.
- Private VPC networking, egress routes, or ingress restrictions.
- Real GitHub App installation permissions, upstream JIT token lifetime, or webhook delivery.
- Live actor/cgroup quiescence, Spot preemption recovery, or safe retirement of real workers.
- Isolation against public-fork PRs, untrusted code, or arbitrary hostile workloads.
- Dependency advisory clearance beyond locked versions and inspected API exposure.

Destructive lifecycle, JIT/bootstrap, and scheduler qualification controls remain disabled by default until the target environment completes the acceptance process in [DEPLOYMENT.md](../DEPLOYMENT.md).

## Related documentation

- [Validation instructions](../TEST_SCRIPTS_README.md)
- [Operator qualification packet](QUALIFICATION.md)
- [Dated dependency assessment](DEPENDENCIES.md)
- [Compatibility and supported profiles](MIGRATION.md)
- [CI workflow](../.github/workflows/ci.yml)
