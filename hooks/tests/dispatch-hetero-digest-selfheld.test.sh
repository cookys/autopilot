#!/usr/bin/env bash
# suite-timeout-secs: 420
# dispatch-hetero-digest-selfheld.test.sh — a digest:<ticket> lock held by the SAME seat
# must not mask a second live dispatch. `fleet lock acquire` answers `acquired:` for a
# same-member re-acquire (hub-verified), indistinguishable from a fresh take, so
# dispatch-hetero's digest block pre-lists before acquiring and splits the two cases
# with the runs-dir manifests (the same non-terminal + kill -0 liveness judgment
# dispatch-refill.sh's live_running_run uses):
#   1. same seat, DIFFERENT run_id, holder's manifest live (non-terminal, pid alive)
#      -> the second dispatch REFUSES: lane_busy, exit 0, holder run_id and pid named,
#         no runner started, no branch created;
#   2. same seat, SAME run_id (a continuation re-acquiring its own lock)
#      -> proceeds (the re-exec refresh path);
#   3. same seat, different run_id, holder's pid GONE
#      -> proceeds: the stale/legacy lock is taken over by the acquire;
#      reverse probe: a copy whose liveness judgment is pinned always-alive
#      refuses the same dead-pid fixture;
#   4. --allow-parallel
#      -> proceeds regardless (the whole digest block stays gated off);
#      reverse probe: the same live-holder fixture without --allow-parallel
#      refuses;
#   5. negative control (evidence-discipline §58): a mutated copy with the pre-acquire
#      check removed lets case 1 start the runner beside the live same-seat lock — red.
#   group-stop: a setsid group holding a TERM-ignoring child and its
#      respawned grandchild is empty after stop_dispatch_group.
# Background dispatches run via setsid in their own process group and are
# stopped with a group-wide KILL; the EXIT trap kills any group left running.
# Scratch under the worktree's .t/; the fake fleet is the only fleet ever seen
# (AUTOPILOT_FLEET_BIN), the runs dir is pinned to scratch (AUTOPILOT_DISPATCH_RUNS_DIR),
# and a fake sleep-30 process plays the holder's pid — nothing reaches the real hub
# or a real model.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
# ctl-host detection (resolve_ctl_host_detection) refuses the dispatch when no
# seat address is set and `fleet whoami` is unreadable; the fake fleet has no
# whoami, so pin a build-host (non-ctl) address. Detection then sources from
# env, and the address must reach every dispatch launch below.
export FLEET_ADDRESS="testns/build/lane--claude"
[ "$FLEET_ADDRESS" = "testns/build/lane--claude" ] \
  || { echo 'FAIL fixture: FLEET_ADDRESS not exported' >&2; exit 1; }
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 AUTOPILOT_GROK_EFFORT_PROBE=0 WORKER_MOUNT_FORCE_MODE=no_root
T_ROOT="$REPO_ROOT/.t/dispatch-hetero-digest-selfheld.$$"
mkdir -p "$T_ROOT"
mut_a="$REPO_ROOT/scripts/.dispatch-hetero-no-selfheld-a.$$.sh"
mut_b="$REPO_ROOT/scripts/.dispatch-hetero-always-alive-b.$$.sh"
trap 'cleanup_run_groups; rm -f "$mut_a" "$mut_b"; rm -rf "$T_ROOT"' EXIT
# Process-group ids of background dispatches not yet stopped; the EXIT trap
# kills any that remain so a mid-test failure leaves no orphans. HOLDER_PID is
# the fake sleep-600 holder's pid, if one is still running.
HOLDER_PID=""
RUN_GROUPS=()
cleanup_run_groups() {
  local g
  for g in "${RUN_GROUPS[@]}"; do
    kill -KILL -- "-$g" 2>/dev/null || true
  done
  for g in "${RUN_GROUPS[@]}"; do
    wait "$g" 2>/dev/null || true
  done
  RUN_GROUPS=()
  if [ -n "$HOLDER_PID" ]; then
    kill "$HOLDER_PID" 2>/dev/null || true
    wait "$HOLDER_PID" 2>/dev/null || true
    HOLDER_PID=""
  fi
}
export TMPDIR="$T_ROOT/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/orphans"; mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export XDG_RUNTIME_DIR="$T_ROOT/runtime"; mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
mkdir -p "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR" "$TEST_TMP/repo"
git -C "$TEST_TMP/repo" init -q -b develop
git -C "$TEST_TMP/repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
printf 'make change\n' > "$TEST_TMP/prompt"
DL_STARTED_FILE="$TEST_TMP/started"
printf '#!/usr/bin/env bash\nprintf "started\\n" >> %q\nsleep 30\n' "$DL_STARTED_FILE" > "$TEST_TMP/runner"
chmod +x "$TEST_TMP/runner"
: > "$DL_STARTED_FILE"

# A valid 26-char Crockford ULID — the digest name grammar is ^digest:[0-9A-HJKMNP-TV-Z]{26}$.
TASK=01MA3KT48NYV9H48F120K2QM96
RUNS_DIR="$T_ROOT/runs"; mkdir -p "$RUNS_DIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS_DIR"

# ---- stateful fake fleet: same-member re-acquire is idempotent (the real hub behaviour) ------
export FAKE_DIR="$T_ROOT/fakefleet"; mkdir -p "$FAKE_DIR"
: > "$FAKE_DIR/locks"
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
state="$FAKE_DIR/locks"
me="${FAKE_MEMBER:-direct}"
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
        mine=false; [ "$h" = "$me" ] && mine=true
        [ -n "$n" ] && printf '{"name":"%s","holder":"%s","state":"ACTIVE","mine":%s}\n' "$n" "$h" "$mine"
      done < "$state"
    fi
    exit 0
    ;;
esac
exit 1
FLEET
chmod +x "$FAKE_DIR/fleet"

# Start a background dispatch in its own process group. The setsid subshell is
# backgrounded DIRECTLY (no enclosing ( … & ) wrapper), so $! IS the setsid
# process and therefore the group id: stop_dispatch_group can KILL the whole
# group by -$!. Registers the group in RUN_GROUPS and sets STARTED_PGID for the
# caller. Callers redirect $out/$err before the call; the pgid is asserted
# against `ps -o pgid=` before any case proceeds.
start_case() { # <branch> <run-id> <lock-dir> [--script <path>] [--out <file>] [--err <file>] [extra args...]
  local branch="$1" run_id="$2" lock_dir="$3"; shift 3
  local script="$REPO_ROOT/scripts/dispatch-hetero.sh" out="" err=""
  local -a extra=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --script) script="$2"; shift 2 ;;
      --out=*) out="${1#--out=}"; shift ;;
      --err=*) err="${1#--err=}"; shift ;;
      *) extra+=("$1"); shift ;;
    esac
  done
  [ -n "$out" ] && [ -n "$err" ] \
    || { echo "FAIL start_case: --out/--err required ($branch)" >&2; return 1; }
  (cd "$TEST_TMP/repo" && exec setsid env FLEET_ADDRESS="$FLEET_ADDRESS" \
    AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" \
    AUTOPILOT_FLEET_TASK="$TASK" AUTOPILOT_TICKET_LOCK_DIR="$lock_dir" \
    timeout 60 bash "$script" --no-verify-tip --runner grok \
    --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
    --branch "$branch" --run-id "$run_id" --prompt-file "$TEST_TMP/prompt" \
    --timeout 50s "${extra[@]}") </dev/null >"$out" 2>"$err" &
  STARTED_PGID=$!
  RUN_GROUPS+=("$STARTED_PGID")
  # $! must be the group leader: setsid forks nothing here, so the pgid
  # ps reports for the new process must equal $!.
  local observed=""
  wait_for 10 test -n "$(ps -o pgid= -p "$STARTED_PGID" 2>/dev/null | tr -d ' ')" \
    || { echo "FAIL start_case: dispatch $STARTED_PGID ($branch) never appeared in ps" >&2; return 1; }
  observed="$(ps -o pgid= -p "$STARTED_PGID" 2>/dev/null | tr -d ' ')"
  [ "$observed" = "$STARTED_PGID" ] \
    || { echo "FAIL start_case: ps pgid $observed != \$! $STARTED_PGID ($branch) — group KILL would miss it" >&2; return 1; }
  return 0
}

# Foreground variant of a dispatch: no setsid, output to files via the caller's
# redirection, waits for the dispatch to finish. Used by the refused (exit-0)
# cases, where there is no background group to stop.
run_case() { # <branch> <run-id> <lock-dir> [extra args...]
  local branch="$1" run_id="$2" lock_dir="$3"; shift 3
  (cd "$TEST_TMP/repo" && env FLEET_ADDRESS="$FLEET_ADDRESS" \
    AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" \
    AUTOPILOT_FLEET_TASK="$TASK" AUTOPILOT_TICKET_LOCK_DIR="$lock_dir" \
    timeout 60 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok \
    --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
    --branch "$branch" --run-id "$run_id" --prompt-file "$TEST_TMP/prompt" \
    --timeout 50s "$@")
}

wait_for() { # <secs> <cmd...> — bounded poll, returns the cmd's final status
  local i=0 n=$(( $1 * 10 )); shift
  while [ "$i" -lt "$n" ]; do
    if "$@"; then return 0; fi
    i=$((i + 1)); sleep 0.1
  done
  "$@"
}

assert_started() { # <label> <seconds>
  : > "$DL_STARTED_FILE"
  wait_for "$2" grep -q '^started' "$DL_STARTED_FILE" \
    || { echo "FAIL $1: lane never reached the runner" >&2; return 1; }
}

assert_lock_listed() { # <label> — the fake fleet's lock list must name digest:$TASK
  FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock list --json 2>/dev/null | grep -q '"name":"digest:'"$TASK"'"' \
    || { echo "FAIL $1: digest:$TASK not in the fake fleet lock list" >&2; FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock list --json >&2 2>/dev/null || true; return 1; }
}

# Mutate a copy of dispatch-hetero.sh with the node -e block's liveness
# judgment pinned to always-alive: `if (!alive(pid)) continue;` becomes a
# tautology. The copy asserts exactly one hit before writing, so a drifted
# source fails loudly instead of silently testing the unmutated script.
make_always_alive_copy() { # <dst>
  node -e '
    const fs = require("fs");
    const [src, dst, from, to] = process.argv.slice(1);
    const text = fs.readFileSync(src, "utf8");
    if (text.split(from).length - 1 !== 1) { console.error("control: pattern count " + (text.split(from).length - 1)); process.exit(1); }
    fs.writeFileSync(dst, text.replace(from, to));
  ' "$REPO_ROOT/scripts/dispatch-hetero.sh" "$1" 'if (!alive(pid)) continue;' 'if (false) continue;' \
    || { echo 'FAIL control: always-alive mutation not found' >&2; exit 1; }
  [ -s "$1" ] && cmp -s "$REPO_ROOT/scripts/dispatch-hetero.sh" "$1" && { echo 'FAIL control: always-alive copy is identical to the source' >&2; exit 1; }
  grep -q 'if (false) continue;' "$1" || { echo 'FAIL control: always-alive copy lacks the mutated line' >&2; exit 1; }
}

# Stop a background dispatch started with setsid: KILL the whole process
# group, then wait for the direct child (still unreaped, so its pid cannot
# have been recycled — no start-time comparison needed), and confirm the
# group is empty within 5 seconds. A group still present => FAIL, listing
# the survivors. Then drop this run's manifest from the scratch runs dir so
# the next case's pre-acquire scan cannot mistake it for a live holder.
stop_dispatch_group() { # <label> <pgid> <run-id>
  local label="$1" pgid="$2" run_id="$3" i remaining g
  local -a kept=()
  case "$pgid" in ''|*[!0-9]*) echo "FAIL $label: no dispatch pgid to stop" >&2; return 1 ;; esac
  kill -KILL -- "-$pgid" 2>/dev/null || true
  wait "$pgid" 2>/dev/null || true
  for ((i = 0; i < 50; i++)); do
    kill -0 -- "-$pgid" 2>/dev/null || break
    sleep 0.1
  done
  if kill -0 -- "-$pgid" 2>/dev/null; then
    remaining="$(ps -eo pid=,pgid=,stat=,args= 2>/dev/null | awk -v g="$pgid" '$2 == g { print }')"
    echo "FAIL $label: dispatch group $pgid still alive after KILL: ${remaining:-?}" >&2
    return 1
  fi
  rm -f "$RUNS_DIR/$run_id.manifest.json" "$RUNS_DIR/$run_id.manifest.json.tmp."* 2>/dev/null || true
  if [ -e "$RUNS_DIR/$run_id.manifest.json" ]; then
    echo "FAIL $label: manifest for $run_id still present after teardown" >&2; return 1
  fi
  for g in "${RUN_GROUPS[@]}"; do [ "$g" != "$pgid" ] && kept+=("$g"); done
  RUN_GROUPS=("${kept[@]}")
  return 0
}

# Fixture: a fake holder process (sleep 30) whose manifest claims the ticket for
# $1 as run $2 with $3 as its pid field. The pid is chosen by the caller.
write_holder_manifest() { # <run-id> <pid>
  printf '{ "run_id": "%s", "pid": %s, "ended_at": null, "final_status": null, "fleet_task": "%s" }\n' \
    "$1" "$2" "$TASK" > "$RUNS_DIR/$1.manifest.json"
}


# ---- 1. same seat, different run_id, holder alive -> REFUSE ----------------------------------
sleep 600 </dev/null >/dev/null 2>&1 & HOLDER_PID=$!
write_holder_manifest holder-run-1 "$HOLDER_PID"
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: same-seat pre-hold failed' >&2; exit 1; }
: > "$DL_STARTED_FILE"
mkdir -m 700 "$T_ROOT/locks-1"
(cd "$TEST_TMP/repo" && AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" AUTOPILOT_FLEET_TASK="$TASK" \
  AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-1" \
  timeout 60 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok \
  --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
  --branch feat/selfheld1 --run-id second-run-1 --prompt-file "$TEST_TMP/prompt" --timeout 50s) \
  > "$TEST_TMP/selfheld1.out" 2> "$TEST_TMP/selfheld1.err"
[ $? -eq 0 ] || { echo 'FAIL case 1: refused dispatch did not exit 0' >&2; cat "$TEST_TMP/selfheld1.out" "$TEST_TMP/selfheld1.err" >&2; exit 1; }
node -e '
  const fs = require("fs");
  const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n");
  const x = JSON.parse(rows[0]);
  if (rows.length !== 1 || x.status !== "lane_busy" || x.task !== process.argv[2] ||
      x.holder_run_id !== "holder-run-1" || Number(x.holder_pid) !== Number(process.argv[3])) process.exit(1);
' "$TEST_TMP/selfheld1.out" "$TASK" "$HOLDER_PID" \
  || { echo 'FAIL case 1: refusal did not name the holder run_id and pid' >&2; cat "$TEST_TMP/selfheld1.out" "$TEST_TMP/selfheld1.err" >&2; exit 1; }
grep -q "holder-run-1" "$TEST_TMP/selfheld1.err" && grep -q "pid $HOLDER_PID" "$TEST_TMP/selfheld1.err" \
  || { echo 'FAIL case 1: stderr did not print the holder run and pid' >&2; cat "$TEST_TMP/selfheld1.err" >&2; exit 1; }
[ "$(grep -c '^started' "$DL_STARTED_FILE" || true)" = "0" ] \
  || { echo 'FAIL case 1: refused dispatch started a runner' >&2; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/selfheld1; then
  echo 'FAIL case 1: refused dispatch created its branch' >&2; exit 1
fi
echo 'case 1 ok: same seat, different live run_id refused with holder run_id and pid'

# ---- 2. same seat, SAME run_id (continuation re-acquiring its own lock) -> proceed -----------
mkdir -m 700 "$T_ROOT/locks-2"
start_case feat/selfheld2 holder-run-1 "$T_ROOT/locks-2" \
  --out="$TEST_TMP/selfheld2.out" --err="$TEST_TMP/selfheld2.err" \
  || { cat "$TEST_TMP/selfheld2.out" "$TEST_TMP/selfheld2.err" >&2 2>/dev/null || true; exit 1; }
SELF2="$STARTED_PGID"
assert_started 'case 2' 60 || { cat "$TEST_TMP/selfheld2.out" "$TEST_TMP/selfheld2.err" >&2; stop_dispatch_group 'case 2' "$SELF2" holder-run-1 || true; exit 1; }
echo 'case 2 ok: same run_id continuation refreshed its own lock'
stop_dispatch_group 'case 2' "$SELF2" holder-run-1 || exit 1
git -C "$TEST_TMP/repo" branch -D feat/selfheld2 >/dev/null 2>&1 || true

# ---- 3. same seat, different run_id, holder pid GONE -> proceed (takeover) -------------------
# Isolate: the case-1 holder is done — kill its process and drop its manifest, so
# only the dead-pid fixture below can be seen by the pre-acquire check.
kill "$HOLDER_PID" 2>/dev/null || true; wait "$HOLDER_PID" 2>/dev/null || true; HOLDER_PID=""
rm -f "$RUNS_DIR/holder-run-1.manifest.json"
# The holder manifest still claims the run (non-terminal), but its pid is dead:
# the stale lock is refreshed by the acquire, exactly the legacy takeover path.
# Use a just-reaped child for a pid that is certainly gone.
sleep 0.1 & DEAD_PID=$!; wait "$DEAD_PID" 2>/dev/null || true
write_holder_manifest holder-run-3 "$DEAD_PID"
# Case 2 released the lock on exit, so re-hold it with the fake fleet and
# assert the pre-hold landed before dispatching — without this the pre-acquire
# check sees no self-held row and case 3 tests nothing.
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: case 3 pre-hold failed' >&2; exit 1; }
assert_lock_listed 'case 3' || exit 1
mkdir -m 700 "$T_ROOT/locks-3"
start_case feat/selfheld3 third-run-3 "$T_ROOT/locks-3" \
  --out="$TEST_TMP/selfheld3.out" --err="$TEST_TMP/selfheld3.err" \
  || { cat "$TEST_TMP/selfheld3.out" "$TEST_TMP/selfheld3.err" >&2 2>/dev/null || true; exit 1; }
SELF3="$STARTED_PGID"
assert_started 'case 3' 60 || { cat "$TEST_TMP/selfheld3.out" "$TEST_TMP/selfheld3.err" >&2; stop_dispatch_group 'case 3' "$SELF3" third-run-3 || true; exit 1; }
echo 'case 3 ok: dead holder pid taken over'
stop_dispatch_group 'case 3' "$SELF3" third-run-3 || exit 1
git -C "$TEST_TMP/repo" branch -D feat/selfheld3 >/dev/null 2>&1 || true
# Reverse probe: with the liveness judgment pinned to always-alive, the same
# dead-pid fixture must now REFUSE — the runner must never start.
# Case 3's teardown may have released the digest lock, so re-acquire it and
# assert it landed before the reverse probe — without this the always-alive
# copy sees no self-held row and the probe tests nothing.
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: case 3 reverse pre-hold failed' >&2; exit 1; }
assert_lock_listed 'case 3 reverse' || exit 1
make_always_alive_copy "$mut_b"
: > "$DL_STARTED_FILE"
mkdir -m 700 "$T_ROOT/locks-3b"
(cd "$TEST_TMP/repo" && exec setsid env FLEET_ADDRESS="$FLEET_ADDRESS" AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" \
  AUTOPILOT_FLEET_TASK="$TASK" AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-3b" \
  timeout 60 bash "$mut_b" --no-verify-tip --runner grok \
  --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
  --branch feat/selfheld3b --run-id third-run-3b --prompt-file "$TEST_TMP/prompt" --timeout 50s) \
  > "$TEST_TMP/selfheld3b.out" 2> "$TEST_TMP/selfheld3b.err"
[ $? -eq 0 ] || { echo 'FAIL case 3 reverse: always-alive copy did not exit 0' >&2; cat "$TEST_TMP/selfheld3b.out" "$TEST_TMP/selfheld3b.err" >&2; exit 1; }
node -e '
  const fs = require("fs");
  const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n");
  const x = JSON.parse(rows[0]);
  if (rows.length !== 1 || x.status !== "lane_busy" || x.task !== process.argv[2] ||
      x.holder_run_id !== "holder-run-3" || Number(x.holder_pid) !== Number(process.argv[3])) process.exit(1);
' "$TEST_TMP/selfheld3b.out" "$TASK" "$DEAD_PID" \
  || { echo 'FAIL case 3 reverse: always-alive copy did not refuse naming holder-run-3 and the dead pid' >&2; cat "$TEST_TMP/selfheld3b.out" "$TEST_TMP/selfheld3b.err" >&2; exit 1; }
[ "$(grep -c '^started' "$DL_STARTED_FILE" || true)" = "0" ] \
  || { echo 'FAIL case 3 reverse: always-alive copy started a runner' >&2; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/selfheld3b; then
  echo 'FAIL case 3 reverse: always-alive copy created its branch' >&2; exit 1
fi
echo 'case 3 reverse ok: always-alive copy refuses the dead holder'
rm -f "$RUNS_DIR/holder-run-3.manifest.json"
rm -f "$mut_b"

# ---- 4. --allow-parallel -> proceed regardless of the live same-seat holder ------------------
# Fresh live holder: the case-1 sleep is long dead, so start a new one, write
# its manifest, re-acquire the digest lock, and assert both before dispatching.
sleep 600 </dev/null >/dev/null 2>&1 & HOLDER_PID=$!
kill -0 "$HOLDER_PID" 2>/dev/null || { echo 'FAIL fixture: case 4 holder not alive' >&2; exit 1; }
write_holder_manifest holder-run-1 "$HOLDER_PID"
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: case 4 pre-hold failed' >&2; exit 1; }
assert_lock_listed 'case 4' || exit 1
mkdir -m 700 "$T_ROOT/locks-4"
start_case feat/selfheld4 fourth-run-4 "$T_ROOT/locks-4" --allow-parallel \
  --out="$TEST_TMP/selfheld4.out" --err="$TEST_TMP/selfheld4.err" \
  || { cat "$TEST_TMP/selfheld4.out" "$TEST_TMP/selfheld4.err" >&2 2>/dev/null || true; exit 1; }
SELF4="$STARTED_PGID"
assert_started 'case 4' 60 || { cat "$TEST_TMP/selfheld4.out" "$TEST_TMP/selfheld4.err" >&2; stop_dispatch_group 'case 4' "$SELF4" fourth-run-4 || true; exit 1; }
echo 'case 4 ok: --allow-parallel bypassed the digest check'
stop_dispatch_group 'case 4' "$SELF4" fourth-run-4 || exit 1
git -C "$TEST_TMP/repo" branch -D feat/selfheld4 >/dev/null 2>&1 || true
# Reverse probe: the same live-holder fixture WITHOUT --allow-parallel must
# REFUSE — no runner, no branch, exit 0 with the holder named. Re-acquire the
# digest lock (case 4's teardown may have released it) and pin the fixture
# before dispatching: the lock must be listed, the holder process must be
# alive, and the runs dir must hold ONLY holder-run-1's manifest for this
# ticket — a leftover live fourth-run-4 manifest would be named instead.
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: case 4 reverse pre-hold failed' >&2; exit 1; }
assert_lock_listed 'case 4 reverse' || exit 1
kill -0 "$HOLDER_PID" 2>/dev/null || { echo 'FAIL fixture: case 4 reverse holder not alive' >&2; exit 1; }
node -e '
  const fs = require("fs"), path = require("path");
  const [dir, task, wantRun, wantPid] = process.argv.slice(1);
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { console.error("runs dir unreadable: " + e.message); process.exit(1); }
  const mine = [];
  for (const n of names) {
    if (!n.endsWith(".manifest.json")) continue;
    let m; try { m = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { continue; }
    if (m && m.fleet_task === task) mine.push({ file: n, run_id: m.run_id, pid: m.pid, ended_at: m.ended_at, final_status: m.final_status });
  }
  if (mine.length !== 1 || mine[0].run_id !== wantRun || Number(mine[0].pid) !== Number(wantPid) ||
      mine[0].ended_at !== null || mine[0].final_status !== null) {
    console.error("expected only holder-run-1 live manifest, got: " + JSON.stringify(mine));
    process.exit(1);
  }
' "$RUNS_DIR" "$TASK" holder-run-1 "$HOLDER_PID" \
  || { echo 'FAIL fixture: case 4 reverse runs dir is not exactly holder-run-1' >&2; exit 1; }
: > "$DL_STARTED_FILE"
mkdir -m 700 "$T_ROOT/locks-4b"
(cd "$TEST_TMP/repo" && AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" AUTOPILOT_FLEET_TASK="$TASK" \
  AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-4b" \
  timeout 60 "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok \
  --pin-reason test --model grok-4.5 --effort high --grok-bin "$TEST_TMP/runner" \
  --branch feat/selfheld4b --run-id fourth-run-4b --prompt-file "$TEST_TMP/prompt" --timeout 50s) \
  > "$TEST_TMP/selfheld4b.out" 2> "$TEST_TMP/selfheld4b.err"
[ $? -eq 0 ] || { echo 'FAIL case 4 reverse: dispatch without --allow-parallel did not exit 0' >&2; cat "$TEST_TMP/selfheld4b.out" "$TEST_TMP/selfheld4b.err" >&2; exit 1; }
node -e '
  const fs = require("fs");
  const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n");
  const x = JSON.parse(rows[0]);
  if (rows.length !== 1 || x.status !== "lane_busy" || x.task !== process.argv[2] ||
      x.holder_run_id !== "holder-run-1" || Number(x.holder_pid) !== Number(process.argv[3])) process.exit(1);
' "$TEST_TMP/selfheld4b.out" "$TASK" "$HOLDER_PID" \
  || { echo 'FAIL case 4 reverse: dispatch without --allow-parallel did not refuse naming holder-run-1 and pid' >&2; cat "$TEST_TMP/selfheld4b.out" "$TEST_TMP/selfheld4b.err" >&2; exit 1; }
[ "$(grep -c '^started' "$DL_STARTED_FILE" || true)" = "0" ] \
  || { echo 'FAIL case 4 reverse: dispatch without --allow-parallel started a runner' >&2; exit 1; }
if git -C "$TEST_TMP/repo" show-ref --verify --quiet refs/heads/feat/selfheld4b; then
  echo 'FAIL case 4 reverse: dispatch without --allow-parallel created its branch' >&2; exit 1
fi
echo 'case 4 reverse ok: without --allow-parallel the live holder refuses'
kill "$HOLDER_PID" 2>/dev/null || true; wait "$HOLDER_PID" 2>/dev/null || true; HOLDER_PID=""

# ---- 5. negative control: without the pre-acquire check, case 1 goes red ---------------------
# Mutate a copy so the refusal branch never fires: the live same-seat holder no
# longer stops the second dispatch — the runner starts, exactly the bug.
node -e '
  const fs = require("fs");
  const [src, dst, from, to] = process.argv.slice(1);
  const text = fs.readFileSync(src, "utf8");
  if (text.split(from).length - 1 !== 1) { console.error("control: pattern count " + (text.split(from).length - 1)); process.exit(1); }
  fs.writeFileSync(dst, text.replace(from, to));
' "$REPO_ROOT/scripts/dispatch-hetero.sh" "$mut_a" 'if [ "$_digest_pre_rc" -eq 10 ]' 'if [ "$_digest_pre_rc" -eq 99 ]' \
  || { echo 'FAIL control: refusal-branch mutation not found' >&2; exit 1; }
sleep 600 </dev/null >/dev/null 2>&1 & HOLDER_PID=$!
write_holder_manifest holder-run-1 "$HOLDER_PID"
FAKE_MEMBER=direct "$FAKE_DIR/fleet" lock acquire "digest:$TASK" --ttl 86400 >/dev/null \
  || { echo 'FAIL fixture: control pre-hold failed' >&2; exit 1; }
: > "$DL_STARTED_FILE"
mkdir -m 700 "$T_ROOT/locks-5"
start_case feat/selfheld5 control-run-5 "$T_ROOT/locks-5" --script "$mut_a" \
  --out="$TEST_TMP/selfheld5.out" --err="$TEST_TMP/selfheld5.err" \
  || { cat "$TEST_TMP/selfheld5.out" "$TEST_TMP/selfheld5.err" >&2 2>/dev/null || true; exit 1; }
MUT5="$STARTED_PGID"
if ! wait_for 60 grep -q '^started' "$DL_STARTED_FILE"; then
  echo 'FAIL control: fix-less copy did not dispatch beside the live same-seat lock (refusal still live?)' >&2
  cat "$TEST_TMP/selfheld5.out" "$TEST_TMP/selfheld5.err" >&2
  stop_dispatch_group 'control' "$MUT5" control-run-5 || true
  kill "$HOLDER_PID" 2>/dev/null || true; wait "$HOLDER_PID" 2>/dev/null || true; HOLDER_PID=""; exit 1
fi
if grep -Eiq 'no such file|not found|cannot find' "$TEST_TMP/selfheld5.err"; then
  echo 'FAIL control: missing file or command' >&2
  cat "$TEST_TMP/selfheld5.err" >&2
  stop_dispatch_group 'control' "$MUT5" control-run-5 || true
  kill "$HOLDER_PID" 2>/dev/null || true; wait "$HOLDER_PID" 2>/dev/null || true; HOLDER_PID=""; exit 1
fi
echo 'control red: without the pre-acquire check the second dispatch starts beside the live same-seat lock'
stop_dispatch_group 'control' "$MUT5" control-run-5 || exit 1
kill "$HOLDER_PID" 2>/dev/null || true; wait "$HOLDER_PID" 2>/dev/null || true; HOLDER_PID=""
git -C "$TEST_TMP/repo" branch -D feat/selfheld5 >/dev/null 2>&1 || true

# ---- 6. stop_dispatch_group: TERM-ignoring child and its respawned grandchild --------
# The group must die as one: the child ignores TERM, so a TERM round would
# leave it (and the grandchild it respawns) alive; the group KILL must take
# both, and stop_dispatch_group must prove the group empty before returning.
GRP_PARENT_FILE="$T_ROOT/group-parent.$$"
GRP_CHILD_FILE="$T_ROOT/group-child.$$"
GRP_GRAND_FILE="$T_ROOT/group-grand.$$"
: > "$GRP_PARENT_FILE" "$GRP_CHILD_FILE" "$GRP_GRAND_FILE"
setsid bash -c '
  printf "%s\n" "$$" > "$1"
  bash -c '\''trap "" TERM; while :; do sleep 30 & printf "%s\n" "$!" > "$2"; wait "$!" 2>/dev/null || true; done'\'' _ "$2" "$3" &
  printf "%s\n" "$!" > "$2"
  while kill -0 "$!" 2>/dev/null; do sleep 0.1; done
' _ "$GRP_PARENT_FILE" "$GRP_CHILD_FILE" "$GRP_GRAND_FILE" \
  > "$T_ROOT/group-6.out" 2> "$T_ROOT/group-6.err" &
GRP=$!; RUN_GROUPS+=("$GRP")
wait_for 20 test -s "$GRP_PARENT_FILE" \
  || { echo 'FAIL group-stop: parent never recorded its pid' >&2; cat "$T_ROOT/group-6.out" "$T_ROOT/group-6.err" >&2; exit 1; }
wait_for 20 test -s "$GRP_CHILD_FILE" \
  || { echo 'FAIL group-stop: TERM-ignoring child never recorded its pid' >&2; exit 1; }
wait_for 20 test -s "$GRP_GRAND_FILE" \
  || { echo 'FAIL group-stop: respawned grandchild never recorded its pid' >&2; exit 1; }
GRP_CHILD="$(cat "$GRP_CHILD_FILE")"; GRP_GRAND="$(cat "$GRP_GRAND_FILE")"
sleep 0.2
kill -0 "$GRP_CHILD" 2>/dev/null || { echo "FAIL group-stop: child $GRP_CHILD not alive before stop" >&2; exit 1; }
kill -0 "$GRP_GRAND" 2>/dev/null || { echo "FAIL group-stop: grandchild $GRP_GRAND not alive before stop" >&2; exit 1; }
stop_dispatch_group 'group-stop' "$GRP" group-stop-run || exit 1
for grp_pid in "$GRP_CHILD" "$GRP_GRAND"; do
  if kill -0 "$grp_pid" 2>/dev/null; then
    st="$(ps -o stat= -p "$grp_pid" 2>/dev/null | tr -d ' ')"
    case "$st" in Z*) ;; *) echo "FAIL group-stop: pid $grp_pid still alive after group KILL" >&2; exit 1 ;; esac
  fi
done
kill -0 -- "-$GRP" 2>/dev/null && { echo "FAIL group-stop: group $GRP still present after stop" >&2; exit 1; }
echo 'case 6 ok: TERM-ignoring child and its respawned grandchild died with the group'

printf 'PASS digest self-held lock\n'
finalize_test
