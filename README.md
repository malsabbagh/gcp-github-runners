# GCP GitHub Runners

Ephemeral, self-hosted GitHub Actions runners on private Google Cloud Spot VMs with durable Firestore state management, a five-identity zero-PAT security model, and conservative incarnation-bound retirement.

Authenticated repository webhooks reserve capacity transactionally in Firestore. An asynchronous provisioner launches private Spot VMs from a pinned worker image, workers prove managed-instance identity to receive single-use GitHub App JIT tokens, and the controller reconciles uncertain outcomes and retires exact worker incarnations before releasing capacity.

## Supported scope

The supported deployment targets **trusted private workload repositories** (`private === true`, matching the configured repository name, numeric repository ID, and allowlisted routing labels).

- **Unsupported workloads:** Public repositories, untrusted fork pull requests, and arbitrary hostile workloads are **not** supported. Public pull-request CI belongs on GitHub-hosted runners. One disposable Spot VM limits reuse, but does not by itself establish a complete adversarial isolation boundary.
- **No PATs on workers:** Workers never receive GitHub App private keys, personal access tokens, Compute management permissions, or authoritative Firestore write access.
- **Conservative defaults:** Destructive lifecycle, JIT/bootstrap, and scheduler qualification controls remain disabled by default until the target environment completes the acceptance checks in [DEPLOYMENT.md](DEPLOYMENT.md).

## Architecture and allocation lifecycle

```mermaid
flowchart LR
    G["GitHub workflow_job webhook"] --> C["Controller (raw-byte HMAC + repo ID / private / label / App authority)"]
    C <--> F["Firestore (transactional reservation & state)"]
    C --> P["Async Provisioner (distinct SA)"]
    P --> W["Private GCE Spot VM (one-job-worker.service)"]
    W --> B["/bootstrap (GCE managed-instance proof)"]
    B --> J["Single-use GitHub App JIT token"]
    J --> W
    W --> WC["/worker-control/poll & /ack (outbound drain/stop)"]
    WC --> C
    S["Authenticated Scheduler (OIDC)"] --> C
    C --> R["Exact runner & VM retirement (cloud absence verified)"]
    R --> F
```

1. **Webhook admission:** The controller verifies the HMAC signature over the exact raw request body before JSON parsing or durable state mutation. It enforces the configured repository name, numeric repository ID, strict `private === true` visibility, allowlisted labels, and current GitHub App authority.
2. **Transactional reservation:** Firestore tracks each allocation by `(repository, run, job, attempt)`. Transactions reserve capacity before provisioning so duplicate deliveries and ambiguous submissions cannot exceed configured capacity.
3. **Asynchronous provisioning:** A separate Provisioner identity launches a private Spot VM from the configured instance template and subnetwork. Acceptance of a build request does not prove a VM exists or a job ran.
4. **Managed-instance bootstrap:** The worker proves its GCE managed-instance identity to `/bootstrap`, which issues an allocation- and incarnation-bound single-use GitHub App JIT token.
5. **Control & recovery:** Workers poll outbound `/worker-control/poll` and send `/worker-control/ack` updates. An authenticated scheduler invokes bounded recovery passes to replay waiting demand fairly and reconcile uncertain provider outcomes.
6. **Conservative retirement:** After terminal-job evidence, verified drain/stop acknowledgements, and ephemeral-runner absence, the controller records a single-use stop intent and verifies cloud instance absence before releasing capacity. Ambiguous outcomes remain charged.

## Five-identity security model

| Identity | Permitted responsibilities | Explicit non-permissions / boundary |
|---|---|---|
| **Controller** | HMAC verification, repository/label admission, Firestore state transitions, webhook-secret and App-key reads, `/bootstrap` identity proof & JIT release, runner inspection, retirement orchestration | Never holds `compute.instances.insert`/`delete` or `iam.serviceAccounts.actAs` on the Worker service account |
| **Provisioner** | Asynchronous managed Spot VM creation and reconciliation from the configured template and subnetwork | May attach **only** the configured Worker service account; never receives GitHub App private keys or webhook secrets |
| **Scheduler / cleanup caller** | Authenticated OIDC invocation of controller recovery and management endpoints | Does not directly delete VMs, deregister runners, or write Firestore state |
| **Worker** | Runs ephemeral job(s) and outbound allocation/incarnation-bound `/bootstrap` and `/worker-control` polling | Never holds GitHub App private keys, PATs, Compute management permissions, authoritative Firestore write access, or default Docker socket exposure |
| **Function build identity** | Builds the controller deployment artifact from reviewed source | Operator-supplied and isolated from runtime identities |

See [ARCHITECTURE.md](ARCHITECTURE.md) and [SECURITY.md](SECURITY.md) for full threat-boundary details.

## Runner profiles and isolation trade-offs

| Profile | Setting | Isolation & state layout | Credentials & capacity | Preemption & retirement |
|---|---|---|---|---|
| `trusted-private-one-job` | `runners_per_vm = 1` (default) | Full VM boundary per job in `/var/lib/ephemeral-runner` | Zero PATs; 1 single-use JIT token per VM; up to `max_runner_vms` jobs | 1 job affected per Spot preemption; VM stopped and deleted on job retirement |
| `trusted-private-multi-runner` | `runners_per_vm = 2..16` (opt-in) | Shared OS, memory, disk, and network namespace across slots of the **same** repository/installation (strict per-repo & per-installation VM affinity enforced in multi-repo mode); isolated per-slot directories under `/var/lib/ephemeral-runner/slots/slot-<i>/` | Zero PATs; distinct single-use JIT token per slot (`<vm>-s<i>`); packs up to `max_runner_vms × runners_per_vm` jobs | Spot preemption/OOM affects all active slots on the VM; non-final slots permanently retire (`slot_retired`) without stopping the VM; final slot stops and deletes the VM |
| `ci-docker` image toolchain | `_WORKER_TOOLCHAIN_PROFILE=ci-docker` (opt-in) | Adds unprivileged `runner` user to the `docker` group (root-equivalent inside the disposable Spot VM); `/var/lib/docker/*` cleared before snapshot | Same zero-PAT JIT model as selected runner profile | Trusted private CI workloads only — never untrusted fork PRs |
| Multi-profile runner pools | `runner_profiles = { ... }` (opt-in, `cloud_run_direct`) | Isolated `google_compute_instance_template.worker_profile` per pool (`metadata["worker-pool"]`); empty preserves default template with zero churn | 4-tuple `(repositoryId, installationId, profileName, instanceTemplateName)` isolation; aggregate `max_runner_vms <= 250`; ambiguous labels fail closed | Independent per-profile capacity prevents head-of-line blocking; see [DEPLOYMENT.md](DEPLOYMENT.md#multi-profile-runner-pools-runner_profiles) |

## 5-step operator deployment path

Terraform owns all cloud deployment; setup scripts generate ignored local inputs and never deploy. For the full walkthrough and acceptance matrix, see [DEPLOYMENT.md](DEPLOYMENT.md).

1. **Verify prerequisites and run offline tests:** Install Node 24, npm, Python 3, Bash, PowerShell (for the full script-wrapper regression suite), and Terraform 1.9.8 (plus Packer for image builds), then run:
   ```sh
   npm ci --ignore-scripts --no-audit --no-fund
   npm test
   ```
2. **Stage and build the worker image:** Stage the allowlisted image source locally (`python3 packaging/worker-image-source.py stage --output dist/worker-image-source`), verify it, and perform an operator-authorized Packer or Cloud Build image build per [docs/WORKER_IMAGE.md](docs/WORKER_IMAGE.md).
3. **Package the controller and prepare local inputs:** From a clean committed checkout, run `npm run package:controller -- dist/<fresh-run>/controller` to create the verified `controller.zip` and `controller-receipt.json`. Generate ignored local `terraform/terraform.tfvars` via `bash scripts/setup.sh` (or the PowerShell equivalent).
4. **Apply Terraform and sync outputs:** After operator authorization and plan review, apply Terraform, then run `bash scripts/sync-terraform-config.sh` (or `scripts/sync-terraform-config.ps1`) to export non-secret runtime configuration and secret references (mode `0600`).
5. **Register the webhook and run acceptance checks:** Run `bash scripts/setup-webhook.sh` (or `scripts/setup-webhook.ps1`) for your trusted private repository, then complete the acceptance matrix in [DEPLOYMENT.md](DEPLOYMENT.md#acceptance-before-enabling-lifecycle-controls) before enabling destructive lifecycle, JIT, or scheduler qualification controls.

## Documentation index

| Guide | Purpose |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Lifecycle design, identity boundaries, single- vs multi-runner trade-offs, and code layout |
| [SECURITY.md](SECURITY.md) | Security invariants, vulnerability reporting, and workload trust boundaries |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Canonical Terraform deployment, operator setup, acceptance matrix, and removal |
| [CLEANUP_SCRIPTS_README.md](CLEANUP_SCRIPTS_README.md) | Conservative cleanup, fenced management CLI (`scripts/management.py`), and recovery |
| [TEST_SCRIPTS_README.md](TEST_SCRIPTS_README.md) | Local test commands, 81% per-file JS coverage gate, and archive/packaging checks |
| [docs/CI_AND_QUALIFICATION.md](docs/CI_AND_QUALIFICATION.md) | Public PR CI automation, Node 24 source-profile qualification, and offline limits |
| [docs/JOB_USAGE.md](docs/JOB_USAGE.md) | Workflow routing labels and trusted private repository job examples |
| [docs/WORKER_IMAGE.md](docs/WORKER_IMAGE.md) | Native image staging, pinned runner provenance, and `ci-docker` toolchain profile |
| [docs/MONITORING.md](docs/MONITORING.md) | Recovery signals, structured monitoring guidelines, and optional error alerts |
| [docs/QUALIFICATION.md](docs/QUALIFICATION.md) | Operator qualification packet and readiness validation |
| [docs/FIRST_JOB.md](docs/FIRST_JOB.md) | Dependency-ordered checklist for a bounded first Spot VM smoke job |
| [docs/MIGRATION.md](docs/MIGRATION.md) | Compatibility boundaries and change ledger |
| [docs/DEPENDENCIES.md](docs/DEPENDENCIES.md) | Dated dependency assessment, locked versions, and API exposure notes |

## Offline compatibility references

The [compatibility reference](source-compatible/README.md) retains older handlers, worker variants, and operator tools for inspection and isolated offline regression qualification. It is **not** a supported deployment profile. Privileged, shared-host, and worker-credential variants must never run public PRs or hostile jobs.

The deprecated `cloud_build_legacy` transport (`@google-cloud/cloudbuild`) and `source-compatible/` tree are planned for removal in `v0.2.0`; see the [legacy deprecation roadmap](docs/MIGRATION.md#legacy-deprecation-and-retirement-roadmap).

## License and notices

Copyright (c) 2026 Mohamad Alsabbagh. Licensed under the [MIT License](LICENSE); [third-party notices](NOTICE.md) continue to apply. Review the [dated dependency assessment](docs/DEPENDENCIES.md) before installation; pinned versions and passing tests are not advisory clearance.
