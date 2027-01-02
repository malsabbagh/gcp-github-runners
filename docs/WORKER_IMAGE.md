# Worker image preparation

The native image supports trusted private one-job Linux `x64` (`amd64`) and `arm64` workloads without Docker/container actions or sudo in the default `minimal` profile. The [image source guide](../docker/README.md) describes pinned runner provenance, archive safety and offline qualification limits.

Choose these approved build inputs; none is embedded in the repository:

| Input | Requirement |
|---|---|
| `PROJECT_ID`, `ZONE` | Authorized image-build project and zone |
| `BUILD_SUBNETWORK`, `PRIVATE_POOL` | Private Cloud Build connectivity and approved egress |
| `SOURCE_IMAGE` | Exact Debian 12 or Ubuntu 24.04 `projects/.../global/images/...` resource; no moving family |
| `IMAGE_NAME` | New immutable worker image name |
| `APT_SNAPSHOT` | Fixed authenticated APT snapshot timestamp (`YYYYMMDDTHHMMSSZ`) |
| `PACKER_BUILDER_IMAGE` | Approved Packer/tooling image pinned to `@sha256` |
| `BUILD_SERVICE_ACCOUNT` | Separate authorized image-build identity with reviewed image/VM permissions |
| `_WORKER_ARCH` | Optional: `amd64` (default, `linux-x64` via `docker/runner-release.json`) or `arm64` (`linux-arm64` via `docker/runner-release-arm64.json`) |
| `_WORKER_OS` | Optional: `debian-12` (default, `snapshot.debian.org` `bookworm`) or `ubuntu-24.04` (`snapshot.ubuntu.com` `noble`, `noble-updates`, `noble-security` for both `amd64` and `arm64`; enables native dynamic `actions/setup-python` / `setup-node` / `setup-go` downloads into `RUNNER_TOOL_CACHE` without rebaking and installs `/etc/apparmor.d/usr.local.bin.rootlesskit` for rootless Docker user namespaces) |
| `_IMAGE_BUILDER_PROFILE` | Optional: `repository-default` (`amd64`), `bounded-on-demand-e2-1h` (`amd64`, `e2-standard-2`, `pd-balanced`), `bounded-on-demand-t2a-1h` (`arm64`, `t2a-standard-2`, `pd-balanced`), or `bounded-on-demand-c4a-1h` (`arm64`, `c4a-standard-2`, `hyperdisk-balanced`) |
| `_WORKER_TOOLCHAIN_PROFILE` | Optional: `minimal` (default, no Docker/compilers), `base-docker` (generic rootless Docker + CLI utilities: `docker.io`, `uidmap`, `slirp4netns`, `dbus-user-session`, `jq`, `unzip`, `zip`, `xz-utils`, `zstd`, `bzip2`, `gnupg`, `python3-venv`, `python3-pip`, `python-is-python3`, `gh`, `rsync`, `patch`, `file`, `lsb-release`, `openssh-client`, `procps`, `iproute2`, `dnsutils`, `netcat-openbsd`, `wget`, per-slot rootless Docker systemd template `docker-slot@.service` with 16 isolated `runner-docker-0`..`runner-docker-15` accounts and disjoint subuid/subgid ranges, hardened drop-in `ci-docker.conf`, pinned SHA-256-verified Docker CLI `28.5.2`, `docker-rootless-extras` `28.5.2`, `docker-compose` `v5.8.1`, and `docker-buildx` `v0.39.1`, plus Ubuntu 24.04 AppArmor profile when `_WORKER_OS=ubuntu-24.04`), or `ci-docker` (everything in `base-docker` plus native compilers/C headers/Rust and, on `debian-12` only, pre-populated SHA-256-verified Python `3.12.16` in `/var/lib/ephemeral-runner/toolcache/Python/3.12.16/{x64,arm64}`) |

From the repository root, first create and verify a local source stage. These commands do not access GCP or download dependencies:

```sh
python3 packaging/worker-image-source.py stage --output dist/worker-image-source
python3 packaging/worker-image-source.py verify --output dist/worker-image-source
IMAGE_SOURCE="$(pwd -P)/dist/worker-image-source"
```

The [source contract](../packaging/worker-image-source.json) includes the Packer definition, Cloud Build configuration, bake script, pinned runner manifest/installer, worker supervisor/control/service and license notices. The stage preserves their paths, bytes and modes and adds `worker-image-source-manifest.json` with SHA-256 hashes plus an image-specific `.gcloudignore`. It excludes ambient configuration, credentials, state, tests, coverage and unrelated files. Missing inputs, symlinks, unsafe paths/modes and an existing destination fail closed. Choose a new destination when restaging; do not mix files into an old stage.

Retain the stage manifest with the reviewed revision and build inputs. Verification compares the exact stage inventory and contents to the current checkout, including the generated manifest and ignore rules; it is not a signed provenance claim or live qualification. Reverify immediately before an authorized build and do not modify the stage afterward. The root `.gcloudignore` intentionally excludes image inputs and is unsuitable for this upload; do not submit the repository root or disable ignore handling globally. The staged allowlist also excludes unexpected files if added later. The [gcloud ignore reference](https://docs.cloud.google.com/sdk/gcloud/reference/topic/gcloudignore) explains the upload selection rules.

An operator can export the corresponding `PKR_VAR_project_id`, `PKR_VAR_zone`, `PKR_VAR_subnetwork`, `PKR_VAR_source_image`, `PKR_VAR_image_name` and `PKR_VAR_apt_snapshot` values, then validate from the stage:

```sh
(
  cd "$IMAGE_SOURCE"
  packer init cloudbuild/worker.pkr.hcl
  packer validate cloudbuild/worker.pkr.hcl
)
```

`init` fetches the fixed Packer plugin; `validate` checks the build definition and inputs. Neither demonstrates a successful image boot. Preserve plugin/tool versions and the exact source/runner/package input inventory.

The following command creates cloud build resources and an image and must be used only for an independently authorized build:

```sh
gcloud builds submit \
  --config="$IMAGE_SOURCE/cloudbuild/cloudbuild-worker-image.yaml" \
  --ignore-file="$IMAGE_SOURCE/.gcloudignore" \
  --project="$PROJECT_ID" \
  --substitutions=_PACKER_BUILDER_IMAGE="$PACKER_BUILDER_IMAGE",_ZONE="$ZONE",_BUILD_SUBNETWORK="$BUILD_SUBNETWORK",_SOURCE_IMAGE="$SOURCE_IMAGE",_IMAGE_NAME="$IMAGE_NAME",_APT_SNAPSHOT="$APT_SNAPSHOT",_BUILD_SERVICE_ACCOUNT="$BUILD_SERVICE_ACCOUNT",_PRIVATE_POOL="$PRIVATE_POOL" \
  "$IMAGE_SOURCE"
```

Alternatively, `(cd "$IMAGE_SOURCE" && packer build cloudbuild/worker.pkr.hcl)` performs an authorized direct build from the same verified inputs. Do not use both as competing deployment routes.

### Customizing toolchains without modifying this repository

For external adopters and multi-repo deployments, keep the upstream worker image generic (`_WORKER_OS=ubuntu-24.04`, `_WORKER_TOOLCHAIN_PROFILE=base-docker`). On Ubuntu 24.04, `actions/setup-python`, `actions/setup-node`, and `actions/setup-go` download arbitrary tool versions dynamically into `/var/lib/ephemeral-runner/toolcache` (`RUNNER_TOOL_CACHE`), avoiding base-image rebuilds for runtime version bumps.

To add project-specific compilers, headers, or SDKs without modifying `gcp-github-runners`, choose either:

1. **Workflow `container:` jobs:** run your CI job inside your own container image on a `base-docker` worker.
2. **Layered child Packer image:** derive an image in your own repository from an exact `gcp-github-runners` base worker image resource — see [`examples/custom-worker-image/`](../examples/custom-worker-image/README.md).

### Arm64 image baking (`linux-arm64`)

Arm64 images use the same Debian 12 (bookworm) `snapshot.debian.org` pinning, verified source staging, and `install-runner.py` archive safety checks, paired with `docker/runner-release-arm64.json` and an exact Arm64 Debian 12 `SOURCE_IMAGE`:

- Pass `--worker-arch arm64` (or set `_WORKER_ARCH=arm64`) to `packaging/worker-image-source.py stage` and `verify` so `worker-image-source-manifest.json` records `"workerArch": "arm64"` and validates `docker/runner-release-arm64.json`.
- Supply `_WORKER_ARCH=arm64` in Cloud Build substitutions (or `PKR_VAR_worker_arch=arm64` for direct Packer runs) alongside an Arm64 builder profile:
  - `bounded-on-demand-t2a-1h` (`t2a-standard-2`, `pd-balanced`, 1-hour max run duration, `DELETE` on termination).
  - `bounded-on-demand-c4a-1h` (`c4a-standard-2`, **`hyperdisk-balanced`**, 1-hour max run duration, `DELETE` on termination). **Note:** Google Cloud `c4a` (Axion Arm64) machine types do not support Persistent Disk (`pd-balanced`); `cloudbuild/worker.pkr.hcl` selects `hyperdisk-balanced` automatically for `bounded-on-demand-c4a-1h`.
- `cloudbuild/cloudbuild-worker-image.yaml` and `cloudbuild/worker.pkr.hcl` fail closed if `_WORKER_ARCH` / `worker_arch` does not match `_IMAGE_BUILDER_PROFILE` / `image_builder_profile` (for example, `amd64` with `bounded-on-demand-t2a-1h` or `bounded-on-demand-c4a-1h`, or `arm64` with `repository-default` or `bounded-on-demand-e2-1h`).
- `cloudbuild/bake-worker.sh` verifies `uname -m` matches `aarch64` (or `x86_64` for `amd64`), writes `/usr/share/one-job-worker/worker-arch.txt`, installs `runner-release-arm64.json` provenance to `/usr/share/one-job-worker/runner-release.json`, and in `ci-docker` mode uses pinned SHA-256-verified Arm64 builds of Docker CLI `28.5.2`, `docker-rootless-extras` `28.5.2`, `docker-compose` `v5.8.1`, `docker-buildx` `v0.39.1`, Python `3.12.16` (`/var/lib/ephemeral-runner/toolcache/Python/3.12.16/arm64`), and `rustup-init` `1.29.4`.

The image contains a single unprivileged golden runner installation and the bootstrap/control code; no consumed startup marker, token, JIT material or management credential may be baked in. When `runners_per_vm = 1` (default, `trusted-private-one-job`), the runner executes directly inside `/var/lib/ephemeral-runner` for strict one-job-per-VM isolation. When `runners_per_vm = 2..16` (`trusted-private-multi-runner`), the bootstrap copies the golden runner into isolated per-slot directories under `/var/lib/ephemeral-runner/slots/slot-<i>/` and exchanges a distinct single-use ephemeral GitHub App JIT token per slot. In multi-repo deployments (`ALLOWED_REPOS_JSON`), secondary slots verify that `slot-readiness` returns the same `repositoryOwner`/`repositoryName` as the VM's GCE metadata before writing `consumed-startup.json` or calling `exchange`, matching coordinator, bootstrap-store, recovery, dispatch, and retirement affinity checks so distinct repositories or installations never share a VM, kernel, `/tmp`, or `docker` group (even under `ci-docker`). Multi-runner mode improves VM density and reduces cold-start frequency for trusted private jobs of the same repository at the cost of shared VM OS/memory/disk isolation and a larger Spot preemption blast radius; see [ARCHITECTURE.md](../ARCHITECTURE.md) for the full trade-off matrix.

After building, supply the exact resulting image resource to Terraform. The `ci-docker` toolchain profile isolates Docker per runner slot using rootless Docker rather than adding `runner` to the root-equivalent host `docker` group:

- Host `docker.socket`/`docker.service` remain disabled and `/var/lib/docker/*` is cleared before snapshot. `runner` is never added to the host `docker` group.
- The systemd drop-in `/etc/systemd/system/one-job-worker.service.d/ci-docker.conf` keeps `/run/docker.sock` and `/var/run/docker.sock` in `InaccessiblePaths` while permitting `/run/ephemeral-docker` in `ReadWritePaths` (created at boot via `/etc/tmpfiles.d/ephemeral-docker.conf`), without weakening the `minimal` profile's unit.
- `uidmap`, `slirp4netns`, and `dbus-user-session` are installed from the pinned Debian 12 `bookworm` snapshot alongside pinned SHA-256-verified `docker-rootless-extras-28.5.2.tgz` (`x86_64` SHA-256 `0db2681d8825cfc0295033f282849b9aa4cfcc9178293061447ab5d1d8956fab`, `aarch64` SHA-256 `9cd2f32f303fc8b1de8efe5956bff3f649a66c79068a19e0b4cc4978373e1104`), installing `rootlesskit`, `dockerd-rootless.sh`, `dockerd-rootless-setuptool.sh`, and `vpnkit` to `/usr/local/bin/`.
- Sixteen unprivileged system accounts (`runner-docker-0`..`runner-docker-15`) are pre-created with disjoint `/etc/subuid` and `/etc/subgid` ranges (`100000 + i * 65536 : 65536`). `runner` is added to each per-slot group `runner-docker-<i>` only (never the host `docker` group). This removes root-equivalent host Docker access, prevents `runner-docker-i` daemon accounts from accessing other daemons' `0750` runtime or `0700` state directories, and blocks non-`runner` unprivileged host users from connecting to slot sockets. Because all multi-runner slots execute under the shared Unix UID `runner`, `RuntimeDirectoryMode=0750` does **not** prevent a job in slot `i` from connecting to `/run/ephemeral-docker/slot-j/docker.sock`; distinct per-slot runner UIDs are required if hostile cross-slot Unix DAC isolation is needed.
- `startup/docker-slot@.service` is installed to `/etc/systemd/system/docker-slot@.service` (no instances enabled at bake time). Each instance runs as `User=runner-docker-%i` and `Group=runner-docker-%i` inside `Slice=system-docker\x2dslot.slice` (outside `one-job-worker.service`'s cgroup), with `DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK=true`, bounded restart (`StartLimitIntervalSec=60`, `StartLimitBurst=3`, `Restart=on-failure`, `RestartSec=5`), resource limits (`TasksMax=512`, `MemoryMax=4G`, `KillMode=control-group`, `TimeoutStopSec=60`), private `StateDirectory=ephemeral-docker/slot-%i` (`0700`), `ReadWritePaths=-/var/lib/ephemeral-runner` so per-slot bind-mounted workspaces stay writable under `ProtectSystem=strict`, and `RuntimeDirectory=ephemeral-docker/slot-%i` (`0750`, `RuntimeDirectoryPreserve=no`) exposing `/run/ephemeral-docker/slot-%i/docker.sock`.
- `startup/docker-slots-prep.service` is enabled in `base-docker` and `ci-docker` profiles and runs `startup/start-docker-slots.py` as root `Before=one-job-worker.service` (`After=network-online.target ephemeral-nvme-prep.service apparmor.service`). It reads `runner-count` from GCE metadata (default `1`), grants traverse-only (`0710`) access on `/var/lib/ephemeral-runner` (and `slots/`) to the `runner-docker` group, starts `docker-slot@0`..`docker-slot@(runner-count - 1)` in parallel, and waits up to 60 seconds for every `/run/ephemeral-docker/slot-<i>/docker.sock` AF_UNIX socket. `bake-worker.sh` runs a bake-time smoke test starting `docker-slot@0.service`, verifying `docker info` as `runner`, and wiping the temporary daemon state before snapshotting. When a valid slot socket is present, `one-job-worker.py` sets `slot_state`/`runner` to traverse-only `0710 runner:runner-docker-<i>` and pre-creates `_work` as `2775` with default ACLs (`u::rwx,g::rwx,o::r-x`) so container bind mounts (`-v .:/tmp`) work while keeping private runner credentials and bootstrap markers outside `_work` strictly `0600 runner:runner`.
- When a multi-runner slot exits (`runners_per_vm > 1`), `cleanup_slot_mutable_dirs` purges `_work`, `runner/_work`, `tmp`, and `.gcs-cache-token`, and—when `/run/ephemeral-docker/slot-<i>/docker.sock` is present—runs a best-effort `docker --host unix:///run/ephemeral-docker/slot-<i>/docker.sock system prune -af --volumes` (15-second timeout) so retired slots release built/pulled container layers before full VM teardown.
- `ci-docker` also installs pinned SHA-256-verified Docker CLI `28.5.2` at `/usr/local/bin/docker` plus pinned SHA-256-verified `docker-compose` `v5.8.1` and `docker-buildx` `v0.39.1` under `/usr/local/lib/docker/cli-plugins/` (provenance in `/usr/share/one-job-worker/docker-cli.txt`, matching relative bind-mount support such as `-v .:/tmp` used by GitHub-hosted actions like TruffleHog as well as `docker compose` and `docker buildx`), pre-populates `/var/lib/ephemeral-runner/toolcache/Python/3.12.16/{x64,arm64}` from the SHA-256-verified `astral-sh/python-build-standalone` `20261215` release (with provenance recorded in `/usr/share/one-job-worker/python-toolcache.txt`), and pre-installs pinned SHA-256-verified `rustup-init` `1.29.4` plus the `stable` Rust toolchain (`rustfmt`, `clippy`) into `/var/lib/ephemeral-runner/.cargo` and `/var/lib/ephemeral-runner/.rustup` (with provenance recorded in `/usr/share/one-job-worker/rustup-toolchain.txt`).

Staying inside `ReadWritePaths=/var/lib/ephemeral-runner`, `one-job-worker.py` sets `PATH=/usr/local/bin:/usr/bin:/bin`, injects `DOCKER_HOST=unix:///run/ephemeral-docker/slot-<i>/docker.sock` (`i = 0` in single-runner mode, `slot_index` in multi-runner mode) only when `/run/ephemeral-docker`, `slot-<i>`, and `docker.sock` are non-symlinks and `docker.sock` is a Unix domain socket, exports `RUNNER_TOOL_CACHE=/var/lib/ephemeral-runner/toolcache` when safe, and prepends `/var/lib/ephemeral-runner/.cargo/bin` plus exports `CARGO_HOME`/`RUSTUP_HOME` only when `.cargo`, `.rustup`, and `.cargo/bin` exist, are not symlinks, are owned by `runner`, and are not group/world-writable. In multi-runner mode (`runners_per_vm > 1`), `one-job-worker.py` clones isolated per-slot `.cargo`, `.rustup`, and `toolcache` (`RUNNER_TOOL_CACHE`) directories plus a private mode-`0700` `tmp` (`TMPDIR`) inside `/var/lib/ephemeral-runner/slots/slot-<i>/` (hardlinking immutable `toolchains/` and pre-baked `toolcache` files and copying mutable metadata such as `settings.toml`) so concurrent Rust and `setup-node`/`setup-python` jobs on the same VM cannot race shared directories. Use `ci-docker` only for trusted private CI workloads, never untrusted fork pull requests. Qualify boot behavior, guest-agent metadata, private GitHub/broker reachability, checksum/provenance, no second boot/remint/listener, cgroup containment, and shutdown/retirement with a disposable trusted job. Worker-control polling is outbound and allocation/incarnation bound; a child exit or acknowledgement is not proof of signed completion or VM absence. No image build or publication is performed by CI.

Legacy privileged/shared-host/Docker image recipes are retained only as offline references. They are not safe substitutes for the supported one-job image or a boundary for hostile public jobs.

## Ephemeral LUKS2 local NVMe scratch

For runner profiles that attach NVMe Local SSDs (`local_ssd_count > 0` on supported machine families `c2d-*`, `n2-*`, `n2d-*`, `c3-*`, `c3d-*`, `c4-*`, `c4a-*`), `google_compute_instance_template.worker_profile` adds `disk` blocks with `type = "SCRATCH"`, `disk_type = "local-ssd"`, `disk_size_gb = 375`, `interface = "NVME"`, and `auto_delete = true`.

`cloudbuild/bake-worker.sh` installs `cryptsetup` and `mdadm` and enables `startup/ephemeral-nvme-prep.service`, which executes `startup/prepare-ephemeral-nvme.py` as root `Before=docker-slots-prep.service docker-slot@.service one-job-worker.service docker.service` (`Type=oneshot`, `RemainAfterExit=yes`):

- When no `/dev/disk/by-id/google-local-nvme-ssd-*` whole-disk block devices are present, the unit exits `0` immediately (`<50ms`, zero subprocess calls).
- When multiple NVMe devices are present, they are striped into RAID0 via `mdadm --create /dev/md/ephemeral-nvme --level=0`.
- Thirty-two random bytes from `os.urandom(32)` are piped exclusively over stdin to `cryptsetup luksFormat --type luks2 --cipher aes-xts-plain64 --key-size 512 --batch-mode --key-file=-` and `cryptsetup open --key-file=-`. The key never touches disk, CLI arguments, environment variables, or logs.
- The mapped device is formatted with `mkfs.ext4 -m 0 -O ^has_journal -E lazy_itable_init=0`, mounted at `/var/lib/ephemeral-runner-nvme` with `noatime,nosuid,nodev`, and bind-mounted onto `/var/lib/ephemeral-runner/slots` (`0o700`, `runner:runner`), `/var/lib/ephemeral-runner/runner/_work` (`0o700`, `runner:runner`), `/var/lib/ephemeral-runner/tmp` (`0o700`, `runner:runner`, exported as `TMPDIR` in single-runner mode when present), and—when `/var/lib/ephemeral-docker` exists (`base-docker`/`ci-docker` images)—`/var/lib/ephemeral-docker` (`0o755`, `root:root`, pre-creating `0o700` `runner-docker-0..15` slot directories), preserving boot-disk `runner/` and `toolcache/`.
- The unit applies systemd hardening (`NoNewPrivileges=yes`, `PrivateTmp=yes`, `PrivateNetwork=yes`, `ProtectHome=yes`, `LockPersonality=yes`, `MemoryDenyWriteExecute=yes`, `RestrictRealtime=yes`, `RestrictSUIDSGID=yes`, and a minimal `CapabilityBoundingSet`), sets `RequiredBy=docker-slots-prep.service one-job-worker.service` under `[Install]` so `systemctl enable ephemeral-nvme-prep.service` enforces fail-closed boot dependency, and enforces per-step idempotency (closing stale unmounted dm-crypt/md state on re-invocation and skipping re-format if `/var/lib/ephemeral-runner-nvme` is already mounted). When NVMe devices are attached, preparation fails closed before `docker-slots-prep.service`, `docker-slot@.service`, `one-job-worker.service`, and `docker.service` rather than silently falling back to unencrypted persistent boot-disk storage.

## Opt-in regional GCS build cache (CAB-downscoped)

Setting `enable_gcs_build_cache = true` in Terraform (default `false`) provisions a private regional `google_storage_bucket` in `var.region` (`uniform_bucket_level_access = true`, `public_access_prevention = "enforced"`, 7-day `Delete` and 1-day `AbortIncompleteMultipartUpload` lifecycle rules). Only `controller_sa` receives bucket-scoped `roles/storage.objectUser` (`worker_sa`, `provisioner_sa`, and `cleanup_sa` hold zero bucket IAM).

When `GCS_BUILD_CACHE_BUCKET` is configured and a profile sets `enable_gcs_cache = true`, the controller's `/bootstrap` `exchange` path starts minting a short-lived token (`expiresAtMs <= releaseBeforeMs`) in parallel with `github.mintJit` under a bounded timeout (`3000ms` default) using `DownscopedClient` from `google-auth-library` so slow STS responses never block or strand committed JIT delivery inside the worker's 15-second HTTP deadline. Tokens are restricted by a Credential Access Boundary (CAB) condition to `resource.name.startsWith("projects/_/buckets/<bucket>/objects/repos/<repositoryId>/")`. On the worker, an absent `gcsCache` payload degrades gracefully without cache, while a present-but-malformed payload fails closed as defense-in-depth. Valid tokens are written to mode-`0600` `<slot_state>/.gcs-cache-token` (purged on slot exit, never passed on CLI arguments) and exported via `GCS_CACHE_BUCKET`, `GCS_CACHE_OBJECT_PREFIX`, and `GCS_CACHE_TOKEN_FILE` to the runner child environment.
