#!/usr/bin/env bash
set -euo pipefail

# Idempotent build-host prerequisite installer for paintel .deb builds.
REQUIRED_PKGS=(dpkg-dev binutils file ca-certificates curl git)
MISSING_PKGS=()

for pkg in "${REQUIRED_PKGS[@]}"; do
  if ! dpkg-query -W -f='${Status}' "${pkg}" 2>/dev/null | grep -q "install ok installed"; then
    MISSING_PKGS+=("${pkg}")
  fi
done

run_priv() {
  if [ "$(id -u)" -eq 0 ]; then
    env DEBIAN_FRONTEND=noninteractive "$@"
  else
    sudo env DEBIAN_FRONTEND=noninteractive "$@"
  fi
}

if [ "${#MISSING_PKGS[@]}" -gt 0 ]; then
  echo "[install-build-deps] Installing missing APT packages: ${MISSING_PKGS[*]}"
  run_priv apt-get update -qq
  run_priv apt-get install -y --no-install-recommends "${MISSING_PKGS[@]}"
fi

NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
fi

if [ "${NODE_MAJOR}" -lt 20 ]; then
  echo "[install-build-deps] Configuring NodeSource Node.js 22.x LTS..."
  run_priv install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | run_priv gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  run_priv chmod 0644 /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
    | run_priv tee /etc/apt/sources.list.d/nodesource.list >/dev/null
  run_priv apt-get update -qq
  run_priv apt-get install -y nodejs
fi

echo "[install-build-deps] Ready: node $(node -v), npm $(npm -v), $(dpkg-deb --version | head -n 1)"
