#!/usr/bin/env bash
# MUST-FIX: one version key, live executor pid, title tabs, node argv separator.
. "$(dirname "$0")/../../hooks/tests/lib.sh"

CLAIM="$REPO_ROOT/scripts/refill-claim.sh"
SWEEP="$REPO_ROOT/scripts/refill-sweep.sh"
ADAPTER="$REPO_ROOT/scripts/refill-adapter.sh"
DISPATCH="$REPO_ROOT/scripts/dispatch-ticket.sh"
TICKET_RUN="$REPO_ROOT/scripts/ticket-run.sh"

export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
mkdir -p "$AUTOPILOT_STATE_DIR" "$HOME"
export REFILL_CLAIM_STORE="$AUTOPILOT_STATE_DIR/refill-claims"

PIDS=()
cleanup_pids() {
  local p
  if [ -f "$TEST_TMP/fake/groups" ]; then
    while read -r p; do kill -- -"$p" 2>/dev/null || true; done < "$TEST_TMP/fake/groups"
  fi
  for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done
}
trap 'cleanup_pids; cleanup_test_tmp' EXIT
# Detached children must not inherit the test harness sandbox locks.
[ -z "$__TEST_LIVE_LOCK_FD" ] || { exec {__TEST_LIVE_LOCK_FD}>&-; }
[ -z "$__TEST_SHORT_LOCK_FD" ] || { exec {__TEST_SHORT_LOCK_FD}>&-; }

hold_sleep() {
  sleep 60 >/dev/null 2>&1 &
  PIDS+=($!)
  printf '%s' "$!"
}

T=01AAAAAAMSTFXREVKEYAAAAAAA
REV=rev-shared-1

# ---- node: a leading-dash revision is data, and --require is not a preload ----
payload="$TEST_TMP/preload.js"
printf '%s\n' 'require("fs").writeFileSync(process.env.PRELOAD_MARK, "ran\n")' > "$payload"
mark="$TEST_TMP/preload-mark"
export PRELOAD_MARK="$mark"
out="$(bash "$CLAIM" version --ticket "$T" --revision '-rev1' 2>"$TEST_TMP/ver.err")" && rc_ver=0 || rc_ver=$?
assert_eq "$rc_ver" "0" "leading-dash revision is a version, not a node flag"
assert_eq "$out" "-rev1" "version prints the leading-dash revision"
bash "$CLAIM" version --ticket "$T" --revision "--require=$payload" >"$TEST_TMP/req.out" 2>"$TEST_TMP/req.err" && rc_req=0 || rc_req=$?
assert_eq "$rc_req" "2" "require-shaped revision is rejected by the version grammar"
assert_file_absent "$mark" "require-shaped revision does not preload"

# Reconcile archives a claim whose executor has exited.
sleep 0 & dead_pid=$!
wait "$dead_pid" || true
bash "$CLAIM" acquire --ticket "$T" --version dead-reconcile --seat alpha --run dead --executor "$dead_pid" >/dev/null
bash "$CLAIM" reconcile >/dev/null
assert_file_absent "$REFILL_CLAIM_STORE/active/$T/dead-reconcile/claim.json" "reconcile archives a dead executor"

# ---- one version for sweep, dispatch, adapter, and ticket-run ----
expect="$(bash "$CLAIM" version --ticket "$T" --revision "$REV")"
assert_eq "$expect" "$REV" "shared version function keeps the task revision"

FAKE="$TEST_TMP/fake"
mkdir -p "$FAKE"
REAL_TIMEOUT="$(command -v timeout)"
cat > "$FAKE/timeout" <<TIMEOUT
#!/usr/bin/env bash
[ "\$1" != 14400 ] || set -- 60 "\${@:2}"
exec "$REAL_TIMEOUT" "\$@"
TIMEOUT
chmod +x "$FAKE/timeout"
export PATH="$FAKE:$PATH"
export AUTOPILOT_FLEET_BIN="$FAKE/fleet"
cat > "$FAKE/fleet" <<FLEET
#!/usr/bin/env bash
case "\$1 \$2" in
  "directory --local") printf 'alpha state=live\n' ;;
  "whoami ") printf 'alpha\n' ;;
  "peers --json") printf '[]\n' ;;
  "lock list") printf '[]\n' ;;
  "child live") printf '{"seats":[]}\n' ;;
  "task show") [ "\${FAKE_SHOW_FAIL:-}" != 1 ] || exit 1; [ "\${FAKE_SHOW_BAD:-}" != 1 ] || { printf invalid; exit 0; }; printf '%s\n' '{"title":"goal","body":"goal","done_when_items":["done"],"revision":"outer-revision","version":"outer-version","task":{"revision":"$REV","version":"nested-version"},"repo_root":"$TEST_TMP/repo","refill_ok":true}' ;;
  "task approvals") printf '%s\n' '{"approvals":[]}' ;;
  "tasks --assignee")
    cat "$FAKE/queue" 2>/dev/null || printf '[]\n'
    ;;
  "child start") exit 0 ;;
  "child end") exit 0 ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE/fleet"
printf '%s\n' "[{\"task_id\":\"$T\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"hello\\tworld\",\"revision\":\"outer-revision\",\"version\":\"outer-version\",\"task\":{\"revision\":\"$REV\",\"version\":\"nested-version\"},\"refill_ok\":true,\"created_at\":\"2026-12-12T01:00:00Z\",\"waiting_on\":null}]" > "$FAKE/queue"
cat > "$FAKE/board.js" <<'BOARD'
const fs = require("fs");
process.stdout.write('{"gateway":{"ok":true,"total_in_use":0},"seats":[{"seat":"alpha","gw_in_flight":0}]}');
BOARD
cat > "$FAKE/check.js" <<'CHECK'
process.exit(0);
CHECK
cat > "$FAKE/refill" <<REFILL
#!/usr/bin/env bash
# The sweep's first --target round must answer admitted; the detached
# --foreground run then stays alive as the executor under test.
case " \$* " in
  *" --target "*) printf 'TARGET_ADMITTED=1\nTARGET_RESERVE_TOKEN=tok-bind-fail\n'; exit 0 ;;
esac
printf '%s\n' "\${AUTOPILOT_TICKET_VERSION:-}" > "$FAKE/seen-version"
printf '%s\n' "\$\$" > "$FAKE/refill-pid"
ps -o pgid= -p "\$\$" | tr -d " " >> "$FAKE/groups"
while true; do
  [ -f "$FAKE/stop-all" ] && exit 0
  sleep 0.25
done
REFILL
chmod +x "$FAKE/refill"
REPO="$TEST_TMP/repo"
mkdir -p "$REPO"
git -C "$REPO" init -q
git -C "$REPO" config user.email t@example.com
git -C "$REPO" config user.name t
echo x > "$REPO/x"
git -C "$REPO" add x
git -C "$REPO" commit -qm init
printf 'alpha\t%s\n' "$REPO" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
export REFILL_SWEEP_BOARD_JS="$FAKE/board.js"
export REFILL_SWEEP_CHECK_MERGED_JS="$FAKE/check.js"
export REFILL_SWEEP_REFILL_SH="$FAKE/refill"
export AUTOPILOT_REFILL_PER_SEAT=8 AUTOPILOT_REFILL_MACHINE_CAP=92
export AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/runs-empty"
mkdir -p "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS"
bash "$SWEEP" --repo-root "$REPO" --seat alpha --max-per-seat 8 >"$TEST_TMP/sweep.out" 2>"$TEST_TMP/sweep.err" || true
i=0
seen=""
while [ "$i" -lt 30 ]; do
  seen="$(cat "$FAKE/seen-version" 2>/dev/null || true)"
  [ -n "$seen" ] && break
  i=$((i + 1)); sleep 0.1
done
assert_eq "$seen" "$expect" "sweep acquire key is the task revision, not a title tab"
if [ -f "$FAKE/refill-pid" ]; then PIDS+=("$(cat "$FAKE/refill-pid")"); fi

# Courier with an empty REFILL_CLAIM_REVISION still uses the task revision.
pid_hold="$(hold_sleep)"
digest="$(bash "$CLAIM" version --ticket "$T")"
# The sweep already holds $expect. A second courier start must lose on that same key.
cat > "$FAKE/resolve" <<'RESOLVE'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"fleet","model":"m"}'
RESOLVE
chmod +x "$FAKE/resolve"
# Unquoted heredoc: $FAKE/$REPO_ROOT bake in at CREATION time (they are not exported, so a quoted
# heredoc would leave the stub expanding them to empty at runtime). Runtime vars stay escaped.
cat > "$FAKE/dispatch-refill" <<DISPATCH
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FAKE/dispatch-calls"
exit 0
DISPATCH
chmod +x "$FAKE/dispatch-refill"
rm -f "$FAKE/dispatch-calls"
unset REFILL_CLAIM_REVISION
out="$(AUTOPILOT_FLEET_BIN="$FAKE/fleet" REFILL_ADAPTER_DISPATCH_REFILL="$FAKE/dispatch-refill" REFILL_ADAPTER_RESOLVE_DISPATCH="$FAKE/resolve" \
  bash "$ADAPTER" --task "$T" --lease leaseMustfix01 --seat alpha --repo-root "$REPO" 2>&1)" && rc_ad=0 || rc_ad=$?
assert_eq "$rc_ad" "10" "courier uses the task revision and loses to the sweep claim"
assert_file_absent "$FAKE/dispatch-calls" "courier does not start a second executor"
assert_not_contains "$out" "$digest" "courier does not fall through to the ticket digest"

# Both command failure and malformed output must refuse the lookup.
for mode in FAKE_SHOW_FAIL FAKE_SHOW_BAD; do
  out="$(env "$mode=1" AUTOPILOT_FLEET_BIN="$FAKE/fleet" REFILL_ADAPTER_DISPATCH_REFILL="$FAKE/dispatch-refill" REFILL_ADAPTER_RESOLVE_DISPATCH="$FAKE/resolve" bash "$ADAPTER" --task "$T" --lease leaseMustfix01 --seat alpha --repo-root "$REPO" 2>&1)" && lookup_rc=0 || lookup_rc=$?
  assert_eq "$lookup_rc" "4" "adapter refuses failed or invalid task show ($mode)"
done

# Direct dispatch acquires the same revision and records the detached child, not its own pid.
cat > "$FAKE/ticket-run" <<'RUN'
#!/usr/bin/env bash
case "$*" in
  *--dry-run*) exit 0 ;;
esac
printf '%s\n' "$$" > "$FAKE/ticket-run-pid"
sleep 60
RUN
chmod +x "$FAKE/ticket-run"
# Drop the sweep's child so this dispatch is the only live executor, then re-acquire is the dispatch's job.
touch "$FAKE/stop-all"
if [ -f "$FAKE/refill-pid" ]; then wait "$(cat "$FAKE/refill-pid")" 2>/dev/null || true; fi
# Archive the sweep claim by marking its executor dead and reconciling.
refill_pid="$(cat "$FAKE/refill-pid" 2>/dev/null || true)"
export REFILL_CLAIM_PROC_ROOT="$TEST_TMP/proc"
mkdir -p "$REFILL_CLAIM_PROC_ROOT"
[ -n "$refill_pid" ] && printf 'dead\n' > "$REFILL_CLAIM_PROC_ROOT/$refill_pid"
bash "$CLAIM" reconcile >/dev/null 2>&1 || true
unset REFILL_CLAIM_PROC_ROOT
rm -f "$FAKE/stop-all" "$FAKE/seen-version"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs" AUTOPILOT_DISPATCH_LOG_DIR="$TEST_TMP/runs"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
bash "$DISPATCH" "$T" --repo-root "$REPO" >"$TEST_TMP/dispatch.out" 2>"$TEST_TMP/dispatch.err" &
disp=$!
PIDS+=($disp)
i=0
exec_pid=""
while [ "$i" -lt 50 ]; do
  exec_pid="$(node -e 'const fs=require("fs"); const p=process.argv[1]; try{process.stdout.write(String(JSON.parse(fs.readFileSync(p,"utf8")).executor||""))}catch{}' "$REFILL_CLAIM_STORE/active/$T/$expect/claim.json" 2>/dev/null || true)"
  if [ -n "$exec_pid" ] && [ "$exec_pid" != "$disp" ] && kill -0 "$exec_pid" 2>/dev/null; then break; fi
  i=$((i + 1)); sleep 0.1
done
wait "$disp" 2>/dev/null || true
kill -0 "$exec_pid" 2>/dev/null && live=1 || live=0
assert_eq "$live" "1" "dispatch binds the detached child, which stays alive after the launcher exits"
[ "$exec_pid" != "$disp" ] || fail "dispatch left its own pid on the claim"
second="$(bash "$CLAIM" acquire --ticket "$T" --version "$expect" --seat other --run r --executor "$pid_hold" 2>&1)" && rc2=0 || rc2=$?
assert_eq "$rc2" "10" "a second acquire on the shared revision loses while the child lives"
assert_file_exists "$REFILL_CLAIM_STORE/active/$T/$expect/claim.json" "dispatch claim directory is the task revision"
assert_file_absent "$REFILL_CLAIM_STORE/active/$T/$digest/claim.json" "dispatch does not also claim the ticket digest"

# ticket-run hold rebinds the executor to its own pid before work.
tr_pid_file="$TEST_TMP/tr.pid"
cat > "$FAKE/hetero" <<'HETERO'
#!/usr/bin/env bash
sleep 60
HETERO
chmod +x "$FAKE/hetero"
brief="$TEST_TMP/brief.md"
printf '%s\n' "Fleet-Task: $T" > "$brief"
# The dispatch child still holds the revision. ticket-run joins it with the token.
tok="$(node -e 'const fs=require("fs"); const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(j.fencing)' "$REFILL_CLAIM_STORE/active/$T/$expect/claim.json")"
AUTOPILOT_TICKET_VERSION="$expect" REFILL_CLAIM_TOKEN="$tok" TICKET_RUN_HETERO="$FAKE/hetero" AUTOPILOT_TICKET_RUN_NO_COMMENT=1 FLEET_BIN="$FAKE/fleet" \
  bash "$TICKET_RUN" --brief "$brief" --fleet-task "$T" --branch "feat/mustfix" --repo-root "$REPO" --no-push >"$TEST_TMP/tr.out" 2>"$TEST_TMP/tr.err" &
tr=$!
PIDS+=($tr)
i=0
bound=""
while [ "$i" -lt 40 ]; do
  bound="$(node -e 'const fs=require("fs"); try{process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).executor||""))}catch{}' "$REFILL_CLAIM_STORE/active/$T/$expect/claim.json" 2>/dev/null || true)"
  [ "$bound" = "$tr" ] && break
  i=$((i + 1)); sleep 0.1
done
assert_eq "$bound" "$tr" "ticket-run binds the claim to its own pid before work"
kill "$tr" 2>/dev/null || true

# Bind failure kills the detached child and does not leave the sweep pid holding a live child.
rm -rf "$REFILL_CLAIM_STORE"
mkdir -p "$AUTOPILOT_STATE_DIR"
cat > "$FAKE/claim-bind-fail" <<WRAP
#!/usr/bin/env bash
if [ "\$1" = "bind" ]; then exit 1; fi
exec bash "$CLAIM" "\$@"
WRAP
chmod +x "$FAKE/claim-bind-fail"
rm -f "$FAKE/refill-pid" "$FAKE/stop-all"
REFILL_SWEEP_CLAIM_SH="$FAKE/claim-bind-fail" bash "$SWEEP" --repo-root "$REPO" --seat alpha --max-per-seat 8 >"$TEST_TMP/sweep2.out" 2>"$TEST_TMP/sweep2.err" || true
child="$(cat "$FAKE/refill-pid" 2>/dev/null || true)"
if [ -n "$child" ] && kill -0 "$child" 2>/dev/null; then child_live=1; else child_live=0; fi
assert_eq "$child_live" "0" "bind failure does not leave the detached child running"
assert_contains "$(cat "$TEST_TMP/sweep2.err")" "bind failed" "bind failure is reported"

# ---- MUST-FIX claim-clear-unlocked: a concurrent same-lease re-send whose claim is REFUSED
# must clear .started under the lease lock, so the refused attempt's re-send never reports
# already_started for a dispatch that never ran (the courier must be able to 補位). ----
# Negative control by construction: the lease lock must be HELD THROUGH the claim acquire. Under
# the defect the unlock happens before the refusal cleanup, so a second same-lease process can run
# its whole acquire-refuse-cleanup cycle (end the child, rm .started) while the first is still
# inside that cleanup; the first then re-asserts a marker it never owns, and a third re-send sees
# that orphan marker and exits 0 already_started. With the fix, the second process cannot even
# read .started until the first has finished its cleanup under the lock.
# Dedicated fleet stub: `child end` sleeps so the refusal-cleanup window is wide and deterministic.
cat > "$FAKE/fleet-race" <<FLEETRACE
#!/usr/bin/env bash
case "\$1 \$2" in
  "task show") printf '%s\n' '{"title":"goal","body":"goal","done_when_items":["done"],"revision":"outer-revision","version":"outer-version","task":{"revision":"$REV","version":"nested-version"},"repo_root":"$REPO"}' ;;
  "child start") exit 0 ;;
  "child end") sleep 0.5; exit 0 ;;
  "peers --json") printf '[]\n' ;;
  *) exit 1 ;;
esac
FLEETRACE
chmod +x "$FAKE/fleet-race"
# Claim held at the revision the stub's task show resolves: every attempt's acquire must be refused.
pid_holder="$(hold_sleep)"
rm -rf "$REFILL_CLAIM_STORE"
mkdir -p "$AUTOPILOT_STATE_DIR" "$REFILL_CLAIM_STORE"
T_RACE=01AAAAAAMSTFXRACEKEY00000A
bash "$CLAIM" acquire --ticket "$T_RACE" --version "$REV" --seat alpha --run race-held --executor "$pid_holder" >/dev/null
rm -f "$FAKE/dispatch-calls" "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter"
run_race() { # <out-file> — one adapter run for leaseRace01 against the held claim
  AUTOPILOT_FLEET_BIN="$FAKE/fleet-race" REFILL_ADAPTER_DISPATCH_REFILL="$FAKE/dispatch-refill" REFILL_ADAPTER_RESOLVE_DISPATCH="$FAKE/resolve" \
    bash "$ADAPTER" --task "$T_RACE" --lease leaseRace01 --seat alpha --repo-root "$REPO" >"$1" 2>&1
}
run_race "$TEST_TMP/race1.out" & race1=$!
run_race "$TEST_TMP/race2.out" & race2=$!
wait "$race1" 2>/dev/null || true
wait "$race2" 2>/dev/null || true
race1_out="$(cat "$TEST_TMP/race1.out" 2>/dev/null || true)"
race2_out="$(cat "$TEST_TMP/race2.out" 2>/dev/null || true)"
assert_not_contains "$race1_out" "already_started" "a refused-claim concurrent re-send never reports already_started (run 1)"
assert_not_contains "$race2_out" "already_started" "a refused-claim concurrent re-send never reports already_started (run 2)"
assert_file_absent "$AUTOPILOT_STATE_DIR/refill-adapter/leaseRace01.started" "the refused concurrent attempts leave no .started marker behind"
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl" 2>/dev/null)" '"step":"claim_refused"' "the refused attempts record claim_refused"
assert_file_absent "$FAKE/dispatch-calls" "a refused claim never dispatches"
# Deterministic single-refusal shape: the same lease, refused once, clears its marker; the
# re-send retries (refused again by the same held claim), never already_started.
rm -f "$FAKE/dispatch-calls"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter"
run_race "$TEST_TMP/seq1.out" && rc_seq=0 || rc_seq=$?
out="$(cat "$TEST_TMP/seq1.out" 2>/dev/null || true)"
assert_neq "$rc_seq" "0" "a refused claim never exits 0"
assert_not_contains "$out" "already_started" "the refused attempt does not report already_started"
run_race "$TEST_TMP/seq2.out" && rc_seq2=0 || rc_seq2=$?
out="$(cat "$TEST_TMP/seq2.out" 2>/dev/null || true)"
assert_neq "$rc_seq2" "0" "the re-send after a refused claim is not already_started (補位 stays free)"
assert_not_contains "$out" "already_started" "the re-send retries instead of reporting already_started"
assert_file_absent "$AUTOPILOT_STATE_DIR/refill-adapter/leaseRace01.started" "the refused claim clears .started under the lock"
kill "$pid_holder" 2>/dev/null || true

# ---- MUST-FIX absent-revision-digest-key: a task show with NO revision field is NOT a refusal —
# the hub's show row carries no version, so the version falls back to the ticket digest key
# (refill-claim.sh's --revision "" fallback: first 32 hex of sha256 of the ticket id) and both the
# adapter and ticket-run proceed. A malformed JSON show still refuses with exit 4 (show_invalid). ----
rm -rf "$REFILL_CLAIM_STORE"
mkdir -p "$AUTOPILOT_STATE_DIR"
cat > "$FAKE/fleet-norev" <<FLEETNOREV
#!/usr/bin/env bash
case "\$1 \$2" in
  "child start") printf 'started\n' >> "$FAKE/child-start-calls"; exit 0 ;;
  "child end") exit 0 ;;
  "task show") printf '%s\n' '{"title":"goal","body":"goal","done_when_items":["done"],"repo_root":"$REPO"}' ;;
  "peers --json") printf '[]\n' ;;
  *) exit 1 ;;
esac
FLEETNOREV
chmod +x "$FAKE/fleet-norev"
rm -f "$FAKE/child-start-calls" "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter"
out="$(AUTOPILOT_FLEET_BIN="$FAKE/fleet-norev" REFILL_ADAPTER_DISPATCH_REFILL="$FAKE/dispatch-refill" REFILL_ADAPTER_RESOLVE_DISPATCH="$FAKE/resolve" \
  bash "$ADAPTER" --task "$T_RACE" --lease leaseNoRev01 --seat alpha 2>&1)" && rc_norev=0 || rc_norev=$?
assert_eq "$rc_norev" "0" "a task show without a revision dispatches on the digest key (no exit-4 refusal)"
assert_eq "$(cat "$FAKE/child-start-calls" 2>/dev/null | wc -l | tr -d ' ')" "1" "an absent revision still registers the child"
assert_not_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl" 2>/dev/null)" '"step":"show_invalid"' "an absent revision is no longer show_invalid"
# The digest fallback version is 32 hex chars — refill-claim.sh's sha256(ticket) prefix.
digest_norev="$(bash "$CLAIM" version --ticket "$T_RACE" --revision "")"
assert_eq "$(printf '%s' "$digest_norev" | grep -c '^[0-9a-f]\{32\}$')" "1" "the digest fallback version is 32 hex chars"
# The re-send of the SAME lease is deduped by .started (the dispatch ran), not refused show_invalid.
out="$(AUTOPILOT_FLEET_BIN="$FAKE/fleet-norev" REFILL_ADAPTER_DISPATCH_REFILL="$FAKE/dispatch-refill" REFILL_ADAPTER_RESOLVE_DISPATCH="$FAKE/resolve" \
  bash "$ADAPTER" --task "$T_RACE" --lease leaseNoRev01 --seat alpha 2>&1)" && rc_norev2=0 || rc_norev2=$?
assert_not_contains "$out" "show_invalid" "the absent-revision re-send never reports show_invalid"

# ---- MUST-FIX free-text-version-not-revision: task.version is the fleet admit dedup key (free
# text), NOT a revision. A show row whose version fields carry free text with spaces is NOT a
# claim key: the revision resolves empty (the outer/inner revision fields are absent) and the
# version falls back to the digest key — no exit 2 from refill-claim.sh's version grammar, no
# ticket failure. Negative control: with the defect (o.task?.version / o.version in the candidate
# list) the free text reaches refill-claim.sh version and exits 2. ----
rm -rf "$REFILL_CLAIM_STORE"
mkdir -p "$AUTOPILOT_STATE_DIR"
cat > "$FAKE/fleet-freetext" <<FLEETFREETEXT
#!/usr/bin/env bash
case "\$1 \$2" in
  "child start") printf 'started\n' >> "$FAKE/child-start-freetext"; exit 0 ;;
  "child end") exit 0 ;;
  "task show") printf '%s\n' '{"title":"goal","body":"goal","done_when_items":["done"],"version":"has space free text","task":{"version":"has space free text"}}' ;;
  "peers --json") printf '[]\n' ;;
  *) exit 1 ;;
esac
FLEETFREETEXT
chmod +x "$FAKE/fleet-freetext"
rm -f "$FAKE/child-start-freetext" "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter"
out="$(AUTOPILOT_FLEET_BIN="$FAKE/fleet-freetext" REFILL_ADAPTER_DISPATCH_REFILL="$FAKE/dispatch-refill" REFILL_ADAPTER_RESOLVE_DISPATCH="$FAKE/resolve" \
  bash "$ADAPTER" --task "$T_RACE" --lease leaseFreeTxt1 --seat alpha 2>&1)" && rc_free=0 || rc_free=$?
assert_eq "$rc_free" "0" "a free-text version (spaces) never fails the ticket — the digest key carries it"
assert_neq "$rc_free" "2" "a free-text version is not passed to the version grammar (no exit 2)"
assert_eq "$(cat "$FAKE/child-start-freetext" 2>/dev/null | wc -l | tr -d ' ')" "1" "a free-text version still registers the child"
digest_free="$(bash "$CLAIM" version --ticket "$T_RACE")"
assert_eq "$digest_free" "$(bash "$CLAIM" version --ticket "$T_RACE" --revision "")" "the free-text version resolves to the same digest key as an empty revision"
assert_not_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl" 2>/dev/null)" '"step":"show_invalid"' "a free-text version is no longer show_invalid"
# The stub dispatch-refill exits 0, so the adapter RELEASES with outcome=complete — which archives
# the claim under archive/<ticket>/<version>/<token>/. The claim key is still the digest: assert
# the digest key under active/ OR archive/ (with the old defect the version grammar exits 2 and no
# claim ever exists; the free text can never be a directory name).
digest_claim_found=0
for d in "$REFILL_CLAIM_STORE/active/$T_RACE/$digest_free" "$REFILL_CLAIM_STORE/archive/$T_RACE/$digest_free"; do
  if [ -e "$d" ]; then digest_claim_found=1; break; fi
done
assert_eq "$digest_claim_found" "1" "the claim lands on the digest key (active/ or archive/ after a clean release), not on the free-text version"
assert_file_absent "$REFILL_CLAIM_STORE/active/$T_RACE/has space free text" "no claim directory is named by the free-text version"
# ticket-run reads the same show field: free text in the version fields does not exit 2 at the
# claim gate either (the run proceeds past it — a missing engine/stub exits non-0 but never 2).
# The claim spy logs the version subcommand and forwards to the real refill-claim.sh; it must
# EXIST before this first ticket-run case references it, or TICKET_RUN_CLAIM_SH points at a
# missing file and the version call dies 127 ("claim version failed") for the wrong reason.
# Unquoted heredoc: $FAKE/$REPO_ROOT bake in at CREATION time (not exported); runtime vars escaped.
: > "$FAKE/claim-calls"
cat > "$FAKE/claim-spy" <<CLAIMSPY
#!/usr/bin/env bash
printf '%s\n' "\$1" >> "$FAKE/claim-calls"
exec bash "$REPO_ROOT/scripts/refill-claim.sh" "\$@"
CLAIMSPY
chmod +x "$FAKE/claim-spy"
brief_free="$TEST_TMP/brief-freetext.md"
printf 'Fleet-Task: %s\n' "$T_RACE" > "$brief_free"
out="$(FLEET_BIN="$FAKE/fleet-freetext" TICKET_RUN_CLAIM_SH="$FAKE/claim-spy" \
  bash "$TICKET_RUN" --brief "$brief_free" --fleet-task "$T_RACE" --branch "feat/freetext" --repo-root "$REPO" --no-push 2>&1)" && rc_tr_free=0 || rc_tr_free=$?
assert_neq "$rc_tr_free" "2" "ticket-run does not exit 2 on a free-text version show"
assert_not_contains "$out" "claim version failed" "ticket-run gets past the version call on the digest key"
assert_contains "$(cat "$FAKE/claim-calls" 2>/dev/null)" "version" "ticket-run resolves the version on the digest fallback with a free-text show"
# The claim the adapter just released must be the DIGEST key: a completed run archives the claim
# (archive/<ticket>/<version>/<token>/claim.json), so assert the digest key under active/ OR the
# archive — never the free text. (With the old defect the claim would sit at active/<T_RACE>/
# "has space free text" — or never exist: the version grammar exits 2 first.)
digest_claim_found=0
for d in "$REFILL_CLAIM_STORE/active/$T_RACE/$digest_free" "$REFILL_CLAIM_STORE/archive/$T_RACE/$digest_free"; do
  if [ -e "$d" ]; then digest_claim_found=1; break; fi
done
assert_eq "$digest_claim_found" "1" "the free-text ticket's claim key is the digest, under active/ or archive/"
freetext_claim_found=0
for d in "$REFILL_CLAIM_STORE/active/$T_RACE/has space free text" "$REFILL_CLAIM_STORE/archive/$T_RACE/has space free text"; do
  if [ -e "$d" ]; then freetext_claim_found=1; break; fi
done
assert_eq "$freetext_claim_found" "0" "no claim directory anywhere is named by the free-text version"

# A malformed JSON show STILL refuses with exit 4 (show_invalid) — the digest fallback only covers
# a well-formed show row that carries no revision.
rm -f "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
rm -rf "$AUTOPILOT_STATE_DIR/refill-adapter"
cat > "$FAKE/fleet-badjson" <<'FLEETBAD'
#!/usr/bin/env bash
case "$1 $2" in
  "child start") exit 0 ;;
  "child end") exit 0 ;;
  "task show") printf '%s\n' 'not json at all' ;;
  "peers --json") printf '[]\n' ;;
  *) exit 1 ;;
esac
FLEETBAD
chmod +x "$FAKE/fleet-badjson"
out="$(AUTOPILOT_FLEET_BIN="$FAKE/fleet-badjson" REFILL_ADAPTER_DISPATCH_REFILL="$FAKE/dispatch-refill" REFILL_ADAPTER_RESOLVE_DISPATCH="$FAKE/resolve" \
  bash "$ADAPTER" --task "$T_RACE" --lease leaseBadJson1 --seat alpha 2>&1)" && rc_badjson=0 || rc_badjson=$?
assert_eq "$rc_badjson" "4" "a malformed task show still refuses with exit 4"
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl" 2>/dev/null)" '"step":"show_invalid"' "a malformed show records show_invalid"

# ticket-run reads the same show field: a hub row with NO revision proceeds past the claim gate on
# the digest key (the claim spy was created once, before the free-text ticket-run case above —
# one creation site, so a case can never reference it before it exists); a malformed show still
# exits 4 BEFORE any acquire/bind. The log is re-truncated per case so "0" below stays meaningful.
: > "$FAKE/claim-calls"
brief_norev="$TEST_TMP/brief-norev.md"
printf 'Fleet-Task: %s\n' "$T_RACE" > "$brief_norev"
out="$(FLEET_BIN="$FAKE/fleet-norev" TICKET_RUN_CLAIM_SH="$FAKE/claim-spy" \
  bash "$TICKET_RUN" --brief "$brief_norev" --fleet-task "$T_RACE" --branch "feat/norev" --repo-root "$REPO" --no-push 2>&1)" && rc_tr_norev=0 || rc_tr_norev=$?
assert_not_contains "$out" "carries no revision" "ticket-run no longer refuses a revision-less show"
assert_neq "$rc_tr_norev" "4" "ticket-run does not exit 4 on a revision-less show (it proceeds past the claim gate)"
assert_contains "$(cat "$FAKE/claim-calls" 2>/dev/null)" "version" "ticket-run resolves the version on the digest fallback"
# Negative control: a malformed show still exits 4 before any acquire/bind.
: > "$FAKE/claim-calls"
out="$(FLEET_BIN="$FAKE/fleet-badjson" TICKET_RUN_CLAIM_SH="$FAKE/claim-spy" \
  bash "$TICKET_RUN" --brief "$brief_norev" --fleet-task "$T_RACE" --branch "feat/norev2" --repo-root "$REPO" --no-push 2>&1)" && rc_tr_bad=0 || rc_tr_bad=$?
assert_eq "$rc_tr_bad" "4" "ticket-run still refuses a malformed task show (exit 4)"
assert_eq "$(grep -c 'acquire\|bind' "$FAKE/claim-calls")" "0" "ticket-run does not acquire or bind on a malformed show"

cleanup_pids
remaining="$(pgrep -fc "^bash $FAKE/refill( |$)" || true)"
assert_eq "$remaining" "0" "no fake refill processes remain after cleanup"
finalize_test
