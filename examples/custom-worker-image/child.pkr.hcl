# Example layered child Packer template.
# Builds a consumer-specific worker image on top of a baked gcp-github-runners
# base image (for example, worker_os = "ubuntu-24.04", worker_toolchain_profile = "base-docker")
# without modifying the upstream gcp-github-runners repository.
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
variable "base_worker_image" {
  type = string
  validation {
    condition     = can(regex("^projects/[a-z0-9-]+/global/images/[a-z0-9-]+$", var.base_worker_image))
    error_message = "Pin an exact gcp-github-runners base worker image resource; image families are unsupported."
  }
}
variable "image_name" { type = string }
variable "apt_snapshot" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{8}T[0-9]{6}Z$", var.apt_snapshot))
    error_message = "Supply the same fixed authenticated APT snapshot timestamp used for the base image (or a newer reviewed snapshot)."
  }
}
variable "extra_apt_packages" {
  type        = list(string)
  default     = []
  description = "Repository-specific APT packages to install on top of the base image."
  validation {
    condition     = alltrue([for pkg in var.extra_apt_packages : can(regex("^[a-z0-9][a-z0-9+.:=-]*$", pkg))])
    error_message = "Package entries must be valid lowercase APT package names (optionally pinned with =version)."
  }
}

locals {
  base_image_parts   = split("/", var.base_worker_image)
  base_image_project = local.base_image_parts[1]
  base_image_name    = local.base_image_parts[4]
}

source "googlecompute" "child_worker" {
  project_id                      = var.project_id
  zone                            = var.zone
  source_image                    = local.base_image_name
  source_image_project_id         = [local.base_image_project]
  image_name                      = var.image_name
  subnetwork                      = var.subnetwork
  omit_external_ip                = true
  use_internal_ip                 = true
  disable_default_service_account = true
  ssh_username                    = "image-builder"
  disk_size                       = 30
  preemptible                     = false
  max_run_duration_in_seconds     = 3600
  instance_termination_action     = "DELETE"
  image_labels = {
    worker-profile = "trusted-private-one-job"
    worker-layer   = "consumer-child"
  }
}

build {
  sources = ["source.googlecompute.child_worker"]

  provisioner "shell" {
    env = {
      APT_SNAPSHOT       = var.apt_snapshot
      EXTRA_APT_PACKAGES = join(" ", var.extra_apt_packages)
    }
    inline = [
      <<-EOT
      set -euo pipefail
      umask 077
      sudo bash -euo pipefail -c '
        export DEBIAN_FRONTEND=noninteractive
        rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources
        cat > /etc/apt/sources.list <<EOF
deb [check-valid-until=no signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/${APT_SNAPSHOT}/ noble main universe
deb [check-valid-until=no signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/${APT_SNAPSHOT}/ noble-updates main universe
deb [check-valid-until=no signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/${APT_SNAPSHOT}/ noble-security main universe
EOF
        if [ -n "${EXTRA_APT_PACKAGES}" ]; then
          apt-get update
          # shellcheck disable=SC2086
          apt-get install -y --no-install-recommends ${EXTRA_APT_PACKAGES}
        fi

        # Verify base-image security and runtime invariants remain intact.
        if id -nG runner | tr " " "\n" | grep -qx docker; then
          echo "runner must not belong to host docker group" >&2
          exit 1
        fi
        systemctl is-enabled one-job-worker.service >/dev/null
        systemctl is-enabled ephemeral-nvme-prep.service >/dev/null
        test ! -e /var/lib/ephemeral-runner/consumed-startup.json
        test -z "$(find /var/lib/ephemeral-runner -maxdepth 1 -type f -print -quit)"
        if [ -d /var/lib/ephemeral-runner/toolcache ]; then
          chown -R runner:runner /var/lib/ephemeral-runner/toolcache
          chmod -R go-w /var/lib/ephemeral-runner/toolcache
        fi

        # Record installed package inventory for provenance.
        dpkg-query -W -f="${Package}\t${Version}\n" > /usr/share/one-job-worker/packages.tsv
        apt-get clean
      '
      EOT
    ]
  }

  post-processor "manifest" { output = "child-worker-image-manifest.json" }
}
