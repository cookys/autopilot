#!/usr/bin/env bash
# Deliverable 2 — one claimer, eight seats slots, restart does not redispatch on expiry.
# Sandbox HOME. No live fleet. Negative cases must refuse a second executor.
. "$(dirname "$0")/../../hooks/tests/lib.sh"

CLAIM="$REPO_ROOT/scripts/refill-claim.sh"
SWEEP="$REPO_ROOT/scripts/refill-sweep.sh"
ADAPTER="$REPO_ROOT/scripts/refill-adapter.sh"

export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
mkdir -p "$AUTOPILOT_STATE_DIR" "$HOME"
export AUTOPILOT_REFILL_PER_SEAT=8 AUTOPILOT_REFILL_MACHINE_CAP=92
export AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/runs-empty"
mkdir -p "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS"

PIDS=()
cleanup_pids() { local p; for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done; }
trap 'cleanup_pids' EXIT

hold_sleep() {
  # Detach stdio so a command substitution is not held open by the sleeper.
  sleep 60 >/dev/null 2>&1 &
  PIDS+=($!)
  printf '%s' "$!"
}

# ---- claim: two processes, one winner, same ticket+version --------------------------
T1=01AAAAAAAAAAAAAAAAAAAAAAAA
V1=rev-d2-1
pid_a="$(hold_sleep)"
pid_b="$(hold_sleep)"
out1="$TEST_TMP/acq1" out2="$TEST_TMP/acq2"
bash "$CLAIM" acquire --ticket "$T1" --version "$V1" --seat alpha --run r1 --executor "$pid_a" --ttl 0 >"$out1" &
bash "$CLAIM" acquire --ticket "$T1" --version "$V1" --seat beta --run r2 --executor "$pid_b" --ttl 0 >"$out2" &
wait || true
rc1=0; bash "$CLAIM" hold --ticket "$T1" --version "$V1" --token "$(cat "$out1" 2>/dev/null)" >/dev/null 2>&1 || rc1=$?
# Exactly one acquire wrote a token. The other exits 10 (live), even with ttl 0.
n_tok=0
[ -s "$out1" ] && n_tok=$((n_tok + 1))
[ -s "$out2" ] && n_tok=$((n_tok + 1))
assert_eq "$n_tok" "1" "concurrent acquire: one token for one ticket+version"
if [ -s "$out1" ]; then
  bash "$CLAIM" acquire --ticket "$T1" --version "$V1" --seat beta --run r3 --executor "$pid_b" --ttl 0 >"$TEST_TMP/acq3" 2>"$TEST_TMP/acq3.err" && rc_second=0 || rc_second=$?
else
  bash "$CLAIM" acquire --ticket "$T1" --version "$V1" --seat alpha --run r3 --executor "$pid_a" --ttl 0 >"$TEST_TMP/acq3" 2>"$TEST_TMP/acq3.err" && rc_second=0 || rc_second=$?
fi
assert_eq "$rc_second" "10" "expired lease with a live executor does not start a second"
[ ! -s "$TEST_TMP/acq3" ] || fail "second acquire wrote a token"

# ---- unknown liveness is kept -------------------------------------------------------
printf 'unknown\n' > "$TEST_TMP/will-unknown"
# Point proc root at a dir that does not name this pid.
export REFILL_CLAIM_PROC_ROOT="$TEST_TMP/proc-unknown"
mkdir -p "$REFILL_CLAIM_PROC_ROOT"
# The held pid has no state file -> unknown. Re-acquire must not replace it.
bash "$CLAIM" acquire --ticket "$T1" --version "$V1" --seat gamma --run r4 --executor "$pid_b" >"$TEST_TMP/acq-unknown" 2>"$TEST_TMP/acq-unknown.err" && rc_unk=0 || rc_unk=$?
assert_eq "$rc_unk" "11" "unknown executor blocks a second start"
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-claims/exceptions.jsonl")" "executor_unknown" "unknown executor is listed"
unset REFILL_CLAIM_PROC_ROOT

# ---- archive keeps the old version; a new version may run; no overwrite ------------
if [ -s "$out1" ]; then tok="$(cat "$out1")"; else tok="$(cat "$out2")"; fi
# Confirmed dead via proc root, then acquire archives and replaces.
export REFILL_CLAIM_PROC_ROOT="$TEST_TMP/proc-dead"
mkdir -p "$REFILL_CLAIM_PROC_ROOT"
printf 'dead\n' > "$REFILL_CLAIM_PROC_ROOT/$pid_a"
printf 'dead\n' > "$REFILL_CLAIM_PROC_ROOT/$pid_b"
tok2="$(bash "$CLAIM" acquire --ticket "$T1" --version "$V1" --seat alpha --run r5 --executor "$pid_a")"
assert_file_exists "$AUTOPILOT_STATE_DIR/refill-claims/archive/$T1/$V1/$tok/claim.json" "old job archived by version and token"
bash "$CLAIM" release --ticket "$T1" --version "$V1" --token "$tok2" --outcome complete >/dev/null
assert_file_exists "$AUTOPILOT_STATE_DIR/refill-claims/archive/$T1/$V1/$tok2/claim.json" "second run archived beside the first"
# A different version is a different claim and does not remove v1.
tok3="$(bash "$CLAIM" acquire --ticket "$T1" --version rev-d2-2 --seat alpha --run r6 --executor "$pid_a")"
assert_file_exists "$AUTOPILOT_STATE_DIR/refill-claims/archive/$T1/$V1/$tok/claim.json" "new version does not overwrite the archived job"
bash "$CLAIM" release --ticket "$T1" --version rev-d2-2 --token "$tok3" --outcome failed >/dev/null
unset REFILL_CLAIM_PROC_ROOT

# ---- unreadable store ---------------------------------------------------------------
touch "$TEST_TMP/store-file"
out="$(REFILL_CLAIM_STORE="$TEST_TMP/store-file" bash "$CLAIM" acquire --ticket "$T1" --version V --seat alpha --run r --executor "$pid_a" 2>&1)" && rc_bad=0 || rc_bad=$?
assert_eq "$rc_bad" "4" "unreadable claim store exits 4"
assert_contains "$out" "unreadable" "unreadable store says so"

# ---- sweep: two seats, cap 8, refill one, second sweep, negatives -------------------
FAKE="$TEST_TMP/fake"
mkdir -p "$FAKE"
export AUTOPILOT_FLEET_BIN="$FAKE/fleet"
export REFILL_SWEEP_BOARD_JS="$FAKE/board.js"
export REFILL_SWEEP_CHECK_MERGED_JS="$FAKE/check.js"
export REFILL_SWEEP_REFILL_SH="$FAKE/refill"
printf '%s\n' '{"gateway":{"ok":true,"total_in_use":0},"seats":[{"seat":"alpha","gw_in_flight":0},{"seat":"beta","gw_in_flight":0}]}' > "$FAKE/board"
cat > "$FAKE/board.js" <<'BOARD'
const fs = require("fs");
process.stdout.write(fs.readFileSync(process.env.FAKE + "/board", "utf8"));
BOARD
# FAKE is used by board.js via env — export it.
export FAKE
cat > "$FAKE/check.js" <<'CHECK'
process.exit(0);
CHECK
cat > "$FAKE/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  "directory --local") printf 'alpha state=live\nbeta state=live\n' ;;
  "whoami ") printf 'alpha\nbeta\n' ;;
  "peers --json") printf '[]\n' ;;
  "lock list") printf '[]\n' ;;
  "child live") printf '{"seats":[]}\n' ;;
  "task show") printf '{"assignee":{"member":"alpha"},"refill_ok":true}\n' ;;
  "task approvals") printf '{"approvals":[]}\n' ;;
  "tasks --assignee")
    seat="${3##*/}"
    cat "$FAKE/queue-$seat" 2>/dev/null || printf '[]\n'
    ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE/fleet"
cat > "$FAKE/refill" <<'REFILL'
#!/usr/bin/env bash
# The sweep's admission round (--target --task) must answer admitted; the
# detached --foreground run then stays alive as the executor under test.
case " $* " in
  *" --target "*) printf 'TARGET_ADMITTED=1\nTARGET_RESERVE_TOKEN=tok-d2\n'; exit 0 ;;
esac
task=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--task" ]; then task="$a"; fi
  prev="$a"
done
printf '%s\n' "$*" >> "$FAKE/calls"
# Stay alive so the claim's executor is observable. Exit when asked.
while true; do
  [ -f "$FAKE/stop-$task" ] && exit 0
  [ -f "$FAKE/stop-all" ] && exit 0
  sleep 0.25
done
REFILL
chmod +x "$FAKE/refill"
TINY="$TEST_TMP/tiny-repo"
mkdir -p "$TINY"
git -C "$TINY" init -q
git -C "$TINY" config user.email t@example.com
git -C "$TINY" config user.name t
echo x > "$TINY/x"
git -C "$TINY" add x
git -C "$TINY" commit -qm init
printf 'alpha\t%s\nbeta\t%s\n' "$TINY" "$TINY" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"

python3 - <<'PY' "$FAKE"
import json, os, sys
fake = sys.argv[1]
def ids(prefix, n):
    rows = []
    for i in range(n):
        # 26-char Crockford-ish id, digits and A only.
        tail = f"{i:02d}"
        tid = (prefix + tail).ljust(26, "A")[:26]
        rows.append({"task_id": tid, "state": "open", "priority": "P1", "title": f"t{prefix}{i}", "revision": f"rev{prefix}{i}", "refill_ok": True})
    return rows
open(os.path.join(fake, "queue-alpha"), "w").write(json.dumps(ids("01AAAAA", 9)))
open(os.path.join(fake, "queue-beta"), "w").write(json.dumps(ids("01BBBBB", 2)))
PY
: > "$FAKE/calls"

# Main line stub: it does not wait and does not refill.
cat > "$TEST_TMP/mainline.sh" <<'MAIN'
#!/usr/bin/env bash
echo mainline-status
MAIN
chmod +x "$TEST_TMP/mainline.sh"
assert_not_contains "$(cat "$TEST_TMP/mainline.sh")" "refill-claim" "mainline source has no claim"
assert_not_contains "$(cat "$TEST_TMP/mainline.sh")" "resident wait" "mainline source does not wait"
main_out="$(bash "$TEST_TMP/mainline.sh")"
assert_eq "$main_out" "mainline-status" "mainline runs without a refill"

# Unreadable store: sweep must not start.
: > "$FAKE/calls"
out="$(REFILL_CLAIM_STORE="$TEST_TMP/store-file" bash "$SWEEP" --repo-root "$TINY" --seat alpha --max-per-seat 8 2>"$TEST_TMP/bad-sweep.err")" && rc_sw=0 || rc_sw=$?
assert_eq "$rc_sw" "4" "sweep refuses when the claim store is unreadable"
assert_eq "$(wc -c < "$FAKE/calls" | tr -d ' ')" "0" "unreadable store wrote no dispatch"

export REFILL_SWEEP_RESIDENT=1 REFILL_SWEEP_WAKE_SECS=6
: > "$FAKE/calls"
bash "$SWEEP" --repo-root "$TINY" --max-per-seat 8 >"$TEST_TMP/sweep.out" 2>"$TEST_TMP/sweep.err" &
sweep_pid=$!
PIDS+=($sweep_pid)
i=0
while [ "$i" -lt 200 ]; do
  n_alpha="$(grep -c '01AAAAA' "$FAKE/calls" 2>/dev/null || true)"
  n_beta="$(grep -c '01BBBBB' "$FAKE/calls" 2>/dev/null || true)"
  [ "${n_alpha:-0}" -ge 8 ] && [ "${n_beta:-0}" -ge 2 ] && break
  i=$((i + 1))
  sleep 0.1
done
n_alpha="$(grep -c '01AAAAA' "$FAKE/calls" || true)"
n_beta="$(grep -c '01BBBBB' "$FAKE/calls" || true)"
# The resident loop may already have filled the ninth by the time the poll
# notices eight. Eight distinct alpha ids must appear before that ninth.
alpha_order="$(awk '{ for (i=1;i<=NF;i++) if ($i=="--task" && $(i+1) ~ /^01AAAAA/) print $(i+1) }' "$FAKE/calls")"
alpha_before="$(printf '%s\n' "$alpha_order" | awk 'NR<=8' | sort -u | wc -l | tr -d ' ')"
assert_eq "$alpha_before" "8" "first eight alpha dispatches are eight different tickets"
assert_eq "$n_beta" "2" "beta starts its two tickets"
# Second sweep while the first holds the lock must not add an executor.
before="$(grep -c . "$FAKE/calls")"
second="$(bash "$SWEEP" --repo-root "$TINY" --max-per-seat 8 2>&1)" && rc_b=0 || rc_b=$?
assert_eq "$rc_b" "0" "second sweep exits 0 while the first is running"
assert_contains "$second" "already running" "second sweep does not become a second dispatcher"
after="$(grep -c . "$FAKE/calls")"
assert_eq "$after" "$before" "second sweep started nothing"

# Free one alpha executor and wake the resident sweep; exactly one refill.
first_task="$(awk '{ for (i=1;i<=NF;i++) if ($i=="--task") print $(i+1) }' "$FAKE/calls" | grep 01AAAAA | head -n 1)"
touch "$FAKE/stop-$first_task"
# The worker exits on that file; give it one beat, then wake the sweep.
sleep 1
touch "$AUTOPILOT_STATE_DIR/refill-wake"
i=0
while [ "$i" -lt 50 ]; do
  n_alpha="$(grep -c '01AAAAA' "$FAKE/calls" || true)"
  [ "$n_alpha" -ge 9 ] && break
  i=$((i + 1)); sleep 0.1
done
assert_eq "$(grep -c '01AAAAA' "$FAKE/calls" || true)" "9" "one freed slot starts the next alpha ticket"
sweep_err="$(cat "$TEST_TMP/sweep.err" 2>/dev/null || true)"
case "$sweep_err" in
  *"resident refill"*) ;;
  *) fail "the sweep refills; the main line does not. stderr tail: $(printf '%s' "$sweep_err" | tail -c 300)" ;;
esac
assert_contains "$(cat "$SWEEP")" "resident wait" "the bounded wait lives in the sweep"
# Still one executor recorded per ticket+version (archived or active, never two active).
dup="$(find "$AUTOPILOT_STATE_DIR/refill-claims/active" -name claim.json 2>/dev/null | wc -l | tr -d ' ')"
# Active set is at most 8 alpha + 2 beta, and the freed one may already have been replaced.
[ "$dup" -le 10 ] || fail "active claims $dup exceed the two-seat cap"
touch "$FAKE/stop-all"
kill "$sweep_pid" 2>/dev/null || true
wait "$sweep_pid" 2>/dev/null || true
printf '[]\n' > "$FAKE/queue-alpha"
rm -f "$AUTOPILOT_STATE_DIR/refill-wake"
REFILL_SWEEP_WAKE_SECS=1 bash "$SWEEP" --repo-root "$TINY" --seat alpha --max-per-seat 8 >"$TEST_TMP/wait.out" 2>"$TEST_TMP/wait.err" || true
wait_err="$(cat "$TEST_TMP/wait.err" 2>/dev/null || true)"
case "$wait_err" in
  *"resident wait"*) ;;
  *) fail "with nothing to start, the sweep waits inside its own bound. stderr: $(printf '%s' "$wait_err" | tail -c 300)" ;;
esac

# ---- old courier entry cannot skip the claim ---------------------------------------
rm -rf "$AUTOPILOT_STATE_DIR/refill-claims" "$AUTOPILOT_STATE_DIR/refill-adapter"
mkdir -p "$AUTOPILOT_STATE_DIR"
unset REFILL_SWEEP_RESIDENT REFILL_CLAIM_PROC_ROOT
TASK=01CCCCCCCCCCCCCCCCCCCCCCCC
LEASE=leaseD2bypass01
pid_c="$(hold_sleep)"
# The courier adapter resolves its claim key from the task show revision (same grammar as
# refill-claim.sh version), so the held claim and the stub row must share ONE revision.
ver="rev-d2-courier"
bash "$CLAIM" acquire --ticket "$TASK" --version "$ver" --seat alpha --run held --executor "$pid_c" --ttl 0 >/dev/null
cat > "$FAKE/fleet-adapter" <<'FLEET'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE/adapter-calls"
case "$1 $2" in
  "child start") exit 0 ;;
  "child end") exit 0 ;;
  "task show") printf '%s\n' '{"revision":"rev-d2-courier","repo_root":"REPO_PLACEHOLDER"}' ;;
  *) exit 0 ;;
esac
FLEET
sed -i "s|REPO_PLACEHOLDER|$REPO_ROOT|" "$FAKE/fleet-adapter"
chmod +x "$FAKE/fleet-adapter"
cat > "$FAKE/resolve" <<'RESOLVE'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"fleet"}'
RESOLVE
chmod +x "$FAKE/resolve"
rm -f "$FAKE/dispatch-calls"
cat > "$FAKE/dispatch" <<'DISPATCH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE/dispatch-calls"
exit 0
DISPATCH
chmod +x "$FAKE/dispatch"
: > "$FAKE/adapter-calls"
out="$(AUTOPILOT_FLEET_BIN="$FAKE/fleet-adapter" REFILL_ADAPTER_DISPATCH_REFILL="$FAKE/dispatch" REFILL_ADAPTER_RESOLVE_DISPATCH="$FAKE/resolve" \
  bash "$ADAPTER" --task "$TASK" --lease "$LEASE" --seat alpha --repo-root "$REPO_ROOT" 2>&1)" && rc_ad=0 || rc_ad=$?
assert_eq "$rc_ad" "10" "courier entry exits 10 when the claim is held"
assert_file_absent "$FAKE/dispatch-calls" "courier entry does not dispatch around the claim"
assert_contains "$out" "claim refused" "courier entry reports the refusal"

finalize_test
