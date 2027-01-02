variable "name_prefix" {
  type    = string
  default = "runner"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,17}$", var.name_prefix))
    error_message = "Use a bounded lowercase resource prefix."
  }
}
variable "controller_archive_path" {
  type        = string
  description = "Local screened controller ZIP produced by npm run package:controller. No source is fetched by Terraform."
  validation {
    condition     = fileexists(var.controller_archive_path)
    error_message = "Assemble and screen the local archive before planning. Terraform does not fetch source."
  }
}
variable "function_build_service_account" {
  type        = string
  description = "Existing deployment build account email; distinct from every runtime identity."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\\.iam\\.gserviceaccount\\.com$", var.function_build_service_account))
    error_message = "Supply a canonical service account email."
  }
  validation {
    condition     = endswith(var.function_build_service_account, "@${var.project_id}.iam.gserviceaccount.com") && !contains([for role in ["controller", "provisioner", "cleanup", "worker"] : "${var.name_prefix}-${role}@${var.project_id}.iam.gserviceaccount.com"], var.function_build_service_account)
    error_message = "The external function builder must belong to this project and differ from runtime accounts."
  }
}
variable "worker_image" {
  type        = string
  description = "Exact prebuilt native GCE image resource, never an image family."
  validation {
    condition     = can(regex("^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/global/images/[a-z][a-z0-9-]{0,61}[a-z0-9]$", var.worker_image))
    error_message = "Supply an exact projects/.../global/images/... resource."
  }
}
variable "builder_image" {
  type        = string
  description = "Qualified Python/gcloud provisioner container pinned by digest."
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9./_-]*@sha256:[a-f0-9]{64}$", var.builder_image))
    error_message = "Pin the builder by SHA256 digest."
  }
}
variable "machine_type" {
  type    = string
  default = "e2-standard-2"
}
variable "worker_disk_size_gb" {
  type    = number
  default = 30
  validation {
    condition     = var.worker_disk_size_gb >= 10 && var.worker_disk_size_gb <= 1024 && floor(var.worker_disk_size_gb) == var.worker_disk_size_gb
    error_message = "Use an integer disk size between 10 and 1024 GiB."
  }
}
variable "network_cidr" {
  type    = string
  default = "10.42.0.0/24"
  validation {
    condition     = can(cidrnetmask(var.network_cidr))
    error_message = "Use a valid IPv4 worker subnet CIDR."
  }
}
variable "max_runner_vms" {
  type    = number
  default = 2
  validation {
    condition     = var.max_runner_vms >= 1 && var.max_runner_vms <= 9999 && floor(var.max_runner_vms) == var.max_runner_vms
    error_message = "Use an integer ceiling from 1 to 9999."
  }
}
variable "runners_per_vm" {
  type        = number
  default     = 1
  description = "Number of concurrent ephemeral runners per Spot VM (1 preserves strict one-job isolation; 2..16 enables shared-VM multi-runner density with per-slot JIT tokens)."
  validation {
    condition     = var.runners_per_vm >= 1 && var.runners_per_vm <= 16 && floor(var.runners_per_vm) == var.runners_per_vm
    error_message = "Use an integer runner count from 1 to 16."
  }
}
variable "firestore_database_id" {
  type    = string
  default = "autoscaler-state"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,61}[a-z0-9]$", var.firestore_database_id))
    error_message = "Use a four-to-63-character named database id."
  }
}
variable "webhook_secret_version" {
  type = string
  validation {
    condition     = startswith(var.webhook_secret_version, "projects/${var.project_id}/secrets/")
    error_message = "Secret references must belong to the selected controller project."
  }
  validation {
    condition     = can(regex("^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/secrets/[A-Za-z0-9_-]{1,255}/versions/[1-9][0-9]{0,17}$", var.webhook_secret_version))
    error_message = "Use a numbered existing secret-version reference, never its value or latest alias."
  }
}
variable "github_app_private_key_secret_version" {
  type = string
  validation {
    condition     = startswith(var.github_app_private_key_secret_version, "projects/${var.project_id}/secrets/")
    error_message = "Secret references must belong to the selected controller project."
  }
  validation {
    condition     = can(regex("^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/secrets/[A-Za-z0-9_-]{1,255}/versions/[1-9][0-9]{0,17}$", var.github_app_private_key_secret_version))
    error_message = "Use a numbered existing secret-version reference."
  }
}
variable "github_app_id" {
  type = string
  validation {
    condition     = can(regex("^[1-9][0-9]{0,15}$", var.github_app_id)) && try(tonumber(var.github_app_id), 0) <= 9007199254740991
    error_message = "Use a verified positive App id of at most 16 digits and at most 9007199254740991."
  }
}
variable "github_app_installation_id" {
  type = string
  validation {
    condition     = can(regex("^[1-9][0-9]{0,15}$", var.github_app_installation_id)) && try(tonumber(var.github_app_installation_id), 0) <= 9007199254740991
    error_message = "Supply a verified positive id of at most 16 digits and at most 9007199254740991."
  }
}
variable "github_repository_id" {
  type = string
  validation {
    condition     = can(regex("^[1-9][0-9]{0,15}$", var.github_repository_id)) && try(tonumber(var.github_repository_id), 0) <= 9007199254740991
    error_message = "Supply a verified positive id of at most 16 digits and at most 9007199254740991."
  }
}
variable "runner_group_id" {
  type    = string
  default = "1"
  validation {
    condition     = can(regex("^[1-9][0-9]{0,15}$", var.runner_group_id)) && try(tonumber(var.runner_group_id), 0) <= 9007199254740991
    error_message = "Supply a positive runner group id of at most 16 digits and at most 9007199254740991."
  }
}
variable "admin_subject" {
  type        = string
  description = "Verified numeric OIDC sub of the existing operator service account, not an email."
  validation {
    condition     = can(regex("^[1-9][0-9]{5,30}$", var.admin_subject))
    error_message = "Supply the verified numeric service-account subject."
  }
}
variable "runner_routing_label" {
  type    = string
  default = "gcp-one-job"
}
variable "required_runner_labels" {
  type    = list(string)
  default = ["self-hosted", "gcp-one-job"]
  validation {
    condition     = length(var.required_runner_labels) >= 1 && length(var.required_runner_labels) <= 16 && length(distinct(var.required_runner_labels)) == length(var.required_runner_labels)
    error_message = "Required routing labels must contain 1 to 16 unique labels."
  }
}
variable "registered_runner_labels" {
  type    = list(string)
  default = ["self-hosted", "linux", "x64", "gcp-one-job"]
  validation {
    condition     = length(var.registered_runner_labels) >= 2 && length(var.registered_runner_labels) <= 16 && length(distinct(var.registered_runner_labels)) == length(var.registered_runner_labels) && alltrue([for label in var.registered_runner_labels : can(regex("^[A-Za-z0-9_-]{1,100}$", label))]) && contains(var.registered_runner_labels, "self-hosted") && contains(var.registered_runner_labels, var.runner_routing_label) && alltrue([for label in var.required_runner_labels : contains(var.registered_runner_labels, label)]) && contains(var.required_runner_labels, var.runner_routing_label) && !contains(["self-hosted", "linux", "windows", "macos", "x64", "arm", "arm64"], lower(var.runner_routing_label))
    error_message = "Registered labels must include self-hosted and a dedicated routing label; required labels must be a subset of registered labels and include the dedicated routing label, with no duplicates."
  }
}
variable "runtime_readiness" {
  description = "Explicit provider-qualification switches. False preserves allocations and denies unqualified side effects."
  type = object({
    webhook_enabled                 = optional(bool, false)
    management_enabled              = optional(bool, false)
    scheduled_enabled               = optional(bool, false)
    jit_provider_lifetime_qualified = optional(bool, false)
    approved_quiescence             = optional(bool, false)
    dispatch_enabled                = optional(bool, false)
    worker_drain_qualified          = optional(bool, false)
    worker_stop_qualified           = optional(bool, false)
  })
  default = {}
}
variable "scheduler_paused" {
  type    = bool
  default = true
}
variable "recovery_schedule" {
  type        = string
  default     = "*/5 * * * *"
  description = "5-field UTC cron schedule for the Cloud Scheduler recovery/retirement job (e.g. '*/5 * * * *' default or '* * * * *' for 1-minute ticks)."
  validation {
    condition     = can(regex("^[0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+$", var.recovery_schedule)) && length(var.recovery_schedule) <= 64
    error_message = "recovery_schedule must be a valid 5-field cron expression."
  }
}
variable "webhook_min_instance_count" {
  type        = number
  default     = 0
  description = "Minimum warm Cloud Function instances for the webhook controller (0 for zero idle cost, 1-5 to avoid cold-start webhook timeouts)."
  validation {
    condition     = floor(var.webhook_min_instance_count) == var.webhook_min_instance_count && var.webhook_min_instance_count >= 0 && var.webhook_min_instance_count <= 5
    error_message = "webhook_min_instance_count must be an integer between 0 and 5."
  }
}
variable "deletion_protection" {
  type    = bool
  default = true
}

variable "builder_image_repository" {
  description = "Optional exact Artifact Registry repository for a private builder digest; absent for public images."
  type        = object({ project = string, location = string, repository = string })
  default     = null
}

variable "pilot_worker_max_runtime_seconds" {
  type        = number
  default     = null
  description = "Optional Compute Engine runtime limit for an attended short pilot worker. Does not limit image builds, other resources, or total launches."
  validation {
    condition     = var.pilot_worker_max_runtime_seconds == null ? true : (floor(var.pilot_worker_max_runtime_seconds) == var.pilot_worker_max_runtime_seconds && var.pilot_worker_max_runtime_seconds >= 30 && var.pilot_worker_max_runtime_seconds <= 1800)
    error_message = "Pilot worker runtime must be a whole number of seconds from 30 to 1800, or null to preserve the normal worker profile."
  }
}

variable "provisioning_transport" {
  type        = string
  default     = "cloud_run_direct"
  description = "Async VM provisioning transport: cloud_run_direct (private Cloud Run v2 + Cloud Tasks/OIDC)."
  validation {
    condition     = var.provisioning_transport == "cloud_run_direct"
    error_message = "provisioning_transport must be cloud_run_direct (cloud_build_legacy was removed in v0.2.0)."
  }
}

variable "allowed_repositories" {
  type = list(object({
    owner                  = string
    repo                   = string
    repository_id          = string
    app_id                 = optional(string)
    installation_id        = optional(string)
    runner_group_id        = optional(string)
    private_key_version    = optional(string)
    webhook_secret_version = optional(string)
    allowed_profiles       = optional(list(string))
  }))
  default     = []
  description = "Optional additional private repositories (and optional per-repo GitHub App / webhook secret references) sharing this runner stack."
  validation {
    condition = length(var.allowed_repositories) <= 31 && alltrue([
      for r in var.allowed_repositories :
      can(regex("^[A-Za-z0-9-]{1,39}$", r.owner)) &&
      can(regex("^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$", r.repo)) &&
      can(regex("^[1-9][0-9]{0,15}$", r.repository_id)) && try(tonumber(r.repository_id), 0) <= 9007199254740991 &&
      (r.app_id == null ? true : (can(regex("^[1-9][0-9]{0,15}$", r.app_id)) && try(tonumber(r.app_id), 0) <= 9007199254740991)) &&
      (r.installation_id == null ? true : (can(regex("^[1-9][0-9]{0,15}$", r.installation_id)) && try(tonumber(r.installation_id), 0) <= 9007199254740991)) &&
      (r.runner_group_id == null ? true : (can(regex("^[1-9][0-9]{0,15}$", r.runner_group_id)) && try(tonumber(r.runner_group_id), 0) <= 9007199254740991)) &&
      (r.private_key_version == null ? true : (startswith(r.private_key_version, "projects/${var.project_id}/secrets/") && can(regex("^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/secrets/[A-Za-z0-9_-]{1,255}/versions/[1-9][0-9]{0,17}$", r.private_key_version)))) &&
      (r.webhook_secret_version == null ? true : (startswith(r.webhook_secret_version, "projects/${var.project_id}/secrets/") && can(regex("^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/secrets/[A-Za-z0-9_-]{1,255}/versions/[1-9][0-9]{0,17}$", r.webhook_secret_version))))
    ])
    error_message = "Each allowed_repositories entry must use valid owner/repo names, safe numeric GitHub IDs, and project-scoped numbered secret versions."
  }
  validation {
    condition = length(distinct(concat(
      ["${lower(var.repository_owner)}/${lower(var.repository_name)}"],
      [for r in var.allowed_repositories : "${lower(r.owner)}/${lower(r.repo)}"]
      ))) == 1 + length(var.allowed_repositories) && length(distinct(concat(
      [var.github_repository_id],
      [for r in var.allowed_repositories : r.repository_id]
    ))) == 1 + length(var.allowed_repositories)
    error_message = "allowed_repositories must not duplicate the primary repository or repeat an owner/repo or repository_id."
  }
  validation {
    condition = alltrue([
      for r in var.allowed_repositories :
      r.allowed_profiles == null ? true : (
        length(r.allowed_profiles) >= 1 &&
        length(r.allowed_profiles) <= 9 &&
        length(distinct(r.allowed_profiles)) == length(r.allowed_profiles) &&
        alltrue([
          for prof in r.allowed_profiles :
          prof != "" &&
          contains(concat(["default"], keys(var.runner_profiles)), prof)
        ])
      )
    ])
    error_message = "When allowed_profiles is set, it must be a non-empty deduplicated list containing only 'default' or keys defined in runner_profiles."
  }
}

variable "runner_profiles" {
  type = map(object({
    runner_routing_label             = string
    required_runner_labels           = list(string)
    registered_runner_labels         = list(string)
    machine_type                     = string
    worker_disk_size_gb              = number
    worker_disk_type                 = optional(string, "pd-balanced")
    architecture                     = optional(string, "x64")
    max_runner_vms                   = number
    runners_per_vm                   = number
    worker_image                     = optional(string)
    pilot_worker_max_runtime_seconds = optional(number)
    runner_zones                     = optional(list(string))
    runner_group_id                  = optional(string)
    local_ssd_count                  = optional(number, 0)
    enable_gcs_cache                 = optional(bool, false)
    min_warm_vms                     = optional(number, 0)
    warm_window_cron_start           = optional(string)
    warm_window_cron_end             = optional(string)
    warm_window_timezone             = optional(string, "UTC")
  }))
  default     = {}
  description = "Optional named runner pool profiles routed by distinct workflow_job labels. Empty preserves single-profile default behavior with zero template churn."

  validation {
    condition = length(var.runner_profiles) <= 8 && alltrue([
      for name, _ in var.runner_profiles : can(regex("^[a-z][a-z0-9-]{1,15}$", name)) && name != "default"
    ])
    error_message = "runner_profiles supports up to 8 profiles with lowercase names (2-16 chars, not 'default')."
  }

  validation {
    condition     = length(var.runner_profiles) == 0 ? true : (var.max_runner_vms + sum([for p in values(var.runner_profiles) : p.max_runner_vms])) <= 250
    error_message = "Aggregate max_runner_vms across default and all runner_profiles must not exceed 250."
  }

  validation {
    condition = length(distinct(concat(
      [lower(var.runner_routing_label)],
      [for p in values(var.runner_profiles) : lower(p.runner_routing_label)]
    ))) == 1 + length(var.runner_profiles)
    error_message = "Every runner profile must have a unique runner_routing_label distinct from the default profile."
  }

  validation {
    condition = alltrue([
      for name, p in var.runner_profiles :
      length(p.registered_runner_labels) >= 2 &&
      length(p.registered_runner_labels) <= 16 &&
      length(p.required_runner_labels) >= 1 &&
      length(p.required_runner_labels) <= 16 &&
      length(distinct(p.registered_runner_labels)) == length(p.registered_runner_labels) &&
      length(distinct(p.required_runner_labels)) == length(p.required_runner_labels) &&
      alltrue([for label in p.registered_runner_labels : can(regex("^[A-Za-z0-9_-]{1,100}$", label))]) &&
      contains(p.registered_runner_labels, "self-hosted") &&
      contains(p.registered_runner_labels, p.runner_routing_label) &&
      contains(p.required_runner_labels, p.runner_routing_label) &&
      alltrue([for label in p.required_runner_labels : contains(p.registered_runner_labels, label)]) &&
      !contains(["self-hosted", "linux", "windows", "macos", "x64", "arm", "arm64"], lower(p.runner_routing_label))
    ])
    error_message = "Each runner profile must define valid non-empty registered labels including self-hosted and a dedicated routing label, and required labels as a subset including the dedicated routing label."
  }

  validation {
    condition = alltrue([
      for name, p in var.runner_profiles :
      contains(["x64", "arm64"], p.architecture) && (
        p.architecture == "arm64"
        ? (!contains([for l in p.registered_runner_labels : lower(l)], "x64") && !contains([for l in p.required_runner_labels : lower(l)], "x64"))
        : (!contains([for l in p.registered_runner_labels : lower(l)], "arm64") && !contains([for l in p.required_runner_labels : lower(l)], "arm64") && !contains([for l in p.registered_runner_labels : lower(l)], "arm") && !contains([for l in p.required_runner_labels : lower(l)], "arm"))
      )
    ])
    error_message = "Profile architecture must be x64 or arm64 and must not contain conflicting architecture labels."
  }

  validation {
    condition = alltrue([
      for name, p in var.runner_profiles :
      contains(["pd-balanced", "pd-standard", "pd-ssd", "hyperdisk-balanced"], p.worker_disk_type) &&
      !(
        (startswith(lower(p.machine_type), "c4a-") || startswith(lower(p.machine_type), "c4-")) &&
        contains(["pd-balanced", "pd-standard"], p.worker_disk_type)
      )
    ])
    error_message = "Gen4 machine types (c4-*, c4a-*) cannot use pd-balanced or pd-standard boot disks; use hyperdisk-balanced."
  }

  validation {
    condition = alltrue([
      for name, p in var.runner_profiles :
      p.worker_disk_size_gb >= 10 && p.worker_disk_size_gb <= 1024 && floor(p.worker_disk_size_gb) == p.worker_disk_size_gb &&
      p.max_runner_vms >= 1 && p.max_runner_vms <= 250 && floor(p.max_runner_vms) == p.max_runner_vms &&
      p.runners_per_vm >= 1 && p.runners_per_vm <= 16 && floor(p.runners_per_vm) == p.runners_per_vm &&
      (p.worker_image == null ? true : can(regex("^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/global/images/[a-z][a-z0-9-]{0,61}[a-z0-9]$", p.worker_image))) &&
      (p.pilot_worker_max_runtime_seconds == null ? true : (floor(p.pilot_worker_max_runtime_seconds) == p.pilot_worker_max_runtime_seconds && p.pilot_worker_max_runtime_seconds >= 30 && p.pilot_worker_max_runtime_seconds <= 1800)) &&
      (p.runner_zones == null ? true : (
        length(p.runner_zones) >= 1 &&
        length(p.runner_zones) <= 8 &&
        length(distinct(p.runner_zones)) == length(p.runner_zones) &&
        alltrue([for z in p.runner_zones : can(regex("^[a-z]+(?:-[a-z]+)+[0-9]+-[a-z]$", z)) && startswith(z, "${var.region}-") && length(z) == length(var.region) + 2])
      ))
    ])
    error_message = "Each runner profile must use valid disk size (10-1024), max_runner_vms (1-250), runners_per_vm (1-16), exact worker_image, pilot runtime (30-1800), and same-region runner_zones."
  }

  validation {
    condition = alltrue([
      for name, p in var.runner_profiles :
      p.runner_group_id == null ? true : (can(regex("^[1-9][0-9]{0,15}$", p.runner_group_id)) && try(tonumber(p.runner_group_id), 0) <= 9007199254740991)
    ])
    error_message = "Each runner profile runner_group_id must be null or a positive safe numeric ID (at most 16 digits and at most 9007199254740991)."
  }

  validation {
    condition = alltrue([
      for name, p in var.runner_profiles :
      floor(p.local_ssd_count) == p.local_ssd_count &&
      p.local_ssd_count >= 0 &&
      p.local_ssd_count <= 8 &&
      (p.local_ssd_count == 0 ? true : (
        !(startswith(lower(p.machine_type), "e2-") || startswith(lower(p.machine_type), "t2a-")) &&
        anytrue([for prefix in ["c2d-", "n2-", "n2d-", "c3-", "c3d-", "c4-", "c4a-"] : startswith(lower(p.machine_type), prefix)])
      ))
    ])
    error_message = "Each runner profile local_ssd_count must be an integer 0..8; values > 0 are rejected on e2-* and t2a-* and allowed only on NVMe Local SSD-capable families (c2d-*, n2-*, n2d-*, c3-*, c3d-*, c4-*, c4a-*)."
  }

  validation {
    condition = alltrue([
      for name, p in var.runner_profiles :
      floor(p.min_warm_vms) == p.min_warm_vms &&
      p.min_warm_vms >= 0 &&
      p.min_warm_vms <= p.max_runner_vms
    ])
    error_message = "Each runner profile min_warm_vms must be an integer with 0 <= min_warm_vms <= max_runner_vms."
  }

  validation {
    condition = alltrue([
      for name, p in var.runner_profiles :
      (p.warm_window_cron_start == null ? true : (can(regex("^[0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+$", p.warm_window_cron_start)) && length(p.warm_window_cron_start) <= 64)) &&
      (p.warm_window_cron_end == null ? true : (can(regex("^[0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+ [0-9*/,-]+$", p.warm_window_cron_end)) && length(p.warm_window_cron_end) <= 64)) &&
      can(regex("^[A-Za-z][A-Za-z0-9_+/-]{0,63}$", p.warm_window_timezone))
    ])
    error_message = "Each runner profile warm_window_cron_start and warm_window_cron_end must be null or valid 5-field cron expressions (max 64 chars), and warm_window_timezone must be a valid bounded timezone name."
  }
}

variable "github_org_login" {
  type        = string
  default     = null
  description = "Optional GitHub organization login enabling organization-level workflow_job webhooks when paired with github_org_id."
  validation {
    condition     = var.github_org_login == null ? true : can(regex("^[A-Za-z0-9-]{1,39}$", var.github_org_login))
    error_message = "github_org_login must be null or a valid GitHub organization login (1-39 alphanumeric or hyphen characters)."
  }
}

variable "github_org_id" {
  type        = string
  default     = null
  description = "Optional verified positive numeric GitHub organization ID paired with github_org_login."
  validation {
    condition     = var.github_org_id == null ? true : (can(regex("^[1-9][0-9]{0,15}$", var.github_org_id)) && try(tonumber(var.github_org_id), 0) <= 9007199254740991)
    error_message = "github_org_id must be null or a positive safe numeric ID (at most 16 digits and at most 9007199254740991)."
  }
  validation {
    condition     = (var.github_org_login == null) == (var.github_org_id == null)
    error_message = "github_org_login and github_org_id must either both be null or both be set."
  }
}

variable "org_admission_mode" {
  type        = string
  default     = "explicit_allowlist"
  description = "Organization webhook admission mode. Only explicit_allowlist is currently enabled; all_org_private_repos is deferred until downstream provisioner, bootstrap, and recovery support dynamic org repositories."
  validation {
    condition     = var.org_admission_mode == "explicit_allowlist"
    error_message = "org_admission_mode must be explicit_allowlist (all_org_private_repos is not yet enabled across downstream provisioner, bootstrap, and recovery)."
  }
}

variable "org_runner_registration" {
  type        = bool
  default     = false
  description = "When true (requires github_org_login and github_org_id), register and manage runners at /orgs/{org}/actions/runners using organization_self_hosted_runners:write."
  validation {
    condition     = !var.org_runner_registration || (var.github_org_login != null && var.github_org_id != null)
    error_message = "org_runner_registration = true requires github_org_login and github_org_id."
  }
}

variable "enable_gcs_build_cache" {
  type        = bool
  default     = false
  description = "When true, provision a private regional GCS build cache bucket in var.region and grant controller_sa scoped cache-broker IAM only (worker_sa holds zero bucket IAM)."
}

variable "worker_egress_mode" {
  type        = string
  default     = "cloud_nat"
  description = "Worker internet egress mode: cloud_nat (private-only VMs via Cloud NAT) or direct_standard_ephemeral (ephemeral Standard-Tier external IPv4 per Spot VM with explicit deny-all-ingress VPC firewall, eliminating Cloud NAT data-processing fees)."
  validation {
    condition     = contains(["cloud_nat", "direct_standard_ephemeral"], var.worker_egress_mode)
    error_message = "worker_egress_mode must be cloud_nat or direct_standard_ephemeral."
  }
}

variable "nat_network_tier" {
  type        = string
  default     = "STANDARD"
  description = "Network Service Tier for Cloud NAT auto-allocated external IPs when worker_egress_mode is cloud_nat (STANDARD or PREMIUM)."
  validation {
    condition     = contains(["STANDARD", "PREMIUM"], var.nat_network_tier)
    error_message = "nat_network_tier must be STANDARD or PREMIUM."
  }
}
