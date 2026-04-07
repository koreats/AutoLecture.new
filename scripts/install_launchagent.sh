#!/bin/zsh
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
PROJECT_ROOT=$(cd "$SCRIPT_DIR/.." && pwd)
PLIST_PATH="$HOME/Library/LaunchAgents/com.autolecture.scheduler.plist"
NODE_BIN="${AUTOLECTURE_NODE_BIN:-/opt/homebrew/bin/node}"
RUNNER_PATH="${AUTOLECTURE_RUNNER_PATH:-$HOME/.local/bin/autolecture-launchd-runner.js}"
HOME_ROOT="${AUTOLECTURE_HOME_ROOT:-$HOME/.autolecture}"
LOG_DIR="$HOME_ROOT/launchd"
REPORT_DIR="$HOME_ROOT/reports"

read_plist_value() {
  local key="$1"
  local fallback="$2"

  if [[ -f "$PLIST_PATH" ]]; then
    /usr/libexec/PlistBuddy -c "Print :StartCalendarInterval:$key" "$PLIST_PATH" 2>/dev/null || printf '%s\n' "$fallback"
  else
    printf '%s\n' "$fallback"
  fi
}

WEEKDAY="${AUTOLECTURE_WEEKDAY:-$(read_plist_value Weekday 1)}"
HOUR="${AUTOLECTURE_HOUR:-$(read_plist_value Hour 20)}"
MINUTE="${AUTOLECTURE_MINUTE:-$(read_plist_value Minute 34)}"

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR" "$REPORT_DIR"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.autolecture.scheduler</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${RUNNER_PATH}</string>
    <string>--project-root=${PROJECT_ROOT}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${HOME}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Weekday</key>
    <integer>${WEEKDAY}</integer>
    <key>Hour</key>
    <integer>${HOUR}</integer>
    <key>Minute</key>
    <integer>${MINUTE}</integer>
  </dict>
  <key>RunAtLoad</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/stderr.log</string>
</dict>
</plist>
EOF

plutil -lint "$PLIST_PATH" >/dev/null
launchctl bootout "gui/$(id -u)" "$PLIST_PATH" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
launchctl enable "gui/$(id -u)/com.autolecture.scheduler"

printf 'Installed %s\n' "$PLIST_PATH"
launchctl print "gui/$(id -u)/com.autolecture.scheduler" | sed -n '1,80p'
