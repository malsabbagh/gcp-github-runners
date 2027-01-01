variable "monitoring_enabled" {
  type    = bool
  default = false
}
variable "monitoring_notification_channels" {
  type        = list(string)
  default     = []
  description = "Existing notification channel resource names, no addresses or credentials."
}
resource "google_logging_metric" "controller_errors" {
  count  = var.monitoring_enabled ? 1 : 0
  name   = "${var.name_prefix}_controller_errors"
  filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.function_name}\" AND severity>=ERROR"
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
  depends_on = [google_project_service.required]
}
resource "google_logging_metric" "spot_preemption_count" {
  count  = var.monitoring_enabled ? 1 : 0
  name   = "${var.name_prefix}_spot_preemption_count"
  filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.function_name}\" AND jsonPayload.event=\"worker_control_ack\" AND jsonPayload.shutdownReason=\"spot_preempted\""
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
    labels {
      key         = "zone"
      value_type  = "STRING"
      description = "Compute Engine zone of the preempted worker."
    }
    labels {
      key         = "runners_per_vm"
      value_type  = "STRING"
      description = "Configured runners_per_vm density on the preempted VM."
    }
  }
  label_extractors = {
    zone           = "EXTRACT(jsonPayload.zone)"
    runners_per_vm = "EXTRACT(jsonPayload.runnersPerVm)"
  }
  depends_on = [google_project_service.required]
}
resource "google_logging_metric" "zone_stockout_fallback_count" {
  count  = var.monitoring_enabled ? 1 : 0
  name   = "${var.name_prefix}_zone_stockout_fallback_count"
  filter = "jsonPayload.event=\"zone_stockout_fallback\""
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
    labels {
      key         = "failed_zone"
      value_type  = "STRING"
      description = "Zone that returned Spot stockout."
    }
    labels {
      key         = "selected_zone"
      value_type  = "STRING"
      description = "Fallback zone selected for VM creation."
    }
  }
  label_extractors = {
    failed_zone   = "EXTRACT(jsonPayload.failed_zone)"
    selected_zone = "EXTRACT(jsonPayload.selected_zone)"
  }
  depends_on = [google_project_service.required]
}
resource "google_logging_metric" "webhook_to_bootstrap_latency_ms" {
  count           = var.monitoring_enabled ? 1 : 0
  name            = "${var.name_prefix}_webhook_to_bootstrap_latency_ms"
  filter          = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.function_name}\" AND jsonPayload.event=\"bootstrap_issued\" AND jsonPayload.queueToBootstrapMs>=0"
  value_extractor = "EXTRACT(jsonPayload.queueToBootstrapMs)"
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "DISTRIBUTION"
    unit        = "ms"
  }
  bucket_options {
    exponential_buckets {
      num_finite_buckets = 20
      growth_factor      = 1.5
      scale              = 1000
    }
  }
  depends_on = [google_project_service.required]
}
resource "google_logging_metric" "stuck_allocation_recovery_count" {
  count  = var.monitoring_enabled ? 1 : 0
  name   = "${var.name_prefix}_stuck_allocation_recovery_count"
  filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.function_name}\" AND jsonPayload.event=\"stuck_allocation_recovery\""
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
  depends_on = [google_project_service.required]
}
resource "google_logging_metric" "warm_slot_hit_count" {
  count  = var.monitoring_enabled ? 1 : 0
  name   = "${var.name_prefix}_warm_slot_hit_count"
  filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.function_name}\" AND jsonPayload.event=\"warm_slot_hit_count\""
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
    labels {
      key         = "profile_name"
      value_type  = "STRING"
      description = "Runner profile name for the claimed warm-standby slot."
    }
  }
  label_extractors = {
    profile_name = "EXTRACT(jsonPayload.profileName)"
  }
  depends_on = [google_project_service.required]
}
resource "google_logging_metric" "cold_vm_boot_count" {
  count  = var.monitoring_enabled ? 1 : 0
  name   = "${var.name_prefix}_cold_vm_boot_count"
  filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.function_name}\" AND jsonPayload.event=\"cold_vm_boot_count\""
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
    labels {
      key         = "profile_name"
      value_type  = "STRING"
      description = "Runner profile name for the cold VM boot."
    }
  }
  label_extractors = {
    profile_name = "EXTRACT(jsonPayload.profileName)"
  }
  depends_on = [google_project_service.required]
}
resource "google_logging_metric" "warm_vm_idle_expired_count" {
  count  = var.monitoring_enabled ? 1 : 0
  name   = "${var.name_prefix}_warm_vm_idle_expired_count"
  filter = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${local.function_name}\" AND jsonPayload.event=\"warm_vm_idle_expired_count\""
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
    labels {
      key         = "profile_name"
      value_type  = "STRING"
      description = "Runner profile name for the retired or expired idle warm VM."
    }
  }
  label_extractors = {
    profile_name = "EXTRACT(jsonPayload.profileName)"
  }
  depends_on = [google_project_service.required]
}
resource "google_monitoring_alert_policy" "controller_errors" {
  count                 = var.monitoring_enabled ? 1 : 0
  display_name          = "${var.name_prefix} controller errors"
  combiner              = "OR"
  notification_channels = var.monitoring_notification_channels
  conditions {
    display_name = "Controller errors within five minutes"
    condition_threshold {
      filter          = "metric.type=\"logging.googleapis.com/user/${google_logging_metric.controller_errors[0].name}\" AND resource.type=\"cloud_run_revision\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger { count = 1 }
    }
  }
  documentation {
    content   = "Inspect controller errors, scheduler delivery, and durable allocation charges. Never release ambiguous reservations based only on logs or filtered VM inventory."
    mime_type = "text/markdown"
  }
}
resource "google_monitoring_alert_policy" "spot_preemption_spike" {
  count                 = var.monitoring_enabled ? 1 : 0
  display_name          = "${var.name_prefix} spot preemption spike"
  combiner              = "OR"
  notification_channels = var.monitoring_notification_channels
  conditions {
    display_name = "Elevated Spot preemptions within 15 minutes"
    condition_threshold {
      filter          = "metric.type=\"logging.googleapis.com/user/${google_logging_metric.spot_preemption_count[0].name}\" AND resource.type=\"cloud_run_revision\""
      comparison      = "COMPARISON_GT"
      threshold_value = 3
      duration        = "0s"
      aggregations {
        alignment_period     = "900s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger { count = 1 }
    }
  }
  documentation {
    content   = "Multiple Spot preemptions observed in 15 minutes. Review zone stockout fallbacks and consider ordering additional zones in runner_zones."
    mime_type = "text/markdown"
  }
}
