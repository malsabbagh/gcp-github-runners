# Provider is mocked: no credential loading, cloud requests or deployment.
mock_provider "google" {}
variables {
  project_id                            = "example-project"
  region                                = "us-central1"
  zone                                  = "us-central1-a"
  repository_owner                      = "example"
  repository_name                       = "runner-workload"
  repository_branch                     = "main"
  controller_archive_path               = "tests/fixtures/controller.txt"
  function_build_service_account        = "function-builder@example-project.iam.gserviceaccount.com"
  worker_image                          = "projects/example-project/global/images/runner-qualified-image"
  builder_image                         = "example.invalid/build/provisioner@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  webhook_secret_version                = "projects/example-project/secrets/github-webhook/versions/1"
  github_app_private_key_secret_version = "projects/example-project/secrets/github-app-key/versions/1"
  github_app_id                         = "123456"
  github_app_installation_id            = "123456"
  github_repository_id                  = "123456"
  admin_subject                         = "123456789012345678901"
}
run "private_one_job_spot_defaults" {
  command = plan
  assert {
    condition     = google_compute_instance_template.worker.scheduling[0].provisioning_model == "SPOT" && google_compute_instance_template.worker.scheduling[0].instance_termination_action == "DELETE" && !google_compute_instance_template.worker.scheduling[0].automatic_restart
    error_message = "Worker must terminate as one-job Spot capacity."
  }
  assert {
    condition     = length(google_compute_instance_template.worker.network_interface[0].access_config) == 0 && length(google_compute_instance_template.worker.service_account[0].scopes) == 0
    error_message = "Worker must have no external address or OAuth access scopes."
  }
  assert {
    condition     = google_compute_instance_template.worker.metadata["runner-count"] == "1" && google_compute_instance_template.worker.metadata["worker-profile"] == "trusted-private-one-job"
    error_message = "Shared-host runner metadata must never return."
  }
  assert {
    condition     = google_cloud_scheduler_job.recovery.paused && google_cloud_scheduler_job.recovery.http_target[0].uri == "https://us-central1-example-project.cloudfunctions.net/runner-controller/management/scheduled" && google_cloud_scheduler_job.recovery.http_target[0].oidc_token[0].audience == "https://us-central1-example-project.cloudfunctions.net/runner-controller"
    error_message = "Recovery must use the authenticated controller route, paused by default."
  }
  assert {
    condition     = local.runtime_environment.WEBHOOK_ENABLED == "false" && local.runtime_environment.MANAGEMENT_ENABLED == "false" && local.runtime_environment.APPROVED_QUIESCENCE == "false" && local.runtime_environment.JIT_PROVIDER_LIFETIME_QUALIFIED == "false"
    error_message = "Unqualified provider side effects must remain disabled."
  }
}
run "separate_runtime_authorities" {
  command = plan
  assert {
    condition     = length(module.iam.role_permissions.worker) == 0 && length(module.iam.role_permissions.cleanup) == 0 && !contains(module.iam.role_permissions.provisioner, "compute.instances.delete") && contains(module.iam.role_permissions.controller, "compute.instances.delete")
    error_message = "Worker and scheduler must never receive project compute roles; retirement belongs to the controller."
  }
  assert {
    condition     = length(distinct([for account in google_service_account.runtime : account.account_id])) == 4
    error_message = "Controller, provisioner, cleanup and worker account ids must differ."
  }
  assert {
    condition     = length(google_monitoring_alert_policy.controller_errors) == 0 && length(google_artifact_registry_repository_iam_member.provisioner_image) == 0
    error_message = "Monitoring and private builder repository access must require explicit input."
  }
}
run "reject_shared_routing" {
  command = plan
  variables { runner_routing_label = "self-hosted" }
  expect_failures = [var.registered_runner_labels]
}
run "reject_secret_alias" {
  command = plan
  variables { webhook_secret_version = "projects/example-project/secrets/github-webhook/versions/latest" }
  expect_failures = [var.webhook_secret_version]
}
run "reject_external_secret" {
  command = plan
  variables { webhook_secret_version = "projects/another-project/secrets/github-webhook/versions/1" }
  expect_failures = [var.webhook_secret_version]
}
run "reject_region_mismatch" {
  command = plan
  variables { zone = "europe-west1-a" }
  expect_failures = [var.zone]
}
run "accept_runtime_safe_id_boundary_and_multidigit_region" {
  command = plan
  variables {
    github_app_id              = "9007199254740991"
    github_app_installation_id = "9007199254740991"
    github_repository_id       = "9007199254740991"
    runner_group_id            = "9007199254740991"
    region                     = "europe-west12"
    zone                       = "europe-west12-a"
  }
  assert {
    condition     = local.runtime_environment.GITHUB_APP_ID == "9007199254740991" && local.runtime_environment.GITHUB_APP_INSTALLATION_ID == "9007199254740991" && local.runtime_environment.GITHUB_REPOSITORY_ID == "9007199254740991" && local.runtime_environment.RUNNER_GROUP_ID == "9007199254740991" && local.runtime_environment.DEFAULT_ZONE == "europe-west12-a"
    error_message = "Terraform must preserve exact safe decimal identifiers and support valid multi-digit GCP regions."
  }
}
run "reject_runtime_unsafe_id_boundary" {
  command = plan
  variables {
    github_app_id              = "9007199254740992"
    github_app_installation_id = "9007199254740992"
    github_repository_id       = "9007199254740992"
    runner_group_id            = "9007199254740992"
  }
  expect_failures = [var.github_app_id, var.github_app_installation_id, var.github_repository_id, var.runner_group_id]
}
run "reject_runtime_id_overlength" {
  command = plan
  variables {
    github_app_id              = "10000000000000000"
    github_app_installation_id = "10000000000000000"
    github_repository_id       = "10000000000000000"
    runner_group_id            = "10000000000000000"
  }
  expect_failures = [var.github_app_id, var.github_app_installation_id, var.github_repository_id, var.runner_group_id]
}
run "bounded_unique_source_bucket_at_maximum_inputs" {
  command = plan
  variables {
    project_id                            = "example-abcdefghijklmnopqrstuv"
    name_prefix                           = "abcdefghijklmnopqr"
    function_build_service_account        = "function-builder@example-abcdefghijklmnopqrstuv.iam.gserviceaccount.com"
    webhook_secret_version                = "projects/example-abcdefghijklmnopqrstuv/secrets/github-webhook/versions/1"
    github_app_private_key_secret_version = "projects/example-abcdefghijklmnopqrstuv/secrets/github-app-key/versions/1"
  }
  assert {
    condition     = length(module.controller.source_bucket_name) <= 63 && module.controller.source_bucket_name == "${substr(var.project_id, 0, 20)}-${substr("${var.name_prefix}-controller", 0, 25)}-${substr(sha256("${var.project_id}/${var.name_prefix}-controller"), 0, 16)}" && can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", module.controller.source_bucket_name))
    error_message = "Maximum portable identifiers must produce a deterministic GCS-safe name with full-namespace hash coverage."
  }
}

run "bounded_pilot_worker" {
  command = plan
  variables { pilot_worker_max_runtime_seconds = 1800 }
  assert {
    condition     = tonumber(google_compute_instance_template.worker.scheduling[0].max_run_duration[0].seconds) == 1800 && google_compute_instance_template.worker.scheduling[0].instance_termination_action == "DELETE" && google_compute_instance_template.worker.disk[0].boot && google_compute_instance_template.worker.disk[0].auto_delete && local.runtime_environment.PILOT_WORKER_MAX_RUNTIME_SECONDS == "1800"
    error_message = "The short-trial worker must have one consistent provider lifetime and a deleting boot disk."
  }
}
run "unbounded_default_worker" {
  command = plan
  assert {
    condition     = length(google_compute_instance_template.worker.scheduling[0].max_run_duration) == 0 && !contains(keys(local.runtime_environment), "PILOT_WORKER_MAX_RUNTIME_SECONDS")
    error_message = "The short-trial duration must not affect existing callers by default."
  }
}
run "reject_excessive_pilot_duration" {
  command = plan
  variables { pilot_worker_max_runtime_seconds = 1801 }
  expect_failures = [var.pilot_worker_max_runtime_seconds]
}
run "multi_runner_per_vm_configuration" {
  command = plan
  variables {
    max_runner_vms = 2
    runners_per_vm = 4
  }
  assert {
    condition     = local.runtime_environment.RUNNERS_PER_VM == "4" && google_compute_instance_template.worker.metadata["runner-count"] == "4" && google_compute_instance_template.worker.metadata["worker-profile"] == "trusted-private-multi-runner"
    error_message = "Multi-runner configuration must propagate RUNNERS_PER_VM and distinct worker-profile metadata."
  }
  assert {
    condition     = output.infrastructure_config.runners_per_vm == 4 && output.infrastructure_config.runner_count == 4 && output.infrastructure_config.max_concurrent_runners == 8
    error_message = "Outputs must reflect configured runner density and total concurrent runner capacity."
  }
}
run "reject_zero_runners_per_vm" {
  command = plan
  variables { runners_per_vm = 0 }
  expect_failures = [var.runners_per_vm]
}
run "reject_excessive_runners_per_vm" {
  command = plan
  variables { runners_per_vm = 17 }
  expect_failures = [var.runners_per_vm]
}
run "reject_fractional_runners_per_vm" {
  command = plan
  variables { runners_per_vm = 2.5 }
  expect_failures = [var.runners_per_vm]
}
run "default_webhook_min_instance_count_zero" {
  command = plan
  assert {
    condition     = module.controller.min_instance_count == 0
    error_message = "Webhook controller must default to min_instance_count = 0."
  }
  assert {
    condition     = module.controller.max_instance_count == 20 && module.controller.max_instance_request_concurrency == 10 && module.controller.available_cpu == "1"
    error_message = "Webhook controller must support concurrent burst traffic without dropping GitHub webhooks with HTTP 429/503."
  }
}
run "warm_webhook_min_instance_count_enabled" {
  command = plan
  variables { webhook_min_instance_count = 1 }
  assert {
    condition     = module.controller.min_instance_count == 1
    error_message = "Opt-in webhook_min_instance_count must wire through to the controller Cloud Function."
  }
}
run "reject_negative_webhook_min_instance_count" {
  command = plan
  variables { webhook_min_instance_count = -1 }
  expect_failures = [var.webhook_min_instance_count]
}
run "reject_excessive_webhook_min_instance_count" {
  command = plan
  variables { webhook_min_instance_count = 6 }
  expect_failures = [var.webhook_min_instance_count]
}
run "reject_fractional_webhook_min_instance_count" {
  command = plan
  variables { webhook_min_instance_count = 1.5 }
  expect_failures = [var.webhook_min_instance_count]
}
run "default_recovery_schedule" {
  command = plan
  assert {
    condition     = google_cloud_scheduler_job.recovery.schedule == "*/5 * * * *"
    error_message = "Recovery schedule must default to every 5 minutes."
  }
}
run "custom_recovery_schedule" {
  command = plan
  variables { recovery_schedule = "* * * * *" }
  assert {
    condition     = google_cloud_scheduler_job.recovery.schedule == "* * * * *"
    error_message = "Custom recovery_schedule must wire through to google_cloud_scheduler_job.recovery."
  }
}
run "reject_invalid_recovery_schedule_word" {
  command = plan
  variables { recovery_schedule = "invalid" }
  expect_failures = [var.recovery_schedule]
}
run "reject_invalid_recovery_schedule_four_fields" {
  command = plan
  variables { recovery_schedule = "* * * *" }
  expect_failures = [var.recovery_schedule]
}
run "direct_provisioner_private_defaults" {
  command = plan
  assert {
    condition     = var.provisioning_transport == "cloud_run_direct" && local.runtime_environment.PROVISIONING_TRANSPORT == "cloud_run_direct"
    error_message = "Direct Cloud Run provisioner must be the default transport."
  }
  assert {
    condition     = google_cloudfunctions2_function.provisioner.service_config[0].ingress_settings == "ALLOW_INTERNAL_ONLY" && google_cloudfunctions2_function.provisioner.build_config[0].entry_point == "provisionerHttp"
    error_message = "Provisioner must remain internal-only and use provisionerHttp entrypoint."
  }
  assert {
    condition     = !contains(keys(local.provisioner_environment), "GITHUB_WEBHOOK_SECRET_VERSION") && !contains(keys(local.provisioner_environment), "GITHUB_APP_PRIVATE_KEY_VERSION")
    error_message = "Provisioner must never receive webhook or GitHub App secrets."
  }
  assert {
    condition     = !contains(module.iam.role_permissions.controller, "compute.instances.create") && google_cloud_run_v2_service_iam_member.controller_invoke_provisioner.role == "roles/run.invoker" && google_cloud_tasks_queue.provisioning.name == "runner-provisioning"
    error_message = "Controller must not gain compute.instances.create and must invoke the provisioner via roles/run.invoker and Cloud Tasks."
  }
}
run "reject_cloud_build_legacy_transport" {
  command = plan
  variables { provisioning_transport = "cloud_build_legacy" }
  expect_failures = [var.provisioning_transport]
}
run "reject_invalid_provisioning_transport" {
  command = plan
  variables { provisioning_transport = "invalid_transport" }
  expect_failures = [var.provisioning_transport]
}
run "default_runner_zones_falls_back_to_zone" {
  command = plan
  assert {
    condition     = jsondecode(local.runtime_environment.RUNNER_ZONES_JSON) == ["us-central1-a"] && tolist(output.infrastructure_config.runner_zones) == tolist(["us-central1-a"])
    error_message = "Empty runner_zones must default to [var.zone]."
  }
}
run "custom_runner_zones_same_region" {
  command = plan
  variables { runner_zones = ["us-central1-a", "us-central1-b", "us-central1-c"] }
  assert {
    condition     = jsondecode(local.runtime_environment.RUNNER_ZONES_JSON) == ["us-central1-a", "us-central1-b", "us-central1-c"] && tolist(output.infrastructure_config.runner_zones) == tolist(["us-central1-a", "us-central1-b", "us-central1-c"])
    error_message = "Custom runner_zones must propagate to runtime_environment and outputs."
  }
}
run "reject_cross_region_runner_zones" {
  command = plan
  variables { runner_zones = ["us-central1-a", "europe-west1-b"] }
  expect_failures = [var.runner_zones]
}
run "reject_duplicate_runner_zones" {
  command = plan
  variables { runner_zones = ["us-central1-a", "us-central1-a"] }
  expect_failures = [var.runner_zones]
}
run "monitoring_enabled_creates_structured_metrics" {
  command = plan
  variables { monitoring_enabled = true }
  assert {
    condition     = length(google_logging_metric.spot_preemption_count) == 1 && length(google_logging_metric.zone_stockout_fallback_count) == 1 && length(google_logging_metric.webhook_to_bootstrap_latency_ms) == 1 && length(google_logging_metric.stuck_allocation_recovery_count) == 1 && length(google_logging_metric.warm_slot_hit_count) == 1 && length(google_logging_metric.cold_vm_boot_count) == 1 && length(google_logging_metric.warm_vm_idle_expired_count) == 1 && length(google_monitoring_alert_policy.spot_preemption_spike) == 1
    error_message = "Enabling monitoring must create all seven structured metrics and the preemption spike alert."
  }
}

run "default_single_repo_omits_allowed_repos_json" {
  command = plan
  assert {
    condition     = !contains(keys(local.runtime_environment), "ALLOWED_REPOS_JSON") && !contains(keys(local.provisioner_environment), "ALLOWED_REPOS_JSON") && length(local.secret_resources) == 2
    error_message = "Empty allowed_repositories must preserve single-repo environment and IAM secret keys."
  }
}

run "multi_repo_second_app_scopes_secrets_and_strips_provisioner" {
  command = plan
  variables {
    allowed_repositories = [
      {
        owner                  = "personal"
        repo                   = "private-app"
        repository_id          = "654321"
        app_id                 = "222222"
        installation_id        = "333333"
        runner_group_id        = "1"
        private_key_version    = "projects/example-project/secrets/personal-app-key/versions/1"
        webhook_secret_version = "projects/example-project/secrets/personal-webhook/versions/1"
      },
      {
        owner         = "example"
        repo          = "second-repo"
        repository_id = "654322"
      }
    ]
  }
  assert {
    condition     = length(jsondecode(local.runtime_environment.ALLOWED_REPOS_JSON)) == 3 && jsondecode(local.runtime_environment.ALLOWED_REPOS_JSON)[1].appId == "222222" && jsondecode(local.runtime_environment.ALLOWED_REPOS_JSON)[2].appId == "123456"
    error_message = "Controller ALLOWED_REPOS_JSON must include primary plus extra repos and inherit omitted App fields from primary."
  }
  assert {
    condition     = length(jsondecode(local.provisioner_environment.ALLOWED_REPOS_JSON)) == 3 && !contains(keys(jsondecode(local.provisioner_environment.ALLOWED_REPOS_JSON)[1]), "privateKeyVersion") && !contains(keys(jsondecode(local.provisioner_environment.ALLOWED_REPOS_JSON)[1]), "webhookSecretVersion") && !contains(keys(jsondecode(local.provisioner_environment.ALLOWED_REPOS_JSON)[1]), "appId")
    error_message = "Provisioner ALLOWED_REPOS_JSON must contain only owner/repo pairs."
  }
  assert {
    condition     = length(local.secret_resources) == 4 && contains(keys(local.secret_resources), "webhook") && contains(keys(local.secret_resources), "app_key") && contains(keys(local.secret_resources), "example-project/personal-app-key") && contains(keys(local.secret_resources), "example-project/personal-webhook")
    error_message = "Extra GitHub App and webhook secrets must receive scoped IAM bindings without renaming primary keys."
  }
}

run "reject_duplicate_allowed_repository" {
  command = plan
  variables {
    allowed_repositories = [
      {
        owner         = "example"
        repo          = "runner-workload"
        repository_id = "999999"
      }
    ]
  }
  expect_failures = [var.allowed_repositories]
}

run "reject_cross_project_allowed_repository_secret" {
  command = plan
  variables {
    allowed_repositories = [
      {
        owner               = "personal"
        repo                = "private-app"
        repository_id       = "654321"
        private_key_version = "projects/other-project/secrets/personal-app-key/versions/1"
      }
    ]
  }
  expect_failures = [var.allowed_repositories]
}

run "default_empty_runner_profiles_omits_env_and_templates" {
  command = plan
  assert {
    condition     = !contains(keys(local.runtime_environment), "RUNNER_PROFILES_JSON") && !contains(keys(local.provisioner_environment), "RUNNER_PROFILES_JSON") && length(google_compute_instance_template.worker_profile) == 0 && length(google_compute_image_iam_member.provisioner_profile_boot_image) == 0
    error_message = "Empty runner_profiles must omit RUNNER_PROFILES_JSON and create zero extra templates or image IAM bindings."
  }
}

run "valid_multi_profile_fast_heavy_arm64" {
  command = plan
  variables {
    max_runner_vms = 2
    runner_profiles = {
      fast = {
        runner_routing_label     = "gcp-fast"
        required_runner_labels   = ["self-hosted", "gcp-fast"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-fast"]
        machine_type             = "e2-standard-8"
        worker_disk_size_gb      = 80
        max_runner_vms           = 10
        runners_per_vm           = 8
      }
      heavy = {
        runner_routing_label             = "gcp-heavy"
        required_runner_labels           = ["self-hosted", "gcp-heavy"]
        registered_runner_labels         = ["self-hosted", "linux", "x64", "gcp-heavy"]
        machine_type                     = "n2-standard-8"
        worker_disk_size_gb              = 120
        worker_disk_type                 = "pd-ssd"
        max_runner_vms                   = 4
        runners_per_vm                   = 1
        pilot_worker_max_runtime_seconds = 1200
        runner_zones                     = ["us-central1-a", "us-central1-b"]
      }
      arm64 = {
        runner_routing_label     = "gcp-arm64"
        required_runner_labels   = ["self-hosted", "arm64", "gcp-arm64"]
        registered_runner_labels = ["self-hosted", "linux", "arm64", "gcp-arm64"]
        machine_type             = "c4a-standard-2"
        worker_disk_size_gb      = 60
        worker_disk_type         = "hyperdisk-balanced"
        architecture             = "arm64"
        max_runner_vms           = 4
        runners_per_vm           = 2
        worker_image             = "projects/example-project/global/images/runner-arm64-qualified-image"
      }
    }
  }
  assert {
    condition     = length(google_compute_instance_template.worker_profile) == 3 && google_compute_instance_template.worker_profile["fast"].metadata["worker-pool"] == "fast" && google_compute_instance_template.worker_profile["arm64"].disk[0].disk_type == "hyperdisk-balanced"
    error_message = "Multi-profile config must create isolated templates with worker-pool metadata and configured disk type."
  }
  assert {
    condition     = length(google_compute_image_iam_member.provisioner_profile_boot_image) == 1 && google_compute_instance_template.worker_profile["arm64"].scheduling[0].provisioning_model == "SPOT" && length(google_compute_instance_template.worker_profile["arm64"].network_interface[0].access_config) == 0 && length(google_compute_instance_template.worker_profile["arm64"].service_account[0].scopes) == 0
    error_message = "Distinct profile worker images must grant roles/compute.imageUser and keep hardened Spot/no-IP/no-scope settings."
  }
  assert {
    condition     = contains(keys(local.runtime_environment), "RUNNER_PROFILES_JSON") && contains(keys(local.provisioner_environment), "RUNNER_PROFILES_JSON") && length(local.controller_runner_profiles) == 3 && length(local.provisioner_runner_profiles) == 3 && !contains(keys(local.provisioner_runner_profiles[0]), "routingLabel") && !contains(keys(local.provisioner_runner_profiles[0]), "registeredRunnerLabels") && !contains(keys(local.provisioner_runner_profiles[0]), "maxRunnerVms")
    error_message = "Provisioner RUNNER_PROFILES_JSON must expose only secret-free template/zone/runtime/architecture fields."
  }
}

run "reject_gen4_machine_with_pd_balanced" {
  command = plan
  variables {
    runner_profiles = {
      arm64 = {
        runner_routing_label     = "gcp-arm64"
        required_runner_labels   = ["self-hosted", "arm64", "gcp-arm64"]
        registered_runner_labels = ["self-hosted", "linux", "arm64", "gcp-arm64"]
        machine_type             = "c4a-standard-2"
        worker_disk_size_gb      = 60
        worker_disk_type         = "pd-balanced"
        architecture             = "arm64"
        max_runner_vms           = 2
        runners_per_vm           = 1
      }
    }
  }
  expect_failures = [var.runner_profiles]
}

run "reject_arch_label_mismatch" {
  command = plan
  variables {
    runner_profiles = {
      arm64 = {
        runner_routing_label     = "gcp-arm64"
        required_runner_labels   = ["self-hosted", "gcp-arm64"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-arm64"]
        machine_type             = "c4a-standard-2"
        worker_disk_size_gb      = 60
        worker_disk_type         = "hyperdisk-balanced"
        architecture             = "arm64"
        max_runner_vms           = 2
        runners_per_vm           = 1
      }
    }
  }
  expect_failures = [var.runner_profiles]
}

run "reject_aggregate_max_runner_vms_over_250" {
  command = plan
  variables {
    max_runner_vms = 10
    runner_profiles = {
      fast = {
        runner_routing_label     = "gcp-fast"
        required_runner_labels   = ["self-hosted", "gcp-fast"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-fast"]
        machine_type             = "e2-standard-2"
        worker_disk_size_gb      = 60
        max_runner_vms           = 241
        runners_per_vm           = 4
      }
    }
  }
  expect_failures = [var.runner_profiles]
}

run "allowed_repositories_profile_acls_propagate_cleanly" {
  command = plan
  variables {
    runner_profiles = {
      fast = {
        runner_routing_label     = "gcp-fast"
        required_runner_labels   = ["self-hosted", "gcp-fast"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-fast"]
        machine_type             = "e2-standard-2"
        worker_disk_size_gb      = 60
        max_runner_vms           = 2
        runners_per_vm           = 4
      }
    }
    allowed_repositories = [
      {
        owner            = "example"
        repo             = "restricted-repo"
        repository_id    = "654321"
        allowed_profiles = ["default", "fast"]
      },
      {
        owner         = "example"
        repo          = "unrestricted-repo"
        repository_id = "654322"
      }
    ]
  }
  assert {
    condition     = jsondecode(local.runtime_environment.ALLOWED_REPOS_JSON)[1].allowedProfiles == ["default", "fast"] && !contains(keys(jsondecode(local.runtime_environment.ALLOWED_REPOS_JSON)[2]), "allowedProfiles")
    error_message = "Controller ALLOWED_REPOS_JSON must include allowedProfiles only when explicitly set."
  }
  assert {
    condition     = jsondecode(local.provisioner_environment.ALLOWED_REPOS_JSON)[1].allowedProfiles == ["default", "fast"] && !contains(keys(jsondecode(local.provisioner_environment.ALLOWED_REPOS_JSON)[2]), "allowedProfiles") && !contains(keys(jsondecode(local.provisioner_environment.ALLOWED_REPOS_JSON)[1]), "appId")
    error_message = "Provisioner ALLOWED_REPOS_JSON must include allowedProfiles when set without leaking App or secret fields."
  }
}

run "reject_unknown_allowed_profile" {
  command = plan
  variables {
    runner_profiles = {
      fast = {
        runner_routing_label     = "gcp-fast"
        required_runner_labels   = ["self-hosted", "gcp-fast"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-fast"]
        machine_type             = "e2-standard-2"
        worker_disk_size_gb      = 60
        max_runner_vms           = 2
        runners_per_vm           = 4
      }
    }
    allowed_repositories = [
      {
        owner            = "example"
        repo             = "bad-acl-repo"
        repository_id    = "654321"
        allowed_profiles = ["fast", "nonexistent"]
      }
    ]
  }
  expect_failures = [var.allowed_repositories]
}

run "reject_empty_allowed_profiles" {
  command = plan
  variables {
    allowed_repositories = [
      {
        owner            = "example"
        repo             = "empty-acl-repo"
        repository_id    = "654321"
        allowed_profiles = []
      }
    ]
  }
  expect_failures = [var.allowed_repositories]
}

run "wave3_default_fields_omitted_from_plan_known_locals" {
  command = plan
  variables {
    runner_profiles = {
      fast = {
        runner_routing_label     = "gcp-fast"
        required_runner_labels   = ["self-hosted", "gcp-fast"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-fast"]
        machine_type             = "e2-standard-4"
        worker_disk_size_gb      = 60
        max_runner_vms           = 2
        runners_per_vm           = 2
      }
    }
  }
  assert {
    condition     = !contains(keys(local.controller_runner_profiles[0]), "runnerGroupId") && !contains(keys(local.controller_runner_profiles[0]), "localSsdCount") && !contains(keys(local.controller_runner_profiles[0]), "enableGcsCache") && !contains(keys(local.controller_runner_profiles[0]), "minWarmVms") && !contains(keys(local.controller_runner_profiles[0]), "warmWindowCronStart") && !contains(keys(local.controller_runner_profiles[0]), "warmWindowCronEnd") && !contains(keys(local.controller_runner_profiles[0]), "warmWindowTimezone")
    error_message = "Default/null Wave 3 fields must be omitted from controller_runner_profiles."
  }
  assert {
    condition     = !contains(keys(local.provisioner_runner_profiles[0]), "runnerGroupId") && !contains(keys(local.provisioner_runner_profiles[0]), "localSsdCount") && !contains(keys(local.provisioner_runner_profiles[0]), "enableGcsCache") && !contains(keys(local.provisioner_runner_profiles[0]), "minWarmVms") && !contains(keys(local.provisioner_runner_profiles[0]), "warmWindowCronStart") && !contains(keys(local.provisioner_runner_profiles[0]), "warmWindowCronEnd") && !contains(keys(local.provisioner_runner_profiles[0]), "warmWindowTimezone")
    error_message = "Default/null Wave 3 fields must be omitted from provisioner_runner_profiles."
  }
}

run "wave3_non_default_fields_propagate_safely" {
  command = plan
  variables {
    runner_profiles = {
      ssd = {
        runner_routing_label     = "gcp-ssd"
        required_runner_labels   = ["self-hosted", "gcp-ssd"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-ssd"]
        machine_type             = "c3-standard-8"
        worker_disk_size_gb      = 100
        worker_disk_type         = "hyperdisk-balanced"
        max_runner_vms           = 4
        runners_per_vm           = 1
        runner_group_id          = "42"
        local_ssd_count          = 2
        enable_gcs_cache         = true
        min_warm_vms             = 1
        warm_window_cron_start   = "0 13 * * 1-5"
        warm_window_cron_end     = "0 23 * * 1-5"
        warm_window_timezone     = "America/New_York"
      }
      armssd = {
        runner_routing_label     = "gcp-armssd"
        required_runner_labels   = ["self-hosted", "arm64", "gcp-armssd"]
        registered_runner_labels = ["self-hosted", "linux", "arm64", "gcp-armssd"]
        machine_type             = "c4a-standard-4"
        worker_disk_size_gb      = 80
        worker_disk_type         = "hyperdisk-balanced"
        architecture             = "arm64"
        max_runner_vms           = 2
        runners_per_vm           = 1
        local_ssd_count          = 1
      }
    }
  }
  assert {
    condition     = local.controller_runner_profiles[1].runnerGroupId == "42" && local.controller_runner_profiles[1].localSsdCount == 2 && local.controller_runner_profiles[1].enableGcsCache == true && local.controller_runner_profiles[1].minWarmVms == 1 && local.controller_runner_profiles[1].warmWindowCronStart == "0 13 * * 1-5" && local.controller_runner_profiles[1].warmWindowCronEnd == "0 23 * * 1-5" && local.controller_runner_profiles[1].warmWindowTimezone == "America/New_York"
    error_message = "Non-default Wave 3 fields must propagate to controller_runner_profiles."
  }
  assert {
    condition     = local.provisioner_runner_profiles[1].localSsdCount == 2 && local.provisioner_runner_profiles[1].enableGcsCache == true && !contains(keys(local.provisioner_runner_profiles[1]), "runnerGroupId") && !contains(keys(local.provisioner_runner_profiles[1]), "minWarmVms") && !contains(keys(local.provisioner_runner_profiles[1]), "warmWindowCronStart") && !contains(keys(local.provisioner_runner_profiles[1]), "warmWindowCronEnd") && !contains(keys(local.provisioner_runner_profiles[1]), "warmWindowTimezone")
    error_message = "Provisioner profile must include only VM-provisioning Wave 3 fields and never runnerGroupId or warm-window scheduling policy."
  }
  assert {
    condition     = local.controller_runner_profiles[0].localSsdCount == 1 && !contains(keys(local.controller_runner_profiles[0]), "warmWindowTimezone") && local.provisioner_runner_profiles[0].localSsdCount == 1 && !contains(keys(local.provisioner_runner_profiles[0]), "enableGcsCache")
    error_message = "c4a-* must allow local_ssd_count > 0 and keep default warm_window_timezone and enable_gcs_cache omitted."
  }
}

run "wave3_accept_all_nvme_local_ssd_families" {
  command = plan
  variables {
    runner_profiles = {
      p1 = {
        runner_routing_label     = "gcp-c2d"
        required_runner_labels   = ["self-hosted", "gcp-c2d"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-c2d"]
        machine_type             = "c2d-standard-4"
        worker_disk_size_gb      = 50
        max_runner_vms           = 1
        runners_per_vm           = 1
        local_ssd_count          = 1
      }
      p2 = {
        runner_routing_label     = "gcp-n2"
        required_runner_labels   = ["self-hosted", "gcp-n2"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-n2"]
        machine_type             = "n2-standard-4"
        worker_disk_size_gb      = 50
        max_runner_vms           = 1
        runners_per_vm           = 1
        local_ssd_count          = 2
      }
      p3 = {
        runner_routing_label     = "gcp-n2d"
        required_runner_labels   = ["self-hosted", "gcp-n2d"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-n2d"]
        machine_type             = "n2d-standard-4"
        worker_disk_size_gb      = 50
        max_runner_vms           = 1
        runners_per_vm           = 1
        local_ssd_count          = 4
      }
      p4 = {
        runner_routing_label     = "gcp-c3d"
        required_runner_labels   = ["self-hosted", "gcp-c3d"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-c3d"]
        machine_type             = "c3d-standard-8"
        worker_disk_size_gb      = 50
        max_runner_vms           = 1
        runners_per_vm           = 1
        local_ssd_count          = 1
      }
      p5 = {
        runner_routing_label     = "gcp-c4"
        required_runner_labels   = ["self-hosted", "gcp-c4"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-c4"]
        machine_type             = "c4-standard-4"
        worker_disk_size_gb      = 50
        worker_disk_type         = "hyperdisk-balanced"
        max_runner_vms           = 1
        runners_per_vm           = 1
        local_ssd_count          = 8
      }
    }
  }
  assert {
    condition     = length(local.controller_runner_profiles) == 5
    error_message = "All NVMe Local SSD-capable families must be accepted with local_ssd_count 1..8."
  }
}

run "wave3_reject_local_ssd_on_e2" {
  command = plan
  variables {
    runner_profiles = {
      bad = {
        runner_routing_label     = "gcp-bad"
        required_runner_labels   = ["self-hosted", "gcp-bad"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-bad"]
        machine_type             = "e2-standard-4"
        worker_disk_size_gb      = 50
        max_runner_vms           = 2
        runners_per_vm           = 1
        local_ssd_count          = 1
      }
    }
  }
  expect_failures = [var.runner_profiles]
}

run "wave3_reject_local_ssd_on_t2a" {
  command = plan
  variables {
    runner_profiles = {
      bad = {
        runner_routing_label     = "gcp-bad"
        required_runner_labels   = ["self-hosted", "arm64", "gcp-bad"]
        registered_runner_labels = ["self-hosted", "linux", "arm64", "gcp-bad"]
        machine_type             = "t2a-standard-4"
        worker_disk_size_gb      = 50
        architecture             = "arm64"
        max_runner_vms           = 2
        runners_per_vm           = 1
        local_ssd_count          = 1
      }
    }
  }
  expect_failures = [var.runner_profiles]
}

run "wave3_reject_local_ssd_out_of_range" {
  command = plan
  variables {
    runner_profiles = {
      bad = {
        runner_routing_label     = "gcp-bad"
        required_runner_labels   = ["self-hosted", "gcp-bad"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-bad"]
        machine_type             = "n2-standard-4"
        worker_disk_size_gb      = 50
        max_runner_vms           = 2
        runners_per_vm           = 1
        local_ssd_count          = 9
      }
    }
  }
  expect_failures = [var.runner_profiles]
}

run "wave3_reject_unsafe_profile_runner_group_id" {
  command = plan
  variables {
    runner_profiles = {
      bad = {
        runner_routing_label     = "gcp-bad"
        required_runner_labels   = ["self-hosted", "gcp-bad"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-bad"]
        machine_type             = "e2-standard-4"
        worker_disk_size_gb      = 50
        max_runner_vms           = 2
        runners_per_vm           = 1
        runner_group_id          = "9007199254740992"
      }
    }
  }
  expect_failures = [var.runner_profiles]
}

run "wave3_reject_min_warm_vms_above_max" {
  command = plan
  variables {
    runner_profiles = {
      bad = {
        runner_routing_label     = "gcp-bad"
        required_runner_labels   = ["self-hosted", "gcp-bad"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-bad"]
        machine_type             = "e2-standard-4"
        worker_disk_size_gb      = 50
        max_runner_vms           = 2
        runners_per_vm           = 1
        min_warm_vms             = 3
      }
    }
  }
  expect_failures = [var.runner_profiles]
}

run "wave3_reject_invalid_warm_window_cron_start" {
  command = plan
  variables {
    runner_profiles = {
      bad = {
        runner_routing_label     = "gcp-bad"
        required_runner_labels   = ["self-hosted", "gcp-bad"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-bad"]
        machine_type             = "e2-standard-4"
        worker_disk_size_gb      = 50
        max_runner_vms           = 2
        runners_per_vm           = 1
        warm_window_cron_start   = "0 13 * *"
      }
    }
  }
  expect_failures = [var.runner_profiles]
}

run "wave3_reject_invalid_warm_window_cron_end" {
  command = plan
  variables {
    runner_profiles = {
      bad = {
        runner_routing_label     = "gcp-bad"
        required_runner_labels   = ["self-hosted", "gcp-bad"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-bad"]
        machine_type             = "e2-standard-4"
        worker_disk_size_gb      = 50
        max_runner_vms           = 2
        runners_per_vm           = 1
        warm_window_cron_end     = "not-a-cron"
      }
    }
  }
  expect_failures = [var.runner_profiles]
}

run "wave3_reject_invalid_warm_window_timezone" {
  command = plan
  variables {
    runner_profiles = {
      bad = {
        runner_routing_label     = "gcp-bad"
        required_runner_labels   = ["self-hosted", "gcp-bad"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-bad"]
        machine_type             = "e2-standard-4"
        worker_disk_size_gb      = 50
        max_runner_vms           = 2
        runners_per_vm           = 1
        warm_window_timezone     = "America/New York"
      }
    }
  }
  expect_failures = [var.runner_profiles]
}

run "org_mode_default_off_omits_env_vars" {
  command = plan
  assert {
    condition     = !contains(keys(local.runtime_environment), "GITHUB_ORG_LOGIN") && !contains(keys(local.runtime_environment), "GITHUB_ORG_ID") && !contains(keys(local.runtime_environment), "ORG_ADMISSION_MODE") && !contains(keys(local.runtime_environment), "ORG_RUNNER_REGISTRATION")
    error_message = "Default single-repo mode must omit all organization environment variables."
  }
}

run "org_mode_enabled_emits_expected_env_vars" {
  command = plan
  variables {
    github_org_login        = "example-org"
    github_org_id           = "987654321"
    org_admission_mode      = "explicit_allowlist"
    org_runner_registration = true
  }
  assert {
    condition     = local.runtime_environment.GITHUB_ORG_LOGIN == "example-org" && local.runtime_environment.GITHUB_ORG_ID == "987654321" && local.runtime_environment.ORG_ADMISSION_MODE == "explicit_allowlist" && local.runtime_environment.ORG_RUNNER_REGISTRATION == "true"
    error_message = "Enabled organization mode must emit org login, ID, admission mode, and runner registration flags."
  }
  assert {
    condition     = !contains(keys(local.provisioner_environment), "GITHUB_ORG_LOGIN") && !contains(keys(local.provisioner_environment), "GITHUB_ORG_ID") && !contains(keys(local.provisioner_environment), "ORG_RUNNER_REGISTRATION")
    error_message = "Provisioner environment must not receive organization webhook or registration flags."
  }
}

run "org_mode_explicit_allowlist_without_org_registration" {
  command = plan
  variables {
    github_org_login = "example-org"
    github_org_id    = "987654321"
  }
  assert {
    condition     = local.runtime_environment.GITHUB_ORG_LOGIN == "example-org" && local.runtime_environment.GITHUB_ORG_ID == "987654321" && local.runtime_environment.ORG_ADMISSION_MODE == "explicit_allowlist" && !contains(keys(local.runtime_environment), "ORG_RUNNER_REGISTRATION")
    error_message = "Org mode defaults to explicit_allowlist and repo-scoped runner registration."
  }
}

run "org_mode_reject_partial_org_config" {
  command = plan
  variables {
    github_org_login = "example-org"
  }
  expect_failures = [var.github_org_id]
}

run "org_mode_reject_unsafe_org_id" {
  command = plan
  variables {
    github_org_login = "example-org"
    github_org_id    = "9007199254740992"
  }
  expect_failures = [var.github_org_id]
}

run "org_mode_reject_invalid_admission_mode" {
  command = plan
  variables {
    github_org_login   = "example-org"
    github_org_id      = "987654321"
    org_admission_mode = "public_allowed"
  }
  expect_failures = [var.org_admission_mode]
}

run "org_mode_reject_all_org_private_repos_until_downstream_enabled" {
  command = plan
  variables {
    github_org_login   = "example-org"
    github_org_id      = "987654321"
    org_admission_mode = "all_org_private_repos"
  }
  expect_failures = [var.org_admission_mode]
}

run "org_mode_reject_all_org_private_repos_without_org" {
  command = plan
  variables {
    org_admission_mode = "all_org_private_repos"
  }
  expect_failures = [var.org_admission_mode]
}

run "org_mode_reject_org_runner_registration_without_org" {
  command = plan
  variables {
    org_runner_registration = true
  }
  expect_failures = [var.org_runner_registration]
}

run "accept_single_label_required_runner_labels_default_and_profile" {
  command = plan
  variables {
    required_runner_labels = ["gcp-one-job"]
    runner_profiles = {
      fast = {
        runner_routing_label     = "gcp-fast"
        required_runner_labels   = ["gcp-fast"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-fast"]
        machine_type             = "e2-standard-4"
        worker_disk_size_gb      = 40
        max_runner_vms           = 2
        runners_per_vm           = 1
      }
    }
  }
}

run "reject_empty_required_runner_labels" {
  command = plan
  variables {
    required_runner_labels = []
  }
  expect_failures = [var.required_runner_labels]
}

run "reject_required_runner_labels_missing_routing_label" {
  command = plan
  variables {
    required_runner_labels = ["self-hosted"]
  }
  expect_failures = [var.registered_runner_labels]
}

run "gcs_build_cache_disabled_by_default" {
  command = plan
  assert {
    condition     = length(google_storage_bucket.build_cache) == 0 && length(module.iam.gcs_build_cache_members) == 0 && !contains(keys(local.runtime_environment), "GCS_BUILD_CACHE_BUCKET") && output.infrastructure_config.gcs_build_cache_bucket == null
    error_message = "GCS build cache must default off with zero bucket resources, IAM grants, or runtime env vars."
  }
}

run "gcs_build_cache_enabled_and_nvme_scratch_disks" {
  command = plan
  variables {
    enable_gcs_build_cache = true
    runner_profiles = {
      nvme = {
        runner_routing_label     = "gcp-nvme"
        required_runner_labels   = ["self-hosted", "gcp-nvme"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-nvme"]
        machine_type             = "c3-standard-8"
        worker_disk_size_gb      = 100
        worker_disk_type         = "hyperdisk-balanced"
        max_runner_vms           = 2
        runners_per_vm           = 1
        local_ssd_count          = 2
        enable_gcs_cache         = true
      }
    }
  }
  assert {
    condition     = length(google_storage_bucket.build_cache) == 1 && google_storage_bucket.build_cache[0].location == var.region && google_storage_bucket.build_cache[0].uniform_bucket_level_access && google_storage_bucket.build_cache[0].public_access_prevention == "enforced" && length(google_storage_bucket.build_cache[0].lifecycle_rule) == 2
    error_message = "Enabled GCS build cache must create a private regional bucket with 7-day Delete and 1-day AbortIncompleteMultipartUpload lifecycle rules."
  }
  assert {
    condition     = length(module.iam.gcs_build_cache_members) == 1 && length(module.iam.gcs_build_cache_bindings) == 1 && module.iam.gcs_build_cache_bindings[0].bucket == google_storage_bucket.build_cache[0].name && module.iam.gcs_build_cache_bindings[0].role == "roles/storage.objectUser" && length(module.iam.role_permissions.worker) == 0 && !contains(keys(local.provisioner_environment), "GCS_BUILD_CACHE_BUCKET") && local.runtime_environment.GCS_BUILD_CACHE_BUCKET == google_storage_bucket.build_cache[0].name
    error_message = "Only controller_sa may hold scoped cache-broker bucket IAM; worker_sa and provisioner must hold zero cache bucket access."
  }
  assert {
    condition     = length(google_compute_instance_template.worker_profile["nvme"].disk) == 3 && google_compute_instance_template.worker_profile["nvme"].disk[1].type == "SCRATCH" && google_compute_instance_template.worker_profile["nvme"].disk[1].disk_type == "local-ssd" && google_compute_instance_template.worker_profile["nvme"].disk[1].interface == "NVME" && google_compute_instance_template.worker_profile["nvme"].disk[2].interface == "NVME"
    error_message = "Profile with local_ssd_count = 2 must attach two NVMe Local SSD SCRATCH disks after the boot disk."
  }
}

run "worker_egress_cloud_nat_standard_default" {
  command = plan
  assert {
    condition     = length(google_compute_router.workers) == 1 && length(google_compute_router_nat.workers) == 1 && google_compute_router_nat.workers[0].auto_network_tier == "STANDARD" && length(google_compute_firewall.workers_deny_ingress) == 0 && length(google_compute_firewall.workers_deny_ingress_ipv6) == 0
    error_message = "Default cloud_nat egress mode must create one Cloud Router and one STANDARD-tier Cloud NAT with no deny-ingress firewalls."
  }
  assert {
    condition     = length(google_compute_instance_template.worker.network_interface[0].access_config) == 0 && !contains(module.iam.role_permissions.provisioner, "compute.subnetworks.useExternalIp") && !contains(keys(local.runtime_environment), "WORKER_EGRESS_MODE") && !contains(keys(local.provisioner_environment), "WORKER_EGRESS_MODE") && output.infrastructure_config.worker_egress_mode == "cloud_nat" && output.infrastructure_config.nat_network_tier == "STANDARD"
    error_message = "Default cloud_nat mode must keep workers private without external IP IAM or WORKER_EGRESS_MODE env churn."
  }
}

run "worker_egress_cloud_nat_premium_override" {
  command = plan
  variables {
    nat_network_tier = "PREMIUM"
  }
  assert {
    condition     = google_compute_router_nat.workers[0].auto_network_tier == "PREMIUM" && output.infrastructure_config.nat_network_tier == "PREMIUM"
    error_message = "nat_network_tier = PREMIUM must wire through to google_compute_router_nat.workers[0]."
  }
}

run "worker_egress_direct_standard_ephemeral" {
  command = plan
  variables {
    worker_egress_mode = "direct_standard_ephemeral"
    runner_profiles = {
      fast = {
        runner_routing_label     = "gcp-fast"
        required_runner_labels   = ["self-hosted", "gcp-fast"]
        registered_runner_labels = ["self-hosted", "linux", "x64", "gcp-fast"]
        machine_type             = "e2-standard-4"
        worker_disk_size_gb      = 40
        max_runner_vms           = 2
        runners_per_vm           = 1
      }
    }
  }
  assert {
    condition     = length(google_compute_router.workers) == 0 && length(google_compute_router_nat.workers) == 0 && length(google_compute_firewall.workers_deny_ingress) == 1 && length(google_compute_firewall.workers_deny_ingress_ipv6) == 1
    error_message = "direct_standard_ephemeral must remove Cloud Router/NAT and create both IPv4 and IPv6 deny-all-ingress VPC firewall rules."
  }
  assert {
    condition     = google_compute_firewall.workers_deny_ingress[0].direction == "INGRESS" && google_compute_firewall.workers_deny_ingress[0].priority == 0 && contains(google_compute_firewall.workers_deny_ingress[0].source_ranges, "0.0.0.0/0") && anytrue([for d in google_compute_firewall.workers_deny_ingress[0].deny : d.protocol == "all"])
    error_message = "workers_deny_ingress must deny all IPv4 ingress traffic at priority 0."
  }
  assert {
    condition     = google_compute_firewall.workers_deny_ingress_ipv6[0].direction == "INGRESS" && google_compute_firewall.workers_deny_ingress_ipv6[0].priority == 0 && contains(google_compute_firewall.workers_deny_ingress_ipv6[0].source_ranges, "::/0") && anytrue([for d in google_compute_firewall.workers_deny_ingress_ipv6[0].deny : d.protocol == "all"])
    error_message = "workers_deny_ingress_ipv6 must deny all IPv6 ingress traffic at priority 0."
  }
  assert {
    condition     = length(google_compute_instance_template.worker.network_interface[0].access_config) == 1 && google_compute_instance_template.worker.network_interface[0].access_config[0].network_tier == "STANDARD" && length(google_compute_instance_template.worker_profile["fast"].network_interface[0].access_config) == 1 && google_compute_instance_template.worker_profile["fast"].network_interface[0].access_config[0].network_tier == "STANDARD"
    error_message = "Both default and profile templates must attach one STANDARD-tier ephemeral access_config."
  }
  assert {
    condition     = contains(module.iam.role_permissions.provisioner, "compute.subnetworks.useExternalIp") && length(module.iam.role_permissions.worker) == 0 && local.runtime_environment.WORKER_EGRESS_MODE == "direct_standard_ephemeral" && local.provisioner_environment.WORKER_EGRESS_MODE == "direct_standard_ephemeral" && output.infrastructure_config.worker_egress_mode == "direct_standard_ephemeral" && output.infrastructure_config.nat_network_tier == null
    error_message = "direct_standard_ephemeral must grant useExternalIp to provisioner only and propagate WORKER_EGRESS_MODE to controller and provisioner."
  }
}

run "reject_invalid_worker_egress_mode" {
  command = plan
  variables {
    worker_egress_mode = "public_premium"
  }
  expect_failures = [var.worker_egress_mode]
}

run "reject_invalid_nat_network_tier" {
  command = plan
  variables {
    nat_network_tier = "ECONOMY"
  }
  expect_failures = [var.nat_network_tier]
}
