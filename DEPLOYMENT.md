# Deployment and operator setup

This guide describes the supported installation path. Cloud deployment, live IAM changes, image creation, webhook registration, App installation and repository Actions activation require separate operator authorization. The compatibility references are not a deployment path.

For the dependency-ordered App/webhook/configuration checklist and the bounded
one-Spot-VM smoke job, start with [the first-job guide](docs/FIRST_JOB.md).

## Required operator inputs

Choose an independently authorized Google Cloud project and region/zone. Terraform creates the dedicated private network/subnet/NAT, named Firestore database and distinct controller/provisioner/scheduler/worker identities. Supply an existing separately authorized function-build identity. Review those resources and IAM grants before applying them, including the approved egress route to GitHub and the controller. The worker needs private connectivity and an allocation broker invocation route; management credentials stay on the controller.

Choose an exact prequalified worker image resource and an immutable provisioning builder image digest. Supply the function-build service account, repository owner/name/branch, numeric GitHub repository/App/installation/runner-group IDs, a dedicated runner routing label, registered/required label lists, and the verified administrator invocation subject.

Secrets are external inputs. Configure numbered Secret Manager version references for the webhook HMAC secret and GitHub App private key. Never place secret payloads, PATs, private keys or provider API keys in Terraform variables, Git, images, logs or deployment archives. The GitHub App must be independently installed on the intended repository with the permissions required by the runner adapter.

## Prepare and validate locally

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run check:archive
npm run package:controller
bash scripts/setup.sh
terraform -chdir=terraform fmt -check -recursive
terraform -chdir=terraform init -backend=false -input=false -lockfile=readonly
terraform -chdir=terraform validate -no-color
```

`setup.sh`, `setup-clean.sh` and the PowerShell setup wrapper are thin shims around the unified stdlib Python CLI (`scripts/operator_cli.py`). They generate ignored `terraform/terraform.tfvars` with mode `0600` on POSIX, refuse to overwrite existing configuration unless `setup-clean.sh --overwrite` is explicitly requested, and reject `--deploy`/`-Deploy`. They do not create credentials, initialize Terraform, plan or apply. Alternatively, copy and edit the sanitized `terraform.tfvars.example`. Check every input against [terraform/README.md](terraform/README.md).

From a clean committed checkout, the packaging command creates `dist/controller/`, `dist/controller-manifest.json`, `dist/controller.zip` and `dist/controller-receipt.json` from the reviewed source contracts and deployment lock. For a new run use `npm run package:controller -- dist/<fresh-run>/controller`. It first checks inventory drift, then reopens the actual ZIP and verifies canonical entry paths, original bytes, SHA-256 hashes and Unix modes while rejecting extra/symlink entries. Supply that verified ZIP directly as `controller_archive_path`. Existing stage, manifest, ZIP and receipt paths are refused; choose a fresh run directory instead of overwriting earlier evidence.

The local receipt binds commit/tree, tool versions, tool/lock/inventory hashes, archive SHA/count and completed packaging commands. It explicitly covers packaging only; retain full source tests and hosted CI separately for the same revision. Historical records in `deployment/offline-qualification.json` preserve their original observations and do not qualify current source. See [validation instructions](TEST_SCRIPTS_README.md) for deliberate inventory regeneration. Packaging does not deploy or bundle ambient operator files. Do not archive the repository root or add local configuration/state. Validate/build the worker using the [native image tooling](docs/WORKER_IMAGE.md); building a cloud image is a separate authorized operation.

## Apply only after operator authorization

Initialize the intended backend and inspect a saved Terraform plan in the target project. Confirm identity separation, service-account attachment, numbered secret references, private networking, ingress and authenticated management routes. Terraform is the canonical deployment owner; do not deploy the historical webhook subdirectory independently. Only `provisioning_transport = "cloud_run_direct"` is supported (the deprecated `cloud_build_legacy` fallback and offline `source-compatible/` tree were removed in `v0.2.0`; see [docs/MIGRATION.md](docs/MIGRATION.md#legacy-deprecation-and-retirement-roadmap)).

After an approved apply, the configuration exporter reads `infrastructure_config.runtime_environment`:

```sh
bash scripts/sync-terraform-config.sh
# PowerShell equivalent
pwsh -File scripts/sync-terraform-config.ps1
```

The exporter writes ignored mode-0600 `.env.terraform` (or `.env.terraform.ps1`) and `.env.terraform.yaml` files containing configuration and secret references only. It does not deploy. `--deploy`/`-Deploy` is rejected to prevent a second deployment route.

Webhook registration is also an explicit operator action:

```sh
bash scripts/setup-webhook.sh
# PowerShell equivalent
pwsh -File scripts/setup-webhook.ps1
```

These scripts read Terraform's webhook URL, prompt for the existing HMAC secret and use authenticated GitHub tooling to configure a `workflow_job` webhook. They do not create/copy a cloud secret. Use a trusted private workload repository. The controller requires its configured numeric repository ID and private status in signed queued events and rechecks current repository identity/privacy through the GitHub App before demand, builds and JIT. Public/unproven queued events are ignored; unavailable authority is retryable. Earlier waiting records without that context are preserved for operator reconciliation. Before registration, verify that public webhook ingress accepts only the intended signed payload route and that bootstrap/management requests independently enforce their identity and audience checks. Preserve the configured controller audience/base path: the default broker URL is `<controller-url>/bootstrap`, and outbound worker control uses that broker base plus `/worker-control/poll` or `/worker-control/ack`. The deployment adapter validates broker/controller origin and base-path consistency; do not rewrite the broker to an unrelated root URL.

## Acceptance before enabling lifecycle controls

Use a disposable trusted-repository test job with the exact required labels. Record each allocation's expected job/run/attempt, reservation, build, instance numeric ID, runner ID, registered labels and completion evidence through secure operator tooling. Verify duplicate delivery, cancellation before/after submission, uncertain submission, worker identity mismatch, restart containment, actual-job association, scheduler retries and retirement without prematurely freeing capacity.

Prove that the worker cannot read management secrets, mutate authoritative Firestore allocation state or invoke Compute management APIs. Verify the actual private networking, GitHub App/JIT behavior and lifetime, IAM impersonation boundaries, shutdown/control transport and post-delete cloud absence. Enable qualification controls only for properties the target environment has demonstrated. Busy workers and ambiguous instances must remain charged.

Repository CI has no cloud deployment authority; see [repository automation](.github/README.md).

## Removal

Stop admission and scheduler invocation deliberately, retain state needed to reconcile active/uncertain workers, and retire exact owned instances through the controller. Confirm no charged allocations or managed workers remain before preparing and inspecting a Terraform destroy plan with `bash scripts/destroy-resources.sh`. This helper creates ignored `terraform/destroy.tfplan` and never applies it. Do not delete state records to manufacture capacity or use age-only runner/VM deletion. Remove the independently installed GitHub webhook/App and external credentials through the authorized operator channels after verifying no active dependency remains.

## Repository trust and visibility

Do not attach this controller to a public source repository or run public-fork jobs on it. All writers and workflows of every configured private workload repository must be trusted. Labels, HMAC signatures and queue identity do not establish the trust of the job GitHub ultimately dispatches. Use hosted runners for untrusted PR validation.

### Sharing one stack across multiple private repositories or GitHub Apps

By default, one deployment serves the primary repository configured by `repository_owner`/`repository_name` and the primary GitHub App. To share the same zero-idle-VM GCP stack across additional trusted private repositories (including repositories under a different owner or a second personal GitHub App), set optional `allowed_repositories` in `terraform/terraform.tfvars`. Each entry requires `owner`, `repo`, and numeric `repository_id`; optional `app_id`, `installation_id`, `runner_group_id`, `private_key_version`, and `webhook_secret_version` default to the primary values when omitted. Leaving `allowed_repositories` empty preserves single-repository behavior with zero IAM churn.

- Every distinct webhook secret is verified against the exact raw request bytes **before** JSON parsing, and the matched secret version must belong to the resolved repository's configured `webhook_secret_version` (preventing cross-app secret confusion).
- Every GitHub App call (`verifyPrivateRepository`, `mintJit`, `listRunnerPage`, `inspectOwnedRunner`, `deregisterOwnedRunner`) is scoped to that repository's own App installation and `repositoryIds`.
- The private direct provisioner receives only `{owner, repo}` pairs in `ALLOWED_REPOS_JSON` (no App IDs or Secret Manager references).
- In `runners_per_vm > 1` mode (including with `ci-docker`), slot packing enforces strict **per-repository and per-installation** VM affinity across four layers: the coordinator stamps `repoOwner`, `repoName`, `repositoryId`, `appId`, and `installationId` onto every reservation and fails closed on untagged/mismatched anchors in multi-repo mode; `/bootstrap` (`readSlotAssignment` and `claimBootstrap`) verifies sibling entries and the `hostAllocationKey` document; recovery, lifecycle dispatch, and retirement verify GCE metadata `repo-owner`/`repo-name` on reused VMs; and `startup/one-job-worker.py` verifies secondary slot assignments against VM metadata before writing `consumed-startup.json` or exchanging a JIT token. Two different repositories or GitHub App installations never share a Spot VM, kernel, `/tmp`, or `docker` group; concurrent slots of the *same* repository on `runners_per_vm > 1` share that repository's VM.

Before changing a workload repository's visibility, stop new demand, drain/reconcile the deployment and verify absence of registered runners and cloud workers. The App adapter refuses public repositories even for runner cleanup; changing visibility first can leave work that requires explicit operator reconciliation. Preserve uncertain capacity and incarnation evidence rather than deleting it. Publishing this project's source requires no cloud deployment or Actions activation.

## Multi-profile runner pools (`runner_profiles`)

Leave `runner_profiles = {}` (default) to keep single-profile behavior with zero template churn and `RUNNER_PROFILES_JSON` omitted from runtime environments. To route jobs across distinct Spot VM sizes, densities, or architectures (such as `fast`, `heavy`, and `arm64`), define named entries in `runner_profiles` with `provisioning_transport = "cloud_run_direct"`.

### Disk sizing and density guidelines

- **Dense `fast` pools (`runners_per_vm = 8..12`):** size `worker_disk_size_gb` at **60–80 GiB**. Worker startup hardlinks immutable `runner/bin` and `runner/externals` trees per slot and purges per-slot `_work/` and `tmp/` directories after `worker-control.py` completes (preserving `consumed-startup.json` and `local-exit.json` tombstones).
- **Heavy / build pools (`runners_per_vm = 1..2`):** size `worker_disk_size_gb` at **100+ GiB** (use `pd-ssd` or `hyperdisk-balanced` for I/O-heavy builds).
- **Gen4 machine families (`c4-*`, `c4a-*`):** always set `worker_disk_type = "hyperdisk-balanced"` (`pd-balanced` and `pd-standard` are rejected by Terraform validation).
- **Aggregate ceiling:** total `max_runner_vms` across the default pool plus all `runner_profiles` entries must not exceed `250`.

### Instance template rotation (`hashicorp/google` 6.50.0)

`google_compute_instance_template.worker` stays untouched when `runner_profiles = {}`. Named pools use `google_compute_instance_template.worker_profile` with `for_each = var.runner_profiles`, `name_prefix = "${var.name_prefix}-${each.key}-"`, and `create_before_destroy = true`. With `hashicorp/google` `6.50.0`, modifying a profile rotates only that profile's template; active VMs launched from the prior template remain pinned to their recorded `(repositoryId, installationId, profileName, instanceTemplateName)` 4-tuple for slot reuse, `/bootstrap` verification, recovery, and retirement until they naturally drain and retire. Do not force-delete an in-use template while active slots still reference it.

## Worker egress modes and networking cost control

Two egress modes are supported via `worker_egress_mode` in `terraform/profile-variables.tf`:

| Mode | Resources created | Cost profile | Security posture |
|---|---|---|---|
| `cloud_nat` (default) | Cloud Router + Cloud NAT (`auto_network_tier = var.nat_network_tier`, default `"STANDARD"`) | Pays Cloud NAT data processing (~US$0.045/GiB on **both** inbound and outbound internet traffic) plus hourly gateway/IP fees. `nat_network_tier = "STANDARD"` gives 200 GiB/month/region free Standard-Tier egress (then ~US$0.085/GiB vs. ~US$0.12/GiB on `"PREMIUM"`), but does **not** waive Cloud NAT data processing. | Zero external IPs on workers; `direct-provisioner`, `managed-instance-verifier`, and `allocation-recovery` reject any `accessConfigs`/`ipv6AccessConfigs`. |
| `direct_standard_ephemeral` (opt-in) | Removes Cloud Router + Cloud NAT (`count = 0`); adds two priority-`0` deny-all-ingress rules on the module-managed dedicated `workers` VPC (`workers_deny_ingress` for IPv4 `0.0.0.0/0` and `workers_deny_ingress_ipv6` for IPv6 `::/0`); adds `compute.subnetworks.useExternalIp` to the provisioner custom role only | Eliminates Cloud NAT data-processing fees completely. Inbound downloads are free; Standard-Tier egress includes 200 GiB/month/region free; Spot ephemeral external IPv4 is ~US$0.0025/VM-hr only while running ($0 idle cost). | Two priority-`0` VPC `DENY ALL` ingress rules block unsolicited IPv4 and IPv6 inbound connections on the dedicated `workers` VPC (top VPC precedence where `DENY` beats `ALLOW`; hierarchical/network firewall policies remain operator-governed) while allowing stateful responses to worker-initiated outbound traffic. Runtime validation enforces exactly one `ONE_TO_ONE_NAT` `STANDARD`-tier ephemeral `accessConfig` (no static `natIP` on templates, globally-routable IPv4 at runtime, no `PREMIUM` tier, no IPv6). |

When switching an existing `cloud_nat` deployment to `direct_standard_ephemeral`, repackage and deploy the updated controller/provisioner archive together with Terraform so `WORKER_EGRESS_MODE = "direct_standard_ephemeral"` is respected by the provisioner, `/bootstrap` verifier, and recovery loop. Existing `cloud_nat` state transitions cleanly without replacement via the `moved` blocks for `google_compute_router.workers[0]` and `google_compute_router_nat.workers[0]`.

> **Image-build note:** `cloudbuild/worker.pkr.hcl` defaults to `omit_external_ip = true`. If you remove Cloud NAT via `worker_egress_mode = "direct_standard_ephemeral"`, ensure your Packer build subnetwork has its own outbound egress route (or a separate build VPC/NAT) before running image builds.

For workloads that remain on `cloud_nat`, also consider enabling the opt-in regional GCS build cache (`enable_gcs_build_cache = true`) and regional Artifact Registry remote repositories so traffic stays on Google's private network via `private_ip_google_access = true` at $0 Cloud NAT processing cost.
