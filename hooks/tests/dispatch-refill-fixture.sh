# The fleet CLI and ticket-run.sh are replaced by fakes (AUTOPILOT_FLEET_BIN /
# DISPATCH_REFILL_TICKET_RUN); the repo is a throwaway clone with a local bare remote so
# check-fleet-task-merged.js sees a real origin/develop. No real fleet, no real engine.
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
# The classic single-shot path reads the local gateway's free slots before the lease; give it
# a readable, non-full gateway so single-path cases dispatch as before. Cases that exercise
# the gateway itself re-point this seam.
printf '%s\n' '{"free":9,"draining":false}' > "$TEST_TMP/gw-default.json"
export AUTOPILOT_LOCAL_SLOTS_CMD="cat \"$TEST_TMP/gw-default.json\""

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
# is "hang": the wedged-index / wedged-filesystem git model, sleeping past both bounds so the script's own
# timeout (not the test's patience) is what bounds the refill. Match only that checker's --format so
# in_flight_branch's earlier `git log -n 1 --format=%H` is not hung (that hang is not scaled by case 9
# and would blow the green wall-time window). Everything else passes through.
if [ "$(cat "$FLEET_MODE_DIR/git_mode" 2>/dev/null)" = "hang" ] && [ "${1:-}" = "-C" ] && [ "${3:-}" = "log" ]; then
  case " $* " in
    *" --format=%h%x00%B%x01 "*) exec sleep "$((REFILL_TEST_SECONDS + 4))" ;;
  esac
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
  "task approvals")
    printf '%s\n' '{"approvals":[]}'; exit 0 ;;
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
git init -q --bare "$TEST_TMP/autopilot.git"
git init -q -b develop "$WORK"
git -C "$WORK" remote add origin "$TEST_TMP/autopilot.git"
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
  printf '{"task_id":"%s","state":"%s","waiting_on":%s,"priority":"%s","created_at":"%s","title":"%s","refill_ok":true}\n' \
    "$1" "$2" "$3" "$4" "$5" "$6"
}
# The real `fleet tasks --json` prints a pretty-printed JSON ARRAY; the fixture matches that shape.
# ID_D has a child; individual cases may make it eligible.
write_queue() { # $1 = output file
  {
    printf '[\n'
    row "$ID_A" open null P1 2026-12-12T00:00:00Z "already merged" | sed 's/$/,/'
    row "$ID_B" open null P1 2026-12-12T01:00:00Z "second priority" | sed 's/$/,/'
    row "$ID_C" open '"release:x"' P0 2026-12-11T00:00:00Z "waiting ticket" | sed 's/$/,/'
    row "$ID_D" done null P0 2026-12-10T00:00:00Z "umbrella ticket" | sed 's/$/,/'
    # P0 and OLDEST — if task_accepted/result_reported ever re-entered the allowlist these two
    # would sort first and win the pick. The pick must fall to ID_B.
    row "$ID_F" task_accepted null P0 2026-12-09T00:00:00Z "accepted, not open" | sed 's/$/,/'
    row "$ID_G" result_reported null P0 2026-12-09T01:00:00Z "handed in, not open" | sed 's/$/,/'
    printf '{"task_id":"%s","state":"running","waiting_on":null,"priority":"P1","created_at":"2026-12-12T02:00:00Z","title":"child of the umbrella","parent_task_id":"%s","refill_ok":true}\n' "$ID_E" "$ID_D"
    printf ']\n'
  } > "$1"
}
show_body() {
  printf '{"title":"second priority","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n'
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
  # A fresh case starts from an EMPTY admission lease store: a prior case's detached wrapper
  # writes its lease outcome asynchronously, and several cases dispatch the same ticket twice.
  clear_lease_store
}

# The dispatch is detached (setsid nohup & disown), so the child's effects land after
# run_refill returns. Poll up to ~5 s for the expected side effect; on timeout the
# assertion that follows fails with the real evidence. No sleep loop in production code —
# this wait exists only inside the test.
settle() { # poll_until_cmd — returns 0 as soon as the command succeeds
  local _try
  for ((_try=0; _try<100; _try++)); do
    if eval "$1"; then return 0; fi
    sleep 0.05
  done
  return 1
}

# A prior case's detached wrapper ends ASYNCHRONOUSLY (it writes its lease outcome after the
# dispatch has already returned), and some cases dispatch the same ticket twice on purpose.
# A fresh case must start from an EMPTY admission lease store, or a stale live record from a
# previous case would refuse this one (blocked row instead of a dispatch). Call at case start.
# NOTE: also called from setup_fleet — every case resets its modes AND its lease store.
clear_lease_store() {
  rm -rf "${AUTOPILOT_STATE_DIR:-$HOME/.autopilot/state}/refill-leases"
  rm -f "${AUTOPILOT_STATE_DIR:-$HOME/.autopilot/state}/refill-admission.jsonl"
}

run_refill_stdout() { # extra args
  bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" "$@"
}
run_refill() { run_refill_stdout "$@" 2>&1; }
