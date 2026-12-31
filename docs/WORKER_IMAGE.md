# Worker image preparation

The native image supports a trusted private one-job Linux x64 workload without Docker/container actions or sudo. The [image source guide](../docker/README.md) describes pinned runner provenance, archive safety and offline qualification limits.

Choose these approved build inputs; none is embedded in the repository:

| Input | Requirement |
|---|---|
| `PROJECT_ID`, `ZONE` | Authorized image-build project and zone |
| `BUILD_SUBNETWORK`, `PRIVATE_POOL` | Private Cloud Build connectivity and approved egress |
| `SOURCE_IMAGE` | Exact Debian 12 `projects/.../global/images/...` resource; no moving family |
| `IMAGE_NAME` | New immutable worker image name |
| `APT_SNAPSHOT` | Fixed authenticated Debian snapshot timestamp (`YYYYMMDDTHHMMSSZ`) |
| `PACKER_BUILDER_IMAGE` | Approved Packer/tooling image pinned to `@sha256` |
| `BUILD_SERVICE_ACCOUNT` | Separate authorized image-build identity with reviewed image/VM permissions |
| `_WORKER_TOOLCHAIN_PROFILE` | Optional: `minimal` (default, no Docker/compilers) or `ci-docker` (adds pinned Debian snapshot `docker.io`, `jq`, `build-essential`, `pkg-config`, `libssl-dev`, `clang`, `lld`, `llvm`, `unzip`, `zip`, `xz-utils`, `zstd`, `bzip2`, `gnupg`, `python3-yaml`, `python3-venv`, `python3-pip`, `python-is-python3`, `protobuf-compiler`, `libprotobuf-dev`, `libsodium-dev`, `libsecp256k1-dev`, `libusb-1.0-0-dev`, `librocksdb-dev`, `libclang-dev`, `libsqlite3-dev`, `sqlite3`, `libudev-dev`, `libcurl4-openssl-dev`, `zlib1g-dev`, `skopeo`, `gh`, `cmake`, `rsync`, `patch`, `file`, `lsb-release`, `openssh-client`, `procps`, `iproute2`, `dnsutils`, `netcat-openbsd`, `shellcheck`, `wget`, Docker socket systemd drop-in `ci-docker.conf`, SHA-256-verified Python `3.12.16` in `/var/lib/ephemeral-runner/toolcache/Python/3.12.16/x64`, pinned SHA-256-verified Docker CLI `28.5.2` at `/usr/local/bin/docker` with pinned SHA-256-verified `docker-compose` `v5.8.1` and `docker-buildx` `v0.39.1` under `/usr/local/lib/docker/cli-plugins/`, and SHA-256-verified `rustup-init` `1.29.4` + stable Rust toolchain with `rustfmt` and `clippy` in `/var/lib/ephemeral-runner/.cargo` and `/var/lib/ephemeral-runner/.rustup`) |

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

Alternatively, `(cd "$IMAGE_SOURCE" && packer build cloudbuild/worker.pkr.hcl)` performs an authorized direct build from the same verified inputs. Do not use both as competing deployment routes. The image contains a single unprivileged golden runner installation and the bootstrap/control code; no consumed startup marker, token, JIT material or management credential may be baked in. When `runners_per_vm = 1` (default, `trusted-private-one-job`), the runner executes directly inside `/var/lib/ephemeral-runner` for strict one-job-per-VM isolation. When `runners_per_vm = 2..16` (`trusted-private-multi-runner`), the bootstrap copies the golden runner into isolated per-slot directories under `/var/lib/ephemeral-runner/slots/slot-<i>/` and exchanges a distinct single-use ephemeral GitHub App JIT token per slot. In multi-repo deployments (`ALLOWED_REPOS_JSON`), secondary slots verify that `slot-readiness` returns the same `repositoryOwner`/`repositoryName` as the VM's GCE metadata before writing `consumed-startup.json` or calling `exchange`, matching coordinator, bootstrap-store, recovery, dispatch, and retirement affinity checks so distinct repositories or installations never share a VM, kernel, `/tmp`, or `docker` group (even under `ci-docker`). Multi-runner mode improves VM density and reduces cold-start frequency for trusted private jobs of the same repository at the cost of shared VM OS/memory/disk isolation and a larger Spot preemption blast radius; see [ARCHITECTURE.md](../ARCHITECTURE.md) for the full trade-off matrix.

After building, supply the exact resulting image resource to Terraform. The `ci-docker` toolchain profile adds the unprivileged `runner` user to the `docker` group (root-equivalent on the ephemeral Spot VM), installs a systemd drop-in (`/etc/systemd/system/one-job-worker.service.d/ci-docker.conf`) that enables `/run/docker.sock` and `/var/run/docker.sock` access without weakening the `minimal` profile's unit, stops/clears `/var/lib/docker/*` before snapshot, installs pinned SHA-256-verified Docker CLI `28.5.2` at `/usr/local/bin/docker` plus pinned SHA-256-verified `docker-compose` `v5.8.1` and `docker-buildx` `v0.39.1` under `/usr/local/lib/docker/cli-plugins/` (provenance in `/usr/share/one-job-worker/docker-cli.txt`, matching relative bind-mount support such as `-v .:/tmp` used by GitHub-hosted actions like TruffleHog as well as `docker compose` and `docker buildx`), pre-populates `/var/lib/ephemeral-runner/toolcache/Python/3.12.16/x64` from the SHA-256-verified `astral-sh/python-build-standalone` `20261215` release (with provenance recorded in `/usr/share/one-job-worker/python-toolcache.txt`), and pre-installs pinned SHA-256-verified `rustup-init` `1.29.4` plus the `stable` Rust toolchain (`rustfmt`, `clippy`) into `/var/lib/ephemeral-runner/.cargo` and `/var/lib/ephemeral-runner/.rustup` (with provenance recorded in `/usr/share/one-job-worker/rustup-toolchain.txt`). Staying inside `ReadWritePaths=/var/lib/ephemeral-runner`, `one-job-worker.py` sets `PATH=/usr/local/bin:/usr/bin:/bin`, exports `RUNNER_TOOL_CACHE=/var/lib/ephemeral-runner/toolcache` when safe, and prepends `/var/lib/ephemeral-runner/.cargo/bin` plus exports `CARGO_HOME`/`RUSTUP_HOME` only when `.cargo`, `.rustup`, and `.cargo/bin` exist, are not symlinks, are owned by `runner`, and are not group/world-writable. In multi-runner mode (`runners_per_vm > 1`), `one-job-worker.py` clones isolated per-slot `.cargo`, `.rustup`, and `toolcache` (`RUNNER_TOOL_CACHE`) directories plus a private mode-`0700` `tmp` (`TMPDIR`) inside `/var/lib/ephemeral-runner/slots/slot-<i>/` (hardlinking immutable `toolchains/` and pre-baked `toolcache` files and copying mutable metadata such as `settings.toml`) so concurrent Rust and `setup-node`/`setup-python` jobs on the same VM cannot race shared directories. Use `ci-docker` only for trusted private CI workloads, never untrusted fork pull requests. Qualify boot behavior, guest-agent metadata, private GitHub/broker reachability, checksum/provenance, no second boot/remint/listener, cgroup containment, and shutdown/retirement with a disposable trusted job. Worker-control polling is outbound and allocation/incarnation bound; a child exit or acknowledgement is not proof of signed completion or VM absence. No image build or publication is performed by CI.

Legacy privileged/shared-host/Docker image recipes are retained only as offline references. They are not safe substitutes for the supported one-job image or a boundary for hostile public jobs.
