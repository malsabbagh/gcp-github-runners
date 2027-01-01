# Customizing worker toolchains with a layered child image

Instead of adding repository-specific compilers, language runtimes, or C headers
to the upstream `gcp-github-runners` repository, consumers can keep the base
image generic (`worker_os = "ubuntu-24.04"`, `worker_toolchain_profile = "base-docker"`)
and customize toolchains in their own repository in either of two ways:

1. **Workflow `container:` jobs (recommended for portability):** run jobs inside
   your own container image on a `base-docker` runner.
2. **Layered child Packer image (this example):** bake a thin derived GCE image
   starting from an exact `gcp-github-runners` base worker image resource.

## Usage

Copy `child.pkr.hcl` into your own repository, set the required variables, and
run Packer from an authorized image-build environment:

```sh
export PKR_VAR_project_id="my-build-project"
export PKR_VAR_zone="us-central1-a"
export PKR_VAR_subnetwork="projects/my-build-project/regions/us-central1/subnetworks/build"
export PKR_VAR_base_worker_image="projects/my-build-project/global/images/runner-ubuntu2404-base-docker-20261215"
export PKR_VAR_image_name="my-repo-worker-20261215"
export PKR_VAR_apt_snapshot="20261215T000000Z"
export PKR_VAR_extra_apt_packages='["build-essential","pkg-config","libssl-dev","cmake"]'

packer init child.pkr.hcl
packer validate child.pkr.hcl
packer build child.pkr.hcl
```

Then point `worker_image` (or a profile's `worker_image` in `runner_profiles`)
in your Terraform configuration to the newly built child image.

## Invariants a child image must preserve

- Keep `one-job-worker.service` and `ephemeral-nvme-prep.service` **enabled**,
  and never start them during the bake.
- Never add the `runner` user to the host `docker` group; keep per-slot rootless
  Docker (`docker-slot@.service`) intact.
- Keep `/var/lib/ephemeral-runner/toolcache` (and any pre-installed language
  directories under `/var/lib/ephemeral-runner`) owned by `runner:runner` and
  not group/world-writable.
- Never bake secrets, PATs, GitHub App keys, JIT material, or
  `consumed-startup.json` into the image.
- Keep `dpkg-query` provenance current and run `apt-get clean` before snapshot.
