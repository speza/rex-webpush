#!/usr/bin/env bash
set -euo pipefail

PLIST_LABEL="com.local.rex-mobile-notify"
PLIST_PATH="${HOME}/Library/LaunchAgents/${PLIST_LABEL}.plist"
UID_NUM="$(id -u)"

launchctl bootout "gui/${UID_NUM}" "${PLIST_PATH}" 2>/dev/null || true
rm -f "${PLIST_PATH}"

echo "Stopped and removed ${PLIST_LABEL}."
echo "Your local keys and scripts remain in ${HOME}/.config/rex if you want to remove them too."
