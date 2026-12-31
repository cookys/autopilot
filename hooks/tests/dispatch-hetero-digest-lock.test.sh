#!/usr/bin/env bash
# suite-timeout-secs: 420
# dispatch-hetero-digest-lock.test.sh — the direct-dispatch lane holds the refill-sweep lock
# (Fleet-Task 01MA3KT48NYV9H48F120K2QM96). refill-sweep's skip list only knows the fleet's
# ACTIVE digest:<id> locks (dispatch-refill.sh's per-ticket claim); a lane started by the main
# line directly (dispatch-hetero's local lane entry) held no such lock, so refill re-dispatched
# tickets the main line was already dispatching (2026-12-18: one ticket ran three refill lanes
# beside a direct lane). This suite proves the fix end-to-end against a stateful fake fleet:
#   1. a live direct lane HOLDS digest:<ticket> while it runs (the fake's lock state);
#   2. while that lock is held, `refill-sweep.sh --dry-run --json` counts the ticket as running
#      via digest_locks and never lists it as a startable candidate (the skip);
#   3. a second direct dispatch of the same ticket REFUSES to start (lane_busy, exit 0, the
#      holder printed) and creates no branch — both with the live lane as holder and with an
#      externally pre-held lock ("先持鎖");
#   4. when the lane ends (killed) its EXIT cleanup RELEASES the lock — the name is free again;
#   5. negative controls (evidence-discipline §58): a mutated copy with the fix removed refuses
#      nothing (the held lock no longer stops it) and its running lane is startable to the
#      sweep — the two green assertions above both go RED against the fix-less code.
# Scratch lives under the worktree's .t/ like dispatch-hetero-ticket-lock.test.sh; the fake
# fleet is the only fleet the suite ever sees (AUTOPILOT_FLEET_BIN), so nothing reaches the
# real hub.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 AUTOPILOT_GROK_EFFORT_PROBE=0 WORKER_MOUNT_FORCE_MODE=no_root
T_ROOT="$REPO_ROOT/.t/dispatch-hetero-digest-lock.$$"
mkdir -p "$T_ROOT"
mut_a="$REPO_ROOT/scripts/.dispatch-hetero-no-digest-a.$$.sh"
trap 'rm -f "$mut_a"; rm -rf "$T_ROOT"' EXIT
export TMPDIR="$T_ROOT/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/orphans"; mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export XDG_RUNTIME_DIR="$T_ROOT/runtime"; mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
# Same namespace pins as the ticket-lock suite: one lock dir for this suite, host /tmp untouched.
export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Queue defaults (120/300 s) would slow the refusal assertions; pin immediate refusal.
export AUTOPILOT_TICKET_LOCK_WAIT_SECONDS=0 AUTOPILOT_DIGEST_LOCK_WAIT_SECONDS=0
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
mkdir -p "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR" "$TEST_TMP/repo"
git -C "$TEST_TMP/repo" init -q -b develop
git -C "$TEST_TMP/repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
printf 'make change\n' > "$TEST_TMP/prompt"
DL_STARTED_FILE="$TEST_TMP/started"
printf '#!/usr/bin/env bash\nprintf "started %%s\\n" "$$" >> %q\nexec sleep 30\n' "$DL_STARTED_FILE" > "$TEST_TMP/runner"
chmod +x "$TEST_TMP/runner"
: > "$DL_STARTED_FILE"

# A valid 26-char Crockford ULID — the digest name grammar is ^digest:[0-9A-HJKMNP-TV-Z]{26}$.
TASK=01MA3KT48NYV9H48F120K2QM96

# ---- stateful fake fleet: the lock family is shared state, the census is sweep-only -----------------------
# FAKE_MEMBER selects the member identity per call (the hub lock is member-scoped, so "refill"
# and "direct" can hold the same name at different times). FAKE_SWEEP=1 switches in the census
# commands the sweep needs; without it every non-lock call exits 1, exactly like the lib.sh
# sentinel — dispatch-hetero's own fleet reads (merged check) stay on the fail-open
# path they already use in the ticket-lock suite.
export FAKE_DIR="$T_ROOT/fakefleet"; mkdir -p "$FAKE_DIR"
: > "$FAKE_DIR/locks"
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
state="$FAKE_DIR/locks"
me="${FAKE_MEMBER:-direct}"
case "$1" in
  whoami) printf '{"address":"ns/box/alpha","courier":"box"}\n'; exit 0 ;;
esac
case "$1 $2" in
  'lock acquire')
    name="$3"
    [ -f "$state" ] || : > "$state"
    holder="$(awk -v n="$name" '$1 == n { print $2; exit }' "$state" 2>/dev/null)"
    if [ -n "$holder" ] && [ "$holder" != "$me" ]; then
      printf 'fleet lock: %s is held by %s\n' "$name" "$holder" >&2
      exit 1
    fi
    [ -n "$holder" ] || printf '%s %s\n' "$name" "$me" >> "$state"   # same-member re-acquire: idempotent
    printf 'acquired: %s holder=%s ttl=86400s\n' "$name" "$me"
    exit 0
    ;;
  'lock release')
    name="$3"
    if [ -f "$state" ]; then
      grep -v "^$name " "$state" > "$state.tmp" 2>/dev/null || : > "$state.tmp"
      mv "$state.tmp" "$state" 2>/dev/null || true
    fi
    printf 'released: %s\n' "$name"
    exit 0
    ;;
  'lock list')
    if [ -f "$state" ]; then
      while read -r n h; do
        # Hub semantics (read back 2026-12-19): `mine` is relative to the CALLING member —
        # _digest_lock_release refuses to release a row the caller does not hold (mine:false),
        # so a lane's own lock must read back mine:true from its own cleanup.
        mine=false; [ "$h" = "$me" ] && mine=true
        [ -n "$n" ] && printf '{"name":"%s","holder":"%s","state":"ACTIVE","mine":%s,"expires_at":"2027-01-01T00:00:00Z"}\n' "$n" "$h" "$mine"
      done < "$state"
    fi
    exit 0
    ;;
esac
if [ "${FAKE_SWEEP:-0}" = "1" ]; then
  case "$1 $2" in
    'directory --local') printf 'alpha state=live\n' ;;
    'whoami ') printf '  ns/box/alpha\n' ;;
    'task show') printf '{"id":"%s","assignee":{"member":"alpha"},"state":"open"}\n' "$3" ;;
    'task approvals') printf '{"approvals":[]}\n' ;;
    'tasks --assignee') cat "$FAKE_DIR/queue" ;;
    'child live') printf '{"seats":[]}\n' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 1
FLEET
chmod +x "$FAKE_DIR/fleet"

# The sweep's seams: it must never read the host's manifests or state.
SWEEP_STATE="$T_ROOT/sweep-state"; mkdir -p "$SWEEP_STATE"
RUNS_EMPTY="$T_ROOT/runs-empty"; mkdir -p "$RUNS_EMPTY"
printf "alpha\t%s\n" "$TEST_TMP/repo" > "$SWEEP_STATE/refill-sweep-seats.tsv"
printf '[{"task_id":"%s","state":"open","priority":"P1","title":"direct lane in flight","refill_ok":true}]\n' "$TASK" > "$FAKE_DIR/queue"
cat > "$FAKE_DIR/dispatch-refill.sh" <<'REFILL'
#!/usr/bin/env bash
echo "refill: NOT expected to be called in a dry run" >&2
exit 1
REFILL
chmod +x "$FAKE_DIR/dispatch-refill.sh"
cat > "$FAKE_DIR/board.js" <<'BOARD'
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.env.FAKE_DIR + '/board', 'utf8'));
BOARD
export REFILL_SWEEP_BOARD_JS="$FAKE_DIR/board.js"
printf '%s\n' '{"gateway":{"ok":true},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0}]}' > "$FAKE_DIR/board"
cat > "$FAKE_DIR/check.js" <<'CHECK'
process.exit(0);
CHECK
export REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js"
export REFILL_SWEEP_REFILL_SH="$FAKE_DIR/dispatch-refill.sh"
export REFILL_CLAIM_STORE="$SWEEP_STATE/refill-claims"
export REFILL_CLAIM_PROC_ROOT="$SWEEP_STATE/procs"
mkdir -p "$REFILL_CLAIM_PROC_ROOT"

run_direct() { # <branch> [extra args...] — the main-line direct dispatch of $TASK
  # `$!` is the background function's outer subshell, not the dispatch: kill that and `timeout`
  # plus the dispatcher become orphans still holding both locks. Record the pid of the subshell
  # that execs `timeout` (BASHPID, not $$: $$ stays the top-level shell's pid in a subshell) so
  # the test kills the real dispatch wrapper and TERM propagates to the dispatcher.
  (cd "$TEST_TMP/repo" && echo "$BASHPID" > "$TEST_TMP/dl1.pid" && exec env AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" AUTOPILOT_FLEET_TASK="$TASK" \
    timeout 60 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok \
    --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
    --branch "$1" --prompt-file "$TEST_TMP/prompt" --timeout 50s "${@:2}")
}

kill_dl1() {
  kill "$(cat "$TEST_TMP/dl1.pid" 2>/dev/null || echo "$DL1")" 2>/dev/null || true
}

sweep_dry_run() { # prints the seat row; the digest lock state is whatever the fake holds now
  FAKE_SWEEP=1 AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" AUTOPILOT_STATE_DIR="$SWEEP_STATE" \
    AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$RUNS_EMPTY" \
    bash "$REPO_ROOT/scripts/refill-sweep.sh" --repo-root "$TEST_TMP/repo" --seat alpha \
    --dry-run --json 2>"$TEST_TMP/sweep.err"
}

wait_for() { # <secs> <cmd...> — bounded poll, returns the cmd's final status
  local i=0 n=$(( $1 * 10 )); shift
  while [ "$i" -lt "$n" ]; do
    if "$@"; then return 0; fi
    i=$((i + 1)); sleep 0.1
  done
  "$@"
}

# ---- 1. the live direct lane holds digest:<ticket> ---------------------------------------------------------
: > "$DL_STARTED_FILE"
run_direct feat/dl1 > "$TEST_TMP/dl1.out" 2> "$TEST_TMP/dl1.err" &
DL1=$!
if ! wait_for 30 grep -q "^digest:$TASK " "$FAKE_DIR/locks"; then
  echo 'FAIL lane did not hold the digest lock' >&2
  cat "$TEST_TMP/dl1.err" >&2
  kill_dl1
  exit 1
fi
grep -q "^digest:$TASK direct$" "$FAKE_DIR/locks" \
  || { echo 'FAIL the lock row does not name the direct lane' >&2; cat "$FAKE_DIR/locks" >&2; kill_dl1; exit 1; }
# The lane must really be RUNNING (runner started), not merely pre-start: the sweep skip is
# asserted against a live lane, exactly the 2026-12-18 shape.
if ! wait_for 60 grep -q '^started' "$DL_STARTED_FILE"; then
  echo 'FAIL lane never reached the runner' >&2
  cat "$TEST_TMP/dl1.err" >&2
  kill_dl1
  exit 1
fi

# ---- 2. while the lock is held, the sweep dry run SKIPS the ticket -----------------------------------------
row="$(sweep_dry_run)"
node -e '
  const row = JSON.parse(process.argv[2].trim().split("\n")[0]);
  if (row.running !== 1) { console.error("expected running 1 (the digest-locked lane), got " + row.running); process.exit(1); }
  if (row.running_source.digest_locks !== 1) { console.error("expected running_source.digest_locks 1, got " + JSON.stringify(row.running_source)); process.exit(1); }
  if (row.startable !== 0) { console.error("expected startable 0 (skip), got " + row.startable); process.exit(1); }
  if (!Array.isArray(row.candidates) || row.candidates.length !== 0) { console.error("expected no candidates, got " + JSON.stringify(row.candidates)); process.exit(1); }
' _ "$row" \
  || { echo 'FAIL sweep dry run did not skip the digest-locked ticket' >&2; echo "$row" >&2; cat "$TEST_TMP/sweep.err" >&2; kill_dl1; exit 1; }

# ---- 3a. a second direct dispatch of the same ticket REFUSES (holder: the live lane) ------------------------
started_before="$(grep -c '^started' "$DL_STARTED_FILE" || true)"
(cd "$TEST_TMP/repo" && FAKE_MEMBER=other AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-other" \
  AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" AUTOPILOT_FLEET_TASK="$TASK" \
  timeout 60 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok \
  --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
  --branch feat/dl2 --prompt-file "$TEST_TMP/prompt" --timeout 50s) > "$TEST_TMP/dl2.out" 2> "$TEST_TMP/dl2.err"
[ $? -eq 75 ] || { echo 'FAIL refused dispatch did not exit 75' >&2; cat "$TEST_TMP/dl2.out" "$TEST_TMP/dl2.err" >&2; exit 1; }
node -e '
  const fs = require("fs");
  const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n");
  const x = JSON.parse(rows[0]);
  if (rows.length !== 1 || x.status !== "lane_busy" || x.task !== process.argv[2] || x.digest_holder !== process.argv[3]) process.exit(1);
' "$TEST_TMP/dl2.out" "$TASK" direct \
  || { echo 'FAIL second dispatch did not report lane_busy with the live-lane holder' >&2; cat "$TEST_TMP/dl2.out" "$TEST_TMP/dl2.err" >&2; exit 1; }
grep -q "held by direct" "$TEST_TMP/dl2.err" \
  || { echo 'FAIL the refusal did not print the holder' >&2; cat "$TEST_TMP/dl2.err" >&2; exit 1; }
[ "$(grep -c '^started' "$DL_STARTED_FILE" || true)" = "$started_before" ] \
  || { echo 'FAIL refused dispatch started a runner' >&2; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/dl2; then
  echo 'FAIL refused dispatch created its branch' >&2
  exit 1
fi

# ---- 4. the lane ending (killed) RELEASES the lock -----------------------------------------------------------
DL1_RUNNER_PID="$(awk '/^started /{print $2; exit}' "$DL_STARTED_FILE")"
[ -n "$DL1_RUNNER_PID" ] || { echo 'FAIL step 4 fixture: runner pid missing' >&2; exit 1; }
kill_dl1
wait "$DL1" 2>/dev/null || true
if ! wait_for 5 bash -c '! grep -q "^digest:$1 " "$2"' _ "$TASK" "$FAKE_DIR/locks"; then
  echo 'FAIL killed lane retained the digest lock' >&2
  cat "$FAKE_DIR/locks" >&2
  exit 1
fi
if ! wait_for 5 bash -c '! kill -0 "$1" 2>/dev/null' _ "$DL1_RUNNER_PID"; then
  echo 'FAIL killed lane left its runner alive' >&2
  exit 1
fi
if ! wait_for 5 bash -c 'flock -n "$1" true' _ "$AUTOPILOT_TICKET_LOCK_DIR/autopilot-ticket-$TASK.lock"; then
  echo 'FAIL killed lane retained the ticket lock' >&2
  exit 1
fi
[ -d "$TEST_TMP/repo" ] || { echo 'FAIL killed lane removed the worktree directory' >&2; exit 1; }

# ---- 3b. pre-held lock (先持鎖): the entry refuses and names the foreign holder ------------------------------
FAKE_MEMBER=refill "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: pre-hold failed' >&2; exit 1; }
(cd "$TEST_TMP/repo" && AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" AUTOPILOT_FLEET_TASK="$TASK" \
  timeout 60 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok \
  --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
  --branch feat/dl3 --prompt-file "$TEST_TMP/prompt" --timeout 50s) > "$TEST_TMP/dl3.out" 2> "$TEST_TMP/dl3.err"
[ $? -eq 75 ] || { echo 'FAIL pre-held refusal did not exit 75' >&2; cat "$TEST_TMP/dl3.out" "$TEST_TMP/dl3.err" >&2; exit 1; }
node -e '
  const fs = require("fs");
  const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n");
  const x = JSON.parse(rows[0]);
  if (rows.length !== 1 || x.status !== "lane_busy" || x.task !== process.argv[2] || x.digest_holder !== "refill") process.exit(1);
' "$TEST_TMP/dl3.out" "$TASK" \
  || { echo 'FAIL pre-held lock did not refuse with the refill holder' >&2; cat "$TEST_TMP/dl3.out" "$TEST_TMP/dl3.err" >&2; exit 1; }
grep -q "held by refill" "$TEST_TMP/dl3.err" \
  || { echo 'FAIL pre-held refusal did not print the holder' >&2; cat "$TEST_TMP/dl3.err" >&2; exit 1; }
# The wait says up front which lock, whose, until when (Fleet-Task 01MB575KFNR1GPFP6HVDW5PNJT).
grep -q "digest:$TASK is held by refill (expires 2027-01-01T00:00:00Z); waiting up to 0s" "$TEST_TMP/dl3.err" \
  || { echo 'FAIL the wait was not announced with holder and expiry' >&2; cat "$TEST_TMP/dl3.err" >&2; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/dl3; then
  echo 'FAIL pre-held refusal created its branch' >&2
  exit 1
fi
FAKE_MEMBER=refill "$FAKE_DIR/fleet" lock release "digest:$TASK" >/dev/null

# ---- 5. negative controls: with the fix removed, BOTH obligations go red --------------------------------------
# Control A (the refusal goes away): mutate a copy so the digest block is never entered
# (the gate condition becomes false). The pre-held lock then no longer stops the entry: the
# runner starts — exactly the 2026-12-18 double-dispatch, red.
node -e '
  const fs = require("fs");
  const [src, dst, from, to] = process.argv.slice(1);
  const text = fs.readFileSync(src, "utf8");
  if (text.split(from).length - 1 !== 1) { console.error("control A: pattern count " + (text.split(from).length - 1)); process.exit(1); }
  fs.writeFileSync(dst, text.replace(from, to));
' "$REPO_ROOT/scripts/dispatch-hetero.sh" "$mut_a" \
  '[ "${AUTOPILOT_REFILL_CHILD:-0}" != "1" ]' 'false' \
  || { echo 'FAIL control A: mutation pattern not found' >&2; exit 1; }
FAKE_MEMBER=refill "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null
: > "$DL_STARTED_FILE"
control=a
mkdir -m 700 "$T_ROOT/locks-$control"
(cd "$TEST_TMP/repo" && exec env AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-$control" AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" AUTOPILOT_FLEET_TASK="$TASK" \
  timeout 60 bash "$mut_a" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok \
  --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
  --branch feat/muta --prompt-file "$TEST_TMP/prompt" --timeout 50s) > "$TEST_TMP/muta.out" 2> "$TEST_TMP/muta.err" &
MUTA=$!
started=0
wait_for 60 grep -q '^started' "$DL_STARTED_FILE" || started=$?
if grep -Eiq 'no such file|not found|cannot find' "$TEST_TMP/muta.err"; then
  echo 'FAIL control A: missing file or command' >&2
  cat "$TEST_TMP/muta.err" >&2
  kill "$MUTA" 2>/dev/null || true
  exit 1
fi
if [ "$started" -ne 0 ]; then
  echo 'FAIL control A: fix-less copy did not dispatch against the held lock (refusal still live?)' >&2
  cat "$TEST_TMP/muta.out" "$TEST_TMP/muta.err" >&2
  kill "$MUTA" 2>/dev/null || true
  exit 1
fi
echo 'control A red: the fix-less entry started the lane beside the held digest lock'
kill "$MUTA" 2>/dev/null || true
wait "$MUTA" 2>/dev/null || true
FAKE_MEMBER=refill "$FAKE_DIR/fleet" lock release "digest:$TASK" >/dev/null
git -C "$TEST_TMP/repo" branch -D feat/muta >/dev/null 2>&1 || rm -f "$TEST_TMP/repo/.git/refs/heads/feat/muta" || true

# Control B (the sweep stop goes away): the same fix-less copy RUNNING holds no digest lock, so
# the sweep dry run lists the in-flight ticket as startable again — the refill re-dispatch.
: > "$FAKE_DIR/locks"
: > "$DL_STARTED_FILE"
control=b
mkdir -m 700 "$T_ROOT/locks-$control"
(cd "$TEST_TMP/repo" && exec env AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-$control" AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" AUTOPILOT_FLEET_TASK="$TASK" \
  timeout 60 bash "$mut_a" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok \
  --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
  --branch feat/mutb --prompt-file "$TEST_TMP/prompt" --timeout 50s) > "$TEST_TMP/mutb.out" 2> "$TEST_TMP/mutb.err" &
MUTB=$!
started=0
wait_for 60 grep -q '^started' "$DL_STARTED_FILE" || started=$?
if grep -Eiq 'no such file|not found|cannot find' "$TEST_TMP/mutb.err"; then
  echo 'FAIL control B: missing file or command' >&2
  cat "$TEST_TMP/mutb.err" >&2
  kill "$MUTB" 2>/dev/null || true
  exit 1
fi
if [ "$started" -ne 0 ]; then
  echo 'FAIL control B: fix-less lane never reached the runner' >&2
  cat "$TEST_TMP/mutb.err" >&2
  kill "$MUTB" 2>/dev/null || true
  exit 1
fi
grep -q "^digest:$TASK " "$FAKE_DIR/locks" \
  && { echo 'FAIL control B: fix-less lane holds the digest lock' >&2; cat "$FAKE_DIR/locks" >&2; exit 1; }
row="$(sweep_dry_run)"
node -e '
  const row = JSON.parse(process.argv[2].trim().split("\n")[0]);
  if (row.running_source.digest_locks !== 0) { console.error("expected digest_locks 0 for the fix-less lane, got " + row.running_source.digest_locks); process.exit(1); }
  if (row.startable !== 1) { console.error("expected the in-flight ticket startable again (the bug), got " + row.startable); process.exit(1); }
  const cands = (row.candidates || []).map(c => c.id);
  if (!cands.includes(process.argv[3])) { console.error("expected the in-flight ticket among candidates, got " + JSON.stringify(cands)); process.exit(1); }
' _ "$row" "$TASK" \
  || { echo 'FAIL control B: the sweep still skipped the fix-less lane' >&2; echo "$row" >&2; cat "$TEST_TMP/sweep.err" >&2; exit 1; }
echo 'control B red: with the fix removed the sweep re-dispatches the running ticket'
kill "$MUTB" 2>/dev/null || true
wait "$MUTB" 2>/dev/null || true
git -C "$TEST_TMP/repo" branch -D feat/mutb >/dev/null 2>&1 || rm -f "$TEST_TMP/repo/.git/refs/heads/feat/mutb" || true

printf 'PASS digest lock\n'
finalize_test
