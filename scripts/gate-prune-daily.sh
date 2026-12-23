#!/usr/bin/env bash
# gate-prune-daily.sh — daily wrapper for scripts/gate-prune.js: the 14-day gate readout with automatic prune
# (disable + one delete-code ticket per hit gate), run by the systemd user timer at 00:15 UTC.
#
# Usage: bash scripts/gate-prune-daily.sh [--dry-run] [--now <ISO>] [--registry <file>] [--events <file>] [--tp-file <file>]
#                            [--fleet-bin <bin>] [--state-dir <dir>]
# All flags pass through to scripts/gate-prune.js; the default state dir is ${XDG_STATE_HOME:-~/.local/state}/autopilot
# (gate-events.jsonl in, gate-prune-daily.log / gate-prune-opened.tsv / gate-prune-tp.tsv out). This script installs
# no timer: install it with bash scripts/gate-prune-install.sh.
# Exit: passes the child's exit code through (0 ok, 2 usage, 3 write/ticket failure).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# systemd user units start with a minimal PATH that may not contain node; gate-prune-install.sh
# bakes the install-time node directory into the unit. If node still cannot be found here, say so
# instead of letting `exec node` die with a bare 127.
node_path="$(command -v node || true)"
if [ -z "$node_path" ] || [ ! -x "$node_path" ]; then
  printf 'gate-prune-daily: node not found on PATH (command -v node); install node or reinstall the timer so its PATH includes the node directory\n' >&2
  exit 127
fi
if [ "${1:-}" = '--dry-run' ]; then
  printf 'gate-prune-daily: using node %s\n' "$node_path"
fi
exec "$node_path" "$HERE/gate-prune.js" "$@"