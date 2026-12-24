#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG_DIR="${HOME}/.config/rex"
INSTALL_DIR="${CONFIG_DIR}/webpush"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST_LABEL="com.local.rex-mobile-notify"
PLIST_PATH="${LAUNCH_AGENTS_DIR}/${PLIST_LABEL}.plist"
LOG_PATH="${HOME}/Library/Logs/rex-mobile-notify.log"

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "Error: node was not found in PATH." >&2
  exit 1
fi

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

cp "${REPO_DIR}/package.json" "${INSTALL_DIR}/package.json"
cp "${REPO_DIR}/src/lib.mjs" "${INSTALL_DIR}/src/lib.mjs"
cp "${REPO_DIR}/src/send.mjs" "${INSTALL_DIR}/src/send.mjs"
cp "${REPO_DIR}/src/server.mjs" "${INSTALL_DIR}/src/server.mjs"
cp "${REPO_DIR}/public/index.html" "${INSTALL_DIR}/public/index.html"
cp "${REPO_DIR}/public/manifest.json" "${INSTALL_DIR}/public/manifest.json"
cp "${REPO_DIR}/public/sw.js" "${INSTALL_DIR}/public/sw.js"
cp "${REPO_DIR}/public/icon.svg" "${INSTALL_DIR}/public/icon.svg"
cp "${REPO_DIR}/lua/mobile-notify.lua" "${CONFIG_DIR}/mobile-notify.lua"

npm install --prefix "${INSTALL_DIR}" --omit=dev --no-audit --no-fund

REX_ICNS="/Applications/Rex.app/Contents/Resources/App Icon.icns"
if [[ -f "${REX_ICNS}" ]] && command -v sips >/dev/null 2>&1; then
  sips -s format png -z 192 192 "${REX_ICNS}" --out "${INSTALL_DIR}/public/icon-192.png" >/dev/null
  sips -s format png -z 512 512 "${REX_ICNS}" --out "${INSTALL_DIR}/public/icon-512.png" >/dev/null
fi

cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${REX_BIN}</string>
    <string>do</string>
    <string>${CONFIG_DIR}/mobile-notify.lua</string>
    <string>--all</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>REX_NODE_BIN</key>
    <string>${NODE_BIN}</string>
    <key>REX_WEBPUSH_SEND</key>
    <string>${INSTALL_DIR}/src/send.mjs</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${LOG_PATH}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_PATH}</string>
</dict>
</plist>
EOF

UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}" "${PLIST_PATH}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "${PLIST_PATH}"

echo "Installed and started ${PLIST_LABEL}."
echo "Next: pair your phone by running:"
echo "  npm --prefix \"${INSTALL_DIR}\" run pair"
echo "  tailscale serve --bg --https=8444 http://127.0.0.1:8798"
