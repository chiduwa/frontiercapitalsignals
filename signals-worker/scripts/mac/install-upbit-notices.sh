#!/bin/bash
# Installs the Upbit notice-board watch on this Mac (Upbit refuses the Oracle host). Every 60 seconds while the Mac is
# awake it reads Upbit's notices and pushes a new KRW listing to ntfy at notice time, with the lab's history.
# Usage: bash install-upbit-notices.sh <ntfy-topic>        Remove: bash install-upbit-notices.sh --remove
set -euo pipefail
LABEL=com.chiduwa.fcs-upbit-notices
DIR="$HOME/Library/Application Support/fcs-event-watch"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
if [ "${1:-}" = "--remove" ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"; echo "removed $LABEL (data left in $DIR)"; exit 0
fi
TOPIC="${1:?usage: install-upbit-notices.sh <ntfy-topic>}"
NODE="$(command -v node)"; [ -n "$NODE" ] || { echo "node not found"; exit 1; }
HERE="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$DIR/data" "$HOME/Library/LaunchAgents"
cp "$HERE/event-watch.mjs" "$DIR/event-watch.mjs"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$DIR/event-watch.mjs</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>EVENT_SOURCES</key><string>upbit-notices</string>
    <key>EVENT_DATA_DIR</key><string>$DIR/data</string>
    <key>NTFY_TOPIC</key><string>$TOPIC</string>
  </dict>
  <key>StartInterval</key><integer>60</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$DIR/watch.log</string>
  <key>StandardErrorPath</key><string>$DIR/watch.log</string>
</dict></plist>
PL
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
sleep 3; tail -n 3 "$DIR/watch.log" 2>/dev/null || true
echo "installed $LABEL: first run records the current notices without pushing; log $DIR/watch.log"
