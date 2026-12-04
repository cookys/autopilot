#!/usr/bin/env bash
# Install the user timer for scripts/ls-observe.sh.
# Idempotent. --dry-run prints actions. --uninstall removes the units.
# Does not embed a real home path; destination is $XDG_CONFIG_HOME or ~/.config.
set -euo pipefail

DRY=0
UNINSTALL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help)
      echo "usage: install-ls-observe-timer.sh [--dry-run] [--uninstall]"
      exit 0
      ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNITS=(ls-observe.service ls-observe.timer)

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
  echo "would daemon-reload"
  echo "would enable --now ls-observe.timer"
  exit 0
fi

mkdir -p "$DEST"
ENV_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/autopilot"
mkdir -p "$ENV_DIR"
# Generated on install. The committed unit reads LS_OBSERVE_SCRIPT from this file.
printf 'LS_OBSERVE_SCRIPT=%s\n' "$HERE/ls-observe.sh" > "$ENV_DIR/ls-observe.env"
for u in "${UNITS[@]}"; do
  cp "$HERE/systemd/$u" "$DEST/$u"
done
systemctl --user daemon-reload
systemctl --user enable --now ls-observe.timer
echo "installed ls-observe timer"
