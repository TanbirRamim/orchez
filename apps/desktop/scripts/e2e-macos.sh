#!/bin/bash
# End-to-end check of a built Orchez .dmg on macOS, the way a user gets it. Needs an
# unlocked screen: a locked session holds every first launch of an unsigned app.
#
#   scripts/e2e-macos.sh path/to/Orchez_x.y.z_aarch64.dmg
#
# 1. Copies the dmg with a browser's quarantine flag, installs Orchez.app to /Applications.
# 2. Opens it from Finder (a terminal `open` would hand it the terminal's PATH). macOS shows
#    "Orchez Not Opened": click Done, then System Settings > Privacy & Security > Open Anyway.
# 3. Waits for the engine and the window, prints start time and memory.
# 4. Quits through the app menu and checks that no process, port or temp folder is left.
# The state goes to a throwaway ORCHEZ_HOME on port 4391, so a real ~/.orchez is untouched.
set -euo pipefail
DMG="${1:?usage: e2e-macos.sh <dmg>}"
WORK="$(mktemp -d /tmp/orchez-e2e-XXXX)"
LOG="$HOME/Library/Logs/com.tanbirramim.orchez/orchez.log"
APP=/Applications/Orchez.app

cp "$DMG" "$WORK/Orchez.dmg"
xattr -w com.apple.quarantine "0083;$(printf %x "$(date +%s)");Safari;" "$WORK/Orchez.dmg"
MNT="$(hdiutil attach -nobrowse -readonly "$WORK/Orchez.dmg" | awk -F'\t' '/Volumes/{print $NF}')"
rm -rf "$APP"
ditto "$MNT/Orchez.app" "$APP"
hdiutil detach "$MNT" -quiet
# Finder keeps the flag when it copies from a quarantined image; ditto does not.
xattr -w com.apple.quarantine "0083;$(printf %x "$(date +%s)");Safari;" "$APP"
codesign --verify --deep --strict "$APP" && echo "signature: valid (ad-hoc)"

launchctl setenv ORCHEZ_HOME "$WORK/home"
launchctl setenv ORCHEZ_PORT 4391
trap 'launchctl unsetenv ORCHEZ_HOME; launchctl unsetenv ORCHEZ_PORT' EXIT
: >"$LOG" 2>/dev/null || true
START=$(python3 -c 'import time;print(int(time.time()*1000))')
osascript -e "tell application \"Finder\" to open POSIX file \"$APP\""
echo "If macOS says \"Orchez Not Opened\": Done, then System Settings > Privacy & Security > Open Anyway."
until grep -q 'page loaded: http://127.0.0.1' "$LOG" 2>/dev/null || grep -q '"phase":"ready"' "$LOG" 2>/dev/null; do sleep 0.5; done
READY=$(grep -m1 '"phase":"ready"' "$LOG" | cut -d' ' -f1)
echo "engine ready $((READY - START)) ms after the Finder open (includes any Gatekeeper wait)"
sleep 15
PIDS=$(pgrep -f "$APP/Contents/MacOS" | tr '\n' ',' | sed 's/,$//')
ps -o pid=,rss=,comm= -p "$PIDS"
echo "app + engine RSS: $(ps -o rss= -p "$PIDS" | awk '{s+=$1} END {print int(s/1024)}') MiB (plus WebKit processes)"
curl -fsS http://127.0.0.1:4391/api/health && echo

osascript -e 'tell application "Orchez" to quit'
until ! pgrep -f "$APP/Contents/MacOS" >/dev/null; do sleep 0.5; done
if lsof -nP -iTCP:4391 -sTCP:LISTEN >/dev/null; then echo "FAIL: port 4391 still open"; exit 1; fi
find "${TMPDIR:-/tmp}" -maxdepth 1 \( -name 'orchez-card-*' -o -name 'orchez-codex-*' -o -name 'orchez-agy-*' \) -newer "$WORK/Orchez.dmg" | grep . && { echo "FAIL: temp folders left"; exit 1; }
tail -3 "$LOG"
echo "PASS: quit left no process, port or temp folder"
