#!/usr/bin/env bash
# dispatch-refill.test.sh — unit tests for scripts/dispatch-refill.sh.
# The fleet CLI and ticket-run.sh are replaced by fakes (AUTOPILOT_FLEET_BIN /
# DISPATCH_REFILL_TICKET_RUN); the repo is a throwaway clone with a local bare remote so
# check-fleet-task-merged.js sees a real origin/develop. No real fleet, no real engine.
#
# Cases:
#   1. a startable ticket exists → ticket-run called once with the right --fleet-task/--branch
#   2. a ticket with waiting_on is not picked (the next one is)
#   3. both digest-slots held → `refill: slots full`, nothing dispatched
#   4. --dry-run → nothing dispatched, claims released
#   5. negative control: with the waiting_on filter removed (mutant), case 2's ticket would be
#      picked first — the mutant run must differ from the real run (shown red before green).
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/dispatch-refill.sh"
if [ ! -f "$SCRIPT" ]; then
  echo "FAIL [$TEST_NAME] scripts/dispatch-refill.sh does not exist" >&2
  exit 1
fi

# The harness sandbox pins protocol.*=never via GIT_CONFIG_COUNT/GIT_CONFIG_KEY_* env;
# the fixture's bare remote is a local file path, so drop that lockdown (same as
# ticket-run.test.sh / land-branch.test.sh).
unset GIT_ALLOW_PROTOCOL
for _i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_i}" "GIT_CONFIG_VALUE_${_i}"
done
unset _i
unset GIT_CONFIG_COUNT

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"

# Three valid ULIDs (26 chars, Crockford base32: 0-9 A-Z minus I, L, O, U).
ID_A="01VMF69A86789ABCDEFGHJKMNP"
ID_B="01P9YAFG76789ABCDEFGHJKMNP"
ID_C="01HYCFNP66789ABCDEFGHJKMNP"

# ---- fake fleet ------------------------------------------------------------------------------------
# Modes file: $FLEET_MODE_DIR/<name> controls behaviour per invocation group.
#   queue      the JSON array `tasks --assignee` prints (one row per line)
#   slots      "full" makes both digest-slot claims fail; otherwise they succeed
#   claim_fail  space-separated task ids whose digest claim fails
#   show_body  the JSON `task show --json` prints (title/body for the brief)
# Every invocation appends one line to $FLEET_ARGS_FILE.
FLEET_STUB_DIR="$TEST_TMP/fakebin"; mkdir -p "$FLEET_STUB_DIR"
export FLEET_MODE_DIR="$TEST_TMP/fleet-mode"
mkdir -p "$FLEET_MODE_DIR"
export FLEET_ARGS_FILE="$TEST_TMP/fleet-args.txt"
: > "$FLEET_ARGS_FILE"

cat > "$FLEET_STUB_DIR/fleet" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FLEET_ARGS_FILE"
mode() { cat "$FLEET_MODE_DIR/$1" 2>/dev/null; }
cmd="$1 ${2:-}"
case "$cmd" in
  "task list")
    # The contract flag: the shipped CLI does not have it — answer like the real one.
    printf 'unknown flag\n' >&2; exit 2 ;;
  "tasks --assignee")
    mode queue; exit 0 ;;
  "task show")
    mode show_body; exit 0 ;;
  "task comment")
    exit 0 ;;
  "claim digest-slot:1")
    [ "$(mode slots)" = "full" ] && exit 1
    exit 0 ;;
  "claim digest-slot:2")
    [ "$(mode slots)" = "full" ] && exit 1
    exit 0 ;;
  "claim digest:"*)   # e.g. `claim digest:<id> --ttl 6000` — $2 is the whole digest: token
    id="${2#digest:}"
    case " $(mode claim_fail) " in *" $id "*) exit 1;; esac
    exit 0 ;;
  "claim release"*)   # e.g. `claim release digest-slot:1` / `claim release digest:<id>`
    exit 0 ;;
  *)
    exit 1 ;;
esac
EOF
chmod +x "$FLEET_STUB_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$FLEET_STUB_DIR/fleet"

# ---- fake ticket-run --------------------------------------------------------------------------------
FAKE_TICKET_RUN="$TEST_TMP/fake-ticket-run.sh"
cat > "$FAKE_TICKET_RUN" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TICKET_RUN_ARGS_FILE"
out=""
brief=""
prev=""
for a in "$@"; do
  [ "$prev" = "--out" ] && out="$a"
  [ "$prev" = "--brief" ] && brief="$a"
  prev="$a"
done
# Snapshot the brief before the parent's cleanup trap deletes it (the dispatch is detached).
if [ -n "$brief" ] && [ -n "${TICKET_RUN_BRIEF_SNAPSHOT:-}" ]; then
  cp "$brief" "$TICKET_RUN_BRIEF_SNAPSHOT" 2>/dev/null || true
fi
# Write a minimal terminal state so --out exists, then exit 0.
[ -n "$out" ] && printf '{"terminal":"merged"}\n' > "$out"
exit 0
EOF
chmod +x "$FAKE_TICKET_RUN"
export TICKET_RUN_ARGS_FILE="$TEST_TMP/ticket-run-args.txt"
export TICKET_RUN_BRIEF_SNAPSHOT="$TEST_TMP/brief-snapshot.txt"
export DISPATCH_REFILL_TICKET_RUN="$FAKE_TICKET_RUN"

# ---- throwaway repo with a bare remote --------------------------------------------------------------
WORK="$TEST_TMP/repo"; mkdir -p "$WORK"
git init -q --bare "$TEST_TMP/remote.git"
git init -q -b develop "$WORK"
git -C "$WORK" remote add origin "$TEST_TMP/remote.git"
git -C "$WORK" config protocol.file.allow always   # the sandbox pins protocol.*=never via env; a repo-level allow beats it
git -C "$WORK" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
git -C "$WORK" push -q origin develop
# A commit already carrying ID_A's trailer on origin/develop: ID_A must NOT be picked.
# check-fleet-task-merged.js counts only a line that is EXACTLY `Fleet-Task: <id>`.
git -C "$WORK" -c user.email=t@t -c user.name=t commit -q --allow-empty -m $'done the thing\n\nFleet-Task: '"$ID_A"
git -C "$WORK" push -q origin develop

# ---- queue fixtures ----------------------------------------------------------------------------------
# Row shape matches `fleet tasks --json` (task_id/state/waiting_on/priority/created_at/title).
row() { # id state waiting_on priority created_at title — one JSON object line (no trailing comma)
  printf '{"task_id":"%s","state":"%s","waiting_on":%s,"priority":"%s","created_at":"%s","title":"%s"}\n' \
    "$1" "$2" "$3" "$4" "$5" "$6"
}
# The real `fleet tasks --json` prints a pretty-printed JSON ARRAY; the fixture matches that shape.
write_queue() { # $1 = output file
  {
    printf '[\n'
    row "$ID_A" task_accepted null P1 2026-12-12T00:00:00Z "already merged" | sed 's/$/,/'
    row "$ID_B" open null P1 2026-12-12T01:00:00Z "second priority" | sed 's/$/,/'
    row "$ID_C" open '"release:x"' P0 2026-12-11T00:00:00Z "waiting ticket"
    printf ']\n'
  } > "$1"
}
show_body() {
  printf '{"title":"second priority","body":"do the thing"}\n'
}

setup_fleet() {
  write_queue "$FLEET_MODE_DIR/queue"
  printf 'ok\n' > "$FLEET_MODE_DIR/slots"
  : > "$FLEET_MODE_DIR/claim_fail"
  show_body > "$FLEET_MODE_DIR/show_body"
  : > "$FLEET_ARGS_FILE"
  : > "$TICKET_RUN_ARGS_FILE"
  rm -f "$TICKET_RUN_BRIEF_SNAPSHOT"
}

# The dispatch is detached (setsid nohup & disown), so the child's effects land after
# run_refill returns. Poll up to ~5 s for the expected side effect; on timeout the
# assertion that follows fails with the real evidence. No sleep loop in production code —
# this wait exists only inside the test.
settle() { # poll_until_cmd — returns 0 as soon as the command succeeds
  local _try
  for _try in 1 2 3 4 5 6 7 8 9 10; do
    if eval "$1"; then return 0; fi
    sleep 0.5
  done
  return 1
}

run_refill() { # extra args
  bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" "$@" 2>&1
}

# ---- case 1: a startable ticket exists → dispatched once with the right flags --------------------------
setup_fleet
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "case1: exit 0"
assert_contains "$out" "refill: dispatched" "case1: says dispatched"
# The child is detached: wait for its ticket-run call to land.
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
# ID_A is merged on origin/develop → skipped; ID_C has waiting_on → skipped; ID_B is picked.
n_calls="$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)"
assert_eq "$n_calls" "1" "case1: ticket-run called exactly once"
args="$(cat "$TICKET_RUN_ARGS_FILE")"
# Branch form per the contract: feat/auto-<last-8-of-id-lowercased> (hyphen, lowercase).
id_b8="$(printf '%s' "$ID_B" | tr 'A-Z' 'a-z' | tail -c 8)"
assert_contains "$args" "--fleet-task $ID_B" "case1: --fleet-task is the picked id"
assert_contains "$args" "--branch feat/auto-$id_b8" "case1: branch is feat/auto-<last8 lower>"
assert_contains "$args" "--out $AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.json" "case1: --out under the runs dir"
# The brief file carried the header line and the title/body from task show. Read the child's
# snapshot: the parent's cleanup trap deletes the real brief when the child exits.
settle '[ -s "$TICKET_RUN_BRIEF_SNAPSHOT" ]' || true
assert_eq "$(head -n 1 "$TICKET_RUN_BRIEF_SNAPSHOT" 2>/dev/null)" "Fleet-Task: $ID_B" "case1: brief header is the Fleet-Task trailer"
# The source ticket got one comment.
settle 'grep -q "task comment $ID_B" "$FLEET_ARGS_FILE"' || true
assert_contains "$(cat "$FLEET_ARGS_FILE")" "task comment $ID_B" "case1: commented on the source ticket"
# Both claims were taken.
assert_contains "$(cat "$FLEET_ARGS_FILE")" "claim digest-slot:1" "case1: took slot 1"
assert_contains "$(cat "$FLEET_ARGS_FILE")" "claim digest:$ID_B --ttl 6000" "case1: claimed the ticket"

# ---- case 2: waiting_on ticket is not picked -----------------------------------------------------------
# (Same queue as case 1: ID_C is P0 and oldest, but waiting_on must exclude it; the pick is ID_B.)
setup_fleet
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "case2: exit 0"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
args="$(cat "$TICKET_RUN_ARGS_FILE")"
assert_contains "$args" "--fleet-task $ID_B" "case2: waiting_on P0 ticket skipped, ID_B picked"
assert_not_contains "$args" "$ID_C" "case2: the waiting_on ticket never appears"

# ---- case 3: both slots held → slots full, nothing dispatched ------------------------------------------
setup_fleet
printf 'full\n' > "$FLEET_MODE_DIR/slots"
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "case3: exit 0"
assert_eq "$out" "refill: slots full" "case3: prints slots full"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case3: ticket-run not called"

# ---- case 4: --dry-run dispatches nothing and releases --------------------------------------------------
setup_fleet
out="$(run_refill --dry-run)"; rc=$?
assert_eq "$rc" "0" "case4: exit 0"
assert_contains "$out" "dry-run" "case4: says dry-run"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case4: ticket-run not called"
assert_contains "$(cat "$FLEET_ARGS_FILE")" "claim release digest-slot:1" "case4: slot released"
assert_contains "$(cat "$FLEET_ARGS_FILE")" "claim release digest:$ID_B" "case4: ticket claim released"

# ---- case 5 (negative control): the waiting_on filter is load-bearing ------------------------------------
# Mutant: replace the waiting_on exclusion's test with `false` (sed on a copy). With the mutant, the
# P0 waiting_on ticket ID_C sorts first and gets picked — the pick must change. Shown RED before GREEN.
# The mutant must live beside the checker it resolves ($SELF_DIR/check-fleet-task-merged.js), so the
# copy goes in a directory whose symlinks point back at the real scripts tree.
MUTANT_DIR="$TEST_TMP/mutant-scripts"; mkdir -p "$MUTANT_DIR"
sed 's/String(waiting).trim() !== ""/false/' "$SCRIPT" > "$MUTANT_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT_DIR/dispatch-refill.sh"; then
  fail "case5: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT_DIR/lib"
  setup_fleet
  out_m="$(bash "$MUTANT_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"
  assert_contains "$out_m" "refill: dispatched" "case5: mutant dispatched"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  args_m="$(cat "$TICKET_RUN_ARGS_FILE")"
  # RED: under the mutant the waiting_on ticket (ID_C) is picked — proof the filter decides the pick.
  assert_contains "$args_m" "--fleet-task $ID_C" "case5: mutant picked the waiting_on ticket (filter is load-bearing)"
  # GREEN: the real script (same queue) picks ID_B, never ID_C.
  setup_fleet
  out_g="$(run_refill)"; assert_eq "$?" "0" "case5: real script exit 0"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  args_g="$(cat "$TICKET_RUN_ARGS_FILE")"
  assert_contains "$args_g" "--fleet-task $ID_B" "case5: real script picked ID_B"
  assert_not_contains "$args_g" "$ID_C" "case5: real script never picks the waiting_on ticket"
fi

finalize_test