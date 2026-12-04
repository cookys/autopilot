#!/usr/bin/env bash
# Install the user timer for scripts/ls-observe.sh.
# Idempotent. --dry-run prints actions. --uninstall removes the units.
# Does not embed a real home path. The unit's EnvironmentFile line is the
# env file this script writes (XDG_CONFIG_HOME or ~/.config). ExecStart is
# the resolved script path, not a shell snippet systemd would expand.
# LS_OBSERVE_OUT is the PM log dir when --pm-log-dir or LS_PM_LOG_DIR is set,
# otherwise the XDG state path. The resolved path is printed.
set -euo pipefail

DRY=0
UNINSTALL=0
PM_LOG_DIR="${LS_PM_LOG_DIR:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --pm-log-dir)
      PM_LOG_DIR="${2:-}"
      if [ -z "$PM_LOG_DIR" ]; then
        echo "missing path after --pm-log-dir" >&2
        exit 2
      fi
      shift 2
      ;;
    -h|--help)
      echo "usage: install-ls-observe-timer.sh [--dry-run] [--uninstall] [--pm-log-dir <path>]"
      exit 0
      ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
DEST="$CONFIG_HOME/systemd/user"
ENV_DIR="$CONFIG_HOME/autopilot"
ENV_FILE="$ENV_DIR/ls-observe.env"
SCRIPT="$HERE/ls-observe.sh"
UNITS=(ls-observe.service ls-observe.timer)

if [ -n "$PM_LOG_DIR" ]; then
  OUT_PATH="${PM_LOG_DIR%/}/ls-observe.tsv"
else
  STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}"
  OUT_PATH="$STATE_HOME/autopilot/ls-observe.tsv"
fi

if [ "$UNINSTALL" = 1 ]; then
  if [ "$DRY" = 1 ]; then
    echo "would disable --now ls-observe.timer"
    for u in "${UNITS[@]}"; do echo "would remove $DEST/$u"; done
    echo "would daemon-reload"
    exit 0
  fi
  systemctl --user disable --now ls-observe.timer >/dev/null 2>&1 || true
  for u in "${UNITS[@]}"; do rm -f "$DEST/$u"; done
  systemctl --user daemon-reload
  echo "uninstalled ls-observe timer"
  exit 0
fi

if [ "$DRY" = 1 ]; then
  for u in "${UNITS[@]}"; do echo "would copy $HERE/systemd/$u -> $DEST/$u"; done
  echo "would write $ENV_FILE"
  echo "would set EnvironmentFile=$ENV_FILE"
  echo "would set ExecStart=$SCRIPT"
  echo "would set LS_OBSERVE_OUT=$OUT_PATH"
  echo "ls-observe destination: $OUT_PATH"
  echo "would daemon-reload"
  echo "would enable --now ls-observe.timer"
  exit 0
fi

mkdir -p "$DEST" "$ENV_DIR"
printf 'LS_OBSERVE_OUT=%s\n' "$OUT_PATH" > "$ENV_FILE"
node -e '
  const fs = require("fs");
  let s = fs.readFileSync(process.argv[1], "utf8");
  if (!s.includes("@ENV_FILE@") || !s.includes("@SCRIPT@")) {
    console.error("unit template missing @ENV_FILE@ or @SCRIPT@");
    process.exit(1);
  }
  s = s.replaceAll("@ENV_FILE@", process.argv[2]).replaceAll("@SCRIPT@", process.argv[3]);
  fs.writeFileSync(process.argv[4], s);
' "$HERE/systemd/ls-observe.service" "$ENV_FILE" "$SCRIPT" "$DEST/ls-observe.service"
cp "$HERE/systemd/ls-observe.timer" "$DEST/ls-observe.timer"
systemctl --user daemon-reload
systemctl --user enable --now ls-observe.timer
echo "ls-observe destination: $OUT_PATH"
echo "installed ls-observe timer"
