#!/usr/bin/env bash
# Ctl must not run tip-verify / suite gates locally (Fleet-Task 01MAA3KK6QPWZ14SGD5QD0444G).
# Fake ctl determination; the fake fleet's `dispatch` hands the payload to the REAL
# scripts/offload-intake.js running in a build-host clone (its fleet writes are the
# stubbed state files), so the ctl's task-show reads the [ctl-gate] line the intake
# really posted — the end-to-end wiring, not a canned rc. Local bats/xargs counts live
# in files; the build host gets its own stub dir with separate counters.
. "$(dirname "$0")/lib.sh"
# Cases: (a) ctl + build host whose origin is a SHARED fleet remote (not the ctl
#   repo): the gate goes remote only if the ctl ships the tip as a fleet bundle
#   (no push to origin); (b) ctl + no build host -> refuse;
#   (c) non-ctl: gates still run locally; (g) a gate command line whose text embeds
#   "[ctl-gate] rc=0" (task-body data) must not be mistaken for the verdict — the
#   ctl reads the real comment's rc (negative control for ctl-gate-rc-scrape).

install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i
# lib.sh scrubs inherited address vars and does not set one by default; this suite
# tests detection itself, so keep both address vars empty at the top and before
# every env-free (whoami) case — a set address would short-circuit detection and
# the whoami cases would stop exercising the whoami path. Cases that need an
# address export it explicitly.
unset FLEET_TRAIN_BUILD_HOST FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS
# The ticket lock lives at /tmp/autopilot-ticket-locks-<uid> by default, which a
# read-only /tmp host cannot create; pin it under TEST_TMP (same as the other
# dispatch-hetero suites).
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export DISPATCH_QUIET=1
export AUTOPILOT_GROK_EFFORT_PROBE=0
mkdir -p "$TEST_TMP/engine-capability"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"
EMPTY_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
mkdir -p "$EMPTY_SESSION_MODE_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR"
unset AUTOPILOT_TIP_VERIFY_REQUIRE AUTOPILOT_TIP_VERIFY_GRACE_FILE AUTOPILOT_DISPATCH_TIP_VERIFY
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
# The run manifest lands under $AUTOPILOT_DISPATCH_RUNS_DIR (the ctl-detection
# verdict + source are stamped there); point it at the test sandbox.
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
export AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59
export DISPATCH_DETACH=0

HOST_CONFIG="$HOME/.autopilot/config.json"
mkdir -p "$HOME/.autopilot"

# Local gate stubs: counts live in files, never in env.
STUB_BIN="$TEST_TMP/gate-stubs"
mkdir -p "$STUB_BIN"
BATS_COUNT="$TEST_TMP/bats.count"
XARGS_COUNT="$TEST_TMP/xargs.count"
REMOTE_COUNT="$TEST_TMP/remote.count"
: > "$BATS_COUNT"
: > "$XARGS_COUNT"
: > "$REMOTE_COUNT"

cat > "$STUB_BIN/bats" <<EOF
#!/usr/bin/env bash
printf '1\n' >> "$BATS_COUNT"
exit 0
EOF
cat > "$STUB_BIN/xargs" <<EOF
#!/usr/bin/env bash
printf '1\n' >> "$XARGS_COUNT"
# Drain stdin so a pipeline does not SIGPIPE; do not exec the real xargs.
cat >/dev/null || true
exit 0
EOF
chmod +x "$STUB_BIN/bats" "$STUB_BIN/xargs"
export PATH="$STUB_BIN:$PATH"

# Build-host stand-ins: the gate commands run in the intake's process environment,
# so the "build host" gets its OWN stub dir. Its counters/marker are separate from
# the ctl-side ones — case (a) asserts the ctl-side counts stay 0 AND the build-host
# counts go 1: the same commands, provably run remotely, never locally.
STUB_BUILD="$TEST_TMP/gate-stubs-build"
mkdir -p "$STUB_BUILD"
BUILD_BATS_COUNT="$TEST_TMP/build-bats.count"
BUILD_MARKER="$TEST_TMP/verify-ran-build"
: > "$BUILD_BATS_COUNT"
cat > "$STUB_BUILD/bats" <<EOF
#!/usr/bin/env bash
printf '1\n' >> "$BUILD_BATS_COUNT"
exit 0
EOF
cat > "$STUB_BUILD/xargs" <<EOF
#!/usr/bin/env bash
# Drain stdin so a pipeline does not SIGPIPE; do not exec the real xargs.
cat >/dev/null || true
exit 0
EOF
cat > "$STUB_BUILD/touch" <<EOF
#!/usr/bin/env bash
# Stand-in for the fixture's marker touch: record the build-host run with the
# build-host marker; the ctl-side marker path is never touched.
: > "$BUILD_MARKER"
exit 0
EOF
chmod +x "$STUB_BUILD/bats" "$STUB_BUILD/xargs" "$STUB_BUILD/touch"

count_lines() {
  local f="$1" n=0
  if [ -f "$f" ]; then
    n="$(grep -c . "$f" 2>/dev/null || true)"
  fi
  printf '%s' "${n:-0}"
}

reset_counts() {
  : > "$BATS_COUNT"
  : > "$XARGS_COUNT"
  : > "$REMOTE_COUNT"
  : > "$BUILD_BATS_COUNT"
  rm -f "$BUILD_MARKER"
  rm -f "$FLEET_STATE/task-text.txt" "$FLEET_STATE/progress.txt" \
    "$FLEET_STATE/comments.jsonl" "$FLEET_STATE/intake.log" "$FLEET_STATE/intake.rc" \
    "$FLEET_STATE/whoami.log" "$FLEET_STATE/detect-whoami.log"
  # Each case owns the runs dir, so a manifest assertion reads THIS case's file.
  rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"/*.manifest.json
  # Push count is per case: case (a)'s baseline is whatever the setup pushed.
  : > "$PUSH_COUNT"
  unset FAKE_FLEET_WHOAMI_COURIER FAKE_FLEET_WHOAMI_MODE FAKE_FLEET_WHOAMI_LOG FAKE_FLEET_DETECT_LOG
}

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

# The production shape: the build host's origin is the SHARED fleet remote, not the
# ctl repo. The tip the fake worker commits lives only in the ctl worktree, so the
# build host's fetch-once cannot see it unless the ctl ships it as a fleet bundle
# (negative control: a push to origin would let the build host see it, but nothing
# is pushed — the bundle is the only channel).
SBX_REMOTE="$TEST_TMP/remote-repo"
git init -q -b develop --bare "$SBX_REMOTE"
# Push-counting pre-receive hook on the shared remote: a gate run must push
# ZERO times. A push-then-delete would leave no ref behind, so the ref check
# alone cannot catch it — only this count can. The hook counts every push
# attempt that reaches the remote (including deletes).
PUSH_COUNT="$TEST_TMP/push-count"
: > "$PUSH_COUNT"
cat > "$SBX_REMOTE/hooks/pre-receive" <<EOF
#!/bin/sh
printf '1\n' >> "$PUSH_COUNT"
exit 0
EOF
chmod +x "$SBX_REMOTE/hooks/pre-receive"
git -C "$SBX" remote add origin "$SBX_REMOTE"
git -C "$SBX" push -q origin develop
# The build host's clone: a clone of the shared remote (at this point only the base
# commit; the tip must arrive via the ctl's bundle upload).
SBX_BUILD="$TEST_TMP/repo-build"
git clone -q "$SBX_REMOTE" "$SBX_BUILD"

VERIFY_MARKER="$TEST_TMP/verify-ran"
mkdir -p "$SBX/.claude"
restore_gate_config() {
  cat > "$SBX/.claude/quality-gate-config.md" <<EOF
## Test Command
\`\`\`bash
bats "$TEST_TMP/dummy.bats"
printf 'gate\n' | xargs -P16 echo
touch "$VERIFY_MARKER"
\`\`\`
EOF
}
restore_gate_config

STUB="$TEST_TMP/agy-ctl-gate"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then
  printf '1.1.10\n'
  exit 0
fi
if [ "${1:-}" = "models" ]; then
  printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n'
  exit 0
fi
case " $* " in
  *" --input-format "*)
    cat >/dev/null
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "test: tip"
    printf '%s\n' '{"event":"result","result":{"conversation_id":"fixture","duration_seconds":1,"num_turns":1,"response":"self-report: all green","status":"SUCCESS","usage":{"cache_read_tokens":0,"input_tokens":1,"output_tokens":1,"thinking_tokens":0,"total_tokens":2}}}'
    exit 0
    ;;
esac
exit 1
EOF
chmod +x "$STUB"

# Fake fleet = the "wire". For the ctl it is the fleet CLI; its `dispatch` verb hands
# the task text (payload = last line) to the REAL scripts/offload-intake.js running in
# the build-host clone, with the build-host stubs on PATH and this same script as the
# intake's fleet (the stub that replaces the fleet comment/update writes: plain state
# files). The ctl's later `task show` then reads back the [ctl-gate] line the intake
# actually posted.
FLEET_STATE="$TEST_TMP/fleet-state"
mkdir -p "$FLEET_STATE"
export FAKE_FLEET_STATE="$FLEET_STATE" \
  FAKE_FLEET_TASK_LIB="$REPO_ROOT/hooks/tests/lib/fake-fleet-task.js" \
  FAKE_FLEET_TASK_ID="01CTLGATEFAKEREMOTE00000001" \
  FAKE_FLEET_COUNT="$REMOTE_COUNT" \
  FAKE_FLEET_DISPATCH_LOG="$TEST_TMP/remote.dispatch" \
  FAKE_FLEET_BUILD_CLONE="$SBX_BUILD" \
  FAKE_FLEET_BUILD_STUBS="$STUB_BUILD" \
  FAKE_FLEET_INTAKE="$REPO_ROOT/scripts/offload-intake.js"
FAKE_FLEET="$TEST_TMP/fake-fleet"
cat > "$FAKE_FLEET" <<'EOF'
#!/usr/bin/env bash
set -u
STATE="${FAKE_FLEET_STATE:?}"
cmd="${1:-}"
shift || true
case "$cmd" in
  whoami)
    # Env-free ctl detection asks whoami --json for the courier; FAKE_FLEET_WHOAMI_COURIER
    # (unset = the build-host courier) names this host. Logged so a case can prove
    # whether whoami was asked at all.
    printf '%s\n' "whoami $*" >> "${FAKE_FLEET_WHOAMI_LOG:-$STATE/whoami.log}"
    # Only the ctl-detection ask (--json, no --session) counts toward the
    # exactly-once assertion; other subsystems ask whoami too.
    if [ "${1:-}" = "--json" ]; then
      printf '1\n' >> "${FAKE_FLEET_DETECT_LOG:-$STATE/detect-whoami.log}"
    fi
    case "${FAKE_FLEET_WHOAMI_MODE:-}" in
      hang) sleep 10 ;;
      garbage) printf 'not json\n'; exit 0 ;;
      fail) exit 1 ;;
      json_error) printf '%s\n' '{"error":"cannot open /run/fleet.sock"}'; exit 0 ;;
      text_error) printf '%s\n' 'error: missing /etc/fleet'; exit 0 ;;
      text_courier) printf 'courier: %s\n' "${FAKE_FLEET_WHOAMI_COURIER:-build}"; exit 0 ;;
    esac
    printf '{"address":"testns/%s/lane--claude","courier":"%s"}\n' \
      "${FAKE_FLEET_WHOAMI_COURIER:-build}" "${FAKE_FLEET_WHOAMI_COURIER:-build}"
    exit 0
    ;;
  dispatch)
    printf '1\n' >> "${FAKE_FLEET_COUNT:?}"
    printf '%s\n' "$*" >> "${FAKE_FLEET_DISPATCH_LOG:?}"
    # The task text is the last positional: dispatch <host> --root new <text>.
    text=""
    for a in "$@"; do text="$a"; done
    # The hub refuses a dispatch without a size (size_missing); a new task starts with an empty row.
    case " $* " in *" --size "*) ;; *) printf 'refused: size_missing\n' >&2; exit 1 ;; esac
    rm -f "$STATE/state.txt" "$STATE/progress.txt" "$STATE/comments.jsonl"
    printf '%s' "$text" > "$STATE/task-text.txt"
    # The build host runs the REAL intake in its OWN clone (repo root seam), with the
    # build-host stubs on PATH and a rail bin that must never be reached for a gate.
    if ( cd "${FAKE_FLEET_BUILD_CLONE:?}" && env \
          PATH="${FAKE_FLEET_BUILD_STUBS:?}:$PATH" \
          OFFLOAD_INTAKE_REPO_ROOT="${FAKE_FLEET_BUILD_CLONE}" \
          OFFLOAD_INTAKE_DISPATCH_BIN=/nonexistent/gate-never-rails \
          AUTOPILOT_FLEET_BIN="$0" \
          node "${FAKE_FLEET_INTAKE:?}" "${FAKE_FLEET_TASK_ID:?}" ) > "$STATE/intake.log" 2>&1
    then
      printf '0\n' > "$STATE/intake.rc"
    else
      printf '%s\n' "$?" > "$STATE/intake.rc"
    fi
    printf '{"ok":true,"message_id":"%s","task_id":"%s"}\n' "$FAKE_FLEET_TASK_ID" "$FAKE_FLEET_TASK_ID"
    exit 0
    ;;
  message)
    # message verify <id> --json: the hub's copy of the dispatched text
    node -e 'const fs=require("fs");console.log(JSON.stringify({message_id:process.argv[1],content:fs.readFileSync(process.argv[2],"utf8"),truncated:false}))' "${2:-}" "$STATE/task-text.txt"
    exit 0
    ;;
  upload)
    # Store the uploaded file by a sha256 ref (the ctl parses a 64-hex ref from
    # the output); `fetch` serves it back. This is how the tip reaches the
    # build host now — a fleet bundle, never a push to origin.
    src="${1:-}"
    dest_ref="$(sha256sum "$src" 2>/dev/null | awk '{print $1}')"
    mkdir -p "$STATE/uploads"
    cp "$src" "$STATE/uploads/$dest_ref"
    printf '%s\n' "$dest_ref"
    exit 0
    ;;
  fetch)
    ref="${1:-}"
    dest="${2:-}"
    if [ -f "$STATE/uploads/$ref" ]; then
      cp "$STATE/uploads/$ref" "$dest"
      exit 0
    fi
    exit 1
    ;;
  watch)
    exit 0
    ;;
  task)
    sub="${1:-}"
    shift || true
    case "$sub" in
      show)
        node -e '
const fs = require("fs");
const path = require("path");
const state = process.env.FAKE_FLEET_STATE;
const text = fs.readFileSync(path.join(state, "task-text.txt"), "utf8");
const nl = text.indexOf("\n");
const title = nl >= 0 ? text.slice(0, nl) : text;
const body = nl >= 0 ? text.slice(nl + 1) : "";
process.stdout.write(JSON.stringify({
  task_id: process.argv[1],
  title: title,
  body: body,
  ...require(process.env.FAKE_FLEET_TASK_LIB).row(state),
}) + "\n");
' "${1:-}"
        exit 0
        ;;
      update | comment | close | accept)
        node "$FAKE_FLEET_TASK_LIB" "$STATE" "$sub" "$@"
        exit $?
        ;;
    esac
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
EOF
chmod +x "$FAKE_FLEET"

PROMPT_PLAIN="$TEST_TMP/prompt-plain.txt"
printf 'edit the tree\n' > "$PROMPT_PLAIN"

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }

run_case() {
  local br="$1"; shift
  EXIT=0
  OUT="$(cd "$SBX" && "${SCRIPT_OVERRIDE:-$SCRIPT}" --branch "$br" --prompt-file "$PROMPT_PLAIN" --agy-bin "$STUB" --runner agy --pin-reason "test fixture" "$@" 2>&1)" || EXIT=$?
}

# --- (a) ctl + build host: gate goes remote; local bats/xargs stay 0 ---
reset_counts
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
# Fake ctl determination: seat courier ends with -ctl.
export FLEET_ADDRESS="testns/test-ctl/lane--claude"
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
run_case ctl-gate-remote --gate-host "testns/build/lane--claude"
assert_eq "$EXIT" "0" "ctl with gate host exits 0"
assert_eq "$(count_lines "$BATS_COUNT")" "0" "ctl with gate host: local bats count is 0"
assert_eq "$(count_lines "$XARGS_COUNT")" "0" "ctl with gate host: local xargs count is 0"
assert_neq "$(count_lines "$REMOTE_COUNT")" "0" "ctl with gate host: remote runner was invoked"
assert_file_absent "$VERIFY_MARKER" "ctl with gate host: local verify command never ran"
# End-to-end: the [ctl-gate] rc=0 the ctl read back was posted by the REAL intake
# running the payload's commands in the build-host clone.
assert_file_exists "$FLEET_STATE/intake.rc" "ctl with gate host: the real intake ran on the build host"
assert_eq "$(cat "$FLEET_STATE/intake.rc")" "0" "real intake on the build host exited 0"
assert_eq "$(count_lines "$BUILD_BATS_COUNT")" "1" "build host ran the gate command (its bats stub fired exactly once)"
assert_file_exists "$BUILD_MARKER" "build host ran the gate's marker command"
assert_contains "$(cat "$FLEET_STATE/comments.jsonl" 2>/dev/null)" "[ctl-gate] rc=0" "the [ctl-gate] rc=0 line on the task was posted by the real intake"
# The tip arrived via a fleet bundle (upload), not a push to origin: the
# shared remote holds no refs for this run at all. The branch name is
# ctl-gate/<sha>, not ctl-gate-* — and a push-then-delete would leave no
# ref, so the pre-receive count (not the ref list) is the real proof.
assert_eq "$(git -C "$SBX_REMOTE" for-each-ref --format='%(refname)' 'refs/heads/ctl-gate/*' 'refs/heads/feat/*' 2>/dev/null)" "" "no branch was pushed to origin for the gate run"
assert_eq "$(count_lines "$PUSH_COUNT")" "0" "ctl gate run pushed 0 times to the shared remote (pre-receive count)"

# --- (b) negative control: ctl + no build host → non-zero, local stubs stay 0 ---
reset_counts
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
export FLEET_ADDRESS="testns/test-ctl/lane--claude"
unset FLEET_TRAIN_BUILD_HOST
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
run_case ctl-gate-no-host
assert_neq "$EXIT" "0" "ctl without build host exits non-zero"
assert_contains "$OUT" "ctl 不跑閘門，找不到建置主機" "ctl without build host names the refusal"
assert_eq "$(count_lines "$BATS_COUNT")" "0" "ctl without build host: local bats count is 0"
assert_eq "$(count_lines "$XARGS_COUNT")" "0" "ctl without build host: local xargs count is 0"
assert_eq "$(count_lines "$REMOTE_COUNT")" "0" "ctl without build host: remote runner was not invoked"
assert_file_absent "$VERIFY_MARKER" "ctl without build host: local verify command never ran"

# --- (c) non-ctl: gates still run locally ---
reset_counts
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
export FLEET_ADDRESS="testns/buildhost/lane--claude"
unset FLEET_TRAIN_BUILD_HOST
# Restore the hermetic missing fleet so a non-ctl run cannot offload.
export FLEET_BIN="/nonexistent/fleet-not-for-tests"
unset AUTOPILOT_FLEET_BIN
run_case nonctl-gate-local
assert_eq "$EXIT" "0" "non-ctl exits 0"
assert_neq "$(count_lines "$BATS_COUNT")" "0" "non-ctl: local bats ran"
assert_neq "$(count_lines "$XARGS_COUNT")" "0" "non-ctl: local xargs ran"
assert_eq "$(count_lines "$REMOTE_COUNT")" "0" "non-ctl: remote runner was not invoked"
assert_file_exists "$VERIFY_MARKER" "non-ctl: local verify command ran"

# --- (g) negative control: a [ctl-gate] rc=0 embedded in the task BODY (via a gate
# command line) must not be mistaken for the verdict ---
reset_counts
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
# The gate command's own TEXT contains the literal verdict grammar and the command
# FAILS: the payload (hence the task body in task show --json) carries
# "[ctl-gate] rc=0" as DATA, while the real intake posts the true verdict rc=1 as a
# COMMENT. A ctl that scrapes the first [ctl-gate] rc=<n> from the whole document
# (body included) reports pass; the fix reads comments only and takes the last line
# that is exactly "[ctl-gate] rc=<n>".
cat > "$SBX/.claude/quality-gate-config.md" <<'EOF'
## Test Command
```bash
bash -c 'echo "[ctl-gate] rc=0"; exit 1'
```
EOF
export FLEET_ADDRESS="testns/test-ctl/lane--claude"
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
run_case ctl-gate-decoy-verdict --gate-host "testns/build/lane--claude"
assert_neq "$EXIT" "0" "ctl: a decoy [ctl-gate] rc=0 in the task body must not pass the gate"
assert_contains "$(cat "$FLEET_STATE/comments.jsonl" 2>/dev/null)" "[ctl-gate] rc=1" "the real intake posted the true verdict [ctl-gate] rc=1"
assert_eq "$(count_lines "$REMOTE_COUNT")" "1" "decoy-verdict case: exactly one remote dispatch"

# --- (h) env-free ctl detection via fleet whoami ---
# No FLEET_ADDRESS / AUTOPILOT_FLEET_ADDRESS: whoami --json names a -ctl courier, so
# the gate goes remote and local bats/xargs stay 0. Negative control for the
# env-only detection (dropping the whoami ask makes this case run gates locally).
reset_counts
restore_gate_config
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS
export FAKE_FLEET_WHOAMI_COURIER="test-ctl"
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
# The lease progress emitter also asks whoami; with a session id it asks by --session, so only
# the ctl-detection ask is left to count.
CLAUDE_CODE_SESSION_ID=ctl-gate-test run_case ctl-gate-whoami-ctl --gate-host "testns/build/lane--claude"
assert_eq "$EXIT" "0" "whoami -ctl courier exits 0"
assert_eq "$(count_lines "$BATS_COUNT")" "0" "whoami -ctl: local bats count is 0"
assert_eq "$(count_lines "$XARGS_COUNT")" "0" "whoami -ctl: local xargs count is 0"
assert_neq "$(count_lines "$REMOTE_COUNT")" "0" "whoami -ctl: remote runner was invoked"
assert_file_absent "$VERIFY_MARKER" "whoami -ctl: local verify command never ran"
assert_file_exists "$FLEET_STATE/detect-whoami.log" "whoami -ctl: ctl detection asked whoami"
assert_eq "$(count_lines "$FLEET_STATE/detect-whoami.log")" "1" "whoami -ctl: ctl detection asked whoami exactly once"
# The verdict and its source are stamped into this dispatch's manifest.
_manifest_whoami="$(ls "$AUTOPILOT_DISPATCH_RUNS_DIR"/*.manifest.json 2>/dev/null | tail -n 1)"
assert_file_exists "$_manifest_whoami" "whoami -ctl: a run manifest was written"
assert_contains "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.ctl_host===true?"ctl_host=true":"ctl_host="+j.ctl_host)' "$_manifest_whoami")" "ctl_host=true" "whoami -ctl: manifest records ctl_host true"
assert_contains "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write("ctl_host_source="+j.ctl_host_source)' "$_manifest_whoami")" "ctl_host_source=fleet" "whoami -ctl: manifest records source fleet"

# --- (i) env-free non-ctl via whoami: gates run locally, as before ---
reset_counts
restore_gate_config
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_TRAIN_BUILD_HOST
export FAKE_FLEET_WHOAMI_COURIER="build"
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
run_case nonctl-gate-local-whoami
assert_eq "$EXIT" "0" "whoami build courier exits 0"
assert_neq "$(count_lines "$BATS_COUNT")" "0" "whoami build: local bats ran"
assert_neq "$(count_lines "$XARGS_COUNT")" "0" "whoami build: local xargs ran"
assert_eq "$(count_lines "$REMOTE_COUNT")" "0" "whoami build: remote runner was not invoked"
assert_file_exists "$VERIFY_MARKER" "whoami build: local verify command ran"
_manifest_build="$(ls "$AUTOPILOT_DISPATCH_RUNS_DIR"/*.manifest.json 2>/dev/null | tail -n 1)"
assert_contains "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.ctl_host===false?"ctl_host=false":"ctl_host="+j.ctl_host)' "$_manifest_build")" "ctl_host=false" "whoami build: manifest records ctl_host false"
assert_contains "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write("ctl_host_source="+j.ctl_host_source)' "$_manifest_build")" "ctl_host_source=fleet" "whoami build: manifest records source fleet"

# --- (j) env-free, whoami unreadable: stop before the worker, local gates stay 0 ---
for _whoami_bad in hang garbage fail json_error text_error; do
  reset_counts
  rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
  unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS
  export FAKE_FLEET_WHOAMI_MODE="$_whoami_bad"
  export FLEET_BIN="$FAKE_FLEET"
  export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
  run_case ctl-detect-whoami-$_whoami_bad
  assert_neq "$EXIT" "0" "whoami $_whoami_bad: exits non-zero before the worker"
  assert_contains "$OUT" "cannot determine whether this host is ctl" "whoami $_whoami_bad: refusal names the cause"
  assert_contains "$OUT" "FLEET_ADDRESS" "whoami $_whoami_bad: refusal carries the env remedy"
  assert_eq "$(count_lines "$BATS_COUNT")" "0" "whoami $_whoami_bad: local bats count is 0"
  assert_eq "$(count_lines "$REMOTE_COUNT")" "0" "whoami $_whoami_bad: remote runner was not invoked"
done
unset _whoami_bad

# --- (k) no fleet binary: warn once, run locally ---
reset_counts
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_TRAIN_BUILD_HOST
export FLEET_BIN="/nonexistent/fleet-not-for-tests"
unset AUTOPILOT_FLEET_BIN
run_case nonctl-gate-local-no-fleet
assert_eq "$EXIT" "0" "no fleet binary exits 0"
assert_contains "$OUT" "warn: fleet CLI" "no fleet binary: warns on stderr"
assert_contains "$OUT" "running gates locally" "no fleet binary: warning names local mode"
assert_neq "$(count_lines "$BATS_COUNT")" "0" "no fleet binary: local bats ran"
assert_file_exists "$VERIFY_MARKER" "no fleet binary: local verify command ran"
_manifest_nofleet="$(ls "$AUTOPILOT_DISPATCH_RUNS_DIR"/*.manifest.json 2>/dev/null | tail -n 1)"
assert_contains "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.ctl_host===false?"ctl_host=false":"ctl_host="+j.ctl_host)' "$_manifest_nofleet")" "ctl_host=false" "no fleet binary: manifest records ctl_host false"
assert_contains "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write("ctl_host_source="+j.ctl_host_source)' "$_manifest_nofleet")" "ctl_host_source=no_fleet" "no fleet binary: manifest records source no_fleet"

# --- (l) env set: whoami is never called ---
reset_counts
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
export FLEET_ADDRESS="testns/buildhost/lane--claude"
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
run_case env-set-no-whoami
assert_eq "$EXIT" "0" "env-set exits 0"
# Only the bare `whoami --json` ask is ctl detection; other subsystems may ask
# whoami too, but a set env address must never reach detection's ask.
assert_file_absent "$FLEET_STATE/detect-whoami.log" "env-set: ctl detection never asks whoami"
_manifest_env="$(ls "$AUTOPILOT_DISPATCH_RUNS_DIR"/*.manifest.json 2>/dev/null | tail -n 1)"
assert_contains "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.ctl_host===false?"ctl_host=false":"ctl_host="+j.ctl_host)' "$_manifest_env")" "ctl_host=false" "env-set: manifest records ctl_host false"
assert_contains "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write("ctl_host_source="+j.ctl_host_source)' "$_manifest_env")" "ctl_host_source=env" "env-set: manifest records source env"

# --- (m) plain-text whoami fallback: `courier: <name>` line ---
# The fake fleet prints ONLY plain text (no JSON), so _ctl_courier_from_whoami
# falls through to the `courier:` sed + case segment check. The segment check
# once spelled the class [!A-Za-z0-9._-@], whose -@ is a reversed range: any
# name with '-', '_' or '@' was rejected as unreadable.
reset_counts
restore_gate_config
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS
export FAKE_FLEET_WHOAMI_MODE="text_courier"
export FAKE_FLEET_WHOAMI_COURIER="host-ctl"
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
run_case text-courier-ctl --gate-host "testns/build/lane--claude"
assert_eq "$EXIT" "0" "plain-text courier host-ctl exits 0"
assert_eq "$(count_lines "$BATS_COUNT")" "0" "plain-text host-ctl: local bats count is 0"
assert_eq "$(count_lines "$XARGS_COUNT")" "0" "plain-text host-ctl: local xargs count is 0"
assert_neq "$(count_lines "$REMOTE_COUNT")" "0" "plain-text host-ctl: remote runner was invoked"
assert_file_absent "$VERIFY_MARKER" "plain-text host-ctl: local verify command never ran"

# --- (n) plain-text whoami fallback: non-ctl name with '_' runs gates locally ---
reset_counts
restore_gate_config
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_TRAIN_BUILD_HOST
export FAKE_FLEET_WHOAMI_MODE="text_courier"
export FAKE_FLEET_WHOAMI_COURIER="build-host_1"
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
run_case text-courier-nonctl
assert_eq "$EXIT" "0" "plain-text courier build-host_1 exits 0"
assert_neq "$(count_lines "$BATS_COUNT")" "0" "plain-text build-host_1: local bats ran"
assert_neq "$(count_lines "$XARGS_COUNT")" "0" "plain-text build-host_1: local xargs ran"
assert_eq "$(count_lines "$REMOTE_COUNT")" "0" "plain-text build-host_1: remote runner was not invoked"
assert_file_exists "$VERIFY_MARKER" "plain-text build-host_1: local verify command ran"

# --- (o) plain-text whoami fallback: a path is unreadable → fail closed ---
reset_counts
restore_gate_config
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS
export FAKE_FLEET_WHOAMI_MODE="text_courier"
export FAKE_FLEET_WHOAMI_COURIER="/run/fleet.sock"
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
run_case text-courier-path
assert_neq "$EXIT" "0" "plain-text courier /run/fleet.sock exits non-zero"
assert_contains "$OUT" "cannot determine whether this host is ctl" "plain-text courier /run/fleet.sock: refusal names the cause"
assert_eq "$(count_lines "$BATS_COUNT")" "0" "plain-text courier /run/fleet.sock: local bats count is 0"
assert_eq "$(count_lines "$REMOTE_COUNT")" "0" "plain-text courier /run/fleet.sock: remote runner was not invoked"

# --- (p) lib.sh must not inherit the caller's seat address; pin_fake_build_host opts in ---
# A real seat running a suite exports FLEET_ADDRESS (and AUTOPILOT_FLEET_ADDRESS);
# sourcing lib.sh must scrub both so the caller's prod/ctl seat never leaks in, and
# calling pin_fake_build_host after it must then export the fake build-host address.
# Negative control: restoring the caller's FLEET_ADDRESS makes the first value below
# prod/ctl/seat--claude and fails this check.
cat > "$TEST_TMP/address-probe.sh" <<'EOF'
# Entry first with stdout open (the re-executed inner run's stdout IS the
# probe's answer); only lib.sh's own noise is suppressed.
. "${1%/*}/isolate-entry.sh"
. "$1" >/dev/null 2>&1
if [ "$2" = pin ]; then pin_fake_build_host; fi
printf "%s|%s" "${FLEET_ADDRESS-<unset>}" "${AUTOPILOT_FLEET_ADDRESS-<unset>}"
EOF
_inherited_addr="$(HOME=/nonexistent/lib-probe FLEET_ADDRESS="prod/ctl/seat--claude" AUTOPILOT_FLEET_ADDRESS="prod/ctl/seat--claude" \
  bash "$TEST_TMP/address-probe.sh" "$HOOKS_DIR/tests/lib.sh" scrub)"
assert_eq "$_inherited_addr" "<unset>|<unset>" "lib.sh scrubs a caller's seat address so both address vars are empty"
_pinned_addr="$(HOME=/nonexistent/lib-probe FLEET_ADDRESS="prod/ctl/seat--claude" AUTOPILOT_FLEET_ADDRESS="prod/ctl/seat--claude" \
  bash "$TEST_TMP/address-probe.sh" "$HOOKS_DIR/tests/lib.sh" pin)"
assert_eq "$_pinned_addr" "testns/build/lane--claude|<unset>" "pin_fake_build_host exports the fake build-host address and leaves AUTOPILOT_FLEET_ADDRESS unset"

# --- (q) negative control: a script copy with the old push restored goes red ---
# Take a COPY of the rail and put back the pre-bundle push to origin for the
# gate tip (refs/heads/ctl-gate/<sha>, then delete it after the verdict).
# Case (a) asserts 0 pushes; this copy must push >= 1, proving the count —
# not the surviving-ref list — is what catches a push-then-delete. The copy
# lives under TEST_TMP only; the real script is never touched.
reset_counts
restore_gate_config
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
export FLEET_ADDRESS="testns/test-ctl/lane--claude"
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
PUSHCTL_DIR="$TEST_TMP/pushctl"
PUSHCTL_SCRIPTS="$PUSHCTL_DIR/scripts"
mkdir -p "$PUSHCTL_SCRIPTS"
# The rail resolves every sibling resource (lib/*, *.js, ../docs, ...) off
# SELF_DIR = the script's own directory, so a bare copy under TEST_TMP dies on
# the first hard-sourced lib/*.sh and never reaches the gate. Stage the copy
# at <pushctl>/scripts/ so its parent lookups (../docs, ../src, ../schemas,
# ...) resolve through symlinks to the real repo root: symlink each top-level
# sibling of $SCRIPT into the scripts dir plus every repo-root entry except
# scripts itself into the parent, but copy (never link) the rail itself.
for _sibling in "$REPO_ROOT"/scripts/*; do
  [ -e "$_sibling" ] || continue
  _name="$(basename "$_sibling")"
  [ "$_name" = "$(basename "$SCRIPT")" ] || ln -s "$_sibling" "$PUSHCTL_SCRIPTS/$_name"
done
for _root_entry in "$REPO_ROOT"/* "$REPO_ROOT"/.[!.]*; do
  [ -e "$_root_entry" ] || continue
  _name="$(basename "$_root_entry")"
  [ "$_name" = "scripts" ] || ln -s "$_root_entry" "$PUSHCTL_DIR/$_name"
done
PUSHCTL_COPY="$PUSHCTL_SCRIPTS/dispatch-hetero.sh"
cp "$SCRIPT" "$PUSHCTL_COPY"
chmod +x "$PUSHCTL_COPY"
# Re-insert the legacy push right after the bundle upload succeeds: push the
# tip as refs/heads/ctl-gate/<sha>, then delete it once the gate verdict is
# back. A push-then-delete leaves no ref, but the pre-receive count sees it.
node -e '
const fs = require("fs");
const p = process.argv[1];
let s = fs.readFileSync(p, "utf8");
const anchor = "  rc=0\n  offload_capture timeout 120 \"$fleet_bin\" upload";
if (!s.includes(anchor)) { process.stderr.write("push-control anchor not found\\n"); process.exit(1); }
const pushLine = "  _cg_env=(env -u GIT_ALLOW_PROTOCOL -u GIT_CONFIG_COUNT); for _cg_i in 0 1 2 3 4 5 6 7 8 9; do for _cg_name in \"GIT_CONFIG_KEY_${_cg_i}\" \"GIT_CONFIG_VALUE_${_cg_i}\"; do [ -n \"${!_cg_name+x}\" ] && _cg_env+=(-u \"$_cg_name\"); done; done; \"${_cg_env[@]}\" git -C \"$WT\" push -q origin \"${HEAD_SHA}:refs/heads/ctl-gate/${HEAD_SHA}\" 2>/dev/null || true";
s = s.replace(anchor, pushLine + "\n" + anchor);
fs.writeFileSync(p, s, { mode: 0o755 });
' "$PUSHCTL_COPY"
# Prove the patch landed before spending a gate run on it.
grep -q 'git -C "\$WT" push -q origin' "$PUSHCTL_COPY" || fail "push-control patch did not insert the legacy push"
SCRIPT_OVERRIDE="$PUSHCTL_COPY" run_case ctl-gate-pushctl --gate-host "testns/build/lane--claude"
unset SCRIPT_OVERRIDE
if [ "$EXIT" != "0" ]; then printf '%s\n' "$OUT" >&2; fi
assert_eq "$EXIT" "0" "push-control copy exits 0"
assert_neq "$(count_lines "$PUSH_COUNT")" "0" "push-control copy must push at least once (pre-receive count goes red)"

# --- (r) the gate host never started the tests (nested bwrap refused, exit 0 through a
# pipe): the ctl records "not verified", neither a pass nor a red test ---
reset_counts
rm -f "$VERIFY_MARKER" "$HOST_CONFIG" "$TEST_TMP/remote.dispatch"
cat > "$SBX/.claude/quality-gate-config.md" <<'EOF'
## Test Command
```bash
echo "bwrap: No permissions to create a new namespace" | tail -1
```
EOF
export FLEET_ADDRESS="testns/test-ctl/lane--claude"
export FLEET_BIN="$FAKE_FLEET"
export AUTOPILOT_FLEET_BIN="$FAKE_FLEET"
run_case ctl-gate-not-run --gate-host "testns/build/lane--claude"
assert_eq "$EXIT" "0" "ctl gate not run: exits 0 like a local verify_env_error"
assert_contains "$(cat "$FLEET_STATE/comments.jsonl" 2>/dev/null)" "[ctl-gate] not_run bwrap 開不了隔離，多半是驗收已在隔離裡、測試自己又包一層，測試沒有跑；bwrap: No permissions" "gate host says the tests never started"
assert_contains "$(cat "$FLEET_STATE/comments.jsonl" 2>/dev/null)" "[ctl-gate] rc=125" "gate host does not answer rc=0"
assert_contains "$(last_json "$OUT")" '"status":"verify_env_error"' "ctl gate not run: status"
assert_contains "$(last_json "$OUT")" '"cause":"not_run"' "ctl gate not run: verdict cause"

# restore the default gate config so a later re-run of this file stays deterministic
restore_gate_config

finalize_test
