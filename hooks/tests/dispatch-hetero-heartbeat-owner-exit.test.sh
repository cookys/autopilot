#!/usr/bin/env bash
# heartbeat_loop exits on its own once DETACH_SELF_PID is dead (01M9KSZG5A: orphaned beats
# reparented to pid 1 ran for days). Extracts the function from dispatch-hetero.sh and runs it
# with a no-op run-ledger; a live owner keeps it beating, a dead owner ends it.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
fail=0; pass=0
ok() { pass=$((pass+1)); }
bad() { echo "FAIL [heartbeat-owner-exit] $1"; fail=$((fail+1)); }
FN="$(awk '/^heartbeat_loop\(\) \{/{f=1} f{print} f&&/^\}/{exit}' "$ROOT/scripts/dispatch-hetero.sh")"
[ -n "$FN" ] || { echo "FAIL [heartbeat-owner-exit] heartbeat_loop not found"; exit 1; }
mkdir -p "$TMP/bin"; printf '#!/usr/bin/env bash\necho beat >> "%s/beats"\n' "$TMP" > "$TMP/bin/run-ledger.sh"
run_loop() { # owner_pid timeout_s
  ( SELF_DIR="$TMP/bin" LEDGER=x RUN_ID=x STAGE=x DETACH_GEN=1 DETACH_NONCE=n DETACH_SELF_PID="$1" HEARTBEAT_SECS=1
    eval "$FN"; heartbeat_loop ) &
  local pid=$!
  local rc=0 deadline=$((SECONDS+$2)) fd
  coproc _NSLEEP { sleep 86400; } || return 1
  fd=${_NSLEEP[0]}
  while :; do
    kill -0 "$pid" 2>/dev/null || break
    [ $((deadline - SECONDS)) -gt 0 ] || { rc=1; break; }
    read -t 1 -u "$fd" _ || true
  done
  exec {fd}<&-; kill "$COPROC_PID" 2>/dev/null; wait "$COPROC_PID" 2>/dev/null
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  return "$rc"
}
# 1. dead owner: the loop ends within a few seconds and never beats.
sleep 0 & dead=$!; wait "$dead"
rm -f "$TMP/beats"
if run_loop "$dead" 5; then ok; else bad "loop with dead owner did not exit within 5 s"; fi
[ ! -s "$TMP/beats" ] && ok || bad "dead owner still produced a beat"
# 2. live owner: the loop keeps running and beats (control: the exit is owner-driven).
sleep 30 & live=$!
rm -f "$TMP/beats"
if run_loop "$live" 3; then bad "loop with live owner exited early"; else ok; fi
[ -s "$TMP/beats" ] && ok || bad "live owner produced no beat"
kill "$live" 2>/dev/null; wait "$live" 2>/dev/null
if [ "$fail" -eq 0 ]; then echo "PASS [heartbeat-owner-exit] $pass assertions"; else echo "FAIL [heartbeat-owner-exit] $pass passed, $fail failed"; exit 1; fi
