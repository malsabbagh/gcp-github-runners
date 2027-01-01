# Architecture

The supported default unit is one managed VM, one ephemeral runner and one job (`runners_per_vm = 1`, profile `trusted-private-one-job`). An opt-in multi-runner mode (`runners_per_vm = 2..16`, profile `trusted-private-multi-runner`) runs multiple isolated ephemeral runner slots on a shared Spot VM. Optional named `runner_profiles` (requiring `provisioning_transport = "cloud_run_direct"`) route distinct `workflow_job` label sets to dedicated Spot VM templates with independent `max_runner_vms`, `runners_per_vm`, disk, zone, and `x64`/`arm64` settings while preserving the default pool untouched when empty. Slot reuse, `/bootstrap`, worker startup, recovery, and retirement enforce the full `(repositoryId, installationId, profileName, instanceTemplateName)` 4-tuple, and ambiguous label matches fail closed. A trusted, explicitly configured private repository and a dedicated routing label own admission. Multi-user sudo batching, Docker shared-host isolation, public-fork jobs and arbitrary hostile workloads are outside both profiles.

## Single-runner vs multi-runner trade-offs

| Dimension | `runners_per_vm = 1` (default) | `runners_per_vm = 2..16` (opt-in) |
|---|---|---|
| Worker profile metadata | `trusted-private-one-job` | `trusted-private-multi-runner` |
| OS / memory / disk isolation | Full VM boundary per job | Shared OS, memory, disk and network namespace across slots; isolated per-slot state/runner directories under `/var/lib/ephemeral-runner/slots/slot-<i>/` |
| Runner credentials | Zero PATs; one single-use GitHub App JIT token per VM | Zero PATs; one distinct single-use GitHub App JIT token per runner slot (`<vm>-s<i>`), issued only after Compute Engine identity verification |
| Capacity accounting | 1 job per VM (`max_runner_vms` slots) | Up to `max_runner_vms × runners_per_vm` slots; packs onto free unconsumed slots on active VMs belonging to the exact same repository and GitHub App installation before launching a new VM |
| Multi-repo tenant isolation | Full VM boundary per job | Strict per-repository and per-installation VM affinity enforced across coordinator packing, `/bootstrap` (`slot-readiness` & `claim`), recovery/dispatch/retirement metadata checks, and worker startup before JIT exchange; untagged anchors fail closed in multi-repo mode so two repositories or installations never share a VM, kernel, `/tmp`, or `docker` group |
| Preemption & fault blast radius | One job affected per Spot preemption | All active slots on the VM affected by a single Spot preemption, OOM, or kernel issue |
| Retirement gating | Single allocation stops and deletes its VM | Non-final slot deregisters its runner and marks its slot index permanently consumed without stopping/deleting the VM; only the last remaining slot stops and deletes the VM |

## Allocation lifecycle

1. The webhook verifies the HMAC signature over the exact raw request body before parsing or changing durable state. Repository name, numeric ID, strict private status and requested/registered labels must match the configured allowlist. Current GitHub App authority is checked before new demand/reservations and again before build submission; JIT retains its independent private-repository check. Waiting replay uses the same guarded provisioning facade.
2. Firestore identifies an allocation by repository, run, job and attempt. Transactions reserve capacity before asynchronous provisioning. Duplicate deliveries and ambiguous submissions cannot bypass the capacity limit.
3. A distinct provisioning identity submits a private Spot VM from the configured template. A build acceptance response does not prove a VM exists or a job ran.
4. The worker proves its managed-instance identity to an allocation-bound bootstrap broker. The controller holds GitHub App credentials and releases the JIT configuration to the matching claim/incarnation. The worker never receives the App key, a management PAT or controller credentials.
5. Authenticated job observations associate the actual dispatched job with the issued runner. Scheduled bounded recovery replays canonical waiting demand fairly and reconciles uncertain provider outcomes. Persisted demand is revalidated before retry rather than reconstructed from an untrusted request.
6. Retirement requires sufficient exact-incarnation evidence, a stable runner inventory and safe stop/delete conditions. After terminal-job evidence, verified worker drain/stop acknowledgements and ephemeral-runner absence, the controller records a single-use named stop intent, submits it at most once, and checks the provider state before deletion. Ambiguous mutation outcomes remain preserved; retry does not authorize duplicate stop/delete submissions. Capacity is released only after cloud absence is established. Unknown outcomes preserve the reservation.

```mermaid
flowchart LR
    G[GitHub signed webhook] --> C[Controller]
    C <--> F[Firestore allocations]
    C --> B[Async provisioner]
    B --> W[Private one-job Spot VM]
    W --> J[Allocation bootstrap broker]
    J --> A[GitHub App JIT admission]
    S[Authenticated scheduler] --> C
    C --> R[Exact runner and VM retirement]
```

## Identity boundaries

| Identity | Responsibility | Boundary |
|---|---|---|
| Controller | State, signature-secret/App-key reads, bootstrap verification, GitHub operations and retirement | Management credentials remain here |
| Provisioner | Managed VM creation and reconciliation | May attach only the selected worker identity |
| Scheduler/cleanup caller | Authenticated controller invocation | Does not directly delete VMs or deregister runners |
| Worker | One job and allocation-bound bootstrap/control | No Compute management, authoritative Firestore writes, App key or Docker socket |
| Function build identity | Build the deployment artifact | Operator-supplied, distinct from worker |

The worker service runs without restart, sudo privileges or a shared Docker socket. A worker exit is not proof of VM shutdown. Spot interruption, failed shutdown and ambiguous submissions can retain cost and capacity charges until reconciliation.

## Code boundaries

`cloud-functions/webhook-handler/` contains signature admission, durable allocation, managed-identity verification, App runner adapters and controller composition. `cloud-functions/cleanup-function/` contains retirement and lifecycle dispatch plus the canonical conservative cleanup helper. `startup/` contains the one-job bootstrap/control service. `packaging/` assembles the runtime closure. `terraform/` supplies resources, IAM and non-secret environment outputs.

Tests inject clients and transport seams to exercise negative identity, retry, cancellation, association and retirement paths. They do not prove effective live IAM, provider JIT lifetime, actor quiescence, network reachability or a production isolation boundary. Qualification controls are deliberately explicit; deployment must not infer them from a green CI run.

The retained compatibility templates are offline reference/qualification material. Privileged shared-host variants are not part of supported deployment. Repository visibility and label checks do not identify the job GitHub will dispatch; the workload repository and its writers remain trusted.
