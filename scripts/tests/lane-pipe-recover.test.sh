#!/usr/bin/env bash
# lane-pipe-recover.test.sh — restart reconcile (lane-pipe-cutover u3 / S4).
# After a crash the --target pre-step reconciles committed tips, unsettled completion
# rows and persisted child identity BEFORE lease disposition. A ticket with a tip is
# never re-dispatched as implement, but occupancy counts live leases only: a dead
# leftover lease does not consume the water level, so the next ticket still starts.
#
# Negative control: REFILL_ARCHIVE_BEFORE_RECONCILE=1 reverses reconcile/archive;
# recover-reconcile-before-archive must go red on that mutant.
. "$(dirname "$0")/../../hooks/tests/lib.sh"

export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home"
export AUTOPILOT_STATE_DIR="$TEST_TMP/state" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
export TMPDIR="$TEST_TMP"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR" "$AUTOPILOT_DISPATCH_RUNS_DIR" "$TEST_TMP/repo" "$TEST_TMP/proc"
export REFILL_CLAIM_STORE="$AUTOPILOT_STATE_DIR/refill-claims"
export REFILL_CLAIM_PROC_ROOT="$TEST_TMP/proc"
export REFILL_LEASE_PROC_ROOT="$TEST_TMP/proc"
mkdir -p "$REFILL_CLAIM_STORE"

git -C "$TEST_TMP/repo" init -q -b develop
git -C "$TEST_TMP/repo" -c user.name=t -c user.email=t@t commit -q --allow-empty -m base
git -C "$TEST_TMP/repo" update-ref refs/remotes/origin/develop HEAD
BASE="$(git -C "$TEST_TMP/repo" rev-parse HEAD)"

CLAIM="$REPO_ROOT/scripts/refill-claim.sh"
CQ="$REPO_ROOT/scripts/lib/completion-queue.js"
REFILL="$REPO_ROOT/scripts/dispatch-refill.sh"
SWEEP="$REPO_ROOT/scripts/refill-sweep.sh"

export AUTOPILOT_FLEET_BIN="$TEST_TMP/fleet"
export DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/ticket-run"
export DISPATCH_REFILL_RESOLVE_DISPATCH="$TEST_TMP/resolve"

# The --target round clamps the cap to the local gateway's free slots (01MATKAC9X5G9PBB9PMWDXQ44C).
# A wide-open stub leaves every recovery case starting as before; an unreadable read would refuse.
printf '%s\n' '{"free":99,"draining":false}' > "$TEST_TMP/gw-slots.json"
export AUTOPILOT_LOCAL_SLOTS_CMD="cat \"$TEST_TMP/gw-slots.json\""

cat > "$TEST_TMP/resolve" <<'STUB'
#!/usr/bin/env bash
echo '{"runner":"local","model":"qwen-local"}'
STUB
cat > "$TEST_TMP/ticket-run" <<'STUB'
#!/usr/bin/env bash
# Record implement vs from-branch so recover cases can count each path.
mode=implement
task=""
prev=""
for a in "$@"; do
  [ "$prev" = "--fleet-task" ] && task="$a"
  [ "$a" = "--from-branch" ] && mode=from-branch
  prev="$a"
done
if [ "$mode" = "from-branch" ] && [ -n "${RECOVER_FROM_BRANCH_DELAY:-}" ]; then
  sleep "$RECOVER_FROM_BRANCH_DELAY"
fi
if [ "$mode" = "from-branch" ] && [ "${RECOVER_FROM_BRANCH_FAIL:-}" = "1" ]; then
  exit 1
fi
printf '%s %s\n' "$mode" "$task" >> "$HOME/ticket-calls"
STUB
chmod +x "$TEST_TMP/resolve" "$TEST_TMP/ticket-run" 

install_fleet() { # <queue-json>
  printf '%s\n' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const rows=JSON.parse(s); for(const r of rows) { r.refill_ok=true; if (!r.title) r.title="test"; } process.stdout.write(JSON.stringify(rows))})' > "$TEST_TMP/queue.json"
  cat > "$AUTOPILOT_FLEET_BIN" <<EOF
#!/usr/bin/env bash
case "\$1 \$2" in
  'tasks --assignee') cat "$TEST_TMP/queue.json" ;;
  'task list') cat "$TEST_TMP/queue.json" ;;
  'lock acquire') echo "acquired: \$3" ;;
  'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 0 ;;
esac
EOF
  chmod +x "$AUTOPILOT_FLEET_BIN"
}

id8_of() { printf '%s' "$1" | tr 'A-Z' 'a-z' | tail -c 8; }

commit_tip() { # <task>
  local task="$1" br
  br="feat/auto-$(id8_of "$task")"
  git -C "$TEST_TMP/repo" checkout -q -B "$br" "$BASE"
  printf '%s\n' "$task" > "$TEST_TMP/repo/tip-$task"
  git -C "$TEST_TMP/repo" add "tip-$task"
  git -C "$TEST_TMP/repo" -c user.name=t -c user.email=t@t commit -q -m "tip" -m "Fleet-Task: $task"
  git -C "$TEST_TMP/repo" checkout -q develop
}

open_attempt() { # <task> <token> <pid> <branch>
  node "$CQ" attempt-open --store "$REFILL_CLAIM_STORE" --task "$1" --version rev1 \
    --attempt "att-$1" --token "$2" --branch "$4" --base "$BASE" --repo "$TEST_TMP/repo" \
    --executor "$3" >/dev/null
}

completion_rows() { # <task>
  node "$CQ" list --store "$REFILL_CLAIM_STORE" --task "$1" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String((j.rows||[]).length))}catch{process.stdout.write("0")}})'
}

implement_calls() { # <task>
  grep -c "^implement $1$" "$HOME/ticket-calls" 2>/dev/null || true
}

from_branch_calls() { # <task>
  grep -c "^from-branch $1$" "$HOME/ticket-calls" 2>/dev/null || true
}

reset_calls() { : > "$HOME/ticket-calls"; rm -f "$AUTOPILOT_STATE_DIR/refill-recover-order.jsonl"; }

isolate_case() {
  rm -rf "$REFILL_CLAIM_STORE" "$AUTOPILOT_STATE_DIR/refill-leases" "$AUTOPILOT_STATE_DIR/refill-reattach"
  mkdir -p "$REFILL_CLAIM_STORE" "$AUTOPILOT_DISPATCH_RUNS_DIR"
  rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"/*.child.json "$AUTOPILOT_DISPATCH_RUNS_DIR"/*.qwen4.log "$AUTOPILOT_DISPATCH_RUNS_DIR"/*.q4l.log "$AUTOPILOT_DISPATCH_RUNS_DIR"/*.log
  rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR"/lane-*
  git -C "$TEST_TMP/repo" checkout -q develop
  reset_calls
}

DEAD_PID=424242
LIVE_PID=434343
printf 'dead\n' > "$TEST_TMP/proc/$DEAD_PID"
printf 'alive\n' > "$TEST_TMP/proc/$LIVE_PID"

# ---- recover-commit-before-completion-row ----------------------------------------------------------
# Crash after commit, before the completion row: restart reattaches once and never
# re-dispatches implement.
T1="01RCVRC0MM1TBEF0RER0WAAAAA"
U1="01RCVR0THERT1CKETQ0E0EAAA1"
commit_tip "$T1"
TOK1="$(bash "$CLAIM" acquire --ticket "$T1" --version rev1 --seat alpha --run r1 --executor "$DEAD_PID")"
open_attempt "$T1" "$TOK1" "$DEAD_PID" "feat/auto-$(id8_of "$T1")"
install_fleet "[{\"task_id\":\"$T1\",\"state\":\"open\",\"priority\":\"P0\"},{\"task_id\":\"$U1\",\"state\":\"open\",\"priority\":\"P1\"}]"
reset_calls
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 2 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-commit-before-completion-row: --target exits 0"
assert_eq "$(completion_rows "$T1")" "1" "recover-commit-before-completion-row: completion row attached once"
assert_eq "$(implement_calls "$T1")" "0" "recover-commit-before-completion-row: implement redispatch is 0"
# Second restart stays idempotent: still one row, still zero implement.
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 2 2>&1)"; rc=$?
assert_eq "$(completion_rows "$T1")" "1" "recover-commit-before-completion-row: second pass keeps one row"
assert_eq "$(implement_calls "$T1")" "0" "recover-commit-before-completion-row: second pass still 0 implement"
fb="$(from_branch_calls "$T1")"
[ "${fb:-0}" -le 1 ] || fail "recover-commit-before-completion-row: from-branch reattach ran more than once ($fb)"

# ---- recover-blocked-keeps-slot --------------------------------------------------------------------
isolate_case
T2="01RCVRB0CKEDKEEPSS00TAAAA2"
U2="01RCVR0THERT1CKETQ0E0EAAA2"
# Missing branch after a dead attempt persists a durable blocked row: the blocked ticket is
# not re-dispatched, but occupancy counts live leases only (active=0), so the other ticket starts.
TOK2="$(bash "$CLAIM" acquire --ticket "$T2" --version rev1 --seat alpha --run r2 --executor "$DEAD_PID")"
open_attempt "$T2" "$TOK2" "$DEAD_PID" "feat/missing-$T2"
install_fleet "[{\"task_id\":\"$T2\",\"state\":\"open\",\"priority\":\"P0\"},{\"task_id\":\"$U2\",\"state\":\"open\",\"priority\":\"P1\"}]"
reset_calls
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-blocked-keeps-slot: --target exits 0"
assert_contains "$out" "active=0" "recover-blocked-keeps-slot: blocked ticket does not occupy the water level"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ "$(implement_calls "$U2")" -ge 1 ] && break
  sleep 0.2
done
assert_eq "$(implement_calls "$T2")" "0" "recover-blocked-keeps-slot: blocked ticket is not re-implemented"
assert_eq "$(implement_calls "$U2")" "1" "recover-blocked-keeps-slot: the other ticket takes the free slot"

# ---- recover-no-tip-reacquires ---------------------------------------------------------------------
isolate_case
T3="01RCVRN0T1PREACQ01RESAAAA3"
# Dead attempt, no committed tip, no live child: implement lease may be re-acquired.
TOK3="$(bash "$CLAIM" acquire --ticket "$T3" --version rev1 --seat alpha --run r3 --executor "$DEAD_PID")"
# Attempt on a branch that equals base: recovery finds no post-base sha.
git -C "$TEST_TMP/repo" branch "feat/auto-$(id8_of "$T3")" "$BASE"
open_attempt "$T3" "$TOK3" "$DEAD_PID" "feat/auto-$(id8_of "$T3")"
install_fleet "[{\"task_id\":\"$T3\",\"state\":\"open\",\"priority\":\"P0\"}]"
reset_calls
# First pass reconciles and may archive the dead claim; second pass (or the same
# round after archive) is allowed to start implement.
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-no-tip-reacquires: --target exits 0"
# Give a detached start a moment if the first round already re-acquired.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ "$(implement_calls "$T3")" -ge 1 ] && break
  sleep 0.2
done
if [ "$(implement_calls "$T3")" -lt 1 ]; then
  out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [ "$(implement_calls "$T3")" -ge 1 ] && break
    sleep 0.2
  done
fi
assert_eq "$(implement_calls "$T3")" "1" "recover-no-tip-reacquires: dead attempt with no tip is re-acquired once"

# ---- recover-live-child-not-seized -----------------------------------------------------------------
isolate_case
T4="01RCVR11VECH11DN0TSE1ZEDA4"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
printf '{"child":"c-%s","engine":"local","task":"%s","dispatch_pid":%s,"epoch":"e1"}\n' "$T4" "$T4" "$LIVE_PID" \
  > "$AUTOPILOT_DISPATCH_RUNS_DIR/$T4.live.child.json"
TOK4="$(bash "$CLAIM" acquire --ticket "$T4" --version rev1 --seat alpha --run r4 --executor "$LIVE_PID")"
open_attempt "$T4" "$TOK4" "$LIVE_PID" "feat/auto-$(id8_of "$T4")"
install_fleet "[{\"task_id\":\"$T4\",\"state\":\"open\",\"priority\":\"P0\"}]"
reset_calls
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-live-child-not-seized: --target exits 0"
assert_file_exists "$REFILL_CLAIM_STORE/active/$T4/rev1/claim.json" "recover-live-child-not-seized: live child claim stays active"
assert_eq "$(implement_calls "$T4")" "0" "recover-live-child-not-seized: live child is not re-dispatched"
# acquire against the live child must refuse
acq_rc=0
bash "$CLAIM" acquire --ticket "$T4" --version rev1 --seat alpha --run r4b --executor "$DEAD_PID" >/dev/null 2>&1 || acq_rc=$?
assert_eq "$acq_rc" "10" "recover-live-child-not-seized: re-acquire of a live child is refused"

# ---- recover-reconcile-before-archive --------------------------------------------------------------
isolate_case
T5="01RCVRREC0NC11EBEF0REARC5A"
commit_tip "$T5"
TOK5="$(bash "$CLAIM" acquire --ticket "$T5" --version rev1 --seat alpha --run r5 --executor "$DEAD_PID")"
open_attempt "$T5" "$TOK5" "$DEAD_PID" "feat/auto-$(id8_of "$T5")"
install_fleet "[{\"task_id\":\"$T5\",\"state\":\"open\",\"priority\":\"P0\"}]"
reset_calls
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-reconcile-before-archive: --target exits 0"
order="$(cat "$AUTOPILOT_STATE_DIR/refill-recover-order.jsonl" 2>/dev/null || true)"
recon_line="$(printf '%s\n' "$order" | grep -n '"step":"reconcile"' | head -n1 | cut -d: -f1)"
arch_line="$(printf '%s\n' "$order" | grep -n '"step":"archive"' | head -n1 | cut -d: -f1)"
[ -n "$recon_line" ] && [ -n "$arch_line" ] || fail "recover-reconcile-before-archive: order log missing steps"
[ "$recon_line" -lt "$arch_line" ] || fail "recover-reconcile-before-archive: reconcile must precede archive"
assert_eq "$(completion_rows "$T5")" "1" "recover-reconcile-before-archive: tip attached while the claim still fences"
assert_eq "$(implement_calls "$T5")" "0" "recover-reconcile-before-archive: implement redispatch is 0"

# Negative control: reverse the order. The same recover-reconcile-before-archive
# checks must fail (archive first drops the fencing claim, so the tip is not attached
# and/or the order log is reversed).
T5M="01RCVRREC0NC11EM0TANTARC5A"
commit_tip "$T5M"
TOK5M="$(bash "$CLAIM" acquire --ticket "$T5M" --version rev1 --seat alpha --run r5m --executor "$DEAD_PID")"
open_attempt "$T5M" "$TOK5M" "$DEAD_PID" "feat/auto-$(id8_of "$T5M")"
install_fleet "[{\"task_id\":\"$T5M\",\"state\":\"open\",\"priority\":\"P0\"}]"
reset_calls
out="$(REFILL_ARCHIVE_BEFORE_RECONCILE=1 timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
mut_order="$(cat "$AUTOPILOT_STATE_DIR/refill-recover-order.jsonl" 2>/dev/null || true)"
mut_recon="$(printf '%s\n' "$mut_order" | grep -n '"step":"reconcile"' | head -n1 | cut -d: -f1)"
mut_arch="$(printf '%s\n' "$mut_order" | grep -n '"step":"archive"' | head -n1 | cut -d: -f1)"
mut_rows="$(completion_rows "$T5M")"
mut_impl="$(implement_calls "$T5M")"
mut_red=0
if [ -n "$mut_recon" ] && [ -n "$mut_arch" ] && [ "$mut_recon" -lt "$mut_arch" ] \
   && [ "$mut_rows" = "1" ] && [ "${mut_impl:-0}" = "0" ]; then
  mut_red=0
else
  mut_red=1
fi
assert_eq "$mut_red" "1" "negative control: reversed reconcile/archive order turns recover-reconcile-before-archive red"

# Sweep round also reconciles before refill (order log).
reset_calls
# Minimal sweep stubs so the round can start without the live fleet.
mkdir -p "$TEST_TMP/sweep"
cat > "$TEST_TMP/sweep/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') printf '\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  'tasks --assignee') printf '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P1","title":"marked","refill_ok":true}]\n' ;;
  *) exit 0 ;;
esac
FLEET
chmod +x "$TEST_TMP/sweep/fleet"
printf 'alpha\t%s\n' "$TEST_TMP/repo" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
cat > "$TEST_TMP/sweep/board.js" <<'BOARD'
process.stdout.write('{"gateway":{"ok":true},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0}]}\n');
BOARD
AUTOPILOT_FLEET_BIN="$TEST_TMP/sweep/fleet" REFILL_SWEEP_BOARD_JS="$TEST_TMP/sweep/board.js" \
  REFILL_SWEEP_CHECK_MERGED_JS="$REPO_ROOT/scripts/check-fleet-task-merged.js" \
  timeout 60 bash "$SWEEP" --seat alpha --repo-root "$TEST_TMP/repo" >/dev/null 2>&1 || true
sweep_order="$(cat "$AUTOPILOT_STATE_DIR/refill-recover-order.jsonl" 2>/dev/null || true)"
s_recon="$(printf '%s\n' "$sweep_order" | grep -n '"step":"reconcile"' | head -n1 | cut -d: -f1)"
s_arch="$(printf '%s\n' "$sweep_order" | grep -n '"step":"archive"' | head -n1 | cut -d: -f1)"
[ -n "$s_recon" ] && [ -n "$s_arch" ] && [ "$s_recon" -lt "$s_arch" ] \
  || fail "sweep round reconciles before archive"

# ---- recover-stale-completion-journal --------------------------------------------------------------
# Base row stays stage=committed while the journal records merged. Occupancy and
# reattach must read the journal-merged row, free the slot, and skip from-branch.
isolate_case
T6="01RCVRSTALEJ0VRNA1MERGED6A"
U6="01RCVR0THERT1CKETQ0E0EAAA6"
SHA6="$(printf 'a%.0s' {1..40})"
mkdir -p "$REFILL_CLAIM_STORE/completion/$T6"
printf '{"schema_version":1,"task":"%s","commit_sha":"%s","stage":"committed","branch":"feat/auto-stale"}\n' \
  "$T6" "$SHA6" > "$REFILL_CLAIM_STORE/completion/$T6/$SHA6.json"
printf '{"u":true,"task":"%s","commit_sha":"%s","state":{"stage":"merged"}}\n' \
  "$T6" "$SHA6" > "$REFILL_CLAIM_STORE/completion/$T6/$SHA6.journal.jsonl"
install_fleet "[{\"task_id\":\"$T6\",\"state\":\"open\",\"priority\":\"P0\"},{\"task_id\":\"$U6\",\"state\":\"open\",\"priority\":\"P1\"}]"
reset_calls
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-stale-completion-journal: --target exits 0"
assert_eq "$(from_branch_calls "$T6")" "0" "recover-stale-completion-journal: merged journal row is not reattached"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ "$(implement_calls "$U6")" -ge 1 ] && break
  sleep 0.2
done
assert_eq "$(implement_calls "$U6")" "1" "recover-stale-completion-journal: merged ticket frees the slot for the next ticket"
assert_eq "$(implement_calls "$T6")" "0" "recover-stale-completion-journal: merged ticket is not re-implemented"

# ---- recover-stale-remote-tip-after-land -----------------------------------------------------------
# After land the local feat branch is gone, but origin/feat/auto-<id8> still carries
# Fleet-Task. A journal-merged ticket must ignore that leftover git tip so the next
# open ticket can start. Git-tip occupancy stays when no completion row exists yet
# (recover-commit-before-completion-row / recover-occupying-lease-undercount).
isolate_case
T8="01RCVRSTALET1PREM0TEMERG8A"
U8="01RCVR0THERT1CKETQ0E0EAAA8"
commit_tip "$T8"
BR8="feat/auto-$(id8_of "$T8")"
SHA8="$(git -C "$TEST_TMP/repo" rev-parse "$BR8")"
git -C "$TEST_TMP/repo" update-ref "refs/remotes/origin/$BR8" "$SHA8"
git -C "$TEST_TMP/repo" branch -D "$BR8" >/dev/null
mkdir -p "$REFILL_CLAIM_STORE/completion/$T8"
printf '{"schema_version":1,"task":"%s","commit_sha":"%s","stage":"committed","branch":"%s"}\n' \
  "$T8" "$SHA8" "$BR8" > "$REFILL_CLAIM_STORE/completion/$T8/$SHA8.json"
printf '{"u":true,"task":"%s","commit_sha":"%s","state":{"stage":"merged"}}\n' \
  "$T8" "$SHA8" > "$REFILL_CLAIM_STORE/completion/$T8/$SHA8.journal.jsonl"
install_fleet "[{\"task_id\":\"$T8\",\"state\":\"open\",\"priority\":\"P0\"},{\"task_id\":\"$U8\",\"state\":\"open\",\"priority\":\"P1\"}]"
reset_calls
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-stale-remote-tip-after-land: --target exits 0"
assert_eq "$(from_branch_calls "$T8")" "0" "recover-stale-remote-tip-after-land: merged journal row is not reattached"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ "$(implement_calls "$U8")" -ge 1 ] && break
  sleep 0.2
done
assert_eq "$(implement_calls "$U8")" "1" "recover-stale-remote-tip-after-land: leftover remote tip does not keep the merged ticket occupying"
assert_eq "$(implement_calls "$T8")" "0" "recover-stale-remote-tip-after-land: merged ticket is not re-implemented"

# ---- recover-occupying-lease-undercount ------------------------------------------------------------
# Crash after commit leaves a TTL-unexpired lease whose holder pid is dead.
# target_counts ignores that dead lease and there is no occupying-extra penalty, so active=0;
# the tipped ticket is still not re-dispatched, and the free slot goes to the next ticket.
isolate_case
T7="01RCVR0CCVPY1NGDEADEDLEA7A"
U7="01RCVR0THERT1CKETQ0E0EAAA7"
commit_tip "$T7"
TOK7="$(bash "$CLAIM" acquire --ticket "$T7" --version rev1 --seat alpha --run r7 --executor "$DEAD_PID")"
open_attempt "$T7" "$TOK7" "$DEAD_PID" "feat/auto-$(id8_of "$T7")"
mkdir -p "$AUTOPILOT_STATE_DIR/refill-leases"
now7="$(date +%s)"
printf '{"task_id":"%s","stage":"running","seat":"alpha","pid":%s,"lease_until":%s}\n' \
  "$T7" "$DEAD_PID" "$((now7 + 6000))" > "$AUTOPILOT_STATE_DIR/refill-leases/$T7.json"
install_fleet "[{\"task_id\":\"$T7\",\"state\":\"open\",\"priority\":\"P0\"},{\"task_id\":\"$U7\",\"state\":\"open\",\"priority\":\"P1\"}]"
reset_calls
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-occupying-lease-undercount: --target exits 0"
assert_contains "$out" "active=0" "recover-occupying-lease-undercount: dead leftover lease does not occupy the water level"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ "$(implement_calls "$U7")" -ge 1 ] && break
  sleep 0.2
done
assert_eq "$(implement_calls "$T7")" "0" "recover-occupying-lease-undercount: tipped ticket is not re-implemented"
assert_eq "$(implement_calls "$U7")" "1" "recover-occupying-lease-undercount: the next ticket takes the free slot"

# ---- recover-child-record-no-pid-live --------------------------------------------------------------
# Real launch writes child.json without a pid; the sibling qwen4 log carries dispatch_pid.
# After crash the leftover no-pid record must not stay live when that pid is dead and there is no tip.
isolate_case
T8="01RCVRCH11DN0P1DDEADT1P8AA"
SHORT8="np8"
printf '{"child":"q-%s","engine":"local","task":"%s"}\n' "$T8" "$T8" \
  > "$AUTOPILOT_DISPATCH_RUNS_DIR/$T8.$SHORT8.child.json"
printf '{"task":"%s","dispatch_pid":%s,"started_epoch":1}\n' "$T8" "$DEAD_PID" \
  > "$AUTOPILOT_DISPATCH_RUNS_DIR/$T8.$SHORT8.qwen4.log"
TOK8="$(bash "$CLAIM" acquire --ticket "$T8" --version rev1 --seat alpha --run r8 --executor "$DEAD_PID")"
git -C "$TEST_TMP/repo" branch "feat/auto-$(id8_of "$T8")" "$BASE"
open_attempt "$T8" "$TOK8" "$DEAD_PID" "feat/auto-$(id8_of "$T8")"
install_fleet "[{\"task_id\":\"$T8\",\"state\":\"open\",\"priority\":\"P0\"}]"
reset_calls
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-child-record-no-pid-live: --target exits 0"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ "$(implement_calls "$T8")" -ge 1 ] && break
  sleep 0.2
done
if [ "$(implement_calls "$T8")" -lt 1 ]; then
  out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [ "$(implement_calls "$T8")" -ge 1 ] && break
    sleep 0.2
  done
fi
assert_eq "$(implement_calls "$T8")" "1" "recover-child-record-no-pid-live: dead no-pid child with no tip is re-acquired"

# lane-launch leftover: runs/<run_id>/child.json has no pid and no task; run.json names the task.
isolate_case
T8L="01RCVRCH11DN0P1DANCH88AAA1"
RUN8="lane-20261221T000000Z-8"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR/$RUN8"
printf '{"child":"lane-child-8","engine":"local","run_id":"%s","at":"2026-12-21T00:00:00.000Z"}\n' "$RUN8" \
  > "$AUTOPILOT_DISPATCH_RUNS_DIR/$RUN8/child.json"
printf '{"run_id":"%s","task":"%s"}\n' "$RUN8" "$T8L" > "$AUTOPILOT_DISPATCH_RUNS_DIR/$RUN8/run.json"
printf '{"task":"%s","dispatch_pid":%s,"started_epoch":1}\n' "$T8L" "$DEAD_PID" \
  > "$AUTOPILOT_DISPATCH_RUNS_DIR/$RUN8/qwen4.log"
TOK8L="$(bash "$CLAIM" acquire --ticket "$T8L" --version rev1 --seat alpha --run r8l --executor "$DEAD_PID")"
git -C "$TEST_TMP/repo" branch "feat/auto-$(id8_of "$T8L")" "$BASE"
open_attempt "$T8L" "$TOK8L" "$DEAD_PID" "feat/auto-$(id8_of "$T8L")"
install_fleet "[{\"task_id\":\"$T8L\",\"state\":\"open\",\"priority\":\"P0\"}]"
reset_calls
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-child-record-no-pid-live: lane-launch --target exits 0"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ "$(implement_calls "$T8L")" -ge 1 ] && break
  sleep 0.2
done
if [ "$(implement_calls "$T8L")" -lt 1 ]; then
  out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [ "$(implement_calls "$T8L")" -ge 1 ] && break
    sleep 0.2
  done
fi
assert_eq "$(implement_calls "$T8L")" "1" "recover-child-record-no-pid-live: dead lane-launch child with no tip is re-acquired"

# ---- recover-reattach-timeout-stamp ----------------------------------------------------------------
# from-branch continuation longer than 30s must finish; stamp only after ticket-run succeeds.
isolate_case
T9="01RCVRREATTACHN0T1ME0VT9AA"
commit_tip "$T9"
TOK9="$(bash "$CLAIM" acquire --ticket "$T9" --version rev1 --seat alpha --run r9 --executor "$DEAD_PID")"
open_attempt "$T9" "$TOK9" "$DEAD_PID" "feat/auto-$(id8_of "$T9")"
install_fleet "[{\"task_id\":\"$T9\",\"state\":\"open\",\"priority\":\"P0\"}]"
reset_calls
out="$(RECOVER_FROM_BRANCH_DELAY=35 timeout 90 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-reattach-timeout-stamp: delayed --target exits 0"
assert_eq "$(from_branch_calls "$T9")" "1" "recover-reattach-timeout-stamp: continuation longer than 30s still completes"
assert_eq "$(implement_calls "$T9")" "0" "recover-reattach-timeout-stamp: implement redispatch is 0"

# A failed continuation must not stamp, so the next round retries.
isolate_case
T9F="01RCVRREATTACHFA11STAMP9FA"
commit_tip "$T9F"
TOK9F="$(bash "$CLAIM" acquire --ticket "$T9F" --version rev1 --seat alpha --run r9f --executor "$DEAD_PID")"
open_attempt "$T9F" "$TOK9F" "$DEAD_PID" "feat/auto-$(id8_of "$T9F")"
install_fleet "[{\"task_id\":\"$T9F\",\"state\":\"open\",\"priority\":\"P0\"}]"
reset_calls
out="$(RECOVER_FROM_BRANCH_FAIL=1 timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" "0" "recover-reattach-timeout-stamp: failed --target exits 0"
assert_eq "$(from_branch_calls "$T9F")" "0" "recover-reattach-timeout-stamp: failed continuation is not recorded as success"
stamp_count="$(find "$AUTOPILOT_STATE_DIR/refill-reattach" -type f 2>/dev/null | wc -l | tr -d ' ')"
assert_eq "$stamp_count" "0" "recover-reattach-timeout-stamp: failure does not write the reattach stamp"
reset_calls
out="$(timeout 60 bash "$REFILL" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$(from_branch_calls "$T9F")" "1" "recover-reattach-timeout-stamp: later round retries the unstamped continuation"

finalize_test
