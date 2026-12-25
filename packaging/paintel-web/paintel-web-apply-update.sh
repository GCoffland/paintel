#!/bin/sh
set -eu

PKG="paintel-web"
STATE_DIR="/var/lib/paintel"
TRIGGER_FILE="/var/lib/paintel/trigger-update-web.json"
STATUS_FILE="${STATE_DIR}/status-update-web.json"
LOCK_FILE="/run/paintel-apt-update.lock"

mkdir -p "${STATE_DIR}"

TRIGGER_META=""
if [ -f "${TRIGGER_FILE}" ]; then
  TRIGGER_META="$(cat "${TRIGGER_FILE}" 2>/dev/null || true)"
fi
rm -f "/var/lib/paintel/trigger-update-web.json"

STARTED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
BEFORE_VER="$(dpkg-query -W -f='${Version}' "${PKG}" 2>/dev/null || printf 'unknown')"

write_status() {
  STATE_VAL="$1"
  MSG_VAL="$2"
  FINISHED_VAL="$3"
  INSTALLED_VAL="$4"
  LOG_FILE_PATH="$5"

  /usr/bin/node - "${STATUS_FILE}" "${PKG}" "${STATE_VAL}" "${BEFORE_VER}" "${STARTED_AT}" "${FINISHED_VAL}" "${INSTALLED_VAL}" "${MSG_VAL}" "${LOG_FILE_PATH}" "${TRIGGER_META}" <<'EOF'
const fs = require('node:fs');
const [
  statusFile,
  pkg,
  state,
  beforeVer,
  startedAt,
  finishedAt,
  installedVer,
  message,
  logFilePath,
  triggerMeta,
] = process.argv.slice(2);

let fromVersion = beforeVer || null;
let toVersion = null;
try {
  if (triggerMeta) {
    const parsed = JSON.parse(triggerMeta);
    if (parsed && typeof parsed.from_version === 'string' && parsed.from_version) {
      fromVersion = parsed.from_version;
    }
    if (parsed && typeof parsed.to_version === 'string' && parsed.to_version) {
      toVersion = parsed.to_version;
    }
  }
} catch {}

let logTail = '';
try {
  if (logFilePath && fs.existsSync(logFilePath)) {
    const raw = fs.readFileSync(logFilePath, 'utf8');
    const lines = raw.trim().split(/\r?\n/);
    logTail = lines.slice(-25).join('\n').slice(-2000);
  }
} catch {}

const payload = {
  package_name: pkg,
  state,
  from_version: fromVersion,
  to_version: toVersion,
  installed_version: installedVer || null,
  started_at: startedAt,
  finished_at: finishedAt || null,
  message,
  log_tail: logTail || null,
};

const tmpPath = `${statusFile}.tmp`;
fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', { mode: 0o644 });
fs.renameSync(tmpPath, statusFile);
EOF
  chmod 0644 "${STATUS_FILE}" 2>/dev/null || true
}

TMP_LOG="$(mktemp)"
cleanup() {
  rm -f "${TMP_LOG}"
}
trap cleanup EXIT

write_status "running" "Refreshing APT repository index and upgrading ${PKG}..." "" "${BEFORE_VER}" ""

run_apt_upgrade() {
  DEBIAN_FRONTEND=noninteractive apt-get \
    -o DPkg::Lock::Timeout=120 \
    update >>"${TMP_LOG}" 2>&1
  DEBIAN_FRONTEND=noninteractive apt-get \
    -o DPkg::Lock::Timeout=120 \
    -o Dpkg::Options::=--force-confdef \
    -o Dpkg::Options::=--force-confold \
    install -y --only-upgrade paintel-web >>"${TMP_LOG}" 2>&1
}

RC=0
if command -v flock >/dev/null 2>&1; then
  (
    flock -w 180 9
    run_apt_upgrade
  ) 9>"${LOCK_FILE}" || RC=$?
else
  run_apt_upgrade || RC=$?
fi

FINISHED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
AFTER_VER="$(dpkg-query -W -f='${Version}' "${PKG}" 2>/dev/null || printf '%s' "${BEFORE_VER}")"

if [ "${RC}" -eq 0 ]; then
  write_status "succeeded" "Upgraded ${PKG} (${BEFORE_VER} -> ${AFTER_VER})." "${FINISHED_AT}" "${AFTER_VER}" "${TMP_LOG}"
  exit 0
else
  write_status "failed" "APT upgrade for ${PKG} exited with code ${RC}." "${FINISHED_AT}" "${AFTER_VER}" "${TMP_LOG}"
  exit "${RC}"
fi
