packer {
  required_plugins {
    googlecompute = {
      version = "= 1.2.7"
      source  = "github.com/hashicorp/googlecompute"
    }
  }
}

variable "project_id" { type = string }
variable "zone" { type = string }
variable "subnetwork" { type = string }
variable "source_image" {
  type = string
  validation {
    condition     = can(regex("^projects/[a-z0-9-]+/global/images/[a-z0-9-]+$", var.source_image))
    error_message = "Pin an exact Debian 12 or Ubuntu 24.04 GCE image resource; image families are unsupported."
  }
}
variable "image_name" { type = string }
variable "image_builder_profile" {
  type    = string
  default = "repository-default"
  validation {
    condition = contains([
      "repository-default",
      "bounded-on-demand-e2-1h",
      "bounded-on-demand-t2a-1h",
      "bounded-on-demand-c4a-1h",
    ], var.image_builder_profile)
    error_message = "Choose repository-default, bounded-on-demand-e2-1h, bounded-on-demand-t2a-1h, or bounded-on-demand-c4a-1h."
  }
}
variable "worker_arch" {
  type    = string
  default = "amd64"
  validation {
    condition     = contains(["amd64", "arm64"], var.worker_arch)
    error_message = "Choose amd64 or arm64."
  }
}
variable "worker_os" {
  type    = string
  default = "debian-12"
  validation {
    condition     = contains(["debian-12", "ubuntu-24.04"], var.worker_os)
    error_message = "Choose debian-12 or ubuntu-24.04."
  }
}
variable "worker_toolchain_profile" {
  type    = string
  default = "minimal"
  validation {
    condition     = contains(["minimal", "base-docker", "ci-docker"], var.worker_toolchain_profile)
    error_message = "Choose minimal, base-docker, or ci-docker."
  }
}
variable "apt_snapshot" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{8}T[0-9]{6}Z$", var.apt_snapshot))
    error_message = "Supply a fixed authenticated APT snapshot timestamp."
  }
}

locals {
  # Keyed by "worker_arch:image_builder_profile" so incompatible pairs
  # (including arm64:repository-default, which would fall back to x86_64)
  # fail closed during packer validate/build.
  builder_profile_key = "${var.worker_arch}:${var.image_builder_profile}"
  builder_machine_types = {
    "amd64:repository-default"       = null
    "amd64:bounded-on-demand-e2-1h"  = "e2-standard-2"
    "arm64:bounded-on-demand-t2a-1h" = "t2a-standard-2"
    "arm64:bounded-on-demand-c4a-1h" = "c4a-standard-2"
  }
  builder_disk_types = {
    "amd64:repository-default"       = null
    "amd64:bounded-on-demand-e2-1h"  = "pd-balanced"
    "arm64:bounded-on-demand-t2a-1h" = "pd-balanced"
    "arm64:bounded-on-demand-c4a-1h" = "hyperdisk-balanced"
  }
  is_bounded_builder = var.image_builder_profile != "repository-default"
}

source "googlecompute" "worker" {
  project_id                      = var.project_id
  zone                            = var.zone
  source_image                    = split("/", var.source_image)[4]
  source_image_project_id         = [split("/", var.source_image)[1]]
  image_name                      = var.image_name
  subnetwork                      = var.subnetwork
  omit_external_ip                = true
  use_internal_ip                 = true
  disable_default_service_account = true
  ssh_username                    = "image-builder"
  disk_size                       = 30
  # This optional image-build VM is separate from the Spot job runner.
  # Plugin v1.2.7 exposes legacy preemptible, not a selectable SPOT provisioning model.
  # C4A Arm64 instances require hyperdisk-balanced (Persistent Disk is unsupported on C4A).
  machine_type                = local.builder_machine_types[local.builder_profile_key]
  disk_type                   = local.builder_disk_types[local.builder_profile_key]
  preemptible                 = false
  max_run_duration_in_seconds = local.is_bounded_builder ? 3600 : null
  instance_termination_action = local.is_bounded_builder ? "DELETE" : null
  image_labels = {
    worker-profile   = "trusted-private-one-job"
    worker-os        = replace(var.worker_os, ".", "-")
    worker-toolchain = var.worker_toolchain_profile
    worker-arch      = var.worker_arch
  }
}

build {
  sources = ["source.googlecompute.worker"]
  provisioner "shell" { inline = ["mkdir -p /tmp/worker-build"] }
  provisioner "file" {
    sources     = ["startup", "docker", "cloudbuild"]
    destination = "/tmp/worker-build/"
  }
  provisioner "shell" {
    inline = ["sudo env APT_SNAPSHOT='${var.apt_snapshot}' WORKER_OS='${var.worker_os}' WORKER_TOOLCHAIN_PROFILE='${var.worker_toolchain_profile}' WORKER_ARCH='${var.worker_arch}' bash /tmp/worker-build/cloudbuild/bake-worker.sh"]
  }
  post-processor "manifest" { output = "worker-image-manifest.json" }
}
