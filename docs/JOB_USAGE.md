# Job routing

Configure the same canonical registered labels, required labels and dedicated routing label in Terraform, the controller and the GitHub job. Repository identity and all required labels are admission conditions before state mutation. Infrastructure `runner_labels` metadata does not substitute for the runtime GitHub label lists.

A trusted private repository can adapt this minimal job:

```yaml
name: Trusted one-job runner example
on:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  verify:
    if: github.event.repository.private == true
    runs-on: [self-hosted, linux, x64, dedicated-spot]
    timeout-minutes: 15
    steps:
      - name: Check workspace
        run: python3 -c 'print("one-job worker reached")'
```

`dedicated-spot` is a placeholder for your configured routing label. The worker image must contain the tools needed by the job. A repository with Actions disabled will not dispatch the job. Do not route a public-fork workflow or a job requiring privileged containers to this profile.

Cleanup is controller owned and follows authenticated completion/incarnation evidence. Do not add a job step carrying a management PAT, App private key, Compute permission or raw runner removal token. `always()` workflow steps are not guaranteed retirement evidence after cancellation or interruption.

For qualification, first use a disposable job with no sensitive repository data. Confirm queued/in-progress/completed webhook observations, exactly one issued runner, no restart/re-registration, and cloud absence before charge release. The example is documentation, not an enabled repository workflow.

Public PR examples use hosted runners. Keep private workload repository writers and workflows trusted; a manual dispatch guard is defense in depth, not hostile-code isolation.

## Organization-level webhooks and runner groups

Organization mode is opt-in and disabled by default so single-repository stacks experience zero Terraform or runtime drift. Set both `github_org_login` and `github_org_id` (verified positive safe decimal string) to enable organization-level `workflow_job` webhook validation:

```hcl
github_org_login        = "example-org"
github_org_id           = "987654321"
org_admission_mode      = "explicit_allowlist" # only currently enabled mode
org_runner_registration = false                # true switches all 4 adapter methods to /orgs/{org}/actions/runners
```

- **`org_admission_mode`:**
  - `explicit_allowlist` (default, and the only currently enabled mode): only repositories listed in `repository_owner`/`repository_name` or `allowed_repositories` are admitted. Org payloads are validated via `synthesizeOrgRepoConfig` — public, `internal`, and archived repositories, as well as any org or owner ID mismatch, fail closed without Firestore writes or VM creation. Every reservation is bound strictly to concrete `payload.repository.id` so distinct organization repositories never share a multi-runner VM.
  - `all_org_private_repos` is **currently rejected / fail-closed** in Terraform, `infrastructure-config.js`, and `webhook-runtime.js` until downstream `direct-provisioner.js`, `bootstrap-runtime.js`, `controller-profile.js`, and `allocation-recovery.js` support dynamic non-allowlisted org repositories.
- **`org_runner_registration`:**
  - `false` (default): keeps all four GitHub App adapter methods (`mintJit`, `inspectOwnedRunner`, `listRunnerPage`, `deregisterOwnedRunner`) strictly repo-scoped with `administration: write` and `repositoryIds: [repositoryId]`.
  - `true`: switches all four adapter methods in lockstep — including `POST /bootstrap` `mintJit` inside `controller-profile.js` — to `/orgs/{org}/actions/runners/...` using `organization_self_hosted_runners: write`.
- **Effective `runner_group_id`:** resolved in order as `profile.runnerGroupId ?? repoEntry.runnerGroupId ?? defaultRunnerGroupId`.
- **Registering the org webhook:** use `scripts/setup-webhook.sh --org <org-login>` (which delegates to `python3 scripts/operator_cli.py setup-webhook --org <org-login>`) to register `POST /orgs/<org-login>/hooks` with `events: ["workflow_job"]` without printing secrets or provider responses.
