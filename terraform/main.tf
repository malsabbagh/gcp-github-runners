locals {
  function_name               = "${var.name_prefix}-controller"
  provisioner_name            = "${var.name_prefix}-provisioner"
  controller_url              = "https://${var.region}-${var.project_id}.cloudfunctions.net/${local.function_name}"
  provisioner_url             = "https://${var.region}-${var.project_id}.cloudfunctions.net/${local.provisioner_name}"
  queue_name                  = "${var.name_prefix}-provisioning"
  queue_path                  = "projects/${var.project_id}/locations/${var.region}/queues/${local.queue_name}"
  gcs_build_cache_bucket_name = var.enable_gcs_build_cache ? "${substr(var.project_id, 0, 20)}-${substr("${var.name_prefix}-cache", 0, 25)}-${substr(sha256("${var.project_id}/${var.name_prefix}-cache"), 0, 16)}" : null
  effective_runner_zones      = length(var.runner_zones) > 0 ? var.runner_zones : [var.zone]
  primary_repository = {
    owner                = var.repository_owner
    repo                 = var.repository_name
    repositoryId         = var.github_repository_id
    appId                = var.github_app_id
    installationId       = var.github_app_installation_id
    runnerGroupId        = var.runner_group_id
    privateKeyVersion    = var.github_app_private_key_secret_version
    webhookSecretVersion = var.webhook_secret_version
  }
  effective_allowed_repositories = concat(
    [local.primary_repository],
    [for r in var.allowed_repositories : merge(
      {
        owner                = r.owner
        repo                 = r.repo
        repositoryId         = r.repository_id
        appId                = coalesce(r.app_id, var.github_app_id)
        installationId       = coalesce(r.installation_id, var.github_app_installation_id)
        runnerGroupId        = coalesce(r.runner_group_id, var.runner_group_id)
        privateKeyVersion    = coalesce(r.private_key_version, var.github_app_private_key_secret_version)
        webhookSecretVersion = coalesce(r.webhook_secret_version, var.webhook_secret_version)
      },
      r.allowed_profiles == null ? {} : { allowedProfiles = r.allowed_profiles }
    )]
  )
  primary_secret_ids = toset([
    "${split("/", var.webhook_secret_version)[1]}/${split("/", var.webhook_secret_version)[3]}",
    "${split("/", var.github_app_private_key_secret_version)[1]}/${split("/", var.github_app_private_key_secret_version)[3]}",
  ])
  extra_secret_refs = distinct([
    for ref in flatten([
      for r in var.allowed_repositories : compact([r.private_key_version, r.webhook_secret_version])
    ]) : ref
    if !contains(local.primary_secret_ids, "${split("/", ref)[1]}/${split("/", ref)[3]}")
  ])
  secret_refs = {
    webhook = var.webhook_secret_version
    app_key = var.github_app_private_key_secret_version
  }
  secret_resources = merge(
    { for key, ref in local.secret_refs : key => {
      project   = split("/", ref)[1]
      secret_id = split("/", ref)[3]
    } },
    { for ref in local.extra_secret_refs : "${split("/", ref)[1]}/${split("/", ref)[3]}" => {
      project   = split("/", ref)[1]
      secret_id = split("/", ref)[3]
    } }
  )
  effective_profile_max_runtime = {
    for name, p in var.runner_profiles : name => (
      p.pilot_worker_max_runtime_seconds != null ? p.pilot_worker_max_runtime_seconds : var.pilot_worker_max_runtime_seconds
    )
  }
  effective_profile_zones = {
    for name, p in var.runner_profiles : name => (
      p.runner_zones == null ? local.effective_runner_zones : (length(p.runner_zones) > 0 ? p.runner_zones : local.effective_runner_zones)
    )
  }
  profile_worker_images = toset([
    for p in values(var.runner_profiles) : p.worker_image
    if p.worker_image != null && p.worker_image != var.worker_image
  ])
  controller_runner_profiles = [
    for name in sort(keys(var.runner_profiles)) : merge(
      {
        name                   = name
        instanceTemplateName   = google_compute_instance_template.worker_profile[name].name
        routingLabel           = var.runner_profiles[name].runner_routing_label
        requiredRunnerLabels   = var.runner_profiles[name].required_runner_labels
        registeredRunnerLabels = var.runner_profiles[name].registered_runner_labels
        maxRunnerVms           = var.runner_profiles[name].max_runner_vms
        runnersPerVm           = var.runner_profiles[name].runners_per_vm
        zones                  = local.effective_profile_zones[name]
        architecture           = var.runner_profiles[name].architecture
      },
      local.effective_profile_max_runtime[name] == null ? {} : {
        pilotWorkerMaxRuntimeSeconds = local.effective_profile_max_runtime[name]
      },
      var.runner_profiles[name].runner_group_id == null ? {} : {
        runnerGroupId = var.runner_profiles[name].runner_group_id
      },
      var.runner_profiles[name].local_ssd_count > 0 ? {
        localSsdCount = var.runner_profiles[name].local_ssd_count
      } : {},
      var.runner_profiles[name].enable_gcs_cache ? {
        enableGcsCache = var.runner_profiles[name].enable_gcs_cache
      } : {},
      var.runner_profiles[name].min_warm_vms > 0 ? {
        minWarmVms = var.runner_profiles[name].min_warm_vms
      } : {},
      var.runner_profiles[name].warm_window_cron_start == null ? {} : (
        length(var.runner_profiles[name].warm_window_cron_start) > 0 ? {
          warmWindowCronStart = var.runner_profiles[name].warm_window_cron_start
        } : {}
      ),
      var.runner_profiles[name].warm_window_cron_end == null ? {} : (
        length(var.runner_profiles[name].warm_window_cron_end) > 0 ? {
          warmWindowCronEnd = var.runner_profiles[name].warm_window_cron_end
        } : {}
      ),
      var.runner_profiles[name].warm_window_timezone == null ? {} : (
        var.runner_profiles[name].warm_window_timezone != "UTC" ? {
          warmWindowTimezone = var.runner_profiles[name].warm_window_timezone
        } : {}
      )
    )
  ]
  provisioner_runner_profiles = [
    for p in local.controller_runner_profiles : merge(
      {
        name                 = p.name
        instanceTemplateName = p.instanceTemplateName
        zones                = p.zones
        architecture         = p.architecture
      },
      contains(keys(p), "pilotWorkerMaxRuntimeSeconds") ? {
        pilotWorkerMaxRuntimeSeconds = p.pilotWorkerMaxRuntimeSeconds
      } : {},
      contains(keys(p), "localSsdCount") ? {
        localSsdCount = p.localSsdCount
      } : {},
      contains(keys(p), "enableGcsCache") ? {
        enableGcsCache = p.enableGcsCache
      } : {}
    )
  ]
  runtime_environment = merge({
    GOOGLE_CLOUD_PROJECT                = var.project_id
    DEFAULT_ZONE                        = var.zone
    RUNNER_ZONES_JSON                   = jsonencode(local.effective_runner_zones)
    INSTANCE_TEMPLATE_NAME              = google_compute_instance_template.worker.name
    MAX_RUNNER_VMS                      = tostring(var.max_runner_vms)
    RUNNERS_PER_VM                      = tostring(var.runners_per_vm)
    FIRESTORE_DATABASE_ID               = google_firestore_database.state.name
    VM_CREATION_TIMEOUT_SECONDS         = "600"
    GITHUB_WEBHOOK_SECRET_VERSION       = var.webhook_secret_version
    GITHUB_APP_PRIVATE_KEY_VERSION      = var.github_app_private_key_secret_version
    BUILDER_IMAGE                       = var.builder_image
    WORKER_SERVICE_ACCOUNT              = google_service_account.runtime["worker"].email
    WORKER_SERVICE_ACCOUNT_UNIQUE_ID    = google_service_account.runtime["worker"].unique_id
    ALLOCATION_BROKER_URL               = "${local.controller_url}/bootstrap"
    GITHUB_REPO_OWNER                   = var.repository_owner
    GITHUB_REPO_NAME                    = var.repository_name
    CLOUDBUILD_SERVICE_ACCOUNT          = google_service_account.runtime["provisioner"].email
    RUNNER_LABELS_JSON                  = jsonencode(var.registered_runner_labels)
    REQUIRED_RUNNER_LABELS_B64          = base64encode(jsonencode(var.required_runner_labels))
    RUNNER_ROUTING_LABEL                = var.runner_routing_label
    GITHUB_APP_ID                       = var.github_app_id
    GITHUB_APP_INSTALLATION_ID          = var.github_app_installation_id
    GITHUB_REPOSITORY_ID                = var.github_repository_id
    RUNNER_GROUP_ID                     = var.runner_group_id
    JIT_RELEASE_WINDOW_MS               = "60000"
    CONTROLLER_AUDIENCE                 = local.controller_url
    ADMIN_SERVICE_ACCOUNT_UNIQUE_ID     = var.admin_subject
    SCHEDULER_SERVICE_ACCOUNT_UNIQUE_ID = google_service_account.runtime["cleanup"].unique_id
    WEBHOOK_ENABLED                     = tostring(var.runtime_readiness.webhook_enabled)
    MANAGEMENT_ENABLED                  = tostring(var.runtime_readiness.management_enabled)
    SCHEDULED_ENABLED                   = tostring(var.runtime_readiness.scheduled_enabled)
    JIT_PROVIDER_LIFETIME_QUALIFIED     = tostring(var.runtime_readiness.jit_provider_lifetime_qualified)
    APPROVED_QUIESCENCE                 = tostring(var.runtime_readiness.approved_quiescence)
    DISPATCH_ENABLED                    = tostring(var.runtime_readiness.dispatch_enabled)
    WORKER_DRAIN_QUALIFIED              = tostring(var.runtime_readiness.worker_drain_qualified)
    WORKER_STOP_QUALIFIED               = tostring(var.runtime_readiness.worker_stop_qualified)
    PROVISIONING_TRANSPORT              = var.provisioning_transport
    PROVISIONER_URL                     = local.provisioner_url
    CLOUD_TASKS_QUEUE_PATH              = local.queue_path
    CONTROLLER_SERVICE_ACCOUNT          = google_service_account.runtime["controller"].email

    }, var.pilot_worker_max_runtime_seconds == null ? {} : {
    PILOT_WORKER_MAX_RUNTIME_SECONDS = tostring(var.pilot_worker_max_runtime_seconds)
    }, length(var.allowed_repositories) == 0 ? {} : {
    ALLOWED_REPOS_JSON = jsonencode(local.effective_allowed_repositories)
    }, length(var.runner_profiles) == 0 ? {} : {
    RUNNER_PROFILES_JSON = jsonencode(local.controller_runner_profiles)
    }, var.github_org_login == null || var.github_org_id == null ? {} : {
    GITHUB_ORG_LOGIN   = var.github_org_login
    GITHUB_ORG_ID      = var.github_org_id
    ORG_ADMISSION_MODE = var.org_admission_mode
    }, !var.org_runner_registration ? {} : {
    ORG_RUNNER_REGISTRATION = "true"
    }, !var.enable_gcs_build_cache ? {} : {
    GCS_BUILD_CACHE_BUCKET = google_storage_bucket.build_cache[0].name
    }, var.worker_egress_mode == "cloud_nat" ? {} : {
    WORKER_EGRESS_MODE = var.worker_egress_mode
  })
  provisioner_environment = merge({
    GOOGLE_CLOUD_PROJECT                 = var.project_id
    DEFAULT_ZONE                         = var.zone
    RUNNER_ZONES_JSON                    = jsonencode(local.effective_runner_zones)
    INSTANCE_TEMPLATE_NAME               = google_compute_instance_template.worker.name
    FIRESTORE_DATABASE_ID                = google_firestore_database.state.name
    WORKER_SERVICE_ACCOUNT               = google_service_account.runtime["worker"].email
    WORKER_SERVICE_ACCOUNT_UNIQUE_ID     = google_service_account.runtime["worker"].unique_id
    ALLOCATION_BROKER_URL                = "${local.controller_url}/bootstrap"
    GITHUB_REPO_OWNER                    = var.repository_owner
    GITHUB_REPO_NAME                     = var.repository_name
    PROVISIONER_URL                      = local.provisioner_url
    CLOUD_TASKS_QUEUE_PATH               = local.queue_path
    CONTROLLER_SERVICE_ACCOUNT_UNIQUE_ID = google_service_account.runtime["controller"].unique_id
    }, var.pilot_worker_max_runtime_seconds == null ? {} : {
    PILOT_WORKER_MAX_RUNTIME_SECONDS = tostring(var.pilot_worker_max_runtime_seconds)
    }, length(var.allowed_repositories) == 0 ? {} : {
    ALLOWED_REPOS_JSON = jsonencode([
      for r in local.effective_allowed_repositories : merge(
        { owner = r.owner, repo = r.repo },
        contains(keys(r), "allowedProfiles") ? { allowedProfiles = r.allowedProfiles } : {}
      )
    ])
    }, length(var.runner_profiles) == 0 ? {} : {
    RUNNER_PROFILES_JSON = jsonencode(local.provisioner_runner_profiles)
    }, var.worker_egress_mode == "cloud_nat" ? {} : {
    WORKER_EGRESS_MODE = var.worker_egress_mode
  })
}
resource "google_project_service" "required" {
  for_each           = toset(["compute.googleapis.com", "cloudfunctions.googleapis.com", "run.googleapis.com", "cloudtasks.googleapis.com", "artifactregistry.googleapis.com", "firestore.googleapis.com", "secretmanager.googleapis.com", "cloudscheduler.googleapis.com", "logging.googleapis.com", "monitoring.googleapis.com", "iam.googleapis.com", "storage.googleapis.com"])
  service            = each.value
  disable_on_destroy = false
}
resource "google_service_account" "runtime" {
  for_each     = toset(["controller", "provisioner", "cleanup", "worker"])
  account_id   = "${var.name_prefix}-${each.key}"
  display_name = "One-job runner ${each.key}"
  depends_on   = [google_project_service.required]
}
resource "google_firestore_database" "state" {
  name                    = var.firestore_database_id
  location_id             = var.region
  type                    = "FIRESTORE_NATIVE"
  deletion_policy         = "ABANDON"
  delete_protection_state = var.deletion_protection ? "DELETE_PROTECTION_ENABLED" : "DELETE_PROTECTION_DISABLED"
  depends_on              = [google_project_service.required]
}
resource "google_compute_network" "workers" {
  name                    = "${var.name_prefix}-private"
  auto_create_subnetworks = false
  depends_on              = [google_project_service.required]
}
resource "google_compute_subnetwork" "workers" {
  name                     = "${var.name_prefix}-workers"
  region                   = var.region
  ip_cidr_range            = var.network_cidr
  network                  = google_compute_network.workers.id
  private_ip_google_access = true
}
moved {
  from = google_compute_router.workers
  to   = google_compute_router.workers[0]
}
moved {
  from = google_compute_router_nat.workers
  to   = google_compute_router_nat.workers[0]
}
resource "google_compute_router" "workers" {
  count   = var.worker_egress_mode == "cloud_nat" ? 1 : 0
  name    = "${var.name_prefix}-egress"
  region  = var.region
  network = google_compute_network.workers.id
}
resource "google_compute_router_nat" "workers" {
  count                              = var.worker_egress_mode == "cloud_nat" ? 1 : 0
  name                               = "${var.name_prefix}-egress"
  router                             = google_compute_router.workers[0].name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  auto_network_tier                  = var.nat_network_tier
  source_subnetwork_ip_ranges_to_nat = "LIST_OF_SUBNETWORKS"
  subnetwork {
    name                    = google_compute_subnetwork.workers.id
    source_ip_ranges_to_nat = ["ALL_IP_RANGES"]

  }
  log_config {
    enable = true
    filter = "ERRORS_ONLY"

  }
}
resource "google_compute_firewall" "workers_deny_ingress" {
  count         = var.worker_egress_mode == "direct_standard_ephemeral" ? 1 : 0
  name          = "${var.name_prefix}-workers-deny-ingress"
  network       = google_compute_network.workers.id
  direction     = "INGRESS"
  priority      = 0
  source_ranges = ["0.0.0.0/0"]
  deny {
    protocol = "all"
  }
}
resource "google_compute_firewall" "workers_deny_ingress_ipv6" {
  count         = var.worker_egress_mode == "direct_standard_ephemeral" ? 1 : 0
  name          = "${var.name_prefix}-workers-deny-ingress-ipv6"
  network       = google_compute_network.workers.id
  direction     = "INGRESS"
  priority      = 0
  source_ranges = ["::/0"]
  deny {
    protocol = "all"
  }
}
resource "google_compute_instance_template" "worker" {
  name_prefix    = "${var.name_prefix}-job-"
  machine_type   = var.machine_type
  region         = var.region
  can_ip_forward = false
  labels         = merge(var.runner_labels, { purpose = "github-runner" })
  disk {
    source_image = var.worker_image
    auto_delete  = true
    boot         = true
    disk_size_gb = var.worker_disk_size_gb
    disk_type    = "pd-balanced"

  }
  network_interface {
    subnetwork = google_compute_subnetwork.workers.id
    dynamic "access_config" {
      for_each = var.worker_egress_mode == "direct_standard_ephemeral" ? [1] : []
      content {
        network_tier = "STANDARD"
      }
    }
  }
  service_account {
    email  = google_service_account.runtime["worker"].email
    scopes = []

  }
  scheduling {
    provisioning_model          = "SPOT"
    preemptible                 = true
    automatic_restart           = false
    on_host_maintenance         = "TERMINATE"
    instance_termination_action = "DELETE"
    dynamic "max_run_duration" {
      for_each = var.pilot_worker_max_runtime_seconds == null ? [] : [var.pilot_worker_max_runtime_seconds]
      content {
        seconds = max_run_duration.value
      }
    }

  }
  metadata = {
    runner-count           = tostring(var.runners_per_vm)
    worker-profile         = var.runners_per_vm == 1 ? "trusted-private-one-job" : "trusted-private-multi-runner"
    block-project-ssh-keys = "true"
    enable-oslogin         = "true"
    serial-port-enable     = "false"

  }
  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true

  }
  lifecycle { create_before_destroy = true }
}
resource "google_compute_instance_template" "worker_profile" {
  for_each       = var.runner_profiles
  name_prefix    = "${var.name_prefix}-${each.key}-"
  machine_type   = each.value.machine_type
  region         = var.region
  can_ip_forward = false
  labels         = merge(var.runner_labels, { purpose = "github-runner", worker-pool = each.key })
  disk {
    source_image = each.value.worker_image != null ? each.value.worker_image : var.worker_image
    auto_delete  = true
    boot         = true
    disk_size_gb = each.value.worker_disk_size_gb
    disk_type    = each.value.worker_disk_type
  }
  dynamic "disk" {
    for_each = range(each.value.local_ssd_count)
    content {
      auto_delete  = true
      boot         = false
      disk_size_gb = 375
      disk_type    = "local-ssd"
      interface    = "NVME"
      type         = "SCRATCH"
    }
  }
  network_interface {
    subnetwork = google_compute_subnetwork.workers.id
    dynamic "access_config" {
      for_each = var.worker_egress_mode == "direct_standard_ephemeral" ? [1] : []
      content {
        network_tier = "STANDARD"
      }
    }
  }
  service_account {
    email  = google_service_account.runtime["worker"].email
    scopes = []
  }
  scheduling {
    provisioning_model          = "SPOT"
    preemptible                 = true
    automatic_restart           = false
    on_host_maintenance         = "TERMINATE"
    instance_termination_action = "DELETE"
    dynamic "max_run_duration" {
      for_each = local.effective_profile_max_runtime[each.key] == null ? [] : [local.effective_profile_max_runtime[each.key]]
      content {
        seconds = max_run_duration.value
      }
    }
  }
  metadata = {
    runner-count           = tostring(each.value.runners_per_vm)
    worker-profile         = each.value.runners_per_vm == 1 ? "trusted-private-one-job" : "trusted-private-multi-runner"
    worker-pool            = each.key
    block-project-ssh-keys = "true"
    enable-oslogin         = "true"
    serial-port-enable     = "false"
  }
  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }
  lifecycle { create_before_destroy = true }
}
resource "google_storage_bucket" "build_cache" {
  count                       = var.enable_gcs_build_cache ? 1 : 0
  name                        = local.gcs_build_cache_bucket_name
  project                     = var.project_id
  location                    = var.region
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = !var.deletion_protection
  lifecycle_rule {
    condition {
      age = 7
    }
    action {
      type = "Delete"
    }
  }
  lifecycle_rule {
    condition {
      age = 1
    }
    action {
      type = "AbortIncompleteMultipartUpload"
    }
  }
  depends_on = [google_project_service.required]
}
module "iam" {
  source                   = "./modules/iam"
  project_id               = var.project_id
  service_accounts         = { for role, account in google_service_account.runtime : role => account.email }
  name_prefix              = var.name_prefix
  firestore_database_id    = google_firestore_database.state.name
  gcs_build_cache_bucket   = var.enable_gcs_build_cache ? google_storage_bucket.build_cache[0].name : null
  allow_worker_external_ip = var.worker_egress_mode == "direct_standard_ephemeral"
  depends_on               = [google_project_service.required]
}
module "controller" {
  source                    = "./modules/cloud-function"
  project_id                = var.project_id
  region                    = var.region
  zone                      = var.zone
  name                      = local.function_name
  webhook_handler_sa_email  = google_service_account.runtime["controller"].email
  cleanup_function_sa_email = google_service_account.runtime["cleanup"].email
  webhook_secret_version    = var.webhook_secret_version
  archive_path              = var.controller_archive_path
  build_service_account     = var.function_build_service_account
  min_instance_count        = var.webhook_min_instance_count
  environment               = local.runtime_environment
  depends_on                = [module.iam, google_project_service.required]
}
module "worker_access" {
  source                      = "./modules/worker-access"
  service_accounts            = { for role, account in google_service_account.runtime : role => account.email }
  bootstrap_service           = { project = var.project_id, location = var.region, name = module.controller.service_name }
  controller_secret_resources = local.secret_resources
}
resource "google_cloud_scheduler_job" "recovery" {
  name             = "${var.name_prefix}-recovery"
  region           = var.region
  schedule         = var.recovery_schedule
  time_zone        = "Etc/UTC"
  paused           = var.scheduler_paused
  attempt_deadline = "300s"
  http_target {
    uri         = "${local.controller_url}/management/scheduled"
    http_method = "POST"
    body        = base64encode("{}")
    headers     = { "Content-Type" = "application/json" }
    oidc_token {
      service_account_email = google_service_account.runtime["cleanup"].email
      audience              = local.controller_url

    }

  }
  retry_config {
    retry_count          = 3
    min_backoff_duration = "10s"
    max_backoff_duration = "60s"
    max_doublings        = 3

  }
  depends_on = [module.controller, google_project_service.required]
}

resource "google_artifact_registry_repository_iam_member" "provisioner_image" {
  for_each   = var.builder_image_repository == null ? {} : { builder = var.builder_image_repository }
  project    = each.value.project
  location   = each.value.location
  repository = each.value.repository
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.runtime["provisioner"].email}"
}
resource "google_compute_image_iam_member" "provisioner_boot_image" {
  project = split("/", var.worker_image)[1]
  image   = split("/", var.worker_image)[4]
  role    = "roles/compute.imageUser"
  member  = "serviceAccount:${google_service_account.runtime["provisioner"].email}"
}
resource "google_compute_image_iam_member" "provisioner_profile_boot_image" {
  for_each = local.profile_worker_images
  project  = split("/", each.value)[1]
  image    = split("/", each.value)[4]
  role     = "roles/compute.imageUser"
  member   = "serviceAccount:${google_service_account.runtime["provisioner"].email}"
}

resource "google_cloud_tasks_queue" "provisioning" {
  name     = local.queue_name
  location = var.region
  rate_limits {
    max_dispatches_per_second = 5
    max_concurrent_dispatches = 5
  }
  retry_config {
    max_attempts = 3
    min_backoff  = "5s"
    max_backoff  = "30s"
  }
  depends_on = [google_project_service.required]
}

resource "google_cloudfunctions2_function" "provisioner" {
  name        = local.provisioner_name
  location    = var.region
  description = "Private direct Compute provisioner running solely as the provisioner service account"
  build_config {
    runtime           = "nodejs24"
    entry_point       = "provisionerHttp"
    docker_repository = module.controller.function_images_repository_id
    service_account   = "projects/${var.project_id}/serviceAccounts/${var.function_build_service_account}"
    source {
      storage_source {
        bucket = module.controller.source_bucket_name
        object = module.controller.source_object_name
      }
    }
  }
  service_config {
    service_account_email            = google_service_account.runtime["provisioner"].email
    available_memory                 = "512M"
    timeout_seconds                  = 120
    max_instance_count               = 5
    max_instance_request_concurrency = 1
    ingress_settings                 = "ALLOW_INTERNAL_ONLY"
    environment_variables            = local.provisioner_environment
  }
  depends_on = [module.iam, module.controller, google_project_service.required]
}

# Only the controller identity may enqueue tasks and invoke the private provisioner.
resource "google_cloud_run_v2_service_iam_member" "controller_invoke_provisioner" {
  project  = var.project_id
  location = var.region
  name     = google_cloudfunctions2_function.provisioner.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.runtime["controller"].email}"
}

resource "google_cloud_tasks_queue_iam_member" "controller_enqueue_provisioning" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_tasks_queue.provisioning.name
  role     = "roles/cloudtasks.enqueuer"
  member   = "serviceAccount:${google_service_account.runtime["controller"].email}"
}

# Allows Cloud Tasks to mint OIDC tokens as the controller SA when dispatching
# to the private provisioner. Controller still has zero actAs on the worker SA.
resource "google_service_account_iam_member" "controller_self_oidc" {
  service_account_id = google_service_account.runtime["controller"].name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.runtime["controller"].email}"
}
