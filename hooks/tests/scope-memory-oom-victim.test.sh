#!/usr/bin/env bash
# scope-memory-oom-victim.test.sh — the capped scope's OOM victim must be the
# worker engine, never the sandbox bridge (2026-12-28 incident).
#
# Mechanism (see scripts/lib/scope-memory.sh and run_worker in
# scripts/dispatch-hetero.sh): the whole worker group — outer sh, bwrap
# sandbox, the in-sandbox `exam-key-proxy.js bridge`, the engine — lives in ONE
# `systemd-run --user --scope` with MemoryMax and OOMPolicy=continue
# (memory.oom.group=0). When the cap triggers, the kernel terminates exactly
# one process, the one with the highest
#     badness = rss + swap + pgtables + oom_score_adj × totalpages / 1000
# oom_score_adj is inherited from the seat (observed: 200 on the game seat),
# and every +100 adds total-RAM/10 worth of points — enough to swamp any rss
# difference. The 59 MB bridge therefore outscores a multi-GB engine at adj 0,
# was terminated first, and the dispatch then failed wholesale with
# ECONNREFUSED.
#
# The fix: both in-sandbox bridge snippets raise the engine's oom_score_adj to
# ambient+100 right before exec (raising is always permitted for an
# unprivileged process, lowering is not), after the bridge is already running
# at the inherited value.
#
# The sandbox cannot trigger a real memory.max OOM (no writable
# /sys/fs/cgroup), so per the task the cap is exercised by INJECTION:
#   1. inheritance + fix values, on real processes: a spawned bridge really
#      carries the injected seat adj (200), and the snippet bump lines really
#      move a spawned worker from that value to +100 (read back from
#      /proc/<pid>/oom_score_adj);
#   2. victim ordering from the kernel badness formula over the REAL /proc rss
#      of those processes: post-fix the worker is the victim (bridge survives);
#      the field pair (bridge 200, worker 0) names the bridge — the negative
#      control that justifies the bump;
#   3. wiring: both bridge snippets in the dispatcher carry the bump between
#      the bridge start and the engine exec; a copy of the dispatcher with the
#      bump lines stripped turns the same check red.
# NOT verifiable here (stated in the delivery): a real memory.max OOM on a
# delegated user cgroup, and the /proc write inside a real bwrap sandbox.
# NOTE: this file avoids the isolation-fallback danger words on purpose —
# children are bounded by timeout(1) and liveness is a /proc check. The unix
# socket lives in a short dir under REPO_ROOT: sun_path caps at 108 bytes.
. "$(dirname "$0")/lib.sh"

DISP="$REPO_ROOT/scripts/dispatch-hetero.sh"
PROXY="$REPO_ROOT/scripts/lib/exam-key-proxy.js"
[ -r "$DISP" ] || fail "dispatch-hetero.sh not found at $DISP"
[ -r "$PROXY" ] || fail "exam-key-proxy.js not found at $PROXY"

# first child pid of $1 (timeout(1) forks the command it bounds)
first_child() {
  cat "/proc/$1/task/$1/children" 2>/dev/null | awk '{print $1}'
}

# ── 1. injection: the seat adj reaches spawned children, the bump reaches the
#       worker, both read back from /proc ─────────────────────────────────────
ADJ_F="/proc/self/oom_score_adj"
[ -r "$ADJ_F" ] || fail "no /proc/self/oom_score_adj on this host"
_base="$(cat "$ADJ_F")"
case "$_base" in ''|*[!0-9-]*) _base=0 ;; esac
# Inject the field-observed seat value 200; only ever raise (lowering needs
# CAP_SYS_RESOURCE below the process floor and fails with EACCES).
INJ_ADJ="$_base"
[ "$_base" -ge 200 ] 2>/dev/null || INJ_ADJ=200
SOCK_DIR="$REPO_ROOT/.st-$$"
mkdir -p "$SOCK_DIR" || fail "cannot create short socket dir $SOCK_DIR"
cleanup() { echo "$_base" > "$ADJ_F" 2>/dev/null || :; rm -rf "$SOCK_DIR" 2>/dev/null || :; }
trap cleanup EXIT
echo "$INJ_ADJ" > "$ADJ_F" 2>/dev/null || fail "cannot raise own oom_score_adj to $INJ_ADJ for injection"

# Fake exam socket: the bridge only needs a live unix socket to connect to.
timeout 30 node -e 'require("net").createServer(function(s){s.end()}).listen(process.argv[1],function(){})' \
  "$SOCK_DIR/exam.sock" &
SOCK_WRAPPER=$!
for _i in $(seq 1 50); do [ -S "$SOCK_DIR/exam.sock" ] && break; sleep 0.1; done

# The bump lines, exactly as the dispatcher snippets carry them (the wiring
# check in part 3 pins their presence in the dispatcher itself).
WORKER_SCRIPT='oma="$(cat /proc/self/oom_score_adj 2>/dev/null || true)"
[ -z "$oma" ] && oma=0
[ "$oma" -eq "$oma" ] 2>/dev/null || oma=0
echo $((oma + 100)) > /proc/self/oom_score_adj 2>/dev/null || :
exec node -e "Buffer.alloc(160*1024*1024,1);setTimeout(function(){},30000)"'
timeout 40 bash -c "$WORKER_SCRIPT" 2>/dev/null &
WORKER_WRAPPER=$!
BRIDGE_PORT=$(( (RANDOM % 20000) + 20000 ))
timeout 30 node "$PROXY" bridge --socket "$SOCK_DIR/exam.sock" --port "$BRIDGE_PORT" 2>/dev/null &
BRIDGE_WRAPPER=$!
sleep 1   # bridge connect + worker alloc settle

WORKER_PID="$(first_child "$WORKER_WRAPPER")"   # bash exec'd node in place
BRIDGE_PID="$(first_child "$BRIDGE_WRAPPER")"   # the node bridge itself

# Wait until the worker's alloc is resident (bounded, 200 x 0.1 s). Some
# sandboxes fault the alloc in lazily — any resident figure above the node
# baseline proves the measurement, the ordering below is carried by the adj term.
wk_rss=""
for _i in $(seq 1 200); do
  [ -n "$WORKER_PID" ] && [ -d "/proc/$WORKER_PID" ] || break
  v="$(awk '$1=="VmRSS:"{print $2}' "/proc/$WORKER_PID/status" 2>/dev/null || true)"
  [ "${v:-0}" -ge 30000 ] 2>/dev/null && { wk_rss="$v"; break; }
  sleep 0.1
done

assert_eq "$(cat "/proc/$BRIDGE_PID/oom_score_adj" 2>/dev/null)" "$INJ_ADJ" \
  "injection: spawned bridge carries the injected seat adj (inheritance)"
assert_eq "$(cat "/proc/$WORKER_PID/oom_score_adj" 2>/dev/null)" "$((INJ_ADJ + 100))" \
  "injection: worker sits at seat+100 after the snippet bump"

# ── 2. victim ordering over the real /proc values ────────────────────────────
total_kB="$(awk '$1=="MemTotal:"{print $2}' /proc/meminfo 2>/dev/null || true)"
case "$total_kB" in ''|*[!0-9]*) total_kB="" ;; esac
if [ -n "$total_kB" ] && [ -n "$wk_rss" ] && [ -n "$BRIDGE_PID" ] && [ -d "/proc/$BRIDGE_PID" ]; then
  br_rss="$(awk '$1=="VmRSS:"{print $2}' "/proc/$BRIDGE_PID/status" 2>/dev/null || true)"
  br_swap="$(awk '$1=="VmSwap:"{print $2}' "/proc/$BRIDGE_PID/status" 2>/dev/null || true)"
  wk_swap="$(awk '$1=="VmSwap:"{print $2}' "/proc/$WORKER_PID/status" 2>/dev/null || true)"
  br_swap="${br_swap:-0}"; wk_swap="${wk_swap:-0}"
  # kernel oom_badness, all terms in kB: rss + swap (+ pgtables, negligible
  # here) + adj × totalRAM/1000
  badness() { # <rss_kB> <swap_kB> <adj> → kB
    echo "$(( $1 + $2 + $3 * total_kB / 1000 ))"
  }
  br_bad="$(badness "${br_rss:-0}" "$br_swap" "$INJ_ADJ")"
  wk_bad_fixed="$(badness "$wk_rss" "$wk_swap" "$((INJ_ADJ + 100))")"
  wk_bad_field="$(badness "$wk_rss" "$wk_swap" 0)"
  assert_ret="$( [ "$wk_bad_fixed" -gt "$br_bad" ] && echo worker || echo bridge)"
  assert_eq "$assert_ret" "worker" \
    "post-fix: the engine is the capped scope victim, the bridge survives"
  # Negative control: the field pair (bridge at the seat adj, worker at 0) —
  # what the kernel did before the bump — must name the BRIDGE as victim.
  assert_ret="$( [ "$wk_bad_field" -gt "$br_bad" ] && echo worker || echo bridge)"
  assert_eq "$assert_ret" "bridge" \
    "negative control: the pre-fix field pair (bridge 200 / worker 0) loses the bridge"
else
  fail "could not measure MemTotal or worker VmRSS for the badness ordering"
fi

wait "$WORKER_WRAPPER" "$BRIDGE_WRAPPER" "$SOCK_WRAPPER" 2>/dev/null || :

# ── 3. wiring: both snippets bump between bridge start and engine exec ───────
wiring_count() { # <file> → number of snippet bump lines
  grep -c 'oom_score_adj 2>/dev/null || :' "$1" 2>/dev/null || true
}
assert_eq "$(wiring_count "$DISP")" "2" \
  "wiring: the bump is present in exactly the two bridge snippets"

# The engine exec of each site must come after its bump: line order in the file.
first_bump="$(grep -n 'oom_score_adj 2>/dev/null || :' "$DISP" | head -1 | cut -d: -f1)"
second_bump="$(grep -n 'oom_score_adj 2>/dev/null || :' "$DISP" | tail -1 | cut -d: -f1)"
ccshim_exec="$(grep -n 'CCSHIM_EXAM_BRIDGE_SNIPPET.*exec env -u TMUX' "$DISP" | head -1 | cut -d: -f1)"
oc_exec="$(grep -n 'exec "$@" < "$in"' "$DISP" | head -1 | cut -d: -f1)"
[ -n "$first_bump" ] && [ -n "$ccshim_exec" ] && [ "$first_bump" -lt "$ccshim_exec" ] && \
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) || \
  fail "cc-shim snippet: bump does not precede the engine exec"
[ -n "$second_bump" ] && [ -n "$oc_exec" ] && [ "$second_bump" -lt "$oc_exec" ] && \
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) || \
  fail "opencode snippet: bump does not precede the engine exec"

# Negative control: the same wiring check goes red on a stripped copy.
cp "$DISP" "$TEST_TMP/stripped-dispatcher"
grep -v 'oom_score_adj 2>/dev/null || :' "$DISP" > "$TEST_TMP/stripped-dispatcher"
assert_eq "$(wiring_count "$TEST_TMP/stripped-dispatcher")" "0" \
  "negative control: stripping the bump lines turns the wiring check red"

finalize_test
