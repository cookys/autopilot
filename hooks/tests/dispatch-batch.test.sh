#!/usr/bin/env bash
# dispatch-batch.sh integration test — the Tier-2 batch fan-out engine
# (Phase L). Proves the unattended safety rails against REAL throwaway git
# repos/commits (artifacts, never self-report) + an EMPIRICAL setsid/SIGTERM
# kill-trap proof (never by reasoning — see memory bash-INT-pgroup-trap).
#
# Covers the Phase-L acceptance criteria:
#   * Synthetic-split dry-run: per-unit outcome table is correct from git
#     artifacts; ALL-OR-NOTHING aborts when one unit is non-committed OR touches
#     outside its declared scope.
#   * Merge-back: an all-good batch merges all units onto base; an injected
#     conflict triggers serial_collapse naming the right ids and merges nothing.
#   * Single-base enforcement: mixed-base units → exit 1 "not a valid decomposition".
#   * Parallel-kill trap: setsid a fake long-running worker group, SIGTERM via the
#     reap subcommand, assert the processes are GONE (empirically); --unit reaps
#     one, --abort reaps all.
#   * Telemetry: events append to a per-run Amdahl store; report computes
#     serial-fraction + speedup across runs.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/dispatch-batch.sh"

# ── helpers ───────────────────────────────────────────────────────────────────
# mkrepo <dir> : init a sandbox git repo with src/ui/a.ts + src/api/b.ts on main.
mkrepo() {
  local d="$1"
  mkdir -p "$d/src/ui" "$d/src/api"
  git -C "$d" init -q -b main
  git -C "$d" config user.email t@t
  git -C "$d" config user.name t
  echo a > "$d/src/ui/a.ts"
  echo b > "$d/src/api/b.ts"
  git -C "$d" add -A
  git -C "$d" commit -q -m base
}
# mkunit <repo> <unit-id> <run-id> <relpath> <content> : create unit branch +
# a real worker commit touching <relpath> (a worktree the worker "owned").
mkunit() {
  local repo="$1" id="$2" run="$3" rel="$4" content="$5"
  local br="unit-$id-$run"
  local wt="$repo/.wt-$id"
  git -C "$repo" branch "$br" main
  git -C "$repo" worktree add -q "$wt" "$br"
  printf '%s\n' "$content" >> "$wt/$rel"
  git -C "$wt" add -A
  git -C "$wt" commit -q -m "$id work"
}

# ════════════════════════════════════════════════════════════════════════════
# 0. --help exits 0 and documents the core invariants
# ════════════════════════════════════════════════════════════════════════════
HELP_OUT="$("$SCRIPT" --help 2>&1)"; HELP_EXIT=$?
assert_eq "0" "$HELP_EXIT" "--help exit 0"
assert_contains "$HELP_OUT" "ALL-OR-NOTHING" "--help states all-or-nothing"
assert_contains "$HELP_OUT" "serial_collapse" "--help documents merge-conflict-as-missing-edge"
assert_contains "$HELP_OUT" "single-base" "--help states single-base-per-batch"

# ════════════════════════════════════════════════════════════════════════════
# 1. PLAN — happy path + collision-safe branch names + advisory propose
# ════════════════════════════════════════════════════════════════════════════
R="$TEST_TMP/r1"; mkrepo "$R"
cat > "$TEST_TMP/units1.jsonl" <<EOF
{"id":"ui","scope":"src/ui/**","base":"main"}
{"id":"api","scope":"src/api/**","base":"main"}
EOF
OUT="$("$SCRIPT" plan --repo "$R" --units "$TEST_TMP/units1.jsonl" --run-id run1)"; EXIT=$?
assert_eq "0" "$EXIT" "plan happy path exit 0"
assert_contains "$OUT" '"valid": true' "plan valid:true"
assert_contains "$OUT" '"verdict": "ready"' "plan verdict ready"
assert_contains "$OUT" '"branch": "unit-ui-run1"' "plan collision-safe branch name unit-<id>-<run-id>"
assert_contains "$OUT" '"branch": "unit-api-run1"' "plan second branch name"
assert_contains "$OUT" '"width": 2' "plan reports width"
assert_contains "$OUT" '"advisory_disjoint": "true"' "plan advisory propose = disjoint"

# advisory overlap surface is LOGGED, NOT a hard fail (plan still exit 0/ready).
cat > "$TEST_TMP/units_overlap.jsonl" <<EOF
{"id":"ui","scope":"src/ui/**","base":"main"}
{"id":"api","scope":"src/ui/x.ts,src/api/**","base":"main"}
EOF
OUT="$("$SCRIPT" plan --repo "$R" --units "$TEST_TMP/units_overlap.jsonl" --run-id run1)"; EXIT=$?
assert_eq "0" "$EXIT" "plan with overlap is ADVISORY — still exit 0 (not the clamp)"
assert_contains "$OUT" '"advisory_disjoint": "false"' "plan surfaces advisory overlap"
assert_contains "$OUT" '"verdict": "ready"' "plan overlap still ready (advisory, not hard-fail)"

# ════════════════════════════════════════════════════════════════════════════
# 2. SINGLE-BASE ENFORCEMENT — mixed-base units → exit 1, "not a valid decomposition"
# ════════════════════════════════════════════════════════════════════════════
cat > "$TEST_TMP/units_mixed.jsonl" <<EOF
{"id":"ui","scope":"src/ui/**","base":"main"}
{"id":"api","scope":"src/api/**","base":"develop"}
EOF
OUT="$("$SCRIPT" plan --repo "$R" --units "$TEST_TMP/units_mixed.jsonl" --run-id run1)"; EXIT=$?
assert_eq "1" "$EXIT" "mixed-base → exit 1"
assert_contains "$OUT" '"verdict": "abort"' "mixed-base verdict abort"
assert_contains "$OUT" "not a valid decomposition" "mixed-base names the violation"

# ════════════════════════════════════════════════════════════════════════════
# 3. VERIFY — synthetic-split dry-run: per-unit outcome table correct from git
#    artifacts; ALL units committed + in-scope → all_committed (exit 0).
# ════════════════════════════════════════════════════════════════════════════
R3="$TEST_TMP/r3"; mkrepo "$R3"
mkunit "$R3" ui  run3 "src/ui/a.ts"  "ui change"
mkunit "$R3" api run3 "src/api/b.ts" "api change"
cat > "$TEST_TMP/units3.jsonl" <<EOF
{"id":"ui","scope":"src/ui/**","base":"main"}
{"id":"api","scope":"src/api/**","base":"main"}
EOF
OUT="$("$SCRIPT" verify --repo "$R3" --units "$TEST_TMP/units3.jsonl" --run-id run3)"; EXIT=$?
assert_eq "0" "$EXIT" "verify all-committed exit 0"
assert_contains "$OUT" '"verdict": "all_committed"' "verify verdict all_committed"
assert_contains "$OUT" '"id": "ui", "branch": "unit-ui-run3", "status": "committed"' "verify ui committed (from git artifact)"
assert_contains "$OUT" '"id": "api", "branch": "unit-api-run3", "status": "committed"' "verify api committed"
assert_contains "$OUT" '"disjoint": true' "verify in-scope → disjoint true"

# ════════════════════════════════════════════════════════════════════════════
# 4. VERIFY ALL-OR-NOTHING — one unit touches OUTSIDE its scope → abort (exit 1).
#    Proven from the REAL git diff, NOT self-report.
# ════════════════════════════════════════════════════════════════════════════
R4="$TEST_TMP/r4"; mkrepo "$R4"
# ui worker sneakily ALSO touches src/api → out of declared scope.
git -C "$R4" branch unit-ui-run4 main
git -C "$R4" worktree add -q "$R4/.wt-ui" unit-ui-run4
echo "ui change"  >> "$R4/.wt-ui/src/ui/a.ts"
echo "sneaky api" >> "$R4/.wt-ui/src/api/b.ts"
git -C "$R4/.wt-ui" add -A; git -C "$R4/.wt-ui" commit -q -m "ui + sneaky api"
mkunit "$R4" api run4 "src/api/b.ts" "api change"
cat > "$TEST_TMP/units4.jsonl" <<EOF
{"id":"ui","scope":"src/ui/**","base":"main"}
{"id":"api","scope":"src/api/**","base":"main"}
EOF
OUT="$("$SCRIPT" verify --repo "$R4" --units "$TEST_TMP/units4.jsonl" --run-id run4)"; EXIT=$?
assert_eq "1" "$EXIT" "ALL-OR-NOTHING: out-of-scope unit → exit 1"
assert_contains "$OUT" '"verdict": "abort"' "out-of-scope verdict abort"
assert_contains "$OUT" '"disjoint": false' "out-of-scope unit disjoint false"
assert_contains "$OUT" '"src/api/b.ts"' "out-of-scope file named in undeclared_touches"

# ════════════════════════════════════════════════════════════════════════════
# 5. VERIFY ALL-OR-NOTHING — one unit non-committed (no_op) → abort.
# ════════════════════════════════════════════════════════════════════════════
R5="$TEST_TMP/r5"; mkrepo "$R5"
mkunit "$R5" ui run5 "src/ui/a.ts" "ui change"
git -C "$R5" branch unit-api-run5 main   # branch exists but NO commit → no_op
OUT="$("$SCRIPT" verify --repo "$R5" --units "$TEST_TMP/units3.jsonl" --run-id run5)"; EXIT=$?
assert_eq "1" "$EXIT" "ALL-OR-NOTHING: a no_op unit → exit 1"
assert_contains "$OUT" '"verdict": "abort"' "no_op verdict abort"
assert_contains "$OUT" '"status": "no_op"' "no_op unit reported"

# branch never created → failure (commit:null), still aborts.
R5b="$TEST_TMP/r5b"; mkrepo "$R5b"
mkunit "$R5b" ui run5 "src/ui/a.ts" "ui change"
cat > "$TEST_TMP/units5b.jsonl" <<EOF
{"id":"ui","scope":"src/ui/**","base":"main"}
{"id":"missing","scope":"src/x/**","base":"main"}
EOF
OUT="$("$SCRIPT" verify --repo "$R5b" --units "$TEST_TMP/units5b.jsonl" --run-id run5)"; EXIT=$?
assert_eq "1" "$EXIT" "missing branch → abort exit 1"
assert_contains "$OUT" '"status": "failure"' "missing branch → failure status"
assert_contains "$OUT" '"commit": null' "failure commit is null (non-whitespace delim preserved empty field)"

# ════════════════════════════════════════════════════════════════════════════
# 6. MERGE-BACK — an all-good batch merges all units onto base.
# ════════════════════════════════════════════════════════════════════════════
R6="$TEST_TMP/r6"; mkrepo "$R6"
mkunit "$R6" ui  run6 "src/ui/a.ts"  "ui change"
mkunit "$R6" api run6 "src/api/b.ts" "api change"
# The integration worktree is transient; a post-checkout hook (run inside each new worktree)
# records where it was placed. Run from an unrelated cwd: placement follows --repo, not the cwd.
# This leg guards the in-repo placement, so pin the fast root off for this call only:
# lib.sh pins AUTOPILOT_FAST_ROOT under TEST_TMP, and resolve-repo-placement.js
# then (correctly) prefers <fast-root>/hetero-wt over <repo>/.claude/worktrees/.
# With the fast root off the resolver falls back to the in-repo leg asserted below.
R6_HOOKLOG="$TEST_TMP/r6-checkouts.log"
printf '#!/bin/sh\npwd -P >> "%s"\n' "$R6_HOOKLOG" > "$R6/.git/hooks/post-checkout"; chmod +x "$R6/.git/hooks/post-checkout"
mkdir -p "$TEST_TMP/elsewhere"
R6_FAST_ROOT_SAVED="${AUTOPILOT_FAST_ROOT:-}"
export AUTOPILOT_FAST_ROOT=off
OUT="$(cd "$TEST_TMP/elsewhere" && "$SCRIPT" merge-back --repo "$R6" --units "$TEST_TMP/units3.jsonl" --run-id run6 --base main)"; EXIT=$?
if [ -n "$R6_FAST_ROOT_SAVED" ]; then export AUTOPILOT_FAST_ROOT="$R6_FAST_ROOT_SAVED"; else unset AUTOPILOT_FAST_ROOT; fi
rm -f "$R6/.git/hooks/post-checkout"
INTEG_PLACED="$(grep '/batch-integ-run6-' "$R6_HOOKLOG" 2>/dev/null | head -n 1)"
case "$INTEG_PLACED" in "$(realpath "$R6")/.claude/worktrees/batch-integ-run6-"??????) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;; *) fail "merge-back: integration worktree under --repo's .claude/worktrees/ (got '$INTEG_PLACED')" ;; esac
grep -qxF '/.claude/worktrees/' "$R6/.git/info/exclude" && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "merge-back: .claude/worktrees/ excluded in the repo's info/exclude"
assert_eq "0" "$EXIT" "merge-back all-good exit 0"
assert_contains "$OUT" '"verdict": "merged"' "merge-back verdict merged"
assert_contains "$OUT" '"merged": ["ui", "api"]' "merge-back merged both units"
# base BRANCH actually advanced AND carries both unit changes (real artifacts).
MAIN_UI="$(git -C "$R6" show main:src/ui/a.ts | tail -1)"
MAIN_API="$(git -C "$R6" show main:src/api/b.ts | tail -1)"
assert_eq "ui change"  "$MAIN_UI"  "merge-back: ui change landed on base"
assert_eq "api change" "$MAIN_API" "merge-back: api change landed on base"
# no leaked integration worktree/branch
LEAK_WT="$(git -C "$R6" worktree list | grep -c integ || true)"
assert_eq "0" "$LEAK_WT" "merge-back leaves no integration worktree"

# ════════════════════════════════════════════════════════════════════════════
# 6b. MERGE-BACK — base worktree is DIRTY → base_advance_failed (FAIL LOUD).
#     Regression for the silent-no-op 🔴: the dirty base ff-merge fails; the old
#     `|| true` swallowed it and still printed "merged" + exit 0, so the caller
#     would GC the unit branches as shipped while the base never moved.
# ════════════════════════════════════════════════════════════════════════════
R6b="$TEST_TMP/r6b"; mkrepo "$R6b"
mkunit "$R6b" ui  run6b "src/ui/a.ts"  "ui change"
mkunit "$R6b" api run6b "src/api/b.ts" "api change"
cat > "$TEST_TMP/units6b.jsonl" <<EOF
{"id":"ui","scope":"src/ui/**","base":"main"}
{"id":"api","scope":"src/api/**","base":"main"}
EOF
BASE_BEFORE="$(git -C "$R6b" rev-parse main)"
echo "uncommitted local change" >> "$R6b/src/ui/a.ts"   # dirty the base worktree (main is checked out here)
OUT="$("$SCRIPT" merge-back --repo "$R6b" --units "$TEST_TMP/units6b.jsonl" --run-id run6b --base main)"; EXIT=$?
assert_eq "1" "$EXIT" "merge-back dirty base → exit 1 (not a false success)"
assert_contains "$OUT" '"verdict": "base_advance_failed"' "dirty base → base_advance_failed verdict"
assert_not_contains "$OUT" '"verdict": "merged"' "dirty base must NOT report merged"
assert_eq "$BASE_BEFORE" "$(git -C "$R6b" rev-parse main)" "dirty base: base ref unchanged (merged nothing)"

# ════════════════════════════════════════════════════════════════════════════
# 7. MERGE-BACK — injected CONFLICT → serial_collapse, merges NOTHING.
#    Two units edit the SAME line of the SAME file: each is FILES-disjoint within
#    its own declared scope (so verify passes — files-only), but the merge
#    conflicts. This is the merge-conflict-as-missing-edge path.
# ════════════════════════════════════════════════════════════════════════════
R7="$TEST_TMP/r7"; mkrepo "$R7"
echo "line1" > "$R7/shared.txt"; git -C "$R7" add -A; git -C "$R7" commit -q -m shared
# both units declare ONLY shared.txt and both rewrite its single line.
git -C "$R7" branch unit-u1-run7 main
git -C "$R7" worktree add -q "$R7/.wt-u1" unit-u1-run7
printf 'u1edit\n' > "$R7/.wt-u1/shared.txt"; git -C "$R7/.wt-u1" add -A; git -C "$R7/.wt-u1" commit -q -m u1
git -C "$R7" branch unit-u2-run7 main
git -C "$R7" worktree add -q "$R7/.wt-u2" unit-u2-run7
printf 'u2edit\n' > "$R7/.wt-u2/shared.txt"; git -C "$R7/.wt-u2" add -A; git -C "$R7/.wt-u2" commit -q -m u2
cat > "$TEST_TMP/units7.jsonl" <<EOF
{"id":"u1","scope":"shared.txt","base":"main"}
{"id":"u2","scope":"shared.txt","base":"main"}
EOF
# verify passes (each unit's commit is files-disjoint within its own scope).
OUT="$("$SCRIPT" verify --repo "$R7" --units "$TEST_TMP/units7.jsonl" --run-id run7)"; EXIT=$?
assert_eq "0" "$EXIT" "conflict-pair passes files-only verify (the carve-out)"
MAIN_BEFORE="$(git -C "$R7" rev-parse main)"
OUT="$("$SCRIPT" merge-back --repo "$R7" --units "$TEST_TMP/units7.jsonl" --run-id run7 --base main)"; EXIT=$?
assert_eq "1" "$EXIT" "merge-back conflict → exit 1"
assert_contains "$OUT" '"verdict": "serial_collapse"' "conflict → serial_collapse"
assert_contains "$OUT" '"conflict_unit": "u2"' "serial_collapse names the conflicting unit"
assert_contains "$OUT" '"serial_collapse_ids": ["u1", "u2"]' "serial_collapse names the coupled pair"
assert_contains "$OUT" '"merged": []' "serial_collapse merged nothing"
MAIN_AFTER="$(git -C "$R7" rev-parse main)"
assert_eq "$MAIN_BEFORE" "$MAIN_AFTER" "conflict: base ref UNTOUCHED (merged nothing)"
LEAK_WT="$(git -C "$R7" worktree list | grep -c integ || true)"
assert_eq "0" "$LEAK_WT" "conflict: no leaked integration worktree"

# ════════════════════════════════════════════════════════════════════════════
# 8. MERGE-BACK re-checks (never trusts a stale verdict) — refuses an unverified
#    batch (out-of-scope unit) even when asked to merge.
# ════════════════════════════════════════════════════════════════════════════
R8="$TEST_TMP/r8"; mkrepo "$R8"
git -C "$R8" branch unit-ui-run8 main
git -C "$R8" worktree add -q "$R8/.wt-ui" unit-ui-run8
echo "ui change"  >> "$R8/.wt-ui/src/ui/a.ts"
echo "sneaky api" >> "$R8/.wt-ui/src/api/b.ts"
git -C "$R8/.wt-ui" add -A; git -C "$R8/.wt-ui" commit -q -m "ui+sneaky"
mkunit "$R8" api run8 "src/api/b.ts" "api change"
cat > "$TEST_TMP/units8.jsonl" <<EOF
{"id":"ui","scope":"src/ui/**","base":"main"}
{"id":"api","scope":"src/api/**","base":"main"}
EOF
MAIN_BEFORE="$(git -C "$R8" rev-parse main)"
OUT="$("$SCRIPT" merge-back --repo "$R8" --units "$TEST_TMP/units8.jsonl" --run-id run8 --base main)"; EXIT=$?
assert_eq "1" "$EXIT" "merge-back re-check refuses unverified batch (exit 1)"
assert_contains "$OUT" '"verdict": "abort"' "merge-back re-check verdict abort"
assert_eq "$MAIN_BEFORE" "$(git -C "$R8" rev-parse main)" "merge-back abort: base untouched"

# ════════════════════════════════════════════════════════════════════════════
# 9. TELEMETRY — events append to a per-run Amdahl store; report computes
#    serial-fraction + speedup.
# ════════════════════════════════════════════════════════════════════════════
TSTORE="$TEST_TMP/telem/runT.jsonl"
OUT="$("$SCRIPT" telemetry --run-id runT --event t_dispatch --store "$TSTORE")"; EXIT=$?
assert_eq "0" "$EXIT" "telemetry t_dispatch exit 0"
assert_contains "$OUT" '"event": "t_dispatch"' "telemetry event echoed"
"$SCRIPT" telemetry --run-id runT --event t_all_committed --store "$TSTORE" >/dev/null
"$SCRIPT" telemetry --run-id runT --event t_review_done   --store "$TSTORE" >/dev/null
assert_file_exists "$TSTORE" "telemetry store created"
STORE_LINES="$(awk 'END{print NR}' "$TSTORE")"
assert_eq "3" "$STORE_LINES" "telemetry appended 3 events"
# report over a store with KNOWN distinct epochs (the live events above can all
# land in one wall-clock second → wall_s 0; the report correctly skips a zero-wall
# run, so we assert the Amdahl math against a deterministic synthetic store).
TSTORE2="$TEST_TMP/telem/runT2.jsonl"
mkdir -p "$(dirname "$TSTORE2")"
{
  printf '{ "run_id": "runT2", "event": "t_dispatch", "epoch": 1000, "iso": "x" }\n'
  printf '{ "run_id": "runT2", "event": "t_all_committed", "epoch": 1080, "iso": "x" }\n'
  printf '{ "run_id": "runT2", "event": "t_review_done", "epoch": 1100, "iso": "x" }\n'
} > "$TSTORE2"
OUT="$("$SCRIPT" telemetry report --store "$TSTORE2")"; EXIT=$?
assert_eq "0" "$EXIT" "telemetry report exit 0"
assert_contains "$OUT" '"report": true' "telemetry report shape"
# parallel 80s, serial tail 20s, wall 100s → serial_fraction 0.200, speedup 5.00
assert_contains "$OUT" '"parallel_s": 80' "telemetry report parallel section"
assert_contains "$OUT" '"serial_s": 20' "telemetry report serial tail"
assert_contains "$OUT" '"serial_fraction": 0.200' "telemetry report computes serial_fraction"
assert_contains "$OUT" '"amdahl_speedup_bound": "5.00"' "telemetry report computes speedup bound"
# bad event → exit 2
OUT="$("$SCRIPT" telemetry --run-id runT --event bogus --store "$TSTORE" 2>/dev/null)"; EXIT=$?
assert_eq "2" "$EXIT" "telemetry bad event → exit 2"

# ════════════════════════════════════════════════════════════════════════════
# 10. PARALLEL-KILL TRAP — the CRITICAL empirical proof (setsid + SIGTERM).
#     Per the repo lesson (memory bash-INT-pgroup-trap), this is verified by
#     killing real process GROUPS and checking they are GONE — never by reasoning.
#     --unit reaps ONE stalled unit (keep the rest); --abort reaps ALL.
# ════════════════════════════════════════════════════════════════════════════
REAPDIR="$TEST_TMP/reap/runK"
mkdir -p "$REAPDIR"
# Launch two fake long-running workers, each in its OWN process group (setsid),
# and register each group's pgid — exactly what the dispatch loop does.
# setsid() RACES with `$!`: until the syscall lands the child still reports the
# TEST's own pgid, and registering that would make reap SIGTERM this whole
# session — on a slow CI runner this killed the runner itself ("The operation
# was canceled", 2026-07-16). Poll until the group flips; register ONLY then.
wait_own_pgroup() { # <pid> → echoes pgid once it equals pid; empty on timeout
  local pid="$1" pg="" _i
  for _i in $(seq 50); do
    pg="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')"
    [ "$pg" = "$pid" ] && { echo "$pg"; return 0; }
    sleep 0.1
  done
  return 1
}
setsid bash -c 'sleep 300' &
W1=$!
PG1="$(wait_own_pgroup "$W1")" || true
assert_eq "$W1" "$PG1" "kill-trap: u1 worker became its own process group"
[ "$PG1" = "$W1" ] && echo "$PG1" > "$REAPDIR/u1.pgid"
setsid bash -c 'sleep 300' &
W2=$!
PG2="$(wait_own_pgroup "$W2")" || true
assert_eq "$W2" "$PG2" "kill-trap: u2 worker became its own process group"
[ "$PG2" = "$W2" ] && echo "$PG2" > "$REAPDIR/u2.pgid"

# Both alive before any reap.
kill -0 "$W1" 2>/dev/null && U1_BEFORE=alive || U1_BEFORE=gone
kill -0 "$W2" 2>/dev/null && U2_BEFORE=alive || U2_BEFORE=gone
assert_eq "alive" "$U1_BEFORE" "kill-trap: u1 worker alive before reap"
assert_eq "alive" "$U2_BEFORE" "kill-trap: u2 worker alive before reap"

# reap ONE unit — only u1's group dies, u2 keeps running ("one unit stalled").
OUT="$("$SCRIPT" reap --run-id runK --store "$REAPDIR" --unit u1)"; EXIT=$?
assert_eq "0" "$EXIT" "reap --unit exit 0"
assert_contains "$OUT" '"reaped": ["u1"]' "reap --unit reaped only u1"
# give the SIGTERM a beat to land (poll, not a fixed sleep that could flake).
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$W1" 2>/dev/null || break; sleep 0.2; done
kill -0 "$W1" 2>/dev/null && U1_AFTER=alive || U1_AFTER=gone
kill -0 "$W2" 2>/dev/null && U2_AFTER=alive || U2_AFTER=gone
assert_eq "gone"  "$U1_AFTER" "kill-trap EMPIRICAL: u1 worker GONE after reap --unit u1"
assert_eq "alive" "$U2_AFTER" "kill-trap EMPIRICAL: u2 worker still alive (one-unit reap, kept the rest)"

# reap --abort — the remaining u2 group dies too ("batch aborted").
OUT="$("$SCRIPT" reap --run-id runK --store "$REAPDIR" --abort)"; EXIT=$?
assert_eq "0" "$EXIT" "reap --abort exit 0"
assert_contains "$OUT" '"reaped": ["u2"]' "reap --abort reaped remaining u2"
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$W2" 2>/dev/null || break; sleep 0.2; done
kill -0 "$W2" 2>/dev/null && U2_FINAL=alive || U2_FINAL=gone
assert_eq "gone" "$U2_FINAL" "kill-trap EMPIRICAL: u2 worker GONE after reap --abort"

# reap usage errors
OUT="$("$SCRIPT" reap --run-id runK --store "$REAPDIR" 2>/dev/null)"; EXIT=$?
assert_eq "2" "$EXIT" "reap without --abort/--unit → exit 2"
OUT="$("$SCRIPT" reap --run-id runK --store "$TEST_TMP/no-such-dir" --abort 2>/dev/null)"; EXIT=$?
assert_eq "2" "$EXIT" "reap missing reap dir → exit 2"

# defensive cleanup of any straggler groups (the test must not leak sleeps).
# Same self-kill guard as above: only TERM a group that is really the worker's.
[ "$PG1" = "$W1" ] && kill -TERM "-$PG1" 2>/dev/null || true
[ "$PG2" = "$W2" ] && kill -TERM "-$PG2" 2>/dev/null || true
wait 2>/dev/null || true

# ════════════════════════════════════════════════════════════════════════════
# 11. USAGE / PRECONDITION
# ════════════════════════════════════════════════════════════════════════════
OUT="$("$SCRIPT" bogus-mode 2>/dev/null)"; EXIT=$?
assert_eq "2" "$EXIT" "unknown mode → exit 2"
OUT="$("$SCRIPT" plan --repo "$R" --run-id x 2>/dev/null)"; EXIT=$?
assert_eq "2" "$EXIT" "plan without --units → exit 2"
OUT="$("$SCRIPT" plan --repo "$TEST_TMP/not-a-repo" --units "$TEST_TMP/units1.jsonl" --run-id x 2>/dev/null)"; EXIT=$?
assert_eq "2" "$EXIT" "plan on non-git repo → exit 2"
# TSV units file is also accepted.
printf 'uiT\tsrc/ui/**\tmain\napiT\tsrc/api/**\tmain\n' > "$TEST_TMP/units.tsv"
OUT="$("$SCRIPT" plan --repo "$R" --units "$TEST_TMP/units.tsv" --run-id runT2)"; EXIT=$?
assert_eq "0" "$EXIT" "TSV units file accepted"
assert_contains "$OUT" '"branch": "unit-uiT-runT2"' "TSV unit parsed (id from column 1)"

# clean up any sandbox worktrees so finalize's rm -rf doesn't fight git locks
for R in "$R3" "$R4" "$R5" "$R5b" "$R6" "$R7" "$R8"; do
  [ -d "$R" ] && git -C "$R" worktree prune 2>/dev/null || true
done

# ════════════════════════════════════════════════════════════════════════
# disk guard — a nearly full disk refuses merge-back before the integration worktree exists.
# ════════════════════════════════════════════════════════════════════════
RDG="$TEST_TMP/rdg"; mkrepo "$RDG"
mkunit "$RDG" ui  rundg "src/ui/a.ts"  "ui change"
mkunit "$RDG" api rundg "src/api/b.ts" "api change"
printf '{"free_pct":1}\n' > "$TEST_TMP/dg-statfs.json"
WT_BEFORE="$(git -C "$RDG" worktree list --porcelain | grep -c '^worktree ')"
OUT="$(AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TEST_TMP/dg-statfs.json" "$SCRIPT" merge-back --repo "$RDG" --units "$TEST_TMP/units3.jsonl" --run-id rundg --base main 2>/dev/null)"; EXIT=$?
assert_eq "2" "$EXIT" "disk guard: low free space → precondition exit 2"
assert_contains "$OUT" "disk-guard: refused" "disk guard: reason names the guard"
assert_eq "$WT_BEFORE" "$(git -C "$RDG" worktree list --porcelain | grep -c '^worktree ')" "disk guard: no integration worktree created"

# ════════════════════════════════════════════════════════════════════════════
# 12. MERGE-BACK with sparse_exclude_dirs — the integration tree is opened thin
#     (--no-checkout + sparse_worktree_apply against the repo's MAIN checkout
#     config), a unit whose changes live ONLY under the excluded directory
#     still merges back cleanly, the main checkout's sparse config is
#     untouched, and the transient tree is gone after the merge
#     (Fleet-Task 01MAEJYZDRT45WT106MRXJZZ9K).
# ════════════════════════════════════════════════════════════════════════════
RS="$TEST_TMP/rsparse"; mkrepo "$RS"
mkdir -p "$RS/.claude"
printf 'sparse_exclude_dirs: ["src/api"]\n' > "$RS/.claude/dispatch-config.md"
git -C "$RS" add -A && git -C "$RS" commit -q -m "sparse config"
# The target repo's own post-checkout collapse hook (it honors FLEET_WT_FULL) records what
# its env looked like on every checkout: a full integration checkout must arrive with
# FLEET_WT_FULL=1 so the hook leaves the tree alone, a --no-checkout add fires no checkout.
RS_FULL_LOG="$TEST_TMP/wt-full.log"
cat > "$RS/.git/hooks/post-checkout" <<EOF
#!/bin/sh
printf 'FLEET_WT_FULL=%s\n' "\${FLEET_WT_FULL:-unset}" >> "$RS_FULL_LOG"
EOF
chmod +x "$RS/.git/hooks/post-checkout"
mkunit "$RS" ui  runs "src/ui/a.ts"  "ui change"
mkunit "$RS" api runs "src/api/b.ts" "api change"
cat > "$TEST_TMP/units_sparse.jsonl" <<EOF
{"id":"ui","scope":"src/ui/**","base":"main"}
{"id":"api","scope":"src/api/**","base":"main"}
EOF
RS_CFG_BEFORE="$(git -C "$RS" config --get core.sparseCheckout || :)"
RS_PATTERNS_BEFORE="$(cat "$RS/.git/info/sparse-checkout" 2>/dev/null || :)"
RS_WT_BEFORE="$(git -C "$RS" worktree list --porcelain | grep -c '^worktree ')"
: > "$RS_FULL_LOG"
OUT="$("$SCRIPT" merge-back --repo "$RS" --units "$TEST_TMP/units_sparse.jsonl" --run-id runs --base main)"; EXIT=$?
assert_eq "0" "$EXIT" "sparse merge-back exit 0: $OUT"
assert_contains "$OUT" '"verdict": "merged"' "sparse merge-back verdict merged"
assert_contains "$OUT" '"merged": ["ui", "api"]' "sparse merge-back merged both units"
# configured, no brief need_dir: the integration tree opens --no-checkout, so the collapse
# hook never sees FLEET_WT_FULL=1 (negative control)
assert_not_contains "$(cat "$RS_FULL_LOG" 2>/dev/null)" "FLEET_WT_FULL=1" "sparse merge-back: --no-checkout add never shows the collapse hook FLEET_WT_FULL=1"
# the unit whose ONLY change sits inside the excluded directory lands on base
assert_eq "$(git -C "$RS" show main:src/api/b.ts | tail -1)" "api change" "sparse merge-back: excluded-dir-only unit landed on base"
assert_eq "$(git -C "$RS" show main:src/ui/a.ts | tail -1)" "ui change" "sparse merge-back: ui unit landed on base"
# the main checkout's sparse configuration is untouched
assert_eq "$(git -C "$RS" config --get core.sparseCheckout || :)" "$RS_CFG_BEFORE" "sparse merge-back: main repo sparse config unchanged"
assert_eq "$(cat "$RS/.git/info/sparse-checkout" 2>/dev/null || :)" "$RS_PATTERNS_BEFORE" "sparse merge-back: main repo pattern list unchanged"
# the transient integration tree is gone (registry + disk)
assert_eq "$(git -C "$RS" worktree list --porcelain | grep -c '^worktree ')" "$RS_WT_BEFORE" "sparse merge-back: integration worktree removed from the registry"
assert_eq "$(ls -d "$RS"/.claude/worktrees/batch-integ-runs-* 2>/dev/null | wc -l | tr -d ' ')" "0" "sparse merge-back: no integration tree left on disk"
git -C "$RS" worktree prune 2>/dev/null || true

# ── 12b. unconfigured repo: the integration tree opens FULL and the collapse hook ──
#     sees FLEET_WT_FULL=1 (the full-checkout leg of the same rail)
git -C "$RS" rm -q .claude/dispatch-config.md && git -C "$RS" commit -q -m "drop sparse config"
mkunit "$RS" ui2 runs2 "src/ui/a.ts"  "ui change 2"
mkunit "$RS" api2 runs2 "src/api/b.ts" "api change 2"
cat > "$TEST_TMP/units_full.jsonl" <<EOF
{"id":"ui2","scope":"src/ui/**","base":"main"}
{"id":"api2","scope":"src/api/**","base":"main"}
EOF
: > "$RS_FULL_LOG"
RS_WT_BEFORE2="$(git -C "$RS" worktree list --porcelain | grep -c '^worktree ')"
OUT="$("$SCRIPT" merge-back --repo "$RS" --units "$TEST_TMP/units_full.jsonl" --run-id runs2 --base main)"; EXIT=$?
assert_eq "0" "$EXIT" "full merge-back exit 0: $OUT"
assert_contains "$OUT" '"verdict": "merged"' "full merge-back verdict merged"
assert_contains "$OUT" '"merged": ["ui2", "api2"]' "full merge-back merged both units"
assert_contains "$(cat "$RS_FULL_LOG" 2>/dev/null)" "FLEET_WT_FULL=1" "full merge-back: full integration checkout tells the collapse hook FLEET_WT_FULL=1"
assert_eq "$(git -C "$RS" worktree list --porcelain | grep -c '^worktree ')" "$RS_WT_BEFORE2" "full merge-back: integration worktree removed from the registry"
assert_eq "$(ls -d "$RS"/.claude/worktrees/batch-integ-runs2-* 2>/dev/null | wc -l | tr -d ' ')" "0" "full merge-back: no integration tree left on disk"
git -C "$RS" worktree prune 2>/dev/null || true

finalize_test
