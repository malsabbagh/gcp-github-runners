# Portable selected one-job Spot profile. Secret payloads are never inputs.
variable "project_id" {
  type = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "Supply a valid bounded project id value."

  }
}

variable "region" {
  type = string
  validation {
    condition     = can(regex("^[a-z]+(?:-[a-z]+)+[0-9]+$", var.region)) && length(var.region) <= 63
    error_message = "Supply a valid bounded region value."

  }
}

variable "zone" {
  type = string
  validation {
    condition     = can(regex("^[a-z]+(?:-[a-z]+)+[0-9]+-[a-z]$", var.zone)) && length(var.zone) <= 65
    error_message = "Supply a valid bounded zone value."
  }
  validation {
    condition     = startswith(var.zone, "${var.region}-") && length(var.zone) == length(var.region) + 2
    error_message = "The worker zone must belong to the selected region."

  }
}

variable "runner_zones" {
  type        = list(string)
  default     = []
  description = "Ordered list of zones in var.region for Spot stockout fallback. Defaults to [var.zone] when empty."
  validation {
    condition = length(var.runner_zones) <= 8 && length(distinct(var.runner_zones)) == length(var.runner_zones) && alltrue([
      for z in var.runner_zones : can(regex("^[a-z]+(?:-[a-z]+)+[0-9]+-[a-z]$", z)) && startswith(z, "${var.region}-") && length(z) == length(var.region) + 2
    ])
    error_message = "runner_zones must contain up to 8 unique valid zones belonging to var.region."
  }
}

variable "runner_labels" {
  type    = map(string)
  default = { purpose = "github-runner" }
  validation {
    condition = length(var.runner_labels) >= 1 && length(var.runner_labels) <= 16 && alltrue([
      for key, value in var.runner_labels : can(regex("^[a-z][a-z0-9_-]{0,62}$", key)) && can(regex("^[a-z0-9][a-z0-9_-]{0,62}$", value))
    ])
    error_message = "Supply one to sixteen safe metadata labels."

  }
}

# One canonical repository input set; legacy build webhook triggers are excluded.
variable "repository_owner" {
  type = string
  validation {
    condition     = can(regex("^[A-Za-z0-9-]{1,39}$", var.repository_owner))
    error_message = "Supply a valid bounded repository owner value."

  }
}

variable "repository_name" {
  type = string
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$", var.repository_name))
    error_message = "Supply a valid bounded repository name value."

  }
}

variable "repository_branch" {
  type = string
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$", var.repository_branch)) && length(regexall("\\.\\.", var.repository_branch)) == 0 && !can(regex("\\.lock$", var.repository_branch))
    error_message = "Supply a valid bounded repository branch value."

  }
}
