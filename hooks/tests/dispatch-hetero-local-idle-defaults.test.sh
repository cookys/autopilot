# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Watch-limit defaults for the local implementer seat (01M9K9EM79K96S5PTNVZQ6WQER).
# dispatch-hetero.sh local runner with NO --timeout/--idle-timeout/--hard-timeout used to keep
# the 9m wall (TIMEOUT="9m") for every round. Now: idle 5m (300s), hard 40m (2400s), the wall
# equals the hard cap, and progress (output bytes or process-tree CPU) extends past it. Any
# supplied flag wins; every non-local runner keeps its own defaults.
# RED before the change: the stderr "watch limits:" line printed the 9m wall with source
# "default" for a local run, and the result JSON carried no idle/hard limit fields at all.
# Negative controls (sed_mutant on a private tree copy): 5m -> 6m default, flag arm deleted,
# busy-redispatch reset deleted — each must turn a green case red before the suite reports PASS.
# Sandbox HOME comes from lib.sh; stub claude / stub grok only, no live CLI, no HTTP endpoint.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_HETERO_HARD_TIMEOUT AUTOPILOT_HETERO_SAMPLE_S \
  AUTOPILOT_ENDPOINT_PREPROBE AUTOPILOT_ENDPOINTS_ENV 2>/dev/null || true
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"   # never read the operator's real endpoints.env
# CN gate off: the local case carries no Size/Role/Scope and a fixture local name, which the
# gate would refuse (local_name_unresolved) BEFORE the watch region the cases assert on.
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_GROK_PROBE=off
export AUTOPILOT_LOCAL_BUSY_MINIMAX_FALLBACK=0                # no seat switch: the limits stay this case's subject
# bwrap is unavailable on this host (unprivileged user namespaces denied); the non-Claude
# home-deny sandbox would die before any worktree on the grok case. Same override the
# sibling dispatch suites prescribe (dispatch-hetero-canary-env-name.test.sh).
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR" "$TEST_TMP/bin"

# The fake local runner: a stub claude. The rail's own bwrap sandbox preflight is NOT stubbed
# away — on a host with user namespaces blocked the run dies at the sandbox gate AFTER the
# watch-limits line printed (observed live), so the line below is the assertion target for the
# local cases; the JSON cases run the grok stub path, which needs no sandbox.
STUB_CLAUDE="$TEST_TMP/bin/claude"
cat > "$STUB_CLAUDE" <<'EOF'
#!/usr/bin/env bash
cat > /dev/null
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$STUB_CLAUDE"

# The fake non-local runner: a stub grok (the sibling idle-timeout suite's shape, minus the
# extend/idle/hard modes — only the fast finish path is exercised here).
STUB_GROK="$TEST_TMP/grok"
cat > "$STUB_GROK" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "--list-models" ]; then
  echo "cursor-grok-4.6-low - Grok 4.6 (low)"
  exit 0
fi
case " \$* " in
  *" __autopilot_probe__ "*)
    echo "Error: unknown effort level '__autopilot_probe__'" >&2
    exit 1 ;;
esac
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "fixture commit"
EOF
chmod +x "$STUB_GROK"

GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
$GIT -C "$SBX" init -q -b develop
$GIT -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nTask-Class: simple-script\nedit ok.txt\n' > "$PROMPT"

json_get() {
  echo "$1" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const o=JSON.parse(d);const k=process.argv[1];let v=o;for (const p of k.split('.')) v=v==null?undefined:v[p];if(v===undefined)console.log('');else if(typeof v==='object')console.log(JSON.stringify(v));else console.log(String(v))}catch(e){console.log('')}})" "$2"
}
last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }

# run_case <tag> <scripts-dir> <runner-args...>: run the rail from <scripts-dir> (the repo copy
# or a mutant tree copy) inside $SBX; stdout+stderr captured into OUT, exit into EXIT.
run_case() {
  local tag="$1" sdir="$2"; shift 2
  local runs="$TEST_TMP/runs-$tag"
  mkdir -p "$runs"
  OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    "$sdir/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --pin-reason "test fixture" --grok-bin "$STUB_GROK" \
    --branch "feat/lid-$tag" --prompt-file "$PROMPT" "$@" 2>&1 </dev/null)"; EXIT=$?
}

# --- a. local runner, no limit flags: the progress defaults (300/2400, wall = hard) -----------
# The watch-limits line prints before any sandbox/worktree step, so it is asserted even when
# the host's bwrap preflight later kills the run (user namespaces blocked): the limits the run
# ADOPTED are what the line records.
run_case nolocal "$REPO_ROOT/scripts" --runner local
assert_contains "$OUT" "watch limits: idle=300s (default_local), hard=2400s (default_local), wall=2400s (default_local)" \
  "a: local no-flag run adopts idle 300 / hard 2400 / wall 2400, all default_local"

# --- a2. local runner with a Size: S brief: the size precheck must not re-apply its wall ----
# The LAST watch-limits line is what the run adopts (the size precheck prints a second one when
# it re-resolves), so this reads the last line, not any line.
SIZED_PROMPT="$TEST_TMP/sized-prompt.md"
{ cat "$PROMPT"; printf '\nSize: S\n'; } > "$SIZED_PROMPT"
_saved_prompt="$PROMPT"; PROMPT="$SIZED_PROMPT"
run_case sizedlocal "$REPO_ROOT/scripts" --runner local
PROMPT="$_saved_prompt"
LAST_LIMITS="$(printf '%s\n' "$OUT" | grep 'watch limits:' | tail -1)"
assert_contains "$LAST_LIMITS" "wall=2400s (default_local)" \
  "a2: a sized local no-flag brief keeps wall 2400 (default_local) on the last limits line"

# --- b. local runner WITH flags: the flags win, source is flag -------------------------------
# --timeout is NOT supplied here, so the wall keeps the script default (source "default");
# the two limit flags are what this case is about.
run_case flaglocal "$REPO_ROOT/scripts" --runner local --idle-timeout 7m --hard-timeout 30m
assert_contains "$OUT" "watch limits: idle=420s (flag), hard=1800s (flag), wall=540s (default)" \
  "b: supplied idle/hard flags win over the local defaults; the unsupplied wall keeps its default source"

# --- c. non-local runner (grok), no limit flags: the standard defaults are unchanged ----------
# The grok stub path needs no sandbox, so this case reaches emit(): the result JSON carries the
# adopted limits too (the task's "record one line" requirement, checked on both surfaces).
# The Size: S brief makes the size precheck re-apply 20m as the wall (source "size"); the idle
# and hard limits keep their standard defaults — that is what this case asserts.
run_case nongrok "$REPO_ROOT/scripts" --runner grok --model grok-4.5 --effort high
assert_contains "$OUT" "watch limits: idle=300s (default), hard=14400s (default)" \
  "c: non-local no-flag run keeps idle 300 / hard 4h, source default"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "c: missing result JSON: $OUT"
assert_eq "$(json_get "$JSON" idle_timeout_seconds)" "300" "c: JSON idle_timeout_seconds is the standard 300"
assert_eq "$(json_get "$JSON" idle_timeout_source)" "default" "c: JSON idle_timeout_source is default"
assert_eq "$(json_get "$JSON" hard_timeout_seconds)" "14400" "c: JSON hard_timeout_seconds is the standard 4h"
assert_eq "$(json_get "$JSON" hard_timeout_source)" "default" "c: JSON hard_timeout_source is default"

# --- negative control d: the local default 5m is what the code says ---------------------------
# Mutate the default in a private copy (the mutant must never touch the worktree): the a-case
# needle (300s) must disappear from the limits line, proving a asserts the default value and
# not a constant the script always prints.
MUT="$TEST_TMP/mut-default"
mkdir -p "$MUT"
cp -r "$REPO_ROOT/scripts" "$MUT/scripts"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT/scripts/dispatch-hetero.sh" \
  's/^LOCAL_IDLE_TIMEOUT="5m"$/LOCAL_IDLE_TIMEOUT="6m"/'
run_case mutdefault "$MUT/scripts" --runner local
assert_not_contains "$OUT" "watch limits: idle=300s (default_local)" \
  "d: negative control red: with the default mutated to 6m the 300s needle is absent"
assert_contains "$OUT" "watch limits: idle=360s (default_local)" \
  "d: mutant line shows 360s: the a-case assertion really reads LOCAL_IDLE_TIMEOUT"

# --- negative control e: the flag arm is what makes b win -------------------------------------
# Neutralise the flag arm of the idle resolution in a private copy (the arm's source label and
# spec both fall back to the local default): the b-case needle (idle=420s (flag)) must
# disappear — b asserts the flag arm, not luck. The hard flag arm is untouched and still wins.
MUT2="$TEST_TMP/mut-flag"
mkdir -p "$MUT2"
cp -r "$REPO_ROOT/scripts" "$MUT2/scripts"
# Two edits, each through sed_mutant (one sed command per call): pristine -> step1 -> mutant.
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$TEST_TMP/mut-flag-step1.sh" \
  's/^    IDLE_TIMEOUT_SOURCE="flag"$/    IDLE_TIMEOUT_SOURCE="default_local"/'
sed_mutant "$TEST_TMP/mut-flag-step1.sh" "$MUT2/scripts/dispatch-hetero.sh" \
  's/^    idle_spec="\$IDLE_TIMEOUT"$/    idle_spec="$LOCAL_IDLE_TIMEOUT"/'
chmod +x "$MUT2/scripts/dispatch-hetero.sh"
run_case mutflag "$MUT2/scripts" --runner local --idle-timeout 7m --hard-timeout 30m
assert_not_contains "$OUT" "idle=420s (flag)" \
  "e: negative control red: with the flag arm inert the 7m flag never reaches idle"
assert_contains "$OUT" "idle=300s (default_local)" \
  "e: with the flag arm inert the local default idle (300s, default_local) takes over"
assert_contains "$OUT" "hard=1800s (flag)" \
  "e: the hard flag arm (untouched by the mutation) still wins"

# --- f. busy re-dispatch: the re-exec is not the local seat, so the standard defaults return ----
# LOCAL_BUSY_REDISPATCH=1 is what the busy path sets on the re-exec; the run must not carry the
# local progress defaults (300/2400/2400 default_local) into it.
_run_busy() {
  local tag="$1" sdir="$2"; shift 2
  local runs="$TEST_TMP/runs-$tag"
  mkdir -p "$runs"
  OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" LOCAL_BUSY_REDISPATCH=1 \
    "$sdir/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --pin-reason "test fixture" --grok-bin "$STUB_GROK" \
    --branch "feat/lid-$tag" --prompt-file "$PROMPT" "$@" 2>&1 </dev/null)"; EXIT=$?
}
_run_busy busylocal "$REPO_ROOT/scripts" --runner local
BUSY_LIMITS="$(printf '%s\n' "$OUT" | grep 'watch limits:' | tail -1)"
assert_contains "$BUSY_LIMITS" "hard=14400s (default)" \
  "f: a busy re-dispatch keeps the standard hard 4h (default), not the local cap"
assert_not_contains "$BUSY_LIMITS" "default_local" \
  "f: a busy re-dispatch carries no default_local limit"

# --- negative control g: deleting the busy reset makes f go red ------------------------------
MUT3="$TEST_TMP/mut-busy"
mkdir -p "$MUT3"
cp -r "$REPO_ROOT/scripts" "$MUT3/scripts"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT3/scripts/dispatch-hetero.sh" \
  's/^if \[ "\${LOCAL_BUSY_REDISPATCH:-}" = "1" \]; then$/if false; then/'
_run_busy mutbusy "$MUT3/scripts" --runner local
BUSY_LIMITS="$(printf '%s\n' "$OUT" | grep 'watch limits:' | tail -1)"
assert_contains "$BUSY_LIMITS" "default_local" \
  "g: negative control red: without the reset the busy re-dispatch keeps default_local limits"

finalize_test
