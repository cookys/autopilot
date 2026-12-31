#!/usr/bin/env bash
# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# suite-timeout-secs: 900
# dispatch-hetero-digest-detach.test.sh — the digest:<ticket> fleet lock survives the DETACH
# boundary (lane locklk1-1224; Fleet-Task 01MAK98NXTQAW988P73JN3EA7G). 2026-12-24 addfaillock3:
# the 04:33Z lane detached, ended committed 05:39, and the lock taken at start was still ACTIVE
# a day later — the detached child (the lock owner after spawn) released it only inside the
# --after-run + ticket-lock gates, its stderr (/dev/null) swallowed every failure line, and a
# re-dispatch 3 min later answered lane_busy against our own dead lock. This suite proves, end
# to end against a stateful fake fleet (strict hub: an acquire of a held name REFUSES — no
# same-member refresh, the 12-24 read-back):
#   1. detached lane, NO hook, normal end        -> lock released;
#   2. detached lane, failing runner             -> lock released;
#   3. detached child TERM'd mid-run             -> lock released;
#   4. stale SELF-held lock, run dead (terminal manifest) -> takeover: the stale name is
#      released and the dispatch PROCEEDS (never lane_busy);
#   5. self-held lock with a LIVE run            -> lane_busy, exit 75 (照擋);
#   6. self-held lock, no dead evidence (no manifest for the ticket = 查不出來) -> lane_busy;
#   7. foreign-held lock: the release helper never releases it and leaves the loud line;
#   8. a release that cannot run stamps the record: stderr + the manifest `digest_lock` field.
# Negative controls (evidence-discipline §58), each a mutated copy shown red:
#   M1 closeout release + child traps removed        -> 1 red;
#   M2 takeover disabled                             -> 4 red;
#   M3 takeover without dead evidence                -> 5 red;
#   M4 record stamp removed                          -> 8 red.
# The fake fleet is the only fleet the suite sees (AUTOPILOT_FLEET_BIN); nothing reaches the
# real hub, no real engine runs (the stub is a bash script).
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
# A host seat exports FLEET_SEAT / FLEET_MEMBER (and sometimes a real
# FLEET_ADDRESS) into the suite. lib.sh already drops FLEET_* before pin;
# drop the seat pair again so a later export cannot leak into the takeover
# judgment. The runs dir for the takeover case is a fresh directory (below):
# on a host whose parents pass the private-dir check, cases 1–3 write
# manifests for this same ticket into the shared dir and a non-terminal one
# blocks the takeover (exit 75, lock kept). The sandbox often cannot write
# those files, which is why the same case stayed green there.
unset FLEET_SEAT FLEET_MEMBER
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 AUTOPILOT_GROK_EFFORT_PROBE=0 WORKER_MOUNT_FORCE_MODE=no_root
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1
# Sandbox stays inside TEST_TMP (lib.sh reaps it on EXIT, including interrupt and
# suite timeout). Never a .t/ dir or a git repo under the worktree — a leftover
# .git there is what the previous round was rejected for.
T="$TEST_TMP/digest-detach"
mkdir -p "$T"
export TMPDIR="$T/tmp"; mkdir -p "$TMPDIR"
# The mutant lives in scripts/ itself: the dispatcher resolves lib/*.sh from its own
# directory, so a copy anywhere else dies precondition_failed before any case runs.
mut="$REPO_ROOT/scripts/.dispatch-hetero-digest-detach-mut.$$.sh"
WRAP="" CHILD_PID="" LIVE_PID="" LIVE9="" SLEEP40_PID=""
__DIGEST_DETACH_CLEANED=0
cleanup_digest_detach() {
  # Subshells inherit this trap and share $$ (lib.sh). Only the top-level test reaps.
  # Signal traps and the EXIT trap both land here; the work runs once.
  [ "$BASHPID" = "$__TEST_TOP_BASHPID" ] || return 0
  [ "$__DIGEST_DETACH_CLEANED" = 1 ] && return 0
  __DIGEST_DETACH_CLEANED=1
  [ -n "$SLEEP40_PID" ] && kill "$SLEEP40_PID" 2>/dev/null || true
  [ -n "$LIVE_PID" ] && kill "$LIVE_PID" 2>/dev/null || true
  [ -n "$LIVE9" ] && kill "$LIVE9" 2>/dev/null || true
  [ -n "$CHILD_PID" ] && kill "$CHILD_PID" 2>/dev/null || true
  [ -n "$WRAP" ] && kill "$WRAP" 2>/dev/null || true
  wait 2>/dev/null || true
  rm -f "$mut"
  cleanup_test_tmp
}
trap cleanup_digest_detach EXIT
trap 'cleanup_digest_detach; exit 130' INT
trap 'cleanup_digest_detach; exit 143' TERM
trap 'cleanup_digest_detach; exit 129' HUP

SBX="$T/repo"; mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
printf 'make change\n' > "$T/prompt"

# A valid 26-char Crockford ULID — the digest name grammar is ^digest:[0-9A-HJKMNP-TV-Z]{26}$.
TASK=01MAK98NXTQAW988P73JN3EA7G

# The rail resolves its manifest dir through runtime-paths, and an explicit
# AUTOPILOT_DISPATCH_RUNS_DIR wins: the suite owns the dir its fixtures live in.
RUNS="$T/runs"; mkdir -p "$RUNS"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS"

# ---- stateful fake fleet: the strict 12-24 hub shape ---------------------------------------
# member = the seat address. acquire REFUSES while any holder exists (no same-member
# refresh — the 12-24 re-dispatch evidence); release answers only for the holding member;
# list rows carry the member column and a mine flag relative to the calling member;
# whoami --json names this seat (the takeover's holder match).
export FAKE_DIR="$T/fakefleet"; mkdir -p "$FAKE_DIR"
: > "$FAKE_DIR/locks"
mark() { printf '== case %s\n' "$1" >> "$FAKE_DIR/calls"; }
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
state="$FAKE_DIR/locks"; me="${FAKE_MEMBER:-ns/box/lane}"
printf '%s %s %s %s\n' "$(date +%H:%M:%S)" "$me" "$1" "${2:-}${3:+ $3}" >> "$FAKE_DIR/calls"
case "$1" in
  whoami) printf '{"address":"%s","courier":"box"}\n' "$me"; exit 0 ;;
esac
case "$1 $2" in
  'lock acquire')
    name="$3"; [ -f "$state" ] || : > "$state"
    if [ -s "$state" ]; then
      held="$(awk -v n="$name" '$1 == n { print $2; exit }' "$state" 2>/dev/null)"
      if [ -n "$held" ]; then printf 'fleet lock: %s is held by %s\n' "$name" "$held" >&2; exit 1; fi
    fi
    exp=$(( $(date +%s) + 86400 ))
    printf '%s %s %s %s\n' "$name" "$me" "$me" "$exp" >> "$state"
    printf 'acquired: %s ttl=86400s\n' "$name" ;;
  'lock release')
    name="$3"
    held="$(awk -v n="$name" '$1 == n { print $2; exit }' "$state" 2>/dev/null)"
    if [ -n "$held" ] && [ "$held" != "$me" ]; then printf 'denied: held by %s\n' "$held" >&2; exit 1; fi
    grep -v "^$name " "$state" > "$state.t" 2>/dev/null; mv "$state.t" "$state" 2>/dev/null || true
    printf 'released: %s\n' "$name" ;;
  'lock list')
    [ -f "$state" ] || exit 0
    flip=0
    flipm=0
    flipa=0
    flipf=0
    flipu=0
    if [ "${FAKE_FLIP_EXPIRES:-}" = 1 ] || [ "${FAKE_FLIP_MEMBER:-}" = 1 ] || [ "${FAKE_FLIP_MEMBER_ARRAY:-}" = 1 ] || [ "${FAKE_FLIP_FRACTION:-}" = 1 ] || [ "${FAKE_FLIP_MICROS:-}" = 1 ]; then
      # The takeover compares the pre-acquire list with the recheck list. An earlier
      # list in the same process must not shift both of those onto the changed value,
      # so only the second list of this dispatch is rewritten.
      c=0; [ -f "$FAKE_DIR/listcount" ] && c="$(cat "$FAKE_DIR/listcount")"
      c=$((c + 1)); printf '%s\n' "$c" > "$FAKE_DIR/listcount"
      if [ "$c" -eq 2 ]; then
        [ "${FAKE_FLIP_EXPIRES:-}" = 1 ] && flip=1
        [ "${FAKE_FLIP_MEMBER:-}" = 1 ] && flipm=1
        [ "${FAKE_FLIP_MEMBER_ARRAY:-}" = 1 ] && flipa=1
        [ "${FAKE_FLIP_FRACTION:-}" = 1 ] && flipf=1
        [ "${FAKE_FLIP_MICROS:-}" = 1 ] && flipu=1
      fi
    fi
    while read -r n h m e; do
      mine=false; [ "$h" = "$me" ] && mine=true
      [ -n "$m" ] || m="$h"
      if [ "$flip" = 1 ] && [ -n "$e" ]; then e=$((e + 1)); fi
      if [ "$flipf" = 1 ]; then e="${e/.400Z/.450Z}"; fi
      if [ "$flipu" = 1 ]; then e="${e/.000100Z/.000900Z}"; fi
      if [ "$flipm" = 1 ]; then m="ns/box/other-seat"; fi
      [ -n "$n" ] || continue
      if [ "$flipa" = 1 ]; then
        if [ -n "$e" ]; then
          case "$e" in
            *[!0-9]*) printf '{"name":"%s","holder":"%s","member":["%s"],"state":"ACTIVE","mine":%s,"expires_at":"%s"}\n' "$n" "$h" "$m" "$mine" "$e" ;;
            *) printf '{"name":"%s","holder":"%s","member":["%s"],"state":"ACTIVE","mine":%s,"expires_at":%s}\n' "$n" "$h" "$m" "$mine" "$e" ;;
          esac
        else
          printf '{"name":"%s","holder":"%s","member":["%s"],"state":"ACTIVE","mine":%s}\n' "$n" "$h" "$m" "$mine"
        fi
        continue
      fi
      if [ -n "$e" ]; then
        case "$e" in
          *[!0-9]*) printf '{"name":"%s","holder":"%s","member":"%s","state":"ACTIVE","mine":%s,"expires_at":"%s"}\n' "$n" "$h" "$m" "$mine" "$e" ;;
          *) printf '{"name":"%s","holder":"%s","member":"%s","state":"ACTIVE","mine":%s,"expires_at":%s}\n' "$n" "$h" "$m" "$mine" "$e" ;;
        esac
      else
        printf '{"name":"%s","holder":"%s","member":"%s","state":"ACTIVE","mine":%s}\n' "$n" "$h" "$m" "$mine"
      fi
    done < "$state" ;;
  *) exit 1 ;;
esac
exit 0
FLEET
chmod +x "$FAKE_DIR/fleet"
# A hub whose list query always fails (case 8: the release cannot verify the holder).
cat > "$FAKE_DIR/fleet-broken-list" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'lock acquire') printf 'acquired: %s ttl=86400s\n' "$3" ;;
  'lock release') rm -f "$FAKE_DIR/locks2"; printf 'released: %s\n' "$3" ;;
  'lock list') exit 1 ;;
esac
exit 0
FLEET
chmod +x "$FAKE_DIR/fleet-broken-list"

# ---- fake engines: versioned agy wrapper + a body per scenario -----------------------------
mk_stub() { # <path> <mode: ok|fail|sleep>
  cat > "$1.body" <<BODY
#!/usr/bin/env bash
printf 'started\n' >> "$T/marker"
case "$2" in
  ok)   sleep 2; echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "test: commit" ;;
  fail) sleep 2; exit 1 ;;
  sleep) sleep 40 ;;
esac
node -e 'process.stdout.write(JSON.stringify({conversation_id:"f",duration_seconds:1,num_turns:1,response:"DONE",status:"SUCCESS",usage:{cache_read_tokens:0,input_tokens:1,output_tokens:1,thinking_tokens:0,total_tokens:2}}))'
BODY
  chmod +x "$1.body"
  cat > "$1" <<STUB
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then printf '1.1.10\n'; exit 0; fi
if [ "\${1:-}" = "models" ]; then printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n'; exit 0; fi
exec node "$REPO_ROOT/hooks/tests/lib/agy-stdin-adapter.js" "\${0}.body" "\$@"
STUB
  chmod +x "$1"
}

SCRIPT_UNDER_TEST="$REPO_ROOT/scripts/dispatch-hetero.sh"
LEDGER="$T/ledger.jsonl"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER" >/dev/null
: > "$T/marker"

run_detached() { # <branch> <run-id> <stub> <out> <err> — the wrapper blocks and relays.
  # A per-run ticket-lock dir: the inherited flock crosses setsid into the runner tree, so
  # a previous case's orphan must never answer the next case's ticket flock. 0700: the rail
  # refuses a group/world-writable lock dir.
  mkdir -m 700 -p "$T/locks-$2"
  ( cd "$SBX" && AUTOPILOT_TICKET_LOCK_DIR="$T/locks-$2" \
      AUTOPILOT_FLEET_TASK="$TASK" AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" \
      bash "$SCRIPT_UNDER_TEST" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch "$1" \
        --prompt-file "$T/prompt" --runner agy --pin-reason test --agy-bin "$3" \
        --ledger "$LEDGER" --run-id "$2" --stage implement --timeout 60s ) > "$4" 2> "$5"
}

lock_held() { grep -q "^digest:$TASK " "$FAKE_DIR/locks"; }
# The pid of the `sleep 40` this dispatch started, walking children of $1.
# Orphan checks use that pid. A script-name search also matches the suite.
note_sleep40() {
  local root="$1" p c cmd
  SLEEP40_PID=""
  [ -n "$root" ] || return 0
  local -a q=("$root")
  while [ "${#q[@]}" -gt 0 ]; do
    p="${q[0]}"
    if [ "${#q[@]}" -eq 1 ]; then q=(); else q=("${q[@]:1}"); fi
    for c in $(pgrep -P "$p" 2>/dev/null || true); do
      q+=("$c")
      [ -r "/proc/$c/cmdline" ] || continue
      cmd="$(tr '\0' ' ' < "/proc/$c/cmdline" 2>/dev/null || true)"
      case "$cmd" in
        "sleep 40"|"sleep 40 ") SLEEP40_PID="$c" ;;
      esac
    done
  done
}
# A terminal manifest whose start..end covers take = expires-86400, process gone.
# <file> <expires-epoch>
write_covering_manifest() {
  node -e '
    const fs = require("fs");
    const exp = Number(process.argv[3]);
    const start = exp - 86400;
    fs.writeFileSync(process.argv[1], JSON.stringify({
      schema: 1, run_id: "dead-run", fleet_task: process.argv[2], pid: 2147483646,
      started_epoch: start, ended_epoch: start + 30,
      started_at: new Date(start * 1000).toISOString(),
      ended_at: new Date((start + 30) * 1000).toISOString(),
      final_status: "committed"
    }));
  ' "$1" "$TASK" "$2"
}
# <expires> [member] — holder is this seat; member defaults to this seat.
plant_self_lock() {
  local exp="$1" mem="${2:-ns/box/lane}"
  printf '%s %s %s %s\n' "digest:$TASK" "ns/box/lane" "$mem" "$exp" > "$FAKE_DIR/locks"
}
result_status() { # <result-json> -> status field, tolerant of a missing file
  node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(o.status||"?")}catch{process.stdout.write("unparsed")}' "$1" 2>/dev/null
}

# ---- 1. detached, no hook, normal end: the lock is released --------------------------------
mk_stub "$T/stub-ok" ok
mark "c1"
run_detached feat/detach-ok rk1 "$T/stub-ok" "$T/c1.out" "$T/c1.err"
rc1=$?
assert_eq 0 "$rc1" "case1: detached committed run exits 0"
assert_eq "committed" "$(result_status "$RUNS/rk1.manifest.json" >/dev/null; result_status "$LEDGER.results/rk1.implement.result.json")" "case1: result committed"
if lock_held; then fail "case1: digest lock leaked after a normal detached end"; else echo 'PASS case1: digest lock released on normal end'; fi
# The rail writes a manifest only when the runs dir's parents pass the private-dir
# check. This sandbox's /fast is not this user or root, so the file may be absent;
# the takeover cases below plant their own fixtures in AUTOPILOT_DISPATCH_RUNS_DIR,
# which the pre-acquire scan uses when MANIFEST_DIR_PATH is empty.

# ---- 2. detached, failing runner: the lock is released --------------------------------------
mk_stub "$T/stub-fail" fail
mark "c2"
run_detached feat/detach-fail rk2 "$T/stub-fail" "$T/c2.out" "$T/c2.err"
rc2=$?
assert_neq 0 "$rc2" "case2: failing runner ends nonzero"
assert_neq "committed" "$(result_status "$LEDGER.results/rk2.implement.result.json")" "case2: outcome is not committed"
if lock_held; then fail "case2: digest lock leaked after a failed detached end"; else echo 'PASS case2: digest lock released on failure'; fi

# ---- 3. detached child TERM'd mid-run: the lock is released ---------------------------------
mark "c3"
mk_stub "$T/stub-slow" sleep
: > "$T/marker"
( cd "$SBX" && AUTOPILOT_FLEET_TASK="$TASK" AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" \
    bash "$SCRIPT_UNDER_TEST" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/detach-term \
      --prompt-file "$T/prompt" --runner agy --pin-reason test --agy-bin "$T/stub-slow" \
      --ledger "$LEDGER" --run-id rk3 --stage implement --timeout 60s ) > "$T/c3.out" 2> "$T/c3.err" &
WRAP=$!
i=0; n=300
while [ "$i" -lt "$n" ]; do grep -q '^started' "$T/marker" 2>/dev/null && break; i=$((i+1)); sleep 0.1; done
t_term=0
if grep -q '^started' "$T/marker"; then
  # setsid child of the wrapper: its argv contains detached_main. The runs dir in
  # this sandbox often cannot hold a manifest (/fast is not this user or root).
  CHILD_PID=""
  for _d in /proc/[0-9]*; do
    _pp="$(awk '/^PPid:/ {print $2}' "$_d/status" 2>/dev/null || true)"
    [ "$_pp" = "$WRAP" ] || continue
    tr '\0' ' ' < "$_d/cmdline" 2>/dev/null | grep -q detached_main || continue
    CHILD_PID="${_d#/proc/}"
    break
  done
  if [ -n "$CHILD_PID" ] && kill -0 "$CHILD_PID" 2>/dev/null; then
    note_sleep40 "$CHILD_PID"
    [ -n "$SLEEP40_PID" ] || fail "case3 fixture: sleep 40 pid not found under $CHILD_PID"
    t_term=$(date +%s)
    kill -TERM "$CHILD_PID" 2>/dev/null || true
  else
    fail "case3 fixture: child pid ${CHILD_PID:-<none>} not alive"
  fi
else
  fail "case3: runner never started"
fi
# The signal must stop the detached child within 5s (the engine is no longer
# waited out). Only this child's pid is signalled — never a pattern kill.
CHILD_PID="${CHILD_PID:-}"
if [ -n "$CHILD_PID" ]; then
  i=0
  while [ "$i" -lt 50 ]; do kill -0 "$CHILD_PID" 2>/dev/null || break; i=$((i+1)); sleep 0.1; done
  t_dead=$(date +%s)
  if kill -0 "$CHILD_PID" 2>/dev/null; then fail "case3: detached child still alive 5s after TERM"; fi
  elapsed=$((t_dead - t_term))
  [ "$elapsed" -le 5 ] || fail "case3: child took ${elapsed}s to exit after TERM"
else
  elapsed=-1
fi
wait "$WRAP" 2>/dev/null
rc3=$?
WRAP=""
CHILD_PID=""
assert_eq 143 "$rc3" "case3: wrapper exits 143 (128+TERM), the same signal code as before"
assert_contains "$(cat "$T/c3.out")" '"status": "failure"' "case3: status stays failure"
# The sleep 40 this dispatch started must be gone. Checked by its own pid.
if [ -n "$SLEEP40_PID" ] && kill -0 "$SLEEP40_PID" 2>/dev/null; then fail "case3: sleep 40 pid $SLEEP40_PID still running after TERM"; fi
SLEEP40_PID=""
# Assert the TERM path released the lock before case 3b, and before any wipe of the lock file.
i=0
while [ "$i" -lt 50 ]; do lock_held || break; i=$((i+1)); sleep 0.1; done
if lock_held; then fail "case3: digest lock leaked after the detached child was TERM'd"; else echo "PASS case3: TERM stopped the child in ${elapsed}s, no orphan, lock released"; fi

# ---- 3b. detached child SIGKILL'd: no result file, wrapper returns 1 (not 137) ------------
mark "c3b"
: > "$T/marker"
( cd "$SBX" && AUTOPILOT_FLEET_TASK="$TASK" AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" \
    bash "$SCRIPT_UNDER_TEST" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/detach-kill \
      --prompt-file "$T/prompt" --runner agy --pin-reason test --agy-bin "$T/stub-slow" \
      --ledger "$LEDGER" --run-id rk3b --stage implement --timeout 60s ) > "$T/c3b.out" 2> "$T/c3b.err" &
WRAP=$!
i=0
while [ "$i" -lt 300 ]; do grep -q '^started' "$T/marker" 2>/dev/null && break; i=$((i+1)); sleep 0.1; done
CHILD_PID=""
if grep -q '^started' "$T/marker"; then
  for _d in /proc/[0-9]*; do
    _pp="$(awk '/^PPid:/ {print $2}' "$_d/status" 2>/dev/null || true)"
    [ "$_pp" = "$WRAP" ] || continue
    tr '\0' ' ' < "$_d/cmdline" 2>/dev/null | grep -q detached_main || continue
    CHILD_PID="${_d#/proc/}"
    break
  done
  if [ -n "$CHILD_PID" ] && kill -0 "$CHILD_PID" 2>/dev/null; then
    note_sleep40 "$CHILD_PID"
    [ -n "$SLEEP40_PID" ] || fail "case3b fixture: sleep 40 pid not found under $CHILD_PID"
    kill -KILL "$CHILD_PID" 2>/dev/null || true
  else
    fail "case3b fixture: child pid ${CHILD_PID:-<none>} not alive"
  fi
else
  fail "case3b: runner never started"
fi
i=0
while [ "$i" -lt 50 ]; do
  [ -n "$CHILD_PID" ] && kill -0 "$CHILD_PID" 2>/dev/null || break
  i=$((i+1)); sleep 0.1
done
CHILD_PID=""
wait "$WRAP" 2>/dev/null
rc3b=$?
WRAP=""
assert_eq 1 "$rc3b" "case3b: SIGKILL with no result file returns 1, not 137"
assert_contains "$(cat "$T/c3b.out")" '"status": "failure"' "case3b: status stays failure"
# Stop only the sleeper this case started, by the pid note_sleep40 recorded. No name search.
if [ -n "$SLEEP40_PID" ]; then kill "$SLEEP40_PID" 2>/dev/null || true; fi
i=0
while [ "$i" -lt 50 ]; do
  [ -n "$SLEEP40_PID" ] && kill -0 "$SLEEP40_PID" 2>/dev/null || break
  i=$((i+1)); sleep 0.1
done
SLEEP40_PID=""
: > "$FAKE_DIR/locks"

# ---- 4. stale SELF-held lock, run dead, window covers the take: takeover --------------------
# Take time = expires_at - 86400 sits inside the dead manifest's start..end (±120s).
# Fresh runs dir: cases 1–3 may have written this ticket's manifests beside the
# fixture when the host allows the runs dir. Those must not be what the scan sees.
_runs_keep="$RUNS"
RUNS="$T/runs-c4"; mkdir -p "$RUNS"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS"
EXP4=1710000000
plant_self_lock "$EXP4"
write_covering_manifest "$RUNS/rk4-stale.manifest.json" "$EXP4"
mark "c4"
run_detached feat/detach-takeover rk4 "$T/stub-ok" "$T/c4.out" "$T/c4.err"
rc4=$?
assert_eq 0 "$rc4" "case4: the dispatch with a stale self lock proceeds"
assert_not_contains "$(cat "$T/c4.out")" '"status": "lane_busy"' "case4: the stale self lock did not refuse the entry"
if lock_held; then fail "case4: the lock did not end free after the takeover run"; else echo 'PASS case4: stale self lock taken over (released, then re-acquired)'; fi
RUNS="$_runs_keep"; export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS"

# ---- 5. self-held lock, LIVE run: lane_busy ---------------------------------------------------
printf '%s %s\n' "digest:$TASK" "ns/box/lane" > "$FAKE_DIR/locks"
sleep 60 & LIVE_PID=$!
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({schema:1,run_id:"live-run",fleet_task:process.argv[2],pid:process.argv[3],ended_at:null,final_status:null}))' "$RUNS/rk5-live.manifest.json" "$TASK" "$LIVE_PID"
mark "c5"
run_detached feat/detach-live rk5 "$T/stub-ok" "$T/c5.out" "$T/c5.err"
rc5=$?
assert_eq 75 "$rc5" "case5: live self-held run refuses with lane_busy"
assert_contains "$(cat "$T/c5.out")" '"status":"lane_busy"' "case5: lane_busy verdict printed"
kill "$LIVE_PID" 2>/dev/null || true
wait "$LIVE_PID" 2>/dev/null || true
LIVE_PID=""
rm -f "$RUNS/rk5-live.manifest.json"

# ---- 6. self-held lock, no dead evidence (查不出來): still refused ----------------------------
# A FRESH runs dir: no manifest names the ticket, so liveness cannot be judged — the
# acquire decides, exactly as before the fix.
printf '%s %s\n' "digest:$TASK" "ns/box/lane" > "$FAKE_DIR/locks"
RUNS_SAVE="$RUNS"; RUNS="$T/runs-empty"; mkdir -p "$RUNS"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS"
mark "c6"
run_detached feat/detach-unknown rk6 "$T/stub-ok" "$T/c6.out" "$T/c6.err"
rc6=$?
assert_eq 75 "$rc6" "case6: no dead evidence -> the acquire decides (lane_busy, 照舊擋)"
RUNS="$RUNS_SAVE"; export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS"

# Fresh runs dir for the locklk2 proofs so earlier manifests cannot supply evidence.
prove_dir() {
  RUNS="$T/runs-$1"; mkdir -p "$RUNS"
  export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS"
  rm -f "$FAKE_DIR/listcount"
  unset FAKE_FLIP_EXPIRES
}

# ---- 9. old finished run in this dir, lock taken by a live run whose manifest is elsewhere
prove_dir c9
EXP9=1720000000
plant_self_lock "$EXP9"
# Window is an hour BEFORE the derived take: the dead run did not take this lock.
node -e '
  const fs = require("fs");
  const take = Number(process.argv[3]) - 86400 - 3600;
  fs.writeFileSync(process.argv[1], JSON.stringify({
    schema:1, run_id:"old-run", fleet_task:process.argv[2], pid:2147483646,
    started_epoch: take - 10, ended_epoch: take + 10,
    ended_at: new Date((take+10)*1000).toISOString(), final_status:"committed"
  }));
' "$RUNS/old.manifest.json" "$TASK" "$EXP9"
mkdir -p "$T/other-runs"
sleep 30 & LIVE9=$!
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({schema:1,run_id:"live-elsewhere",fleet_task:process.argv[2],pid:Number(process.argv[3]),ended_at:null,final_status:null}))' \
  "$T/other-runs/live.manifest.json" "$TASK" "$LIVE9"
mark "c9"
run_detached feat/c9 rk9 "$T/stub-ok" "$T/c9.out" "$T/c9.err"
assert_eq 75 "$?" "case9: lock taken by a live run (manifest elsewhere) is not taken over"
assert_contains "$(cat "$T/c9.out")" '"status":"lane_busy"' "case9: lane_busy"
if lock_held; then echo 'PASS case9: did not release a lock the dead window does not cover'; else fail "case9: released a lock that was not the dead run's"; fi
kill "$LIVE9" 2>/dev/null || true
wait "$LIVE9" 2>/dev/null || true
LIVE9=""

# ---- 10. terminal + process gone, but the window misses the take ---------------------------
prove_dir c10
plant_self_lock 1730000000
node -e '
  const fs = require("fs");
  fs.writeFileSync(process.argv[1], JSON.stringify({
    schema:1, run_id:"old-run", fleet_task:process.argv[2], pid:2147483646,
    started_epoch: 1000, ended_epoch: 2000,
    ended_at:"2000-01-01T00:00:00Z", final_status:"committed"
  }));
' "$RUNS/miss.manifest.json" "$TASK"
mark "c10"
run_detached feat/c10 rk10 "$T/stub-ok" "$T/c10.out" "$T/c10.err"
assert_eq 75 "$?" "case10: take time outside the dead window is not a takeover"
if lock_held; then echo 'PASS case10: time mismatch left the lock'; else fail "case10: released on a time mismatch"; fi

# ---- 11. this run's own manifest is unreadable ---------------------------------------------
prove_dir c11
plant_self_lock 1740000000
write_covering_manifest "$RUNS/good.manifest.json" 1740000000
printf '{not json\n' > "$RUNS/rk11.manifest.json"
mark "c11"
run_detached feat/c11 rk11 "$T/stub-ok" "$T/c11.out" "$T/c11.err"
assert_eq 75 "$?" "case11: an unreadable manifest named for this run blocks takeover"
if lock_held; then echo 'PASS case11: corrupt manifest left the lock'; else fail "case11: released despite a corrupt manifest"; fi

# ---- 12. member names another seat ----------------------------------------------------------
prove_dir c12
plant_self_lock 1750000000 "ns/box/other-seat"
write_covering_manifest "$RUNS/member.manifest.json" 1750000000
mark "c12"
run_detached feat/c12 rk12 "$T/stub-ok" "$T/c12.out" "$T/c12.err"
assert_eq 75 "$?" "case12: another seat's member is not taken over"
if lock_held; then echo 'PASS case12: foreign member left the lock'; else fail "case12: released a sibling seat's lock"; fi

# ---- 13. expires changes between the two lists: do not release -----------------------------
prove_dir c13
plant_self_lock 1760000000
write_covering_manifest "$RUNS/flip.manifest.json" 1760000000
export FAKE_FLIP_EXPIRES=1
mark "c13"
run_detached feat/c13 rk13 "$T/stub-ok" "$T/c13.out" "$T/c13.err"
rc13=$?
unset FAKE_FLIP_EXPIRES
assert_eq 75 "$rc13" "case13: a changed expires_at is not released"
assert_contains "$(cat "$T/c13.err")" "changed between lists" "case13: the not-taken-over line is on stderr"
if lock_held; then echo 'PASS case13: lock that changed hands was not released'; else fail "case13: released after the row changed"; fi

# ---- 14. another ticket, and a broken file not named for this run, do not block ------------
prove_dir c14
plant_self_lock 1770000000
write_covering_manifest "$RUNS/cover.manifest.json" 1770000000
printf '{not json\n' > "$RUNS/other-broken.manifest.json"
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({schema:1,run_id:"other",fleet_task:"01OTHEROTHEROTHEROTHEROTHER",pid:1,ended_at:null,final_status:null}))' "$RUNS/other-ticket.manifest.json"
mark "c14"
run_detached feat/c14 rk14 "$T/stub-ok" "$T/c14.out" "$T/c14.err"
assert_eq 0 "$?" "case14: a foreign or unreadable-other file does not block takeover"
if lock_held; then fail "case14: lock still held"; else echo 'PASS case14: other-ticket noise did not block'; fi

# ---- 15. no legal pid is not proof the process is gone -------------------------------------
prove_dir c15
plant_self_lock 1780000000
node -e '
  const fs = require("fs");
  const exp = Number(process.argv[2]);
  const start = exp - 86400;
  fs.writeFileSync(process.argv[1], JSON.stringify({
    schema:1, run_id:"no-pid", fleet_task: process.argv[3],
    started_epoch: start, ended_epoch: start + 30,
    ended_at: new Date((start+30)*1000).toISOString(), final_status:"committed"
  }));
' "$RUNS/nopid.manifest.json" 1780000000 "$TASK"
mark "c15"
run_detached feat/c15 rk15 "$T/stub-ok" "$T/c15.out" "$T/c15.err"
assert_eq 75 "$?" "case15: a manifest with no legal pid is not taken over"
if lock_held; then echo 'PASS case15: missing pid left the lock'; else fail "case15: released without a pid"; fi

# ---- 16. same expires, member changed: do not release --------------------------------------
prove_dir c16
plant_self_lock 1790000000
write_covering_manifest "$RUNS/memflip.manifest.json" 1790000000
export FAKE_FLIP_MEMBER=1
mark "c16"
run_detached feat/c16 rk16 "$T/stub-ok" "$T/c16.out" "$T/c16.err"
rc16=$?
unset FAKE_FLIP_MEMBER
assert_eq 75 "$rc16" "case16: same expires_at with a new member is not released"
assert_contains "$(cat "$T/c16.err")" "changed between lists" "case16: the not-taken-over line is on stderr"
if lock_held; then echo 'PASS case16: member change left the lock'; else fail "case16: released after the member changed"; fi

# ---- 17. expires_at that is neither digits nor ISO is not taken over -----------------------
prove_dir c17
plant_self_lock not-a-time
write_covering_manifest "$RUNS/badexp.manifest.json" 1800000000
mark "c17"
run_detached feat/c17 rk17 "$T/stub-ok" "$T/c17.out" "$T/c17.err"
assert_eq 75 "$?" "case17: a non-numeric non-ISO expires_at is not taken over"
if lock_held; then echo 'PASS case17: bad expires_at left the lock'; else fail "case17: released on an unparsable expires_at"; fi

# ---- 18. recheck member becomes an array: not this seat, do not release --------------------
prove_dir c18
plant_self_lock 1810000000
write_covering_manifest "$RUNS/arr.manifest.json" 1810000000
export FAKE_FLIP_MEMBER_ARRAY=1
mark "c18"
run_detached feat/c18 rk18 "$T/stub-ok" "$T/c18.out" "$T/c18.err"
rc18=$?
unset FAKE_FLIP_MEMBER_ARRAY
assert_eq 75 "$rc18" "case18: member that becomes an array is not released"
assert_contains "$(cat "$T/c18.err")" "changed between lists" "case18: the not-taken-over line is on stderr"
if lock_held; then echo 'PASS case18: array member left the lock'; else fail "case18: released after member became an array"; fi

# ---- 19. fractions that round to the same second are not the same expiry -------------------
prove_dir c19
ISO19=2024-03-09T16:00:00.400Z
plant_self_lock "$ISO19"
EXP19="$(node -e 'process.stdout.write(String(Math.round(Date.parse(process.argv[1])/1000)))' "$ISO19")"
write_covering_manifest "$RUNS/frac.manifest.json" "$EXP19"
export FAKE_FLIP_FRACTION=1
mark "c19"
run_detached feat/c19 rk19 "$T/stub-ok" "$T/c19.out" "$T/c19.err"
rc19=$?
unset FAKE_FLIP_FRACTION
assert_eq 75 "$rc19" "case19: .400Z and .450Z round to one second and are not the same expiry"
assert_contains "$(cat "$T/c19.err")" "changed between lists" "case19: the not-taken-over line is on stderr"
if lock_held; then echo 'PASS case19: sub-second expiry change left the lock'; else fail "case19: rounded the fraction away and released"; fi

# ---- 19b. sub-millisecond fractions that share a millisecond are not the same expiry -------
prove_dir c19b
ISO19B=2024-03-09T16:00:00.000100Z
plant_self_lock "$ISO19B"
EXP19B="$(node -e 'process.stdout.write(String(Math.round(Date.parse(process.argv[1])/1000)))' "$ISO19B")"
write_covering_manifest "$RUNS/fracus.manifest.json" "$EXP19B"
export FAKE_FLIP_MICROS=1
mark "c19b"
run_detached feat/c19b rk19b "$T/stub-ok" "$T/c19b.out" "$T/c19b.err"
rc19b=$?
unset FAKE_FLIP_MICROS
assert_eq 75 "$rc19b" "case19b: .000100Z and .000900Z are not the same expiry"
assert_contains "$(cat "$T/c19b.err")" "changed between lists" "case19b: the not-taken-over line is on stderr"
if lock_held; then echo 'PASS case19b: microsecond expiry change left the lock'; else fail "case19b: truncated the fraction and released"; fi

# ---- 20. Date.parse overflow (Feb 31) is not a legal expiry --------------------------------
prove_dir c20
ISO20=2026-02-31T00:00:00Z
plant_self_lock "$ISO20"
EXP20="$(node -e 'process.stdout.write(String(Math.round(Date.parse(process.argv[1])/1000)))' "$ISO20")"
write_covering_manifest "$RUNS/feb31.manifest.json" "$EXP20"
mark "c20"
run_detached feat/c20 rk20 "$T/stub-ok" "$T/c20.out" "$T/c20.err"
assert_eq 75 "$?" "case20: an overflow ISO expiry is not taken over"
if lock_held; then echo 'PASS case20: rolled calendar date left the lock'; else fail "case20: released on a Date.parse overflow"; fi

RUNS="$RUNS_SAVE"; export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS"

# ---- 7+8. the release helper: foreign lock untouched; unrunnable release leaves the record ---
T2="$T/fn"; mkdir -p "$T2"
awk '
  /^_digest_lock_note\(\) \{/    { p = 1 }
  /^_digest_node_note\(\) \{/    { p = 1 }
  /^_digest_lock_release\(\) \{/ { p = 1 }
  p { print }
  p && /^}/ { p = 0 }
' "$SCRIPT_UNDER_TEST" > "$T2/fn.sh"
[ -s "$T2/fn.sh" ] || fail "fixture: cannot extract the release functions"
_fleet_run_nolock() { "$@"; } # the extraction carries no lifecycle fds; a passthrough keeps it honest
FAKE_MEMBER=other
# 7: a foreign-held row (mine:false, holder=other) is never released, loudly.
printf '%s %s\n' "digest:$TASK" "ns/box/other" > "$FAKE_DIR/locks"
out="$(
  export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" MANIFEST_FILE=""
  {
    . "$T2/fn.sh"
    DIGEST_LOCK_NAME="digest:$TASK" DIGEST_LOCK_HOLDER=""
    _digest_lock_release
  } 2>&1
)"
if lock_held; then echo 'PASS case7: foreign lock untouched'; else fail "case7: released a lock another execution holds"; fi
assert_contains "$out" "could not verify holder of digest:$TASK" "case7: the not-released outcome is loud"
# 8: a broken list query must stamp the manifest record (name + reason), not end silently.
printf '%s %s\n' "digest:$TASK" "ns/box/lane" > "$FAKE_DIR/locks"
printf '{ "schema": 1 }\n' > "$T2/manifest.json"
out="$(
  export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet-broken-list"
  export MANIFEST_FILE="$T2/manifest.json"
  {
    . "$T2/fn.sh"
    DIGEST_LOCK_NAME="digest:$TASK" DIGEST_LOCK_HOLDER=""
    _digest_lock_release
  } 2>&1
)"
assert_contains "$out" "could not verify holder of digest:$TASK" "case8: the failure line reaches stderr too"
node -e '
  const fs = require("fs");
  const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const v = j.digest_lock || [];
  if (!Array.isArray(v) || !v.some((l) => String(l).includes(process.argv[2]) && String(l).includes("could not verify"))) process.exit(1);
' "$T2/manifest.json" "$TASK" \
  && echo 'PASS case8: release failure stamped the manifest record' \
  || fail "case8: release failure left no digest_lock record"

# ---- negative controls: every fix removed turns its case red ---------------------------------
mutate() { # <from> <to> -> a mutated copy at $mut; COMPOSES on the previous mutant in this run
  local src="$mut"; [ -f "$src" ] || src="$SCRIPT_UNDER_TEST"
  node -e '
    const fs = require("fs");
    const [src, dst, from, to] = process.argv.slice(1);
    const text = fs.readFileSync(src, "utf8");
    if (text.split(from).length - 1 !== 1) { console.error("mutation anchor count " + (text.split(from).length - 1) + " for: " + from.slice(0, 60)); process.exit(1); }
    fs.writeFileSync(dst, text.replace(from, to));
  ' "$src" "$mut" "$1" "$2" || fail "mutation failed: $(printf '%s' "$1" | head -c 60)"
}
SUT_SAVE="$SCRIPT_UNDER_TEST"

# M1: the closeout release and the child EXIT trap removed -> case 1 red
mutate '
  _digest_lock_release
  # Lane hook (plan 2026-12-18-lane-launch.md)' '
  : "mutant: closeout digest release removed"
  # Lane hook (plan 2026-12-18-lane-launch.md)'
mutate "trap '_digest_lock_release; grok_boundary_drop' EXIT" "trap 'true' EXIT"
SCRIPT_UNDER_TEST="$mut"
mark "M1"
run_detached feat/m1 rk1m "$T/stub-ok" "$T/m1.out" "$T/m1.err" || true
if lock_held; then echo 'control M1 red: without the closeout release + traps the detached end leaks the lock'; else fail 'control M1: expected the fix-less copy to leak'; fi

# M2: takeover disabled -> case 4 red
SCRIPT_UNDER_TEST="$SUT_SAVE"; rm -f "$mut"
mutate 'if [ "$_digest_pre_rc" -eq 0 ] && [ "${DIGEST_SELF_DEAD_LOCK:-0}" -eq 1 ]; then' 'if false; then'
plant_self_lock "$EXP4"
write_covering_manifest "$RUNS/rk4-stale.manifest.json" "$EXP4"
SCRIPT_UNDER_TEST="$mut"
mark "M2"
run_detached feat/m2 rk4m "$T/stub-ok" "$T/m2.out" "$T/m2.err" || true
assert_contains "$(cat "$T/m2.out")" '"status":"lane_busy"' "control M2 red: without the takeover the stale self lock answers lane_busy"

# M3: window check removed -> case 10 red (a time mismatch is taken over)
SCRIPT_UNDER_TEST="$SUT_SAVE"; rm -f "$mut"
mutate 'if (Number.isFinite(lockTaken) && startE - 120 <= lockTaken && lockTaken <= endE + 120) evidence = true;' 'if (true) evidence = true;'
prove_dir m3
plant_self_lock 1730000000
node -e '
  const fs = require("fs");
  fs.writeFileSync(process.argv[1], JSON.stringify({
    schema:1, run_id:"old-run", fleet_task:process.argv[2], pid:2147483646,
    started_epoch: 1000, ended_epoch: 2000,
    ended_at:"2000-01-01T00:00:00Z", final_status:"committed"
  }));
' "$RUNS/miss.manifest.json" "$TASK"
SCRIPT_UNDER_TEST="$mut"
mark "M3"
run_detached feat/m3 rk10m "$T/stub-ok" "$T/m3.out" "$T/m3.err" || true
assert_not_contains "$(cat "$T/m3.out")" '"status":"lane_busy"' "control M3 red: without the window check a time mismatch is taken over"
if lock_held; then fail "control M3: expected the mutant to release"; fi

# M5: parse failure no longer blocks -> case 11 red
SCRIPT_UNDER_TEST="$SUT_SAVE"; rm -f "$mut"
mutate 'try { m = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { if (namesThisRun) blocked = true; continue; }' 'try { m = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { continue; }'
prove_dir m5
plant_self_lock 1740000000
write_covering_manifest "$RUNS/good.manifest.json" 1740000000
printf '{not json\n' > "$RUNS/rk11m.manifest.json"
SCRIPT_UNDER_TEST="$mut"
mark "M5"
run_detached feat/m5 rk11m "$T/stub-ok" "$T/m5.out" "$T/m5.err" || true
assert_not_contains "$(cat "$T/m5.out")" '"status":"lane_busy"' "control M5 red: without the corrupt-manifest block a broken file is taken over"

# M6: member check removed -> case 12 red
SCRIPT_UNDER_TEST="$SUT_SAVE"; rm -f "$mut"
mutate 'if (evidence && !blocked && memberOk && expiresOk) {' 'if (evidence && !blocked && expiresOk) {'
mutate 'if (ours && memberOk && expiresSame) process.stdout.write("1");' 'if (ours && expiresSame) process.stdout.write("1");'
prove_dir m6
plant_self_lock 1750000000 "ns/box/other-seat"
write_covering_manifest "$RUNS/member.manifest.json" 1750000000
SCRIPT_UNDER_TEST="$mut"
mark "M6"
run_detached feat/m6 rk12m "$T/stub-ok" "$T/m6.out" "$T/m6.err" || true
assert_not_contains "$(cat "$T/m6.out")" '"status":"lane_busy"' "control M6 red: without the member check a sibling seat is taken over"

# M7: recheck equality removed -> case 13 red (a changed row is released)
SCRIPT_UNDER_TEST="$SUT_SAVE"; rm -f "$mut"
mutate 'if [ "$_digest_recheck_ok" = 1 ]; then' 'if true; then'
prove_dir m7
plant_self_lock 1760000000
write_covering_manifest "$RUNS/flip.manifest.json" 1760000000
export FAKE_FLIP_EXPIRES=1
SCRIPT_UNDER_TEST="$mut"
mark "M7"
run_detached feat/m7 rk13m "$T/stub-ok" "$T/m7.out" "$T/m7.err" || true
unset FAKE_FLIP_EXPIRES
assert_not_contains "$(cat "$T/m7.out")" '"status":"lane_busy"' "control M7 red: without the second-list check a changed lock is released"

# M8: signal handler no longer stops the engine -> case 3 leaves an orphan
SCRIPT_UNDER_TEST="$SUT_SAVE"; rm -f "$mut"
mutate '    AFTER_RUN_SIGNALLED=1
    _detach_stop_engine
    [ -n "${hb_pid:-}" ] && kill "$hb_pid" 2>/dev/null' '    AFTER_RUN_SIGNALLED=1
    [ -n "${hb_pid:-}" ] && kill "$hb_pid" 2>/dev/null'
SCRIPT_UNDER_TEST="$mut"
mark "M8"
: > "$T/marker"
( cd "$SBX" && AUTOPILOT_FLEET_TASK="$TASK" AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet" \
    bash "$SCRIPT_UNDER_TEST" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch feat/m8 \
      --prompt-file "$T/prompt" --runner agy --pin-reason test --agy-bin "$T/stub-slow" \
      --ledger "$LEDGER" --run-id rk3m --stage implement --timeout 60s ) > "$T/m8.out" 2> "$T/m8.err" &
WRAP=$!
i=0
while [ "$i" -lt 300 ]; do grep -q '^started' "$T/marker" 2>/dev/null && break; i=$((i+1)); sleep 0.1; done
CHILD_PID=""
for _d in /proc/[0-9]*; do
  _pp="$(awk '/^PPid:/ {print $2}' "$_d/status" 2>/dev/null || true)"
  [ "$_pp" = "$WRAP" ] || continue
  tr '\0' ' ' < "$_d/cmdline" 2>/dev/null | grep -q detached_main || continue
  CHILD_PID="${_d#/proc/}"
  break
done
if [ -n "$CHILD_PID" ]; then note_sleep40 "$CHILD_PID"; kill -TERM "$CHILD_PID" 2>/dev/null || true; fi
i=0
while [ "$i" -lt 50 ]; do kill -0 "$CHILD_PID" 2>/dev/null || break; i=$((i+1)); sleep 0.1; done
if [ -n "$SLEEP40_PID" ] && kill -0 "$SLEEP40_PID" 2>/dev/null; then
  echo 'control M8 red: without stopping the engine, TERM leaves the sleeper running'
  kill "$SLEEP40_PID" 2>/dev/null || true
  SLEEP40_PID=""
else
  fail "control M8: expected the engine to outlive a handler that does not stop it"
fi
wait "$WRAP" 2>/dev/null || true
WRAP=""
CHILD_PID=""

# M4: the record stamp removed -> case 8 red
SCRIPT_UNDER_TEST="$SUT_SAVE"; rm -f "$mut"
mutate 'v.push(process.argv[2]);' ''
awk '
  /^_digest_lock_note\(\) \{/    { p = 1 }
  /^_digest_node_note\(\) \{/    { p = 1 }
  /^_digest_lock_release\(\) \{/ { p = 1 }
  p { print }
  p && /^}/ { p = 0 }
' "$mut" > "$T2/fn-m4.sh"
rm -f "$T2/manifest.json"; printf '{ "schema": 1 }\n' > "$T2/manifest.json"
out="$(
  export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet-broken-list"
  export MANIFEST_FILE="$T2/manifest.json"
  . "$T2/fn-m4.sh"
  DIGEST_LOCK_NAME="digest:$TASK" DIGEST_LOCK_HOLDER=""
  _digest_lock_release
)" 2>&1
node -e '
  const fs = require("fs");
  const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write(JSON.stringify(j.digest_lock || null));
' "$T2/manifest.json" | grep -q 'could not verify' \
  && fail 'control M4: expected no record without the stamp' \
  || echo 'control M4 red: without the stamp the release failure leaves no record'

finalize_test
