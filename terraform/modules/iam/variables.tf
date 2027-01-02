# Root-created identities supplied to the scoped IAM matrix.
# This four-role object is an explicit supported profile adaptation.
variable "project_id" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "Supply a valid bounded project id value."

  }
}

variable "service_accounts" {
  type = object({
    controller  = string
    provisioner = string
    cleanup     = string
    worker      = string
  })
  validation {
    condition = length(distinct(values(var.service_accounts))) == 4 && alltrue([
      for email in values(var.service_accounts) : can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\\.iam\\.gserviceaccount\\.com$", email))
    ])
    error_message = "Supply four distinct canonical service account references."

  }
}

variable "gcs_build_cache_bucket" {
  type        = string
  default     = null
  description = "Optional regional GCS build cache bucket name; when set, grants controller_sa scoped bucket IAM only (worker_sa holds zero bucket IAM)."
  validation {
    condition     = var.gcs_build_cache_bucket == null ? true : can(regex("^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$", var.gcs_build_cache_bucket))
    error_message = "Supply a valid GCS bucket name or null."
  }
}

variable "allow_worker_external_ip" {
  type        = bool
  default     = false
  description = "When true (worker_egress_mode = direct_standard_ephemeral), grants compute.subnetworks.useExternalIp to the provisioner custom role."
}
