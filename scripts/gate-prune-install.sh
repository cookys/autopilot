#!/usr/bin/env bash
# Install the daily systemd user timer at 00:15 UTC. fleet schedule accepts wakeup notes,
# not commands, so it cannot directly run gate-prune-daily.sh.
# Usage: bash scripts/gate-prune-install.sh [--dry-run]
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
case "${1:-}" in
  '') ;;
  --dry-run) printf 'gate-prune-install: would install and enable systemd user timer at 00:15 UTC for %s\n' "$repo/scripts/gate-prune-daily.sh"; exit 0 ;;
  *) printf 'usage: bash scripts/gate-prune-install.sh [--dry-run]\n' >&2; exit 2 ;;
esac
[ "$#" -le 1 ] || { printf 'unexpected arguments\n' >&2; exit 2; }
mkdir -p "$unit_dir"
# systemd unit quoting: escape backslashes and quotes in the repository path.
script_path="${repo//\\/\\\\}/scripts/gate-prune-daily.sh"
script_path="${script_path//\"/\\\"}"
script_path="${script_path//%/%%}"
cat > "$unit_dir/gate-prune-daily.service" <<UNIT
[Unit]
Description=Daily gate pruning
[Service]
Type=oneshot
ExecStart=/usr/bin/env bash "$script_path"
UNIT
cat > "$unit_dir/gate-prune-daily.timer" <<'UNIT'
[Unit]
Description=Daily gate pruning timer
[Timer]
OnCalendar=*-*-* 00:15:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now gate-prune-daily.timer
printf 'gate-prune-install: installed and enabled systemd user timer at 00:15 UTC for %s\n' "$repo/scripts/gate-prune-daily.sh"
