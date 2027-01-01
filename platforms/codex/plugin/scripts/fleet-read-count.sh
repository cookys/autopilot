#!/usr/bin/env bash
# Count `fleet` invocations by subcommand. Puts a logging shim first on PATH (it records argv, then execs the
# real fleet), so a seat or a replay can see how many hub reads one turn costs.
#   fleet-read-count.sh start [LOG]   print the shim dir and log path (eval-able: export PATH=...;)
#   fleet-read-count.sh run [--log F] -- CMD...   run CMD with the shim on PATH, then print totals
#   fleet-read-count.sh report LOG    print totals by subcommand from a log
set -u
mode="${1:-}"; shift || true
report() { awk '{k=$1; if ($1=="task"||$1=="tasks"||$1=="pm"||$1=="patrol") k=$1" "$2; c[k]++; t++} END {for (k in c) printf "%6d  fleet %s\n", c[k], k; printf "%6d  TOTAL\n", t}' "$1" | sort -rn; }
make_shim() {
  local dir="$1" log="$2" real
  real="$(PATH="${PATH//$dir:/}" command -v fleet || true)"
  [ -n "$real" ] || { echo "fleet-read-count: no real fleet on PATH" >&2; return 1; }
  cat > "$dir/fleet" <<SHIM
#!/bin/sh
printf '%s\n' "\$*" >> "$log"
exec "$real" "\$@"
SHIM
  chmod 755 "$dir/fleet"
}
# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
_fc_self_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -r "$_fc_self_dir/lib/fast-tmp.sh" ] && . "$_fc_self_dir/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true
case "$mode" in
  start)
    log="${1:-${TMPDIR:-/tmp}/fleet-read-count.$$.log}"
    dir="$(mktemp -d "${TMPDIR:-/tmp}/fleet-shim.XXXXXX")"
    make_shim "$dir" "$log" || exit 1
    : > "$log"
    echo "export PATH=\"$dir:\$PATH\" "
    ;;
  run)
    log="${TMPDIR:-/tmp}/fleet-read-count.$$.log"
    if [ "${1:-}" = "--log" ]; then log="$2"; shift 2; fi
    [ "${1:-}" = "--" ] && shift
    dir="$(mktemp -d "${TMPDIR:-/tmp}/fleet-shim.XXXXXX")"
    make_shim "$dir" "$log" || exit 1
    : > "$log"
    PATH="$dir:$PATH" "$@"; rc=$?
    report "$log"; rm -rf "$dir"; exit $rc
    ;;
  report) report "${1:?log}" ;;
  *) echo "usage: $0 start [LOG] | run [--log F] -- CMD... | report LOG" >&2; exit 2 ;;
esac
