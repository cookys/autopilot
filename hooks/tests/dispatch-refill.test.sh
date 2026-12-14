#!/usr/bin/env bash
# dispatch-refill.test.sh — unit tests for scripts/dispatch-refill.sh.
# The fleet CLI and ticket-run.sh are replaced by fakes (AUTOPILOT_FLEET_BIN /
# DISPATCH_REFILL_TICKET_RUN); the repo is a throwaway clone with a local bare remote so
# check-fleet-task-merged.js sees a real origin/develop. No real fleet, no real engine.
#
# Cases:
#   1. a startable ticket exists → ticket-run called once with the right --fleet-task/--branch
#   1b. a re-dispatch whose feat/auto-<id8> branch already exists rotates to a free branch name
#   1m. negative control (state-filter): task_accepted / result_reported are never re-picked —
#      a mutant that re-admits them picks the oldest non-open ticket instead (shown red before green).
#   2. a ticket with waiting_on is not picked (the next one is)
#   3. both digest-slots held → `refill: slots full`, nothing dispatched
#   4. --dry-run → nothing dispatched, claims released
#   5. negative control: with the waiting_on filter removed (mutant), case 2's ticket would be
#      picked first — the mutant run must differ from the real run (shown red before green).
#   6. negative control (merged-fallback): a claim failure must NOT walk past the merged check —
#      the merged ticket is never claimed, so the pick stays `refill: none` (red on the mutant).
#   7. negative control (claim-leak): a failed mktemp exits 1 but releases BOTH holds, and the
#      slot acquire carries --ttl so an abandoned slot expires instead of cutting the cap.
#   8. negative control (unshipped-claim): the fake fleet answers the SHIPPED `lock` family only
#      (no `claim` subcommand, as the real CLI is) — a `claim` call must be a loud error, never
#      a silent `refill: none` / `refill: slots full`.
#   9. negative control (merged-check-timeout): the merged-check carries `timeout N` (N read from
#      candidate_is_startable, never a literal), so a wedged check cannot hang refill; the green
#      reading must sit in [N, N+2] and a mutant without the timeout is RED — refill never finishes.
#  10. negative control (detach-disarm-leaks): a failed detach (runs dir not creatable, or the
#      dispatch log not openable) exits 1 WITH both holds released — never `refill: dispatched`
#      with the holds leaked to the TTL. A mutant that disarms the trap unconditionally is RED.
#  11. negative control (lock-timeout-as-busy): a hung `lock acquire` killed by the script's own
#      `timeout 10` (rc 124) must be a hard error (exit 1, nothing dispatched) — never `refill:
#      slots full` (exit 0), which silently stops auto-refill. The CLI's `fleet lock` banner
#      precedes the hub call, so a mutant that greps the banner before checking rc reads the
#      timeout as busy — RED.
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
ID_D="01M9TESTWCFRYB0H3R376TF3PB"   # the umbrella: a child row below names it as parent
ID_E="01M9TESTJ25TNX8TFX0X0ANPAY"   # the umbrella's child (carries parent_task_id = ID_D)
ID_F="01M9TESTAAAAAAAAAAAAAAAAAA"   # task_accepted: assignee already owns it, never re-picked
ID_G="01M9TESTBBBBBBBBBBBBBBBBBB"   # result_reported: handed in, never re-picked

# ---- fake fleet ------------------------------------------------------------------------------------
# Modes file: $FLEET_MODE_DIR/<name> controls behaviour per invocation group.
#   queue      the JSON array `tasks --assignee` prints (one row per line)
#   slots      "full" makes both digest-slot acquires fail; otherwise they succeed
#   claim_fail  space-separated task ids whose digest acquire fails (already held)
#   show_body  the JSON `task show --json` prints (title/body for the brief)
# Every invocation appends one line to $FLEET_ARGS_FILE.
#
# The fake answers ONLY the SHIPPED CLI surface: `fleet lock acquire <name> [--ttl <secs>]` and
# `fleet lock release <name>`. `fleet claim` does not exist on the shipped CLI, so this fake
# rejects it like the real one does — that rejection is what case 8 asserts against.
FLEET_STUB_DIR="$TEST_TMP/fakebin"; mkdir -p "$FLEET_STUB_DIR"
export FLEET_MODE_DIR="$TEST_TMP/fleet-mode"
mkdir -p "$FLEET_MODE_DIR"
export FLEET_ARGS_FILE="$TEST_TMP/fleet-args.txt"
: > "$FLEET_ARGS_FILE"

GIT_STUB_DIR="$TEST_TMP/gitbin"; mkdir -p "$GIT_STUB_DIR"
cat > "$GIT_STUB_DIR/git" <<'EOF'
#!/usr/bin/env bash
# Answers `git -C <repo> log ...` — the argv check-fleet-task-merged.js runs — when $FLEET_MODE_DIR/git_mode
# is "hang": the wedged-index / wedged-filesystem git model, sleeping forever so the script's own
# timeout (not the test's patience) is what bounds the refill. Everything else passes through.
if [ "$(cat "$FLEET_MODE_DIR/git_mode" 2>/dev/null)" = "hang" ] && [ "${1:-}" = "-C" ] && [ "${3:-}" = "log" ]; then
  sleep 3600; exit 0
fi
exec /usr/bin/git "$@"
EOF
chmod +x "$GIT_STUB_DIR/git"
printf 'ok\n' > "$FLEET_MODE_DIR/git_mode"

cat > "$FLEET_STUB_DIR/fleet" <<'EOF'
#!/usr/bin/env bash
# Answers the SHIPPED CLI's lock surface. Two details are load-bearing and match the real CLI:
#   - the verdict line goes to STDOUT (`acquired: <name> ...`); usage/refusal text goes to STDERR;
#   - the exit code is NOT a signal: the real `fleet` exits 1 for a busy name, for a bad --ttl
#     AND for an unknown subcommand alike. So this stub exits 1 on all three too — the script
#     must tell them apart on the output, not the rc.
printf '%s\n' "$*" >> "$FLEET_ARGS_FILE"
mode() { cat "$FLEET_MODE_DIR/$1" 2>/dev/null; }
# The real CLI prints `fleet lock: ...` on stderr whenever the lock family is reached, including
# on a refusal. That line is what lets the script tell "busy" from "no lock subcommand at all",
# so every lock-family answer here carries it.
case "$1 ${2:-}" in
  "task list")
    # The contract flag: the shipped CLI does not have it — answer like the real one.
    printf 'unknown flag\n' >&2; exit 2 ;;
  "tasks --assignee")
    mode queue; exit 0 ;;
  "task show")
    mode show_body; exit 0 ;;
  "task comment")
    exit 0 ;;
  "lock acquire")   # $1=lock $2=acquire $3=<name>  $4=--ttl  $5=<secs>
    name="${3:-}"
    printf 'fleet lock: (courier fallback note)\n' >&2
    # lock_err: the lock family is reached (banner) but the hub errors without a held refusal.
    if [ "$(mode lock_err)" != "" ]; then
      printf 'fleet lock: hub unreachable\n' >&2; exit 1
    fi
    if [ "${4:-}" != "--ttl" ]; then
      printf 'usage: fleet lock acquire <name> [--ttl <secs|30m|2h|1d>]\n' >&2; exit 1
    fi
    # lock_hang <secs>: the hung acquire the rc-124 case pins — the CLI prints its `fleet lock`
    # banner FIRST (above), then hangs; the script's `timeout 10` kills it and reads rc 124.
    if [ "$(mode lock_hang)" != "" ]; then
      sleep "$(mode lock_hang)"; exit 0
    fi
    case "$name" in
      digest-slot:*)
        # The cap is configurable (--slots / AUTOPILOT_REFILL_SLOTS), so the fake accepts ANY
        # digest-slot:N and refuses only when the `slots` mode says full. A fake that knew only
        # slots 1 and 2 could not show that a wider cap reaches a 3rd slot at all.
        # `slots_busy` names the individual slots that are held, so a case can hold 1 and 2 while
        # leaving 3 free — which is the only way to show the 3rd slot is reachable.
        case " $(mode slots_busy) " in
          *" $name "*) printf 'lock %s: held by other\n' "$name" >&2; exit 1 ;;
        esac
        [ "$(mode slots)" = "full" ] && { printf 'lock %s: held by other\n' "$name" >&2; exit 1; }
        printf 'acquired: %s holder=other ttl=%ss\n' "$name" "${5:-}"
        exit 0 ;;
      digest:*)
        id="${name#digest:}"
        case " $(mode claim_fail) " in
          *" $id "*) printf 'lock %s: held by other\n' "$name" >&2; exit 1 ;;
        esac
        printf 'acquired: %s holder=other ttl=%ss\n' "$name" "${5:-}"
        exit 0 ;;
      *)
        printf 'usage: fleet lock acquire <name> [--ttl <secs|30m|2h|1d>]\n' >&2; exit 1 ;;
    esac ;;
  "lock release")   # $1=lock $2=release $3=<name>
    printf 'fleet lock: (courier fallback note)\n' >&2
    printf 'released: %s\n' "${3:-}"
    exit 0 ;;
  "lock"*)
    printf 'usage: fleet lock acquire <name> | release <name> | list\n' >&2; exit 1 ;;
  "claim"*)
    # The shipped CLI has no `claim` subcommand: it dumps the top-level usage to stderr and
    # exits 1, exactly like any other unknown command. NOTE: no `fleet lock` line — the lock
    # family was never reached, which is the distinction the script must not blur.
    printf 'fleet — courier CLI\n\nUSAGE:\n' >&2; exit 1 ;;
  *)
    printf 'fleet — courier CLI\n\nUSAGE:\n' >&2; exit 1 ;;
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
export DISPATCH_REFILL_RESOLVE_DISPATCH="$TEST_TMP/resolve-dispatch.sh"
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"local","model":"qwen-local","mode":"default","agent":"","source":"test"}'
EOF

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
# ID_D is an umbrella: the queue also carries a CHILD row naming ID_D as its parent, so the
# candidate filter must refuse ID_D (umbrella tasks never open a branch — dispatch-hetero's
# pre-flight would refuse the dispatch with reason umbrella_task, rc 3).
write_queue() { # $1 = output file
  {
    printf '[\n'
    row "$ID_A" open null P1 2026-12-12T00:00:00Z "already merged" | sed 's/$/,/'
    row "$ID_B" open null P1 2026-12-12T01:00:00Z "second priority" | sed 's/$/,/'
    row "$ID_C" open '"release:x"' P0 2026-12-11T00:00:00Z "waiting ticket" | sed 's/$/,/'
    row "$ID_D" open null P0 2026-12-10T00:00:00Z "umbrella ticket" | sed 's/$/,/'
    # P0 and OLDEST — if task_accepted/result_reported ever re-entered the allowlist these two
    # would sort first and win the pick. The pick must fall to ID_B.
    row "$ID_F" task_accepted null P0 2026-12-09T00:00:00Z "accepted, not open" | sed 's/$/,/'
    row "$ID_G" result_reported null P0 2026-12-09T01:00:00Z "handed in, not open" | sed 's/$/,/'
    printf '{"task_id":"%s","state":"running","waiting_on":null,"priority":"P1","created_at":"2026-12-12T02:00:00Z","title":"child of the umbrella","parent_task_id":"%s"}\n' "$ID_E" "$ID_D"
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
  : > "$FLEET_MODE_DIR/slots_busy"
  printf 'ok\n' > "$FLEET_MODE_DIR/git_mode"
  : > "$FLEET_MODE_DIR/lock_hang"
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

run_refill_stdout() { # extra args
  bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" "$@"
}
run_refill() { run_refill_stdout "$@" 2>&1; }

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
# Both holds were taken.
assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest-slot:1 --ttl 6000" "case1: took slot 1 with a ttl"
assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest:$ID_B --ttl 6000" "case1: claimed the ticket"
# Task (1): task_accepted (ID_F) and result_reported (ID_G) are both P0 and OLDEST — only `open`
# is pickable, so they must never be claimed.
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "digest:$ID_F" "case1: a task_accepted ticket is never claimed"
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "digest:$ID_G" "case1: a result_reported ticket is never claimed"

# RED: a mutant that re-admits task_accepted/result_reported picks ID_F (P0 oldest) instead.
MUTANT_ST_DIR="$TEST_TMP/mutant-state-scripts"; mkdir -p "$MUTANT_ST_DIR"
sed 's|if (state !== "open") continue;|if (state !== "open" \&\& state !== "task_accepted" \&\& state !== "accepted" \&\& state !== "result_reported") continue;|' "$SCRIPT" > "$MUTANT_ST_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT_ST_DIR/dispatch-refill.sh"; then
  fail "case1m: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT_ST_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT_ST_DIR/lib"
  setup_fleet
  out_stm="$(bash "$MUTANT_ST_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"
  assert_contains "$out_stm" "refill: dispatched" "case1m: mutant dispatched (proof the state filter decides the pick)"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  assert_contains "$(cat "$TICKET_RUN_ARGS_FILE")" "--fleet-task $ID_F" "case1m: RED — the mutant picked the task_accepted ticket (filter is load-bearing)"
  # GREEN again: the real script, same queue, never picks it.
  setup_fleet
  out_stg="$(run_refill)"; assert_eq "$?" "0" "case1m: real script exit 0"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  assert_contains "$(cat "$TICKET_RUN_ARGS_FILE")" "--fleet-task $ID_B" "case1m: GREEN — the real script picked ID_B, not the accepted ticket"
fi

# ---- case 1b: a re-dispatch whose feat/auto-<id8> branch already exists rotates the branch -------
# The rail refuses a pre-created branch (already-exists precondition, rc 3). A re-dispatch of the
# same ticket must therefore pick a FREE branch name instead of tripping the precondition.
setup_fleet
git -C "$WORK" branch "feat/auto-$id_b8" >/dev/null 2>&1 || true
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "case1b: exit 0"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
args="$(cat "$TICKET_RUN_ARGS_FILE")"
assert_contains "$args" "--fleet-task $ID_B" "case1b: the same ticket is still picked"
assert_not_contains "$args" "--branch feat/auto-$id_b8 " "case1b: the existing branch name is NOT reused"
case "$args" in
  *"--branch feat/auto-$id_b8-r"*) : ;;
  *) fail "case1b: branch is not a rotated feat/auto-$id_b8-r… name: $args" ;;
esac
git -C "$WORK" branch "feat/auto-$id_b8-r1/topic" || fail "create descendant"
out="$(run_refill --dry-run)"
assert_contains "$out" "branch=feat/auto-$id_b8-r2 " "case1b: descendant blocks r1"
git -C "$WORK" branch -D "feat/auto-$id_b8-r1/topic" >/dev/null
git -C "$WORK" branch -D "feat/auto-$id_b8" >/dev/null 2>&1 || true
# Both probes must be bounded. Neither a timeout nor a Git error proves absence.
setup_fleet
mkdir -p "$TEST_TMP/probe"
export REAL_TIMEOUT="$(command -v timeout)"
cat > "$TEST_TMP/probe/timeout" <<'EOF'
#!/usr/bin/env bash
case "$1 $2 ${!#}" in
  "10 git refs/heads/feat/auto-"*-r1) exit 128 ;;
  "10 git refs/heads/feat/auto-"*-r*) exit 0 ;;
  "10 git refs/heads/feat/auto-"*) exit 124 ;;
esac
exec "$REAL_TIMEOUT" "$@"
EOF
chmod +x "$TEST_TMP/probe/timeout"
out="$(PATH="$TEST_TMP/probe:$PATH" run_refill --dry-run)"
assert_contains "$out" "branch=feat/auto-$id_b8-r2 " "case1c: skip timed-out and failed probes"


# ---- case 2: waiting_on ticket is not picked -----------------------------------------------------------
# (Same queue as case 1: ID_C is P0 and oldest, but waiting_on must exclude it; the pick is ID_B.)
setup_fleet
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "case2: exit 0"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
args="$(cat "$TICKET_RUN_ARGS_FILE")"
assert_contains "$args" "--fleet-task $ID_B" "case2: waiting_on P0 ticket skipped, ID_B picked"
assert_not_contains "$args" "$ID_C" "case2: the waiting_on ticket never appears"

# ---- case 2b: an umbrella ticket (a child row names it as parent) is never picked -------------------------
# ID_D is P0 and OLDEST — without the umbrella filter it would sort first and be picked. The queue
# also carries ID_E, whose parent_task_id is ID_D, so ID_D is an umbrella: dispatch-hetero's
# pre-flight would refuse it (reason umbrella_task, rc 3) and the pick must skip it instead.
# The pick falls to ID_B (the next startable). Shown RED before GREEN with the mutant below.
setup_fleet
out="$(run_refill)"; rc=$?
assert_eq "$rc" "0" "case2b: exit 0"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
args="$(cat "$TICKET_RUN_ARGS_FILE")"
assert_contains "$args" "--fleet-task $ID_B" "case2b: the umbrella ID_D skipped, ID_B picked"
assert_not_contains "$args" "$ID_D" "case2b: the umbrella ticket never appears in the dispatch"
assert_not_contains "$args" "$ID_E" "case2b: the umbrella's child is not claimed as the parent"

# RED: a mutant with the umbrella exclusion removed picks ID_D (P0 oldest) — proof the filter is
# load-bearing. The mutant lives beside the checker it resolves, same as case 5.
MUTANT_UMB_DIR="$TEST_TMP/mutant-umb-scripts"; mkdir -p "$MUTANT_UMB_DIR"
sed 's|if (rows.some(c => c && typeof c === "object" && c !== r && String(c.parent_task_id ?? "") === id)) {|if (false) {|' "$SCRIPT" > "$MUTANT_UMB_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT_UMB_DIR/dispatch-refill.sh"; then
  fail "case2b: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT_UMB_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT_UMB_DIR/lib"
  setup_fleet
  out_m="$(bash "$MUTANT_UMB_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"
  assert_contains "$out_m" "refill: dispatched" "case2b: mutant dispatched (proof the filter decides the pick)"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  args_m="$(cat "$TICKET_RUN_ARGS_FILE")"
  # RED: under the mutant the umbrella ID_D is picked — proof the filter decides the pick.
  assert_contains "$args_m" "--fleet-task $ID_D" "case2b: RED — the mutant picked the umbrella ticket (filter is load-bearing)"
  # GREEN again: the real script, same queue, never picks it.
  setup_fleet
  out_g="$(run_refill)"; assert_eq "$?" "0" "case2b: real script exit 0"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
  args_g="$(cat "$TICKET_RUN_ARGS_FILE")"
  assert_contains "$args_g" "--fleet-task $ID_B" "case2b: GREEN — the real script picked ID_B"
  assert_not_contains "$args_g" "$ID_D" "case2b: GREEN — the real script never picks the umbrella ticket"
fi

# ---- case 3: both slots held → slots full, nothing dispatched ------------------------------------------
setup_fleet
printf 'full\n' > "$FLEET_MODE_DIR/slots"
out="$(run_refill_stdout)"; rc=$?
assert_eq "$rc" "0" "case3: exit 0"
assert_eq "$out" "refill: slots full" "case3: prints slots full"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case3: ticket-run not called"

# ---- case 4: --dry-run dispatches nothing and releases --------------------------------------------------
setup_fleet
out="$(run_refill --dry-run)"; rc=$?
assert_eq "$rc" "0" "case4: exit 0"
assert_contains "$out" "dry-run" "case4: says dry-run"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case4: ticket-run not called"
assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock release digest-slot:1" "case4: slot released"
assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock release digest:$ID_B" "case4: ticket claim released"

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

# ---- case 6 (negative control): the claim walk re-runs the merged check -------------------------------
# The pick (ID_B) is unavailable, so the walk considers the other candidates. ID_A is already
# merged on origin/develop and ID_C is P0-but-waiting. The walk must NOT claim ID_A: a mutant
# that drops the merged-check from the walk re-dispatches merged work. Shown RED before GREEN.
setup_fleet
printf '01P9YAFG76789ABCDEFGHJKMNP\n' > "$FLEET_MODE_DIR/claim_fail"   # the pick's hold is taken
out="$(run_refill_stdout)"; rc=$?
assert_eq "$rc" "0" "case6: exit 0"
# ID_C is excluded by waiting_on at the CANDIDATE stage, so nothing is startable but ID_B, whose
# hold failed → refill: none. The merged ID_A is never claimed.
assert_eq "$out" "refill: none" "case6: no other startable candidate, so none (the merged one is not claimed)"
args6="$(cat "$FLEET_ARGS_FILE")"
assert_not_contains "$args6" "lock acquire digest:$ID_A" "case6: the merged ticket is never claimed"

# RED: a mutant whose claim walk skips the merged-check claims the merged ID_A and dispatches it.
MUTANT6_DIR="$TEST_TMP/mutant6-scripts"; mkdir -p "$MUTANT6_DIR"
sed 's/^    candidate_is_startable "\$cid" || continue.*$/    :/' "$SCRIPT" > "$MUTANT6_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT6_DIR/dispatch-refill.sh"; then
  fail "case6: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT6_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT6_DIR/lib"
  setup_fleet
  printf '01P9YAFG76789ABCDEFGHJKMNP\n' > "$FLEET_MODE_DIR/claim_fail"
  out6m="$(bash "$MUTANT6_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"
  assert_contains "$out6m" "refill: dispatched" "case6: mutant dispatches (proof the check is load-bearing)"
  assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest:$ID_A" "case6: RED — the mutant claimed the MERGED ticket"
  # GREEN again: the real script, same fleet state, never claims it.
  setup_fleet
  printf '01P9YAFG76789ABCDEFGHJKMNP\n' > "$FLEET_MODE_DIR/claim_fail"
  out6g="$(run_refill)"; assert_eq "$?" "0" "case6: real script exit 0"
  assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest:$ID_A" "case6: GREEN — the real script never claims the merged ticket"
fi

# ---- case 7 (negative control): a failed mktemp releases both holds -----------------------------------
# The slot and the ticket are held BEFORE the brief's mktemp runs. If that exit leaks them, one
# abandoned slot permanently cuts the cap of 2 (two leaks and every later refill says slots full).
# Shown RED before GREEN.
setup_fleet
NOMKTEMP_DIR="$TEST_TMP/nomktemp-bin"; mkdir -p "$NOMKTEMP_DIR"
# Fail ONLY the brief's mktemp (the one that must not leak a hold), not the script's earlier
# lock-error scratch file: a shim that broke every mktemp would stop the script before it ever
# takes a hold, and the leak this case pins would never be exercised.
printf '#!/bin/sh\ncase "$*" in *dispatch-refill-brief-*) exit 1 ;; esac\nexec /bin/mktemp "$@"\n' > "$NOMKTEMP_DIR/mktemp"
chmod +x "$NOMKTEMP_DIR/mktemp"
out="$(PATH="$NOMKTEMP_DIR:$PATH" bash -c 'bash "'"$SCRIPT"'" --seat "ns/courier/test--claude" --repo-root "'"$WORK"'"' 2>&1)"; rc=$?
assert_eq "$rc" "1" "case7: mktemp failure exits 1"
assert_contains "$out" "mktemp failed" "case7: says mktemp failed"
args7="$(cat "$FLEET_ARGS_FILE")"
# The holds were already taken when the brief's mktemp failed: both must be released.
assert_contains "$args7" "lock acquire digest-slot:1 --ttl" "case7: the slot acquire carries --ttl"
assert_contains "$args7" "lock release digest-slot:1" "case7: GREEN — the slot is released on that exit"
assert_contains "$args7" "lock release digest:$ID_B" "case7: GREEN — the ticket hold is released too"

# RED: a mutant without the EXIT trap exits 1 with both holds still taken.
MUTANT7_DIR="$TEST_TMP/mutant7-scripts"; mkdir -p "$MUTANT7_DIR"
sed 's|^trap release_all_claims EXIT$|:                              # MUTANT: no EXIT trap|' "$SCRIPT" > "$MUTANT7_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT7_DIR/dispatch-refill.sh"; then
  fail "case7: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT7_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT7_DIR/lib"
  setup_fleet
  out7m="$(PATH="$NOMKTEMP_DIR:$PATH" bash -c 'bash "'"$MUTANT7_DIR/dispatch-refill.sh"'" --seat "ns/courier/test--claude" --repo-root "'"$WORK"'"' 2>&1)"; rc7m=$?
  assert_eq "$rc7m" "1" "case7: RED — the mutant also exits 1"
  args7m="$(cat "$FLEET_ARGS_FILE")"
  assert_contains "$args7m" "lock acquire digest-slot:1" "case7: RED — the mutant took the slot"
  assert_not_contains "$args7m" "lock release digest-slot:1" "case7: RED — the mutant LEAKED the slot"
  assert_not_contains "$args7m" "lock release digest:$ID_B" "case7: RED — the mutant LEAKED the ticket hold"
  # GREEN: the real script, same failing mktemp, releases both.
  setup_fleet
  bash -c 'PATH="'"$NOMKTEMP_DIR"':$PATH" bash "'"$SCRIPT"'" --seat "ns/courier/test--claude" --repo-root "'"$WORK"'"' >/dev/null 2>&1
  assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock release digest-slot:1" "case7: GREEN — the real script released the slot"
fi

# ---- case 8 (negative control): a `fleet claim` call is a loud error, never a quiet no-op --------------
# The rule this pins: the script must call the SHIPPED `lock` family. Two halves.
#
# 8a. A CLI that ships `lock` → the real script succeeds through the lock family, and never
#     calls the unshipped `claim`. (The stub above has no `claim` subcommand, so a stray call
#     would be an unknown-command error.)
setup_fleet
out8="$(run_refill)"; rc8=$?
assert_eq "$rc8" "0" "case8a: exit 0 through the shipped lock family"
assert_contains "$out8" "refill: dispatched" "case8a: dispatched"
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" " claim " "case8a: no unshipped \`fleet claim\` call"

# 8b. A CLI whose `lock` family is missing (older CLI: no `lock` subcommand at all) must be a
#     non-zero error, never `refill: slots full` / `refill: none` — reading a broken lock as
#     "busy" is what made auto-refill a silent no-op the finish hook kept re-spawning.
NO_LOCK_BIN="$TEST_TMP/nolock-bin"; mkdir -p "$NO_LOCK_BIN"
# Everything the script reads works (queue, show, comment); only the `lock` family is missing.
printf '%s\n' '#!/usr/bin/env bash' \
  'printf "%s\\n" "$*" >> "$FLEET_ARGS_FILE"' \
  'mode() { cat "$FLEET_MODE_DIR/$1" 2>/dev/null; }' \
  'case "$1 ${2:-}" in' \
  '  "task list") printf "unknown flag\\n" >&2; exit 2 ;;' \
  '  "tasks --assignee") mode queue; exit 0 ;;' \
  '  "task show") mode show_body; exit 0 ;;' \
  '  "task comment") exit 0 ;;' \
  '  "lock"*) printf "fleet — courier CLI\\n\\nUSAGE:\\n" >&2; exit 1 ;;' \
  '  "claim"*) printf "fleet — courier CLI\\n\\nUSAGE:\\n" >&2; exit 1 ;;' \
  '  *) exit 1 ;;' \
  'esac' > "$NO_LOCK_BIN/fleet"
chmod +x "$NO_LOCK_BIN/fleet"
setup_fleet
AUTOPILOT_FLEET_BIN="$NO_LOCK_BIN/fleet" out_nolock="$(run_refill)"; rc_nolock=$?
assert_neq "$rc_nolock" "0" "case8b: GREEN — a CLI without \`lock\` is a non-zero error"
assert_not_contains "$out_nolock" "refill: slots full" "case8b: never prints slots full on a broken lock"
assert_not_contains "$out_nolock" "refill: none" "case8b: never prints none on a broken lock"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case8b: nothing dispatched on a broken lock"
unset AUTOPILOT_FLEET_BIN
export AUTOPILOT_FLEET_BIN="$FLEET_STUB_DIR/fleet"

# 8c. The rule this pins, stated as the mutation it defends: reverting to `fleet claim` must
#     NOT be able to reach a dispatch or a quiet success. On the stub (which ships `lock` but
#     not `claim`) the reverted script fails loudly; on the no-`lock` CLI it also fails loudly.
#     Either way it never prints `refill: dispatched` and never exits 0 quietly.
MUTANT8_DIR="$TEST_TMP/mutant8-scripts"; mkdir -p "$MUTANT8_DIR"
sed 's|timeout 10 "\$FLEET" lock acquire "\$1" --ttl "\$2"|timeout 10 "$FLEET" claim "$1" --ttl "$2"|' "$SCRIPT" > "$MUTANT8_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT8_DIR/dispatch-refill.sh"; then
  fail "case8: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT8_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT8_DIR/lib"
  # On the CLI that ships `lock` but not `claim`:
  setup_fleet
  out8m="$(AUTOPILOT_FLEET_BIN="$FLEET_STUB_DIR/fleet" bash "$MUTANT8_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc8m=$?
  assert_not_contains "$out8m" "refill: dispatched" "case8c: the claim-mutant never dispatches"
  assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case8c: nothing dispatched by the claim-mutant"
  assert_neq "$rc8m" "0" "case8c: GREEN — reverting to \`fleet claim\` fails non-zero, not quietly"
  # And the real script on that same CLI does dispatch: the lock family is what works.
  setup_fleet
  out8g="$(run_refill)"; assert_contains "$out8g" "refill: dispatched" "case8c: GREEN — the real script dispatches via \`lock\`"
fi

# ---- case 9 (negative control): the merged-check carries a timeout -------------------------------------
# A wedged git (index lock, wedged fs) inside check-fleet-task-merged.js must NOT hang refill: on
# the claim walk a hang would pin a held digest-slot until the process dies. The timeout bounds
# every candidate check; a candidate that does not answer in time is skipped, exactly like a
# checker failure (fail closed). The hang stub sleeps forever, so WITHOUT the timeout the pick
# loop never finishes — the mutant run below can never print `refill: none`. Shown RED before GREEN.
# The GREEN queue is ONE unmerged ticket on purpose: the timeout is proven by the mutant's death
# (124 at the outer kill below N) and by the green run finishing bounded; counting checker calls in
# the fixture queue would make the timing assertion depend on the candidate count.
# The bound N is READ from the script (candidate_is_startable's `timeout N`), never pinned as a
# literal: `$SECONDS` around `timeout N` is N or N+1, so a hardcoded green value reddens a
# correct script. The mutant's outer kill sits BELOW N (a killed-at-kill run proves the mutant
# was still stuck inside the check); the green run's outer timeout sits ABOVE N+2.
# RED: a mutant with the timeout stripped from candidate_is_startable never finishes.
N9="$(sed -n 's|^  timeout \([0-9]\{1,\}\) node "\$CHECK_MERGED_JS".*|\1|p' "$SCRIPT" | head -n 1)"
case "$N9" in ''|*[!0-9]*) fail "case9: could not read the merged-check timeout N from $SCRIPT"; N9=20 ;; esac
KILL9=$((N9 - 8))     # the mutant's outer kill: below N, so a 124 proves it was still stuck
OUTER9=$((N9 + 5))    # the green run's outer timeout: above N+2, so a correct script is never killed
MUTANT9_DIR="$TEST_TMP/mutant9-scripts"; mkdir -p "$MUTANT9_DIR"
sed 's|timeout '"$N9"' node "\$CHECK_MERGED_JS"|node "$CHECK_MERGED_JS"|' "$SCRIPT" > "$MUTANT9_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT9_DIR/dispatch-refill.sh"; then
  fail "case9: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT9_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT9_DIR/lib"
  # The mutant would hang here forever; bound it from the outside at KILL9 (< N, so a killed-at-
  # KILL9 run proves the mutant was still stuck inside the check).
  # The queue is ONE unmerged ticket on purpose: the mutant dies on the FIRST checker call either
  # way, but the GREEN run must stay bounded by exactly ONE timeout (N seconds) — with the fixture
  # queue the pick phase hangs the checker twice (ID_A, then ID_B) and the wall time would
  # depend on the candidate count, a fixture detail rather than the fix.
  setup_fleet
  printf '[\n{"task_id":"%s","state":"open","waiting_on":null,"priority":"P1","created_at":"2026-12-12T01:00:00Z","title":"second priority"}\n]\n' "$ID_B" > "$FLEET_MODE_DIR/queue"
  printf 'hang\n' > "$FLEET_MODE_DIR/git_mode"
  out9m="$(PATH="$GIT_STUB_DIR:$PATH" timeout "$KILL9" bash "$MUTANT9_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc9m=$?
  assert_eq "$rc9m" "124" "case9: RED — without the timeout the merged-check hangs (outer kill at ${KILL9}s, below N=$N9)"
  # pkill by exact command line, not by fragment: `pkill -f dispatch-refill.sh` would also
  # match the green run's OWN command line (bash <path>/dispatch-refill.sh --seat ...) and kill
  # it mid-flight. The mutant copy lives under mutant9-scripts/, so that suffix is unique to it.
  pkill -f "mutant9-scripts/dispatch-refill.sh" >/dev/null 2>&1 || true
  pkill -f "$GIT_STUB_DIR/git" >/dev/null 2>&1 || true
  # GREEN: the real script, same wedged git and same one-ticket queue, is bounded by its own
  # timeout N and answers: the one candidate is skipped after ~N seconds, nothing is startable,
  # exit 0. The green reading must sit in [N, N+2]: `$SECONDS` around `timeout N` is N or N+1
  # (the wall clock can tick once more before the assertion reads it), and N+2 leaves one second
  # of slack for process-start overhead — the outer timeout OUTER9 > N+2 must never fire.
  setup_fleet
  printf '[\n{"task_id":"%s","state":"open","waiting_on":null,"priority":"P1","created_at":"2026-12-12T01:00:00Z","title":"second priority"}\n]\n' "$ID_B" > "$FLEET_MODE_DIR/queue"
  printf 'hang\n' > "$FLEET_MODE_DIR/git_mode"
  t9s=$SECONDS
  out9g="$(PATH="$GIT_STUB_DIR:$PATH" timeout "$OUTER9" bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc9g=$?
  t9=$((SECONDS - t9s))
  assert_eq "$rc9g" "0" "case9: GREEN — the real script finishes despite the wedged check"
  assert_eq "$out9g" "refill: none" "case9: GREEN — a wedged candidate is skipped, so none is startable"
  # The reading must sit in [N, N+2] — NOT pinned at the literal N: `$SECONDS` around
  # `timeout N` is N or N+1 (the wall clock can tick once more before the assertion reads it),
  # and N+2 leaves one second of slack for process-start overhead. A hardcoded green value
  # (the old literal 20) reddens a correct script whose N moves; a mutant that skips the
  # candidate instantly reads < N; an outer kill that fires reads > N+2.
  if [ "$t9" -lt "$N9" ] || [ "$t9" -gt $((N9 + 2)) ]; then
    fail "case9: GREEN — wall time $t9 outside [$N9, $((N9 + 2))]: the bound is not the script's own timeout N (outer kill at ${OUTER9}s)"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
  # And with git healthy again the queue dispatches normally (the timeout did not break the path).
  setup_fleet
  out9h="$(run_refill)"; rc9h=$?
  assert_eq "$rc9h" "0" "case9: healthy git still exits 0"
  assert_contains "$out9h" "refill: dispatched" "case9: healthy git still dispatches"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
fi

# ---- case 10 (negative control): a failed detach leaks no hold -------------------------------------------
# After both holds are taken, two failure points used to leak them until the 6000s TTL while the
# script still printed `refill: dispatched`: (a) the runs dir could not be created and
# `mkdir -p ... || true` swallowed it, (b) the dispatch log could not be opened (the background
# job dies on the failed redirection, so the wrapper releaser never starts) and `trap - EXIT`
# ran anyway. Both must now exit 1 with the trap STILL armed — both holds released, nothing
# dispatched. Shown RED before GREEN.
# 10a. the runs dir path is a regular file (not a directory): mkdir -p fails on it.
setup_fleet
rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR"
printf 'not a dir\n' > "$AUTOPILOT_DISPATCH_RUNS_DIR"
out10a="$(run_refill)"; rc10a=$?
assert_eq "$rc10a" "1" "case10a: mkdir failure exits 1"
assert_not_contains "$out10a" "refill: dispatched" "case10a: never claims dispatched when the runs dir failed"
args10a="$(cat "$FLEET_ARGS_FILE")"
assert_contains "$args10a" "lock acquire digest-slot:1" "case10a: the slot was taken first"
assert_contains "$args10a" "lock release digest-slot:1" "case10a: GREEN — the slot is released on that exit"
assert_contains "$args10a" "lock release digest:$ID_B" "case10a: GREEN — the ticket hold is released too"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case10a: nothing dispatched"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"

# 10b. the runs dir exists but the dispatch LOG path is a directory: the background job dies on
# the failed redirection before the wrapper runs — the detach FAILED (no child, no releaser).
setup_fleet
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.dispatch.log"
out10b="$(run_refill)"; rc10b=$?
assert_eq "$rc10b" "1" "case10b: detach failure exits 1"
assert_not_contains "$out10b" "refill: dispatched" "case10b: never claims dispatched when the detach failed"
assert_contains "$out10b" "detach failed" "case10b: says why"
args10b="$(cat "$FLEET_ARGS_FILE")"
assert_contains "$args10b" "lock release digest-slot:1" "case10b: GREEN — the slot is released, not leaked to the TTL"
assert_contains "$args10b" "lock release digest:$ID_B" "case10b: GREEN — the ticket hold is released too"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case10b: nothing dispatched"
rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.dispatch.log"

# RED (10a): a mutant that keeps the old `mkdir ... || true` prints dispatched and releases
# nothing on the runs-dir-failure path. (Plain sed with the file's own cmp guard: sed_mutant
# refuses expressions containing `||`.)
MUTANT10A_DIR="$TEST_TMP/mutant10a-scripts"; mkdir -p "$MUTANT10A_DIR"
sed -e 's|^mkdir -p "\$out_dir" 2>/dev/null .*$|mkdir -p "$out_dir" 2>/dev/null \|\| true|' -e 's|^  if ! wait "\$dispatch_pid"; then$|  if false; then|' "$SCRIPT" > "$MUTANT10A_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT10A_DIR/dispatch-refill.sh"; then
  fail "case10a: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT10A_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT10A_DIR/lib"
  setup_fleet
  rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR"
  printf 'not a dir\n' > "$AUTOPILOT_DISPATCH_RUNS_DIR"
  out10am="$(bash "$MUTANT10A_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc10am=$?
  assert_eq "$rc10am" "0" "case10a: RED — the mutant prints dispatched (0) instead of failing"
  assert_contains "$out10am" "refill: dispatched" "case10a: RED — the mutant claims a dispatch that never started"
  args10am="$(cat "$FLEET_ARGS_FILE")"
  assert_not_contains "$args10am" "lock release digest-slot:1" "case10a: RED — the mutant LEAKED the slot until the TTL"
  assert_not_contains "$args10am" "lock release digest:$ID_B" "case10a: RED — the mutant LEAKED the ticket hold"
  rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
fi

# RED (10b): a mutant that disarms the trap without verifying the child started leaks both holds
# on the detach-failure path: the wrapper never ran, so nothing releases them until the TTL.
# The early-verdict check is replaced by `if false` — the poll still runs, but its verdict is
# never acted on, so the trap disarms with the detach unverified, exactly like the pre-fix script.
MUTANT10B_DIR="$TEST_TMP/mutant10b-scripts"; mkdir -p "$MUTANT10B_DIR"
sed 's|^if \[ "\$detach_exited" -eq 1 \]; then$|if false; then|' "$SCRIPT" > "$MUTANT10B_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT10B_DIR/dispatch-refill.sh"; then
  fail "case10b: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT10B_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT10B_DIR/lib"
  setup_fleet
  mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.dispatch.log"
  out10bm="$(bash "$MUTANT10B_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc10bm=$?
  assert_eq "$rc10bm" "0" "case10b: RED — the mutant prints dispatched (0) instead of failing"
  assert_contains "$out10bm" "refill: dispatched" "case10b: RED — the mutant claims a dispatch that never started"
  args10bm="$(cat "$FLEET_ARGS_FILE")"
  assert_not_contains "$args10bm" "lock release digest-slot:1" "case10b: RED — the mutant LEAKED the slot until the TTL"
  assert_not_contains "$args10bm" "lock release digest:$ID_B" "case10b: RED — the mutant LEAKED the ticket hold"
  rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.dispatch.log"
fi

# ---- case 11 (negative control): a hung lock acquire is a hard error, never "busy" ------------------------
# The CLI prints its `fleet lock: ...` banner BEFORE the hub call, so a banner on stderr does not
# prove the answer is complete: a hung acquire killed by the script's own `timeout 10` carries
# the banner AND exits 124. Reading that as busy would exit 0 with `refill: slots full` and
# silently stop auto-refill — the silent no-op the lock section exists to remove. rc 124 must be
# decided BEFORE the banner grep: exit 1, nothing dispatched, holds released. Shown RED before GREEN.
setup_fleet
printf '15\n' > "$FLEET_MODE_DIR/lock_hang"   # longer than the script's `timeout 10`: the acquire is killed (rc 124)
out11="$(run_refill)"; rc11=$?
assert_eq "$rc11" "1" "case11: a hung acquire (rc 124) exits 1"
assert_not_contains "$out11" "refill: slots full" "case11: never prints slots full on a hung acquire"
assert_not_contains "$out11" "refill: dispatched" "case11: never dispatches on a hung acquire"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case11: nothing dispatched"
args11="$(cat "$FLEET_ARGS_FILE")"
assert_contains "$args11" "lock acquire digest-slot:1" "case11: the slot acquire was attempted"

# RED: a mutant that reads any `fleet lock` banner as busy (the pre-g4 rule) turns a hub error
# that is not a held refusal (lock_err: banner + error, rc 1) into "busy": both slots "full", exit
# 0 with `refill: slots full` instead of failing. The real script treats only `held` as busy.
MUTANT11_DIR="$TEST_TMP/mutant11-scripts"; mkdir -p "$MUTANT11_DIR"
sed "s|grep -q 'held' \"\$LOCK_ERR_FILE\"|grep -q 'fleet lock' \"\$LOCK_ERR_FILE\"|" "$SCRIPT" > "$MUTANT11_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT11_DIR/dispatch-refill.sh"; then
  fail "case11: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT11_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT11_DIR/lib"
  setup_fleet
  printf '1\n' > "$FLEET_MODE_DIR/lock_err"
  out11m="$(bash "$MUTANT11_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc11m=$?
  rm -f "$FLEET_MODE_DIR/lock_err"
  assert_eq "$rc11m" "0" "case11: RED — the banner-as-busy mutant reads a hub error as busy and exits 0"
  assert_contains "$out11m" "refill: slots full" "case11: RED — the mutant prints slots full (the silent no-op)"
  # GREEN again: the real script, same hung acquire, fails loudly.
  setup_fleet
  printf '15\n' > "$FLEET_MODE_DIR/lock_hang"
  out11g="$(run_refill)"; assert_eq "$?" "1" "case11: GREEN — the real script exits 1 on the same hung acquire"
  assert_not_contains "$out11g" "refill: slots full" "case11: GREEN — never slots full"
fi

# ---- case 12: a non-held lock error is a hard error, never `slots full` ---------------------------------
setup_fleet
printf '1\n' > "$FLEET_MODE_DIR/lock_err"
out="$(run_refill 2>/dev/null)"; rc=$?
rm -f "$FLEET_MODE_DIR/lock_err"
assert_eq "$rc" "1" "case12: a hub error on acquire exits 1"
assert_not_contains "$out" "slots full" "case12: a hub error is not reported as slots full"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case12: ticket-run not called"

# ---- case 13: --slots widens the cap, so a 3rd digest-slot can be taken ------------------------------------
# The cap used to be hard-coded at 2 (`digest-slot:1..2`), which is why a sweep filling every seat
# of a courier every 3 min kept hearing `slots full` while the seat's own queue still had work.
# With --slots 4 the walk reaches digest-slot:3; with the default 2 it does not. Both halves are
# asserted: the wider cap takes slot 3, the narrower one never even asks for it.
setup_fleet
out13="$(run_refill --slots 4)"; rc13=$?
assert_eq "$rc13" "0" "case13: --slots 4 exits 0"
assert_contains "$out13" "refill: dispatched" "case13: dispatched under the wider cap"
args13="$(cat "$FLEET_ARGS_FILE")"
assert_contains "$args13" "lock acquire digest-slot:1" "case13: slot 1 tried first"
assert_contains "$args13" "lock release digest-slot:1" "case13: the taken slot is released, not leaked"
# The walk stops at the first free slot, so slot 2 is NOT asked when slot 1 answers: that is the
# cap being a cap, not a bug. What --slots changes is how far the walk is ALLOWED to go.
assert_not_contains "$args13" "lock acquire digest-slot:2" "case13: the walk stops at the first free slot"

# Negative control: replace both slot-name lists below with '2'; these assertions must fail.
# So the 3rd slot is shown reachable by making the first two busy, which only a cap of 3+ walks past.
setup_fleet
printf 'digest-slot:1 digest-slot:2\n' > "$FLEET_MODE_DIR/slots_busy"     # slots 1 and 2 held, slot 3 free
out13n="$(run_refill --slots 4)"; rc13n=$?
rm -f "$FLEET_MODE_DIR/slots_busy"
assert_eq "$rc13n" "0" "case13: with slots 1-2 busy, --slots 4 still exits 0"
assert_contains "$out13n" "refill: dispatched" "case13: ...and dispatches, from the 3rd slot"
args13n="$(cat "$FLEET_ARGS_FILE")"
assert_contains "$args13n" "lock acquire digest-slot:3" "case13: the 3rd slot was reached"

# The negative half: same two busy slots, but the cap is 2 — the walk ends at `slots full` and
# never asks for a slot the cap does not include.
setup_fleet
printf 'digest-slot:1 digest-slot:2\n' > "$FLEET_MODE_DIR/slots_busy"
out13b="$(run_refill_stdout --slots 2)"; rc13b=$?
rm -f "$FLEET_MODE_DIR/slots_busy"
assert_eq "$rc13b" "0" "case13: a cap of 2 with both slots busy exits 0"
assert_eq "$out13b" "refill: slots full" "case13: ...and says slots full"
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest-slot:3" "case13: a cap of 2 never asks for slot 3"

# And the env form of the same cap, since the sweep passes it through that way.
setup_fleet
out13c="$(AUTOPILOT_REFILL_SLOTS=4 bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc13c=$?
assert_eq "$rc13c" "0" "case13: AUTOPILOT_REFILL_SLOTS exits 0"
assert_contains "$out13c" "refill: dispatched" "case13: ...and dispatches like --slots"

# A cap that is not a positive integer fails closed rather than dispatching on a broken comparison.
setup_fleet
out13d="$(run_refill --slots 0 2>&1)"; rc13d=$?
assert_eq "$rc13d" "2" "case13: --slots 0 is a usage error"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case13: nothing dispatched on a bad cap"
out13e="$(run_refill --slots abc 2>&1)"; rc13e=$?
assert_eq "$rc13e" "2" "case13: --slots abc is a usage error"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case13: ...and dispatches nothing"

finalize_test
