#!/bin/bash
# Invoked inside an explicitly authorized disposable Debian 12 or Ubuntu 24.04 image-build VM.
set -euo pipefail
umask 077
test "$(id -u)" = 0
WORKER_ARCH="${WORKER_ARCH:-amd64}"
case "$WORKER_ARCH" in
  amd64)
    EXPECTED_UNAME_M="x86_64"
    RUNNER_LOCKFILE="/tmp/worker-build/docker/runner-release.json"
    ;;
  arm64)
    EXPECTED_UNAME_M="aarch64"
    RUNNER_LOCKFILE="/tmp/worker-build/docker/runner-release-arm64.json"
    ;;
  *) echo "Invalid WORKER_ARCH: $WORKER_ARCH" >&2; exit 1 ;;
esac
test "$(uname -m)" = "$EXPECTED_UNAME_M"
test -f "$RUNNER_LOCKFILE"
test ! -e /var/lib/ephemeral-runner
WORKER_OS="${WORKER_OS:-debian-12}"
case "$WORKER_OS" in
  debian-12|ubuntu-24.04) ;;
  *) echo "Invalid WORKER_OS: $WORKER_OS" >&2; exit 1 ;;
esac
test -r /etc/os-release
# shellcheck disable=SC1091
. /etc/os-release
case "$WORKER_OS" in
  debian-12)
    test "${ID:-}" = "debian" && test "${VERSION_ID:-}" = "12"
    ;;
  ubuntu-24.04)
    test "${ID:-}" = "ubuntu" && test "${VERSION_ID:-}" = "24.04"
    ;;
esac
case "${APT_SNAPSHOT:?fixed APT snapshot timestamp required}" in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z) ;;
  *) exit 1 ;;
esac
WORKER_TOOLCHAIN_PROFILE="${WORKER_TOOLCHAIN_PROFILE:-minimal}"
case "$WORKER_TOOLCHAIN_PROFILE" in
  minimal|base-docker|ci-docker) ;;
  *) echo "Invalid WORKER_TOOLCHAIN_PROFILE: $WORKER_TOOLCHAIN_PROFILE" >&2; exit 1 ;;
esac
# No floating apt repository inputs. Authenticate Release metadata with the
# distribution archive keyring supplied by the explicitly pinned GCE base image.
rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources
if [ "$WORKER_OS" = "debian-12" ]; then
  cat > /etc/apt/sources.list <<EOF
deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://snapshot.debian.org/archive/debian/${APT_SNAPSHOT}/ bookworm main
deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://snapshot.debian.org/archive/debian-security/${APT_SNAPSHOT}/ bookworm-security main
EOF
  BASE_PACKAGES=(ca-certificates curl python3 git libicu72 libssl3 zlib1g libkrb5-3 liblttng-ust1 cryptsetup mdadm)
else
  cat > /etc/apt/sources.list <<EOF
deb [check-valid-until=no signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/${APT_SNAPSHOT}/ noble main universe
deb [check-valid-until=no signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/${APT_SNAPSHOT}/ noble-updates main universe
deb [check-valid-until=no signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/${APT_SNAPSHOT}/ noble-security main universe
EOF
  BASE_PACKAGES=(ca-certificates curl python3 git libicu74 libssl3t64 zlib1g libkrb5-3 liblttng-ust1t64 cryptsetup mdadm)
fi
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends "${BASE_PACKAGES[@]}"
getent passwd runner >/dev/null && exit 1
useradd --system --user-group --home-dir /var/lib/ephemeral-runner --shell /usr/sbin/nologin runner
install -d -m 0700 -o runner -g runner /var/lib/ephemeral-runner
if [ "$WORKER_OS" = "ubuntu-24.04" ]; then
  # Pre-create RUNNER_TOOL_CACHE inside ReadWritePaths=/var/lib/ephemeral-runner so
  # actions/setup-python, setup-node, and setup-go download Ubuntu tool tarballs natively.
  install -d -m 0700 -o runner -g runner /var/lib/ephemeral-runner/toolcache
fi
if [ "$WORKER_TOOLCHAIN_PROFILE" = "base-docker" ] || [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ]; then
  # Generic rootless Docker and everyday CI CLI utilities using only the pinned snapshot.
  apt-get install -y --no-install-recommends \
    docker.io uidmap slirp4netns dbus-user-session acl jq \
    unzip zip xz-utils zstd bzip2 gnupg \
    python3-venv python3-pip python-is-python3 \
    gh rsync patch file lsb-release openssh-client procps iproute2 dnsutils netcat-openbsd wget
  # Keep host rootful docker.service/docker.socket disabled and runner out of the
  # host docker group; per-slot rootless docker-slot@.service provides isolation.
  if id -nG runner | tr ' ' '\n' | grep -qx docker; then
    echo "runner must not belong to host docker group" >&2
    exit 1
  fi
  systemctl disable docker.socket docker.service 2>/dev/null || true
  systemctl stop docker.service docker.socket 2>/dev/null || true
  rm -rf /var/lib/docker/*
  case "$WORKER_ARCH" in
    amd64)
      DOCKER_CLI_ARCH="x86_64"
      DOCKER_CLI_SHA256="ea90cfd12e1eeb12aa1c971741adb8bd4ed88e2a574eaac13f5029a1dbc6300d"
      DOCKER_ROOTLESS_EXTRAS_SHA256="0db2681d8825cfc0295033f282849b9aa4cfcc9178293061447ab5d1d8956fab"
      DOCKER_COMPOSE_ARCH="x86_64"
      DOCKER_COMPOSE_SHA256="cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359"
      DOCKER_BUILDX_ARCH="amd64"
      DOCKER_BUILDX_SHA256="903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4"
      PYTHON_TOOLCACHE_ARCH="x64"
      PYTHON_TRIPLE="x86_64-unknown-linux-gnu"
      PYTHON_TOOLCACHE_SHA256="482ab7e324d42b0701f9ae88a8a86e9591b84a9a89d69e91d760796474609aad"
      RUST_TRIPLE="x86_64-unknown-linux-gnu"
      RUSTUP_INIT_SHA256="dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13"
      ;;
    arm64)
      DOCKER_CLI_ARCH="aarch64"
      DOCKER_CLI_SHA256="9e4f82996ab790724094475ebed33a736434bfe5d45231b676fef22ffb80044d"
      DOCKER_ROOTLESS_EXTRAS_SHA256="9cd2f32f303fc8b1de8efe5956bff3f649a66c79068a19e0b4cc4978373e1104"
      DOCKER_COMPOSE_ARCH="aarch64"
      DOCKER_COMPOSE_SHA256="e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce"
      DOCKER_BUILDX_ARCH="arm64"
      DOCKER_BUILDX_SHA256="05c88e0f9152825e609a1cdb391faf14d5f94d23d071eaecb87bae69d98da8b8"
      PYTHON_TOOLCACHE_ARCH="arm64"
      PYTHON_TRIPLE="aarch64-unknown-linux-gnu"
      PYTHON_TOOLCACHE_SHA256="377068f63325422b75679c9c1b3f9a73d5630ea545b289cfe4bc6b969dfd1c20"
      RUST_TRIPLE="aarch64-unknown-linux-gnu"
      RUSTUP_INIT_SHA256="62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125"
      ;;
  esac
  # Install pinned SHA-256-verified Docker CLI 28.5.2 (supports relative bind mounts
  # such as `docker run -v .:/tmp` consistently across distributions).
  DOCKER_CLI_VERSION="28.5.2"
  DOCKER_CLI_URL="https://download.docker.com/linux/static/stable/${DOCKER_CLI_ARCH}/docker-${DOCKER_CLI_VERSION}.tgz"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/docker-cli.tgz "$DOCKER_CLI_URL"
  printf '%s  %s\n' "$DOCKER_CLI_SHA256" /tmp/docker-cli.tgz | sha256sum -c -
  tar --no-same-owner --no-same-permissions -xzf /tmp/docker-cli.tgz -C /tmp docker/docker
  install -m 0755 -o root -g root /tmp/docker/docker /usr/local/bin/docker
  /usr/local/bin/docker --version
  rm -rf /tmp/docker-cli.tgz /tmp/docker
  # Install pinned SHA-256-verified docker-rootless-extras 28.5.2 for per-slot rootless daemons.
  DOCKER_ROOTLESS_EXTRAS_URL="https://download.docker.com/linux/static/stable/${DOCKER_CLI_ARCH}/docker-rootless-extras-${DOCKER_CLI_VERSION}.tgz"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/docker-rootless-extras.tgz "$DOCKER_ROOTLESS_EXTRAS_URL"
  printf '%s  %s\n' "$DOCKER_ROOTLESS_EXTRAS_SHA256" /tmp/docker-rootless-extras.tgz | sha256sum -c -
  tar --no-same-owner --no-same-permissions -xzf /tmp/docker-rootless-extras.tgz -C /tmp
  for bin in rootlesskit dockerd-rootless.sh dockerd-rootless-setuptool.sh vpnkit; do
    install -m 0755 -o root -g root "/tmp/docker-rootless-extras/${bin}" "/usr/local/bin/${bin}"
  done
  rm -rf /tmp/docker-rootless-extras.tgz /tmp/docker-rootless-extras
  if [ "$WORKER_OS" = "ubuntu-24.04" ]; then
    # Ubuntu 24.04 restricts unprivileged user namespaces via AppArmor unless allowed.
    install -d -m 0755 /etc/apparmor.d
    cat > /etc/apparmor.d/usr.local.bin.rootlesskit <<'APPARMOR'
abi <abi/4.0>,
include <tunables/global>

/usr/local/bin/rootlesskit flags=(unconfined) {
  userns,
}
APPARMOR
    chmod 0644 /etc/apparmor.d/usr.local.bin.rootlesskit
  fi
  # Pre-create 16 isolated unprivileged system accounts (runner-docker-0..15) with
  # disjoint /etc/subuid and /etc/subgid ranges (100000 + i * 65536 : 65536).
  install -d -m 0755 /var/lib/ephemeral-docker
  getent group runner-docker >/dev/null || groupadd --system runner-docker
  touch /etc/subuid /etc/subgid
  chmod 0644 /etc/subuid /etc/subgid
  for i in $(seq 0 15); do
    slot_user="runner-docker-${i}"
    sub_start=$((100000 + i * 65536))
    getent passwd "$slot_user" >/dev/null && exit 1
    useradd --system --user-group --home-dir "/var/lib/ephemeral-docker/slot-${i}" --shell /usr/sbin/nologin "$slot_user"
    usermod -aG runner-docker "$slot_user"
    usermod -aG "$slot_user" runner
    install -d -m 0700 -o "$slot_user" -g "$slot_user" "/var/lib/ephemeral-docker/slot-${i}"
    printf '%s:%s:65536\n' "$slot_user" "$sub_start" >> /etc/subuid
    printf '%s:%s:65536\n' "$slot_user" "$sub_start" >> /etc/subgid
  done
  install -d -m 0755 /etc/tmpfiles.d
  printf 'd /run/ephemeral-docker 0755 root root -\n' > /etc/tmpfiles.d/ephemeral-docker.conf
  chmod 0644 /etc/tmpfiles.d/ephemeral-docker.conf
  # Install per-slot rootless Docker systemd template unit (do not enable instances at bake time)
  # and boot-time launcher (starts docker-slot@0..N-1.service before one-job-worker.service).
  install -m 0644 /tmp/worker-build/startup/docker-slot@.service /etc/systemd/system/docker-slot@.service
  install -m 0644 /tmp/worker-build/startup/docker-slots-prep.service /etc/systemd/system/docker-slots-prep.service
  systemctl daemon-reload
  systemctl enable docker-slots-prep.service
  # Bake-time smoke test: verify slot-0 rootless Docker starts under AppArmor and answers docker info as runner.
  if [ "$WORKER_OS" = "ubuntu-24.04" ]; then
    apparmor_parser -r /etc/apparmor.d/usr.local.bin.rootlesskit
  fi
  systemd-tmpfiles --create /etc/tmpfiles.d/ephemeral-docker.conf
  systemctl start docker-slot@0.service
  docker_ready=0
  for _ in $(seq 1 60); do
    if [ -S /run/ephemeral-docker/slot-0/docker.sock ]; then
      docker_ready=1
      break
    fi
    sleep 0.5
  done
  if [ "$docker_ready" -ne 1 ]; then
    journalctl -u docker-slot@0.service --no-pager -n 50 >&2 || true
    echo "rootless Docker smoke test failed: slot-0 socket did not appear" >&2
    exit 1
  fi
  if ! su -s /bin/sh runner -c 'DOCKER_HOST=unix:///run/ephemeral-docker/slot-0/docker.sock /usr/local/bin/docker info >/dev/null'; then
    ls -la /run/ephemeral-docker /run/ephemeral-docker/slot-0 >&2 || true
    id runner >&2 || true
    journalctl -u docker-slot@0.service --no-pager -n 50 >&2 || true
    exit 1
  fi
  # Also verify container execution (no user-slice cgroup error) and bind-mounting
  # a umask 077 nested workspace path prepared under one-job-worker.service's exact
  # hardening (including RestrictSUIDSGID=yes).
  install -d -m 0710 -o runner -g runner-docker /var/lib/ephemeral-runner /var/lib/ephemeral-runner/slots
  install -d -m 0700 -o runner -g runner /var/lib/ephemeral-runner/slots/slot-0 /var/lib/ephemeral-runner/slots/slot-0/runner
  install -m 0644 -o runner -g runner /tmp/worker-build/startup/one-job-worker.py /var/lib/ephemeral-runner/slots/slot-0/probe-worker.py
  if ! systemd-run --wait --pipe --collect \
      -p User=runner -p Group=runner -p UMask=0077 \
      -p NoNewPrivileges=yes -p CapabilityBoundingSet= \
      -p ProtectSystem=strict -p ReadWritePaths=/var/lib/ephemeral-runner \
      -p RestrictSUIDSGID=yes \
      /usr/bin/python3 -I -B -c 'import importlib.util; from pathlib import Path; spec = importlib.util.spec_from_file_location("w", "/var/lib/ephemeral-runner/slots/slot-0/probe-worker.py"); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); ok = m.prepare_slot_docker_workspace(Path("/var/lib/ephemeral-runner/slots/slot-0"), Path("/var/lib/ephemeral-runner/slots/slot-0/runner"), 0, True); assert ok' \
    || ! su -s /bin/sh runner -c 'set -eu; umask 077; export DOCKER_HOST=unix:///run/ephemeral-docker/slot-0/docker.sock; mkdir -p /var/lib/ephemeral-runner/slots/slot-0/runner/_work/smoke/sub; printf ok >/var/lib/ephemeral-runner/slots/slot-0/runner/_work/smoke/sub/probe.txt; tar -cf - -C /usr/local/bin docker | /usr/local/bin/docker import - smoke:local >/dev/null; /usr/local/bin/docker run --rm -v /var/lib/ephemeral-runner/slots/slot-0/runner/_work/smoke/sub:/work smoke:local /docker --version >/dev/null; /usr/local/bin/docker rmi smoke:local >/dev/null'; then
    ls -la /var/lib/ephemeral-runner /var/lib/ephemeral-runner/slots /var/lib/ephemeral-runner/slots/slot-0 /var/lib/ephemeral-runner/slots/slot-0/runner /var/lib/ephemeral-runner/slots/slot-0/runner/_work >&2 || true
    journalctl -u docker-slot@0.service --no-pager -n 50 >&2 || true
    systemctl stop docker-slot@0.service || true
    rm -rf /var/lib/ephemeral-docker/slot-0/* /run/ephemeral-docker/slot-0 /var/lib/ephemeral-runner/slots
    exit 1
  fi
  systemctl stop docker-slot@0.service
  rm -rf /var/lib/ephemeral-docker/slot-0/* /run/ephemeral-docker/slot-0 /var/lib/ephemeral-runner/slots
  # Install pinned SHA-256-verified Docker CLI plugins (compose + buildx)
  # matching GitHub-hosted ubuntu-latest parity.
  install -d -m 0755 -o root -g root /usr/local/lib/docker/cli-plugins
  DOCKER_COMPOSE_VERSION="v5.8.1"
  DOCKER_COMPOSE_URL="https://github.com/docker/compose/releases/download/${DOCKER_COMPOSE_VERSION}/docker-compose-linux-${DOCKER_COMPOSE_ARCH}"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/docker-compose "$DOCKER_COMPOSE_URL"
  printf '%s  %s\n' "$DOCKER_COMPOSE_SHA256" /tmp/docker-compose | sha256sum -c -
  install -m 0755 -o root -g root /tmp/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose
  /usr/local/bin/docker compose version
  rm -f /tmp/docker-compose
  DOCKER_BUILDX_VERSION="v0.39.1"
  DOCKER_BUILDX_URL="https://github.com/docker/buildx/releases/download/${DOCKER_BUILDX_VERSION}/buildx-${DOCKER_BUILDX_VERSION}.linux-${DOCKER_BUILDX_ARCH}"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/docker-buildx "$DOCKER_BUILDX_URL"
  printf '%s  %s\n' "$DOCKER_BUILDX_SHA256" /tmp/docker-buildx | sha256sum -c -
  install -m 0755 -o root -g root /tmp/docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx
  /usr/local/bin/docker buildx version
  rm -f /tmp/docker-buildx
  # Keep host Docker sockets inaccessible while allowing per-slot rootless Docker
  # sockets under /run/ephemeral-docker without weakening the minimal profile unit.
  install -d -m 0755 /etc/systemd/system/one-job-worker.service.d
  cat > /etc/systemd/system/one-job-worker.service.d/ci-docker.conf <<'DROPIN'
[Unit]
After=network-online.target docker-slots-prep.service
Wants=network-online.target docker-slots-prep.service

[Service]
InaccessiblePaths=-/run/docker.sock -/var/run/docker.sock
ReadWritePaths=/var/lib/ephemeral-runner -/run/ephemeral-docker
DROPIN
  chmod 0644 /etc/systemd/system/one-job-worker.service.d/ci-docker.conf
  install -d -m 0700 -o runner -g runner /var/lib/ephemeral-runner/toolcache
fi
if [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ]; then
  # Opt-in extended native CI toolchain using only the pinned snapshot.
  apt-get install -y --no-install-recommends \
    build-essential pkg-config libssl-dev clang lld llvm \
    python3-yaml protobuf-compiler libprotobuf-dev libsodium-dev libsecp256k1-dev libusb-1.0-0-dev \
    librocksdb-dev libclang-dev libsqlite3-dev sqlite3 libudev-dev libcurl4-openssl-dev zlib1g-dev \
    skopeo cmake shellcheck
  if [ "$WORKER_OS" = "debian-12" ]; then
    # Pre-populate Python 3.12 in a toolcache inside ReadWritePaths=/var/lib/ephemeral-runner
    # because actions/python-versions does not publish Debian 12 tarballs.
    PYTHON_TOOLCACHE_VERSION="3.12.16"
    PYTHON_TOOLCACHE_URL="https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-${PYTHON_TOOLCACHE_VERSION}%2B20261215-${PYTHON_TRIPLE}-install_only_stripped.tar.gz"
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/python-3.12.tar.gz "$PYTHON_TOOLCACHE_URL"
    printf '%s  %s\n' "$PYTHON_TOOLCACHE_SHA256" /tmp/python-3.12.tar.gz | sha256sum -c -
    install -d -m 0755 "/var/lib/ephemeral-runner/toolcache/Python/${PYTHON_TOOLCACHE_VERSION}/${PYTHON_TOOLCACHE_ARCH}"
    tar --no-same-owner --no-same-permissions -xzf /tmp/python-3.12.tar.gz --strip-components=1 -C "/var/lib/ephemeral-runner/toolcache/Python/${PYTHON_TOOLCACHE_VERSION}/${PYTHON_TOOLCACHE_ARCH}"
    : > "/var/lib/ephemeral-runner/toolcache/Python/${PYTHON_TOOLCACHE_VERSION}/${PYTHON_TOOLCACHE_ARCH}.complete"
    "/var/lib/ephemeral-runner/toolcache/Python/${PYTHON_TOOLCACHE_VERSION}/${PYTHON_TOOLCACHE_ARCH}/bin/python" --version
    "/var/lib/ephemeral-runner/toolcache/Python/${PYTHON_TOOLCACHE_VERSION}/${PYTHON_TOOLCACHE_ARCH}/bin/python3" --version
    chown -R runner:runner /var/lib/ephemeral-runner/toolcache
    chmod -R go-w /var/lib/ephemeral-runner/toolcache
    rm -f /tmp/python-3.12.tar.gz
  fi
  # Pre-install pinned SHA-256-verified rustup + stable Rust toolchain inside ReadWritePaths.
  RUSTUP_INIT_VERSION="1.29.4"
  RUSTUP_INIT_URL="https://static.rust-lang.org/rustup/archive/${RUSTUP_INIT_VERSION}/${RUST_TRIPLE}/rustup-init"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/rustup-init "$RUSTUP_INIT_URL"
  printf '%s  %s\n' "$RUSTUP_INIT_SHA256" /tmp/rustup-init | sha256sum -c -
  chmod 0755 /tmp/rustup-init
  CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup \
    /tmp/rustup-init -y --no-modify-path --default-toolchain stable --profile minimal --component rustfmt,clippy
  CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup /var/lib/ephemeral-runner/.cargo/bin/cargo --version
  CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup /var/lib/ephemeral-runner/.cargo/bin/rustc --version
  CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup /var/lib/ephemeral-runner/.cargo/bin/rustup --version
  chown -R runner:runner /var/lib/ephemeral-runner/.cargo /var/lib/ephemeral-runner/.rustup
  chmod -R go-w /var/lib/ephemeral-runner/.cargo /var/lib/ephemeral-runner/.rustup
  rm -f /tmp/rustup-init
fi
install -d -m 0755 /opt/runner-bootstrap
runner_url=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["url"])' "$RUNNER_LOCKFILE")
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/runner.tar.gz "$runner_url"
python3 /tmp/worker-build/docker/install-runner.py "$RUNNER_LOCKFILE" /tmp/runner.tar.gz /var/lib/ephemeral-runner/runner
chown -R runner:runner /var/lib/ephemeral-runner
chmod -R go-w /var/lib/ephemeral-runner/runner
install -m 0644 /tmp/worker-build/startup/*.py /opt/runner-bootstrap/
install -m 0644 /tmp/worker-build/startup/ephemeral-nvme-prep.service /etc/systemd/system/
install -m 0644 /tmp/worker-build/startup/one-job-worker.service /etc/systemd/system/
systemctl daemon-reload
# Do not start: build VM has no allocation, job, broker or worker identity.
systemctl enable ephemeral-nvme-prep.service
systemctl enable one-job-worker.service
install -d -m 0755 /usr/share/one-job-worker
cp "$RUNNER_LOCKFILE" /usr/share/one-job-worker/runner-release.json
dpkg-query -W -f='${Package}\t${Version}\n' > /usr/share/one-job-worker/packages.tsv
printf '%s\n' "$APT_SNAPSHOT" > /usr/share/one-job-worker/apt-snapshot.txt
printf '%s\n' "$WORKER_ARCH" > /usr/share/one-job-worker/worker-arch.txt
printf '%s\n' "$WORKER_OS" > /usr/share/one-job-worker/worker-os.txt
printf '%s\n' "$WORKER_TOOLCHAIN_PROFILE" > /usr/share/one-job-worker/toolchain-profile.txt
if [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ] && [ "$WORKER_OS" = "debian-12" ] && [ -f "/var/lib/ephemeral-runner/toolcache/Python/${PYTHON_TOOLCACHE_VERSION}/${PYTHON_TOOLCACHE_ARCH}.complete" ]; then
  printf '%s  sha256:%s\n' "$PYTHON_TOOLCACHE_VERSION" "$PYTHON_TOOLCACHE_SHA256" > /usr/share/one-job-worker/python-toolcache.txt
fi
if { [ "$WORKER_TOOLCHAIN_PROFILE" = "base-docker" ] || [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ]; } && [ -x /usr/local/bin/docker ]; then
  {
    printf 'docker-cli %s  sha256:%s\n' "$DOCKER_CLI_VERSION" "$DOCKER_CLI_SHA256"
    /usr/local/bin/docker --version
    printf 'docker-rootless-extras %s  sha256:%s\n' "$DOCKER_CLI_VERSION" "$DOCKER_ROOTLESS_EXTRAS_SHA256"
    if [ -x /usr/local/lib/docker/cli-plugins/docker-compose ]; then
      printf 'docker-compose %s  sha256:%s\n' "$DOCKER_COMPOSE_VERSION" "$DOCKER_COMPOSE_SHA256"
      /usr/local/bin/docker compose version
    fi
    if [ -x /usr/local/lib/docker/cli-plugins/docker-buildx ]; then
      printf 'docker-buildx %s  sha256:%s\n' "$DOCKER_BUILDX_VERSION" "$DOCKER_BUILDX_SHA256"
      /usr/local/bin/docker buildx version
    fi
  } > /usr/share/one-job-worker/docker-cli.txt
fi
if [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ] && [ -x /var/lib/ephemeral-runner/.cargo/bin/rustup ]; then
  {
    printf 'rustup-init %s  sha256:%s\n' "$RUSTUP_INIT_VERSION" "$RUSTUP_INIT_SHA256"
    CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup /var/lib/ephemeral-runner/.cargo/bin/rustup --version
    CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup /var/lib/ephemeral-runner/.cargo/bin/rustc --version
    CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup /var/lib/ephemeral-runner/.cargo/bin/cargo --version
  } > /usr/share/one-job-worker/rustup-toolchain.txt
fi
test -z "$(find /var/lib/ephemeral-runner -maxdepth 1 -type f -print -quit)"
rm -rf /tmp/runner.tar.gz /tmp/worker-build
apt-get clean
