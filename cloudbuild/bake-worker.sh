#!/bin/bash
# Invoked inside an explicitly authorized disposable Debian 12 image-build VM.
set -euo pipefail
umask 077
test "$(id -u)" = 0
test "$(uname -m)" = x86_64
test -f /tmp/worker-build/docker/runner-release.json
test ! -e /var/lib/ephemeral-runner
case "${APT_SNAPSHOT:?fixed Debian snapshot timestamp required}" in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z) ;;
  *) exit 1 ;;
esac
WORKER_TOOLCHAIN_PROFILE="${WORKER_TOOLCHAIN_PROFILE:-minimal}"
case "$WORKER_TOOLCHAIN_PROFILE" in
  minimal|ci-docker) ;;
  *) echo "Invalid WORKER_TOOLCHAIN_PROFILE: $WORKER_TOOLCHAIN_PROFILE" >&2; exit 1 ;;
esac
# No floating apt repository inputs. Authenticate Release metadata with the
# Debian archive keyring supplied by the explicitly pinned GCE base image.
rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources
cat > /etc/apt/sources.list <<EOF
deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://snapshot.debian.org/archive/debian/${APT_SNAPSHOT}/ bookworm main
deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://snapshot.debian.org/archive/debian-security/${APT_SNAPSHOT}/ bookworm-security main
EOF
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl python3 git libicu72 libssl3 zlib1g libkrb5-3 liblttng-ust1
getent passwd runner >/dev/null && exit 1
useradd --system --user-group --home-dir /var/lib/ephemeral-runner --shell /usr/sbin/nologin runner
install -d -m 0700 -o runner -g runner /var/lib/ephemeral-runner
if [ "$WORKER_TOOLCHAIN_PROFILE" = "ci-docker" ]; then
  # Opt-in trusted private CI toolchain using only the pinned Debian snapshot.
  apt-get install -y --no-install-recommends \
    docker.io jq build-essential pkg-config libssl-dev clang lld llvm \
    unzip zip xz-utils zstd bzip2 gnupg \
    python3-yaml python3-venv python3-pip python-is-python3 \
    protobuf-compiler libprotobuf-dev libsodium-dev libsecp256k1-dev libusb-1.0-0-dev \
    librocksdb-dev libclang-dev libsqlite3-dev sqlite3 libudev-dev libcurl4-openssl-dev zlib1g-dev \
    skopeo gh cmake rsync patch file lsb-release openssh-client procps iproute2 dnsutils netcat-openbsd shellcheck wget
  usermod -aG docker runner
  systemctl enable docker.socket docker.service
  systemctl stop docker.service docker.socket 2>/dev/null || true
  rm -rf /var/lib/docker/*
  # Install pinned SHA-256-verified Docker CLI 28.5.2 (Debian 12 ships 20.10, which
  # rejects relative bind mounts such as `docker run -v .:/tmp` used by actions like trufflehog).
  DOCKER_CLI_VERSION="28.5.2"
  DOCKER_CLI_URL="https://download.docker.com/linux/static/stable/x86_64/docker-28.5.2.tgz"
  DOCKER_CLI_SHA256="ea90cfd12e1eeb12aa1c971741adb8bd4ed88e2a574eaac13f5029a1dbc6300d"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/docker-cli.tgz "$DOCKER_CLI_URL"
  printf '%s  %s\n' "$DOCKER_CLI_SHA256" /tmp/docker-cli.tgz | sha256sum -c -
  tar --no-same-owner --no-same-permissions -xzf /tmp/docker-cli.tgz -C /tmp docker/docker
  install -m 0755 -o root -g root /tmp/docker/docker /usr/local/bin/docker
  /usr/local/bin/docker --version
  rm -rf /tmp/docker-cli.tgz /tmp/docker
  # Install pinned SHA-256-verified Docker CLI plugins (compose + buildx)
  # matching GitHub-hosted ubuntu-latest parity.
  install -d -m 0755 -o root -g root /usr/local/lib/docker/cli-plugins
  DOCKER_COMPOSE_VERSION="v5.8.1"
  DOCKER_COMPOSE_URL="https://github.com/docker/compose/releases/download/v5.8.1/docker-compose-linux-x86_64"
  DOCKER_COMPOSE_SHA256="cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/docker-compose "$DOCKER_COMPOSE_URL"
  printf '%s  %s\n' "$DOCKER_COMPOSE_SHA256" /tmp/docker-compose | sha256sum -c -
  install -m 0755 -o root -g root /tmp/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose
  /usr/local/bin/docker compose version
  rm -f /tmp/docker-compose
  DOCKER_BUILDX_VERSION="v0.39.1"
  DOCKER_BUILDX_URL="https://github.com/docker/buildx/releases/download/v0.39.1/buildx-v0.39.1.linux-amd64"
  DOCKER_BUILDX_SHA256="903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/docker-buildx "$DOCKER_BUILDX_URL"
  printf '%s  %s\n' "$DOCKER_BUILDX_SHA256" /tmp/docker-buildx | sha256sum -c -
  install -m 0755 -o root -g root /tmp/docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx
  /usr/local/bin/docker buildx version
  rm -f /tmp/docker-buildx
  # Enable Docker socket access for trusted ci-docker workloads via a drop-in
  # without weakening the minimal profile's one-job-worker.service unit.
  install -d -m 0755 /etc/systemd/system/one-job-worker.service.d
  cat > /etc/systemd/system/one-job-worker.service.d/ci-docker.conf <<'DROPIN'
[Unit]
After=docker.socket docker.service
Wants=docker.socket docker.service

[Service]
SupplementaryGroups=docker
InaccessiblePaths=
ReadWritePaths=/var/lib/ephemeral-runner -/run/docker.sock -/var/run/docker.sock
DROPIN
  chmod 0644 /etc/systemd/system/one-job-worker.service.d/ci-docker.conf
  # Pre-populate Python 3.12 in a toolcache inside ReadWritePaths=/var/lib/ephemeral-runner
  # because actions/python-versions does not publish Debian 12 tarballs.
  PYTHON_TOOLCACHE_VERSION="3.12.16"
  PYTHON_TOOLCACHE_URL="https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz"
  PYTHON_TOOLCACHE_SHA256="482ab7e324d42b0701f9ae88a8a86e9591b84a9a89d69e91d760796474609aad"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/python-3.12.tar.gz "$PYTHON_TOOLCACHE_URL"
  printf '%s  %s\n' "$PYTHON_TOOLCACHE_SHA256" /tmp/python-3.12.tar.gz | sha256sum -c -
  install -d -m 0700 -o runner -g runner /var/lib/ephemeral-runner/toolcache
  install -d -m 0755 "/var/lib/ephemeral-runner/toolcache/Python/${PYTHON_TOOLCACHE_VERSION}/x64"
  tar --no-same-owner --no-same-permissions -xzf /tmp/python-3.12.tar.gz --strip-components=1 -C "/var/lib/ephemeral-runner/toolcache/Python/${PYTHON_TOOLCACHE_VERSION}/x64"
  : > "/var/lib/ephemeral-runner/toolcache/Python/${PYTHON_TOOLCACHE_VERSION}/x64.complete"
  "/var/lib/ephemeral-runner/toolcache/Python/${PYTHON_TOOLCACHE_VERSION}/x64/bin/python" --version
  "/var/lib/ephemeral-runner/toolcache/Python/${PYTHON_TOOLCACHE_VERSION}/x64/bin/python3" --version
  chown -R runner:runner /var/lib/ephemeral-runner/toolcache
  chmod -R go-w /var/lib/ephemeral-runner/toolcache
  rm -f /tmp/python-3.12.tar.gz
  # Pre-install pinned SHA-256-verified rustup + stable Rust toolchain inside ReadWritePaths.
  RUSTUP_INIT_VERSION="1.29.4"
  RUSTUP_INIT_URL="https://static.rust-lang.org/rustup/archive/1.29.4/x86_64-unknown-linux-gnu/rustup-init"
  RUSTUP_INIT_SHA256="dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13"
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
runner_url=$(python3 -c 'import json; print(json.load(open("/tmp/worker-build/docker/runner-release.json"))["url"])')
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 600 --output /tmp/runner.tar.gz "$runner_url"
python3 /tmp/worker-build/docker/install-runner.py /tmp/worker-build/docker/runner-release.json /tmp/runner.tar.gz /var/lib/ephemeral-runner/runner
chown -R runner:runner /var/lib/ephemeral-runner
chmod -R go-w /var/lib/ephemeral-runner/runner
install -m 0644 /tmp/worker-build/startup/*.py /opt/runner-bootstrap/
install -m 0644 /tmp/worker-build/startup/one-job-worker.service /etc/systemd/system/
systemctl daemon-reload
# Do not start: build VM has no allocation, job, broker or worker identity.
systemctl enable one-job-worker.service
install -d -m 0755 /usr/share/one-job-worker
cp /tmp/worker-build/docker/runner-release.json /usr/share/one-job-worker/
dpkg-query -W -f='${Package}\t${Version}\n' > /usr/share/one-job-worker/packages.tsv
printf '%s\n' "$APT_SNAPSHOT" > /usr/share/one-job-worker/apt-snapshot.txt
printf '%s\n' "$WORKER_TOOLCHAIN_PROFILE" > /usr/share/one-job-worker/toolchain-profile.txt
if [ -f /var/lib/ephemeral-runner/toolcache/Python/3.12.16/x64.complete ]; then
  printf '3.12.16  sha256:482ab7e324d42b0701f9ae88a8a86e9591b84a9a89d69e91d760796474609aad\n' > /usr/share/one-job-worker/python-toolcache.txt
fi
if [ -x /usr/local/bin/docker ]; then
  {
    printf 'docker-cli 28.5.2  sha256:ea90cfd12e1eeb12aa1c971741adb8bd4ed88e2a574eaac13f5029a1dbc6300d\n'
    /usr/local/bin/docker --version
    if [ -x /usr/local/lib/docker/cli-plugins/docker-compose ]; then
      printf 'docker-compose v5.8.1  sha256:cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359\n'
      /usr/local/bin/docker compose version
    fi
    if [ -x /usr/local/lib/docker/cli-plugins/docker-buildx ]; then
      printf 'docker-buildx v0.39.1  sha256:903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4\n'
      /usr/local/bin/docker buildx version
    fi
  } > /usr/share/one-job-worker/docker-cli.txt
fi
if [ -x /var/lib/ephemeral-runner/.cargo/bin/rustup ]; then
  {
    printf 'rustup-init 1.29.4  sha256:dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13\n'
    CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup /var/lib/ephemeral-runner/.cargo/bin/rustup --version
    CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup /var/lib/ephemeral-runner/.cargo/bin/rustc --version
    CARGO_HOME=/var/lib/ephemeral-runner/.cargo RUSTUP_HOME=/var/lib/ephemeral-runner/.rustup /var/lib/ephemeral-runner/.cargo/bin/cargo --version
  } > /usr/share/one-job-worker/rustup-toolchain.txt
fi
test -z "$(find /var/lib/ephemeral-runner -maxdepth 1 -type f -print -quit)"
rm -rf /tmp/runner.tar.gz /tmp/worker-build
apt-get clean
