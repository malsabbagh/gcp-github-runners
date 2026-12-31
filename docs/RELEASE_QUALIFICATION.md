# Release Qualification Packet

This document defines the pre-tag readiness checklist for cutting the first immutable public release of `gcp-github-runners`. It grants **no** authorization to create/push Git tags, publish GitHub Releases, apply Terraform, modify IAM, or deploy cloud resources.

## 1. Version Reconciliation

The private package manifests and lockfile headers are aligned to `"0.1.0-rc.2"` (still `"private": true`, with no public npm package published) for the experimental source-only prerelease tracked in [issue #56](https://github.com/malsabbagh/gcp-github-runners/issues/56). See [v0.1.0-rc.2 release notes](releases/v0.1.0-rc.2.md) for included scope, open Dependabot dispositions, legacy `v0.2.0` deprecation schedule, and explicit non-claims.

- **Option A (`v0.1.0-rc.2`, selected for source-only preview):** Clearly labeled experimental source-only prerelease; does **not** assert live GCP qualification.
- **Option B (`v0.1.0` / `v1.0.0`, promotion path):** Only after completing the bounded capacity-1 sandbox lifecycle trial ([issue #55](https://github.com/malsabbagh/gcp-github-runners/issues/55)) and live qualification checks below on the exact immutable commit.

## 2. Offline CI & Source Qualification Gates

Per [AGENTS.md](../AGENTS.md), **complete green required remote GitHub Actions CI on the exact immutable candidate commit is authoritative**. Verify:

- [ ] `CI/qualification` passed on `ubuntu-24.04` (Node 24, Python 3.12, `pwsh` for source-profile qualification and syntax checks):
  - `npm ci --ignore-scripts --no-audit --no-fund`
  - `npm run check:archive` and `npm run check:dependencies`
  - `npm run test:coverage-check` (every production JS file >= 81% across lines, branches, functions, and statements)
  - `npm run test:acceptance-matrix` (10/10 scenarios passed, 0 skipped)
  - `python scripts/qualify-source-profile.py`
  - JS/Python/Bash/PowerShell syntax checks
- [ ] `CI/powershell-wrappers` passed on `windows-latest` (`pwsh` wrapper verification).
- [ ] `CI/terraform` passed (`terraform fmt -check -recursive`, `terraform init -backend=false -lockfile=readonly`, `terraform validate`, `terraform test`).
- [ ] `python3 -B tests/qualification/packet.py --source-commit <COMMIT> --source-tree <TREE> --mode preparation` reports `preparation_complete: true` and `issues: []`.
- [ ] Local packaging receipt generated from the clean committed candidate: `npm run package:controller -- dist/<fresh-run>/controller` (retain archive SHA-256 and manifest receipt outside public Git).

## 3. 10-Scenario Offline Acceptance Matrix

`npm run test:acceptance-matrix` executes `tests/integration/acceptance-matrix.cjs` against the real controller and retirement modules with deterministic fake GitHub App, Managed Instance Verifier, and Compute adapters:

| # | Scenario | Key Invariant Verified |
|---|---|---|
| 1 | Happy-path `runners_per_vm = 1` | Reserve -> hydrate -> single-use JIT (no secret stored) -> association -> drain/stop ack -> delete -> release |
| 2 | Duplicate `workflow_job.queued` delivery | Single reservation, exactly 1 build submission |
| 3 | Cancelled before VM provisioning submission | Clean demand completion, zero VM/build submitted |
| 4 | Cancelled after VM provisioning submission | Capacity stays charged, consumed claim withheld on cancel during mint |
| 5 | Uncertain submission + `scheduled-recovery.js` | No double-submit; failed unissued slot released on exact `NOT_FOUND` + failed build; waiting demand replayed |
| 6 | Managed-instance identity mismatch at `/bootstrap` | Rejected with zero mints and no JIT token leaked |
| 7 | Worker VM restart replay containment | Second `/bootstrap` rejected with `BOOTSTRAP_REPLAY_REJECTED` |
| 8 | Actual-job association race & conflict | Concurrent `in_progress`/`completed` atomic; conflicting job records sticky conflict blocking retirement |
| 9 | Premature capacity-release prevention | Capacity held while VM is `RUNNING` or `STOPPING`; released only on confirmed `NOT_FOUND` |
| 10 | Multi-runner (`runners_per_vm = 4`) partial retirement | Slots 0–2 retire via `slot_retired` without stopping VM; slot 3 triggers single-use stop/delete |

Run with the local Firestore emulator when Java 21.0.13 and the pinned emulator JAR are available:

```sh
LOCAL_FIRESTORE_JAVA=/absolute/path/to/java21/bin/java \
LOCAL_FIRESTORE_JAR=/absolute/path/to/cloud-firestore-emulator-v1.22.0.jar \
npm run test:acceptance-matrix -- --backend emulator
```

Without those tools, `npm run test:acceptance-matrix` uses the transactional `in-memory` Firestore backend automatically (0 skips allowed).

## 4. Residual Live-Cloud Qualification (Operator-Authorized Only)

Offline CI and the local Firestore emulator **cannot** prove live cloud security, billing, or provider semantics. Before enabling production flags or cutting a production-ready release, an authorized operator must complete and record in a restricted evidence location (per [DEPLOYMENT.md](../DEPLOYMENT.md) and [docs/QUALIFICATION.md](QUALIFICATION.md)):

- Real Google metadata full-format JWT claims, exact audience verification, and zero OAuth scopes on worker VMs.
- Private networking / Cloud NAT egress and confirmation that workers cannot read management secrets, write Firestore, or invoke Compute APIs.
- GitHub App private-repository enforcement, numeric repository ID verification, and real upstream JIT expiry behavior (`providerExpiresAtMs`).
- Effective IAM boundaries across all five identities (`Controller`, `Provisioner`, `Scheduler/Cleanup`, `Worker`, `Function Build`).
- Spot preemption / zone fallback behavior and asynchronous Compute Engine stop/delete readback confirming post-delete absence.
- Capacity-one disposable-repository end-to-end trial and cleanup receipt before enabling `runners_per_vm > 1`.

## 5. Release Authority Rules (`AGENTS.md`)

- Do **not** create or push Git tags or GitHub Releases from an unapproved coding session.
- When ReleaseMarshal is authorized, follow its canonical runbook: Marshal-controlled version tag, remote validation, build, publication, and installed-consumer verification on the exact immutable candidate.
- Preserve protected branch approvals, provenance checks, and all eight default-`false` readiness flags in source.
