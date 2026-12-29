# Runner operational signals

Optional `monitoring_enabled=true` creates structured log-based metrics and alert
policies. Supply existing channel resource names via
`monitoring_notification_channels`; Terraform never creates recipients or sends
messages during local verification. Monitoring is disabled by default.

## Structured log-based metrics

All structured logs contain non-secret identifiers and bounded enums only — never
raw webhook bodies, bearer tokens, JIT configs, or App keys.

| Metric | Type | Source event / fields |
|---|---|---|
| `<prefix>_controller_errors` | DELTA `INT64` | Controller Cloud Run logs with `severity>=ERROR` |
| `<prefix>_spot_preemption_count` | DELTA `INT64` | `event="worker_control_ack"`, `shutdownReason="spot_preempted"` (labels: `zone`, `runners_per_vm`) |
| `<prefix>_zone_stockout_fallback_count` | DELTA `INT64` | `event="zone_stockout_fallback"` (labels: `failed_zone`, `selected_zone`) |
| `<prefix>_webhook_to_bootstrap_latency_ms` | DELTA `DISTRIBUTION` | `event="bootstrap_issued"`, value `queueToBootstrapMs` (exponential buckets) |
| `<prefix>_stuck_allocation_recovery_count` | DELTA `INT64` | `event="stuck_allocation_recovery"` (`outcome="released"`) |

Alert policies created when `monitoring_enabled=true`:
- `<prefix> controller errors`: fires on any logged controller ERROR within 5 minutes.
- `<prefix> spot preemption spike`: fires when more than 3 Spot preemptions occur within 15 minutes.

## Operational guidance

After an explicitly approved deployment, filter Cloud Logging by
`resource.type="cloud_run_revision"` and the deployed controller service name.
Check HTTP errors, denied identity requests, Cloud Scheduler failures, provisioning
failures and Cloud NAT errors.

The metrics report logged events; they do not export allocation state or prove
successful work. Inspect the selected Firestore database's durable provisioning
pool when capacity is exhausted. Preserve unknown/pending charges until exact
provider absence and allocation ownership have been proved. A filtered VM list,
failed build, elapsed timeout or missing log is not sufficient absence evidence.

Before accepting workload traffic, qualify one queued job, completion, cancellation,
Spot preemption, duplicate deliveries, denied worker management calls, bounded
scheduler recovery and an interrupted insert that may have succeeded. Confirm
that full inventory agrees with the durable reservation count and the configured
VM ceiling. Do not restore the source's time-based legacy reaper.
