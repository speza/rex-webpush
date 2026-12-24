#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG_DIR="${HOME}/.config/rex"
INSTALL_DIR="${CONFIG_DIR}/webpush"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST_LABEL="com.local.rex-mobile-notify"
PLIST_PATH="${LAUNCH_AGENTS_DIR}/${PLIST_LABEL}.plist"
LOG_PATH="${HOME}/Library/Logs/rex-mobile-notify.log"

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  s="${s//\'/&apos;}"
  printf '%s' "${s}"
}

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node was not found in PATH." >&2
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm was not found in PATH." >&2
  exit 1
fi

# Resolve real Mach-O binary so version-manager shims work under launchd minimal PATH
NODE_BIN="$(node -p 'process.execPath')"

REX_BIN="$(command -v rex || true)"
DEFAULT_REX_BIN="${HOME}/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"
if [[ -z "${REX_BIN}" && -x "${DEFAULT_REX_BIN}" ]]; then
  REX_BIN="${DEFAULT_REX_BIN}"
fi
if [[ -z "${REX_BIN}" ]]; then
  echo "Error: rex CLI was not found. Make sure Rex is installed." >&2
  exit 1
fi

mkdir -p "${INSTALL_DIR}/src" "${INSTALL_DIR}/public" "${LAUNCH_AGENTS_DIR}"
chmod 700 "${INSTALL_DIR}"
for secret_file in "${INSTALL_DIR}/vapid.json" "${INSTALL_DIR}/subscriptions.json"; do
  if [[ -f "${secret_file}" ]]; then
    chmod 600 "${secret_file}"
  fi
done

if [[ "${REPO_DIR}" != "${INSTALL_DIR}" ]]; then
  cp "${REPO_DIR}/package.json" "${INSTALL_DIR}/package.json"
  if [[ -f "${REPO_DIR}/package-lock.json" ]]; then
    cp "${REPO_DIR}/package-lock.json" "${INSTALL_DIR}/package-lock.json"
  fi
  cp "${REPO_DIR}/src/lib.mjs" "${INSTALL_DIR}/src/lib.mjs"
  cp "${REPO_DIR}/src/send.mjs" "${INSTALL_DIR}/src/send.mjs"
  cp "${REPO_DIR}/src/server.mjs" "${INSTALL_DIR}/src/server.mjs"
  cp "${REPO_DIR}/public/index.html" "${INSTALL_DIR}/public/index.html"
  cp "${REPO_DIR}/public/manifest.json" "${INSTALL_DIR}/public/manifest.json"
  cp "${REPO_DIR}/public/sw.js" "${INSTALL_DIR}/public/sw.js"
  cp "${REPO_DIR}/public/icon.svg" "${INSTALL_DIR}/public/icon.svg"
fi
cp "${REPO_DIR}/lua/mobile-notify.lua" "${CONFIG_DIR}/mobile-notify.lua"

if [[ -f "${INSTALL_DIR}/package-lock.json" ]]; then
  npm ci --prefix "${INSTALL_DIR}" --omit=dev --no-audit --no-fund
else
  npm install --prefix "${INSTALL_DIR}" --omit=dev --no-audit --no-fund
fi

for rex_icns in \
  "/Applications/Rex.app/Contents/Resources/App Icon.icns" \
  "${HOME}/Applications/Rex.app/Contents/Resources/App Icon.icns"; do
  if [[ -f "${rex_icns}" ]] && command -v sips >/dev/null 2>&1; then
    sips -s format png -z 192 192 "${rex_icns}" --out "${INSTALL_DIR}/public/icon-192.png" >/dev/null
    sips -s format png -z 512 512 "${rex_icns}" --out "${INSTALL_DIR}/public/icon-512.png" >/dev/null
    break
  fi
done

XML_LABEL="$(xml_escape "${PLIST_LABEL}")"
XML_REX_BIN="$(xml_escape "${REX_BIN}")"
XML_LUA_PATH="$(xml_escape "${CONFIG_DIR}/mobile-notify.lua")"
XML_NODE_BIN="$(xml_escape "${NODE_BIN}")"
XML_SEND_PATH="$(xml_escape "${INSTALL_DIR}/src/send.mjs")"
XML_LOG_PATH="$(xml_escape "${LOG_PATH}")"

cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${XML_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${XML_REX_BIN}</string>
    <string>do</string>
    <string>${XML_LUA_PATH}</string>
    <string>--all</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>REX_NODE_BIN</key>
    <string>${XML_NODE_BIN}</string>
    <key>REX_WEBPUSH_SEND</key>
    <string>${XML_SEND_PATH}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${XML_LOG_PATH}</string>
  <key>StandardErrorPath</key>
  <string>${XML_LOG_PATH}</string>
</dict>
</plist>
EOF

if command -v plutil >/dev/null 2>&1; then
  plutil -lint "${PLIST_PATH}" >/dev/null
fi

UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}" "${PLIST_PATH}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "${PLIST_PATH}"

echo "Installed and started ${PLIST_LABEL}."
echo "Next: pair your phone by running:"
echo "  npm --prefix \"${INSTALL_DIR}\" run pair"
echo "  tailscale serve --bg --https=8444 http://127.0.0.1:8798"
