# Monitoring and recovery signals

Monitor the selected controller, provisioner, scheduler and named Firestore database in the operator environment. Historical private alert configuration is replaced by the portable signal specification below and optional Terraform controller ERROR log metric/alert policy. Monitoring defaults to disabled; set `monitoring_enabled=true` and supply existing `monitoring_notification_channels` only for an authorized installation. The optional metric counts filtered logged errors; it does not export allocation state or prove successful work. See [monitoring/README.md](../monitoring/README.md).

| Signal | Meaning and response |
|---|---|
| Queued demand age/backlog | Verify scheduler invocation and eligible label/repository configuration; inspect bounded recovery outcomes |
| Reserved/uncertain VM capacity | Capacity remains charged; reconcile provider outcomes without deleting allocation records |
| Build rejection or ambiguous submission | Inspect the exact allocation/build association securely; retry only through the idempotent controller |
| Bootstrap identity/JIT rejection | Verify image, instance incarnation, worker identity, audience and App/JIT configuration |
| Scheduler authentication failure | Check configured caller subject/audience and invoker grants |
| Busy/unknown retirement outcome | Preserve the runner and charge; investigate exact-incarnation evidence |
| Managed instances without expected durable ownership | Use authenticated conservative inventory/orphan reconciliation; do not age-delete |
| Cloud spend/Spot interruption | Alert using project budget/compute telemetry and test interruption recovery |
| Warm-standby hit rate (`warm_slot_hit_count`, `cold_vm_boot_count`) | Structured delta metrics labeled by `profile_name`; compare warm claims vs cold boots to right-size `min_warm_vms` and warm window schedules |
| Warm-standby idle expiration (`warm_vm_idle_expired_count`) | Structured delta metric labeled by `profile_name`; emitted when off-hours scale-to-zero drains an idle warm VM or an unclaimed warm anchor expires absent |

Thresholds depend on authorized job duration, capacity limits, reconciliation interval and accepted provider latency. Choose them during target-environment qualification. Record stable reason/status codes and aggregate counts; do not export webhook bodies, tokens, raw JIT material, App keys or private job metadata to public alerts.

A successful HTTP/build acceptance is not successful provisioning or retirement. Monitor convergence to the durable state and exact cloud absence. Keep evidence until uncertain charges are reconciled, including during uninstall.

## FinOps cost attribution (BigQuery billing export)

Provisioned Compute Engine runner VMs receive RFC-compliant billing labels emitted by `buildGceBillingLabels`, including `purpose`, `managed_by`, `allocation`, `gh_owner`, `gh_repo`, `gh_repo_id` (`id-<numeric-id>` when supplied), `gh_install_id` (`id-<numeric-id>` when supplied), `gh_profile`, `gh_arch`, `gh_runners_per_vm`, and `worker-pool` (when multi-profile is active or the profile is non-default).

Replace the placeholder table reference with your Cloud Billing export table:

```sql
SELECT
  IFNULL((SELECT value FROM UNNEST(labels) WHERE key = 'gh_owner'), '(unlabeled)') AS gh_owner,
  IFNULL((SELECT value FROM UNNEST(labels) WHERE key = 'gh_repo'), '(unlabeled)') AS gh_repo,
  IFNULL((SELECT value FROM UNNEST(labels) WHERE key = 'gh_repo_id'), '(unlabeled)') AS gh_repo_id,
  IFNULL((SELECT value FROM UNNEST(labels) WHERE key = 'gh_profile'), '(unlabeled)') AS gh_profile,
  currency,
  ROUND(SUM(cost), 4) AS gross_cost,
  ROUND(SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)), 4) AS credits,
  ROUND(SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)), 4) AS net_cost
FROM `<PROJECT_ID>.<BILLING_DATASET>.gcp_billing_export_v1_<BILLING_ACCOUNT_ID>`
WHERE
  invoice.month = FORMAT_DATE('%Y%m', CURRENT_DATE())
  AND EXISTS (
    SELECT 1
    FROM UNNEST(labels)
    WHERE key = 'managed_by' AND value = 'gcp-github-runners'
  )
GROUP BY gh_owner, gh_repo, gh_repo_id, gh_profile, currency
ORDER BY net_cost DESC;
```
