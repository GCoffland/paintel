#!/usr/bin/env bash
set -euo pipefail

# Rootless deterministic .deb builder for paintel-api and paintel-web.
# Never invokes sudo or chown; uses `dpkg-deb --build --root-owner-group`.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

DEB_ARCH="amd64"
PKG_REL="1"
SKIP_BUILD=0

while [ $# -gt 0 ]; do
  case "$1" in
    --arch)
      DEB_ARCH="$2"
      shift 2
      ;;
    --pkg-rel)
      PKG_REL="$2"
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

API_UPSTREAM_VER="$(node -p "require('./packages/api/package.json').version.replace(/^v/, '')")"
API_DEB_VERSION="${API_UPSTREAM_VER}-${PKG_REL}"
WEB_UPSTREAM_VER="$(node -p "require('./packages/web/package.json').version.replace(/^v/, '')")"
WEB_DEB_VERSION="${WEB_UPSTREAM_VER}-${PKG_REL}"

BUILD_TMP="${REPO_ROOT}/build-tmp"
DIST_DEB="${REPO_ROOT}/dist-deb"

echo "[build-deb] Building paintel-api ${API_DEB_VERSION} and paintel-web ${WEB_DEB_VERSION} (${DEB_ARCH})..."

# Validate POSIX sh syntax on maintainer & self-updater scripts up front
for svc in paintel-api paintel-web; do
  sh -n "${REPO_ROOT}/packaging/${svc}/${svc}-apply-update.sh"
  for script in postinst prerm postrm; do
    sh -n "${REPO_ROOT}/packaging/${svc}/debian/${script}"
  done
done

rm -rf "${BUILD_TMP}" "${DIST_DEB}"
mkdir -p "${BUILD_TMP}" "${DIST_DEB}"

if [ "${SKIP_BUILD}" -eq 0 ]; then
  echo "[build-deb] Compiling TypeScript monorepo & regenerating OpenAPI 3.1 client..."
  npm run build
fi

# -----------------------------------------------------------------------------
# Helper: Detect dynamic glibc floor across staged ELF .node / .so binaries
# -----------------------------------------------------------------------------
detect_min_glibc() {
  local search_dir="$1"
  local elf_list_file="${BUILD_TMP}/elf-files.txt"
  : > "${elf_list_file}"

  while IFS= read -r -d '' candidate; do
    if file -b "${candidate}" | grep -q "^ELF "; then
      printf '%s\n' "${candidate}" >> "${elf_list_file}"
    fi
  done < <(find "${search_dir}" -type f \( -name "*.node" -o -name "*.so" -o -name "*.so.*" \) -print0)

  if [ ! -s "${elf_list_file}" ]; then
    echo "2.31"
    return
  fi

  local symbols_file="${BUILD_TMP}/glibc-syms.txt"
  : > "${symbols_file}"
  while IFS= read -r elf_bin; do
    objdump -T "${elf_bin}" 2>/dev/null >> "${symbols_file}" || true
  done < "${elf_list_file}"

  local max_ver
  max_ver="$(grep -oE 'GLIBC_[0-9]+\.[0-9]+(\.[0-9]+)?' "${symbols_file}" | sed 's/^GLIBC_//' | sort -uV | tail -n 1 || true)"
  if [ -z "${max_ver}" ]; then
    echo "2.31"
  else
    echo "${max_ver}"
  fi
}

# -----------------------------------------------------------------------------
# Helper: Normalize permissions before dpkg-deb --build --root-owner-group
# -----------------------------------------------------------------------------
normalize_stage_permissions() {
  local stage_root="$1"
  find "${stage_root}" -type d -exec chmod 0755 {} +
  find "${stage_root}" -type f -exec chmod 0644 {} +
  chmod 0755 "${stage_root}/DEBIAN/postinst" \
             "${stage_root}/DEBIAN/prerm" \
             "${stage_root}/DEBIAN/postrm"
  if [ -d "${stage_root}/usr/lib/paintel" ]; then
    find "${stage_root}/usr/lib/paintel" -type f -name "*.sh" -exec chmod 0755 {} +
  fi
}

# -----------------------------------------------------------------------------
# Helper: Enforce < 95 MB per-file limit (GitHub / GitHub Pages 100 MB ceiling)
# -----------------------------------------------------------------------------
assert_max_95mb() {
  local target_path="$1"
  local oversized
  oversized="$(find "${target_path}" -type f -size +95M -print)"
  if [ -n "${oversized}" ]; then
    echo "[build-deb] ERROR: File(s) exceed 95 MB GitHub limit:" >&2
    echo "${oversized}" >&2
    exit 1
  fi
}

# =============================================================================
# 1. Stage & Package: paintel-api_<version>_amd64.deb
# =============================================================================
echo "[build-deb] Staging paintel-api..."
STAGE_API="${BUILD_TMP}/stage-paintel-api"
mkdir -p "${STAGE_API}/opt/paintel-api" \
         "${STAGE_API}/etc/paintel" \
         "${STAGE_API}/usr/lib/paintel" \
         "${STAGE_API}/usr/lib/systemd/system" \
         "${STAGE_API}/DEBIAN"

# Pack @paintel/shared into a local tarball so standalone npm ci --omit=dev
# installs real unpacked files with zero workspace symlinks.
SHARED_TGZ_DIR="${BUILD_TMP}/shared-pack"
mkdir -p "${SHARED_TGZ_DIR}"
SHARED_TGZ_NAME="$(npm pack -w @paintel/shared --pack-destination "${SHARED_TGZ_DIR}" | tail -n 1)"
SHARED_TGZ_PATH="${SHARED_TGZ_DIR}/${SHARED_TGZ_NAME}"

API_DEPS_WORK="${BUILD_TMP}/api-prod-deps"
mkdir -p "${API_DEPS_WORK}"

node - "${REPO_ROOT}/packages/api/package.json" "${API_DEPS_WORK}/package.json" "${SHARED_TGZ_PATH}" <<'EOF'
const fs = require('node:fs');
const [srcPath, dstPath, sharedTgz] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
delete pkg.devDependencies;
delete pkg.scripts;
pkg.dependencies['@paintel/shared'] = `file:${sharedTgz}`;
fs.writeFileSync(dstPath, JSON.stringify(pkg, null, 2) + '\n');
EOF

(
  cd "${API_DEPS_WORK}"
  npm install --package-lock-only --omit=dev --no-audit --no-fund >/dev/null
  npm ci --omit=dev --no-audit --no-fund >/dev/null
)

# Write clean production package.json into /opt/paintel-api
node - "${REPO_ROOT}/packages/api/package.json" "${STAGE_API}/opt/paintel-api/package.json" <<'EOF'
const fs = require('node:fs');
const [srcPath, dstPath] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
delete pkg.devDependencies;
fs.writeFileSync(dstPath, JSON.stringify(pkg, null, 2) + '\n');
EOF

rm -rf "${STAGE_API}/opt/paintel-api/dist" \
       "${STAGE_API}/opt/paintel-api/migrations" \
       "${STAGE_API}/opt/paintel-api/node_modules"
cp -a "${REPO_ROOT}/packages/api/dist" "${STAGE_API}/opt/paintel-api/dist"
cp -a "${REPO_ROOT}/packages/api/migrations" "${STAGE_API}/opt/paintel-api/migrations"
cp -a "${API_DEPS_WORK}/node_modules" "${STAGE_API}/opt/paintel-api/node_modules"

if [ ! -f "${STAGE_API}/opt/paintel-api/migrations/001_baseline.sql" ]; then
  echo "[build-deb] ERROR: /opt/paintel-api/migrations/001_baseline.sql missing from staged package!" >&2
  exit 1
fi

# Assert @paintel/shared is a real directory (not a symlink) and linux-x64 sharp exists
if [ -L "${STAGE_API}/opt/paintel-api/node_modules/@paintel/shared" ]; then
  echo "[build-deb] ERROR: @paintel/shared is a symlink instead of bundled files!" >&2
  exit 1
fi
if [ ! -d "${STAGE_API}/opt/paintel-api/node_modules/sharp" ]; then
  echo "[build-deb] ERROR: sharp missing from paintel-api production node_modules!" >&2
  exit 1
fi

cp "${REPO_ROOT}/packaging/paintel-api/paintel-api.env" "${STAGE_API}/etc/paintel/paintel-api.env"
cp "${REPO_ROOT}/packaging/paintel-api/paintel-api.service" "${STAGE_API}/usr/lib/systemd/system/paintel-api.service"
cp "${REPO_ROOT}/packaging/paintel-api/paintel-api-updater.path" "${STAGE_API}/usr/lib/systemd/system/paintel-api-updater.path"
cp "${REPO_ROOT}/packaging/paintel-api/paintel-api-updater.service" "${STAGE_API}/usr/lib/systemd/system/paintel-api-updater.service"
cp "${REPO_ROOT}/packaging/paintel-api/paintel-api-apply-update.sh" "${STAGE_API}/usr/lib/paintel/paintel-api-apply-update.sh"
cp "${REPO_ROOT}/packaging/paintel-api/debian/conffiles" "${STAGE_API}/DEBIAN/conffiles"
cp "${REPO_ROOT}/packaging/paintel-api/debian/postinst" "${STAGE_API}/DEBIAN/postinst"
cp "${REPO_ROOT}/packaging/paintel-api/debian/prerm" "${STAGE_API}/DEBIAN/prerm"
cp "${REPO_ROOT}/packaging/paintel-api/debian/postrm" "${STAGE_API}/DEBIAN/postrm"

API_MIN_GLIBC="$(detect_min_glibc "${STAGE_API}/opt/paintel-api/node_modules")"
API_INSTALLED_KB="$(du -sk "${STAGE_API}" | cut -f1)"

sed -e "s/@DEB_VERSION@/${API_DEB_VERSION}/g" \
    -e "s/@DEB_ARCH@/${DEB_ARCH}/g" \
    -e "s/@MIN_GLIBC@/${API_MIN_GLIBC}/g" \
    -e "s/@INSTALLED_SIZE@/${API_INSTALLED_KB}/g" \
    "${REPO_ROOT}/packaging/paintel-api/debian/control.in" > "${STAGE_API}/DEBIAN/control"

normalize_stage_permissions "${STAGE_API}"
assert_max_95mb "${STAGE_API}"

API_DEB_OUT="${DIST_DEB}/paintel-api_${API_DEB_VERSION}_${DEB_ARCH}.deb"
dpkg-deb --build --root-owner-group "${STAGE_API}" "${API_DEB_OUT}"
assert_max_95mb "${API_DEB_OUT}"

# =============================================================================
# 2. Stage & Package: paintel-web_<version>_amd64.deb
# =============================================================================
echo "[build-deb] Staging paintel-web..."
STAGE_WEB="${BUILD_TMP}/stage-paintel-web"
mkdir -p "${STAGE_WEB}/opt/paintel-web" \
         "${STAGE_WEB}/etc/paintel" \
         "${STAGE_WEB}/usr/lib/paintel" \
         "${STAGE_WEB}/usr/lib/systemd/system" \
         "${STAGE_WEB}/DEBIAN"

WEB_DEPS_WORK="${BUILD_TMP}/web-prod-deps"
mkdir -p "${WEB_DEPS_WORK}"

node - "${REPO_ROOT}/packages/web/package.json" "${WEB_DEPS_WORK}/package.json" <<'EOF'
const fs = require('node:fs');
const [srcPath, dstPath] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
delete pkg.devDependencies;
delete pkg.scripts;
fs.writeFileSync(dstPath, JSON.stringify(pkg, null, 2) + '\n');
EOF

(
  cd "${WEB_DEPS_WORK}"
  npm install --package-lock-only --omit=dev --no-audit --no-fund >/dev/null
  npm ci --omit=dev --no-audit --no-fund >/dev/null
)

mkdir -p "${WEB_DEPS_WORK}/node_modules"
cp "${WEB_DEPS_WORK}/package.json" "${STAGE_WEB}/opt/paintel-web/package.json"
rm -rf "${STAGE_WEB}/opt/paintel-web/dist" "${STAGE_WEB}/opt/paintel-web/node_modules"
cp -a "${REPO_ROOT}/packages/web/dist" "${STAGE_WEB}/opt/paintel-web/dist"
cp -a "${WEB_DEPS_WORK}/node_modules" "${STAGE_WEB}/opt/paintel-web/node_modules"

if [ ! -s "${STAGE_WEB}/opt/paintel-web/dist/index.js" ]; then
  echo "[build-deb] ERROR: /opt/paintel-web/dist/index.js missing!" >&2
  exit 1
fi

cp "${REPO_ROOT}/packaging/paintel-web/paintel-web.env" "${STAGE_WEB}/etc/paintel/paintel-web.env"
cp "${REPO_ROOT}/packaging/paintel-web/paintel-web.service" "${STAGE_WEB}/usr/lib/systemd/system/paintel-web.service"
cp "${REPO_ROOT}/packaging/paintel-web/paintel-web-updater.path" "${STAGE_WEB}/usr/lib/systemd/system/paintel-web-updater.path"
cp "${REPO_ROOT}/packaging/paintel-web/paintel-web-updater.service" "${STAGE_WEB}/usr/lib/systemd/system/paintel-web-updater.service"
cp "${REPO_ROOT}/packaging/paintel-web/paintel-web-apply-update.sh" "${STAGE_WEB}/usr/lib/paintel/paintel-web-apply-update.sh"
cp "${REPO_ROOT}/packaging/paintel-web/debian/conffiles" "${STAGE_WEB}/DEBIAN/conffiles"
cp "${REPO_ROOT}/packaging/paintel-web/debian/postinst" "${STAGE_WEB}/DEBIAN/postinst"
cp "${REPO_ROOT}/packaging/paintel-web/debian/prerm" "${STAGE_WEB}/DEBIAN/prerm"
cp "${REPO_ROOT}/packaging/paintel-web/debian/postrm" "${STAGE_WEB}/DEBIAN/postrm"

WEB_INSTALLED_KB="$(du -sk "${STAGE_WEB}" | cut -f1)"

sed -e "s/@DEB_VERSION@/${WEB_DEB_VERSION}/g" \
    -e "s/@DEB_ARCH@/${DEB_ARCH}/g" \
    -e "s/@INSTALLED_SIZE@/${WEB_INSTALLED_KB}/g" \
    "${REPO_ROOT}/packaging/paintel-web/debian/control.in" > "${STAGE_WEB}/DEBIAN/control"

normalize_stage_permissions "${STAGE_WEB}"
assert_max_95mb "${STAGE_WEB}"

WEB_DEB_OUT="${DIST_DEB}/paintel-web_${WEB_DEB_VERSION}_${DEB_ARCH}.deb"
dpkg-deb --build --root-owner-group "${STAGE_WEB}" "${WEB_DEB_OUT}"
assert_max_95mb "${WEB_DEB_OUT}"

# =============================================================================
# 3. Generate Flat LAN APT Repository Index (Packages + Packages.gz)
# =============================================================================
if command -v dpkg-scanpackages >/dev/null 2>&1; then
  (
    cd "${DIST_DEB}"
    dpkg-scanpackages --multiversion . /dev/null > Packages
    gzip -9c Packages > Packages.gz
  )
fi

echo "[build-deb] Complete:"
ls -lh "${DIST_DEB}"/*.deb
