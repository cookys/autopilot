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
exec node "$HERE/gate-prune.js" "$@"