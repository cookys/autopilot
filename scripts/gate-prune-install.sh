#!/usr/bin/env bash
# Install the daily systemd user timer at 00:15 UTC. fleet schedule accepts wakeup notes,
# not commands, so it cannot directly run gate-prune-daily.sh.
# Usage: bash scripts/gate-prune-install.sh [--dry-run]
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
case "${1:-}" in
  '') ;;
  --dry-run) ;;
  *) printf 'usage: bash scripts/gate-prune-install.sh [--dry-run]\n' >&2; exit 2 ;;
esac
[ "$#" -le 1 ] || { printf 'unexpected arguments\n' >&2; exit 2; }
# systemd user units start with a minimal PATH that rarely contains node, so resolve the
# node the operator sees right now (command -v, verbatim: do not canonicalize, or a future
# versioned symlink would break) and bake its directory into the unit. Fail before writing
# anything or calling systemctl when node is missing or not executable.
node_path="$(command -v node || true)"
if [ -z "$node_path" ] || [ ! -x "$node_path" ]; then
  printf 'gate-prune-install: node not found on PATH (command -v node) or not executable; install node first\n' >&2
  exit 1
fi
if [ "${1:-}" = '--dry-run' ]; then
  printf 'gate-prune-install: would install and enable systemd user timer at 00:15 UTC for %s\n' "$repo/scripts/gate-prune-daily.sh"
  printf 'gate-prune-install: would use node %s\n' "$node_path"
  exit 0
fi
node_dir="$(dirname -- "$node_path")"
mkdir -p "$unit_dir"
# systemd unit quoting: escape backslashes and quotes in the repository path.
script_path="${repo//\\/\\\\}/scripts/gate-prune-daily.sh"
script_path="${script_path//\"/\\\"}"
script_path="${script_path//%/%%}"
# Same escaping for the node directory baked into the unit's PATH.
unit_path_dir="${node_dir//\\/\\\\}"
unit_path_dir="${unit_path_dir//\"/\\\"}"
unit_path_dir="${unit_path_dir//%/%%}"
cat > "$unit_dir/gate-prune-daily.service" <<UNIT
[Unit]
Description=Daily gate pruning
[Service]
Type=oneshot
Environment="PATH=$unit_path_dir:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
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
