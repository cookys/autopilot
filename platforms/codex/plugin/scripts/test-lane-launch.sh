#!/usr/bin/env bash
# test-lane-launch.sh — isolated tests for scripts/lane-launch.sh (plan
# 2026-12-18-lane-launch.md §遷移與驗收; Fleet-Task 01MA41SAV97XMER5KTQ3ZQJZXB).
#
# Run:  bash scripts/test-lane-launch.sh
# Every case runs in its own /dev/shm (or TMPDIR) world with stub dispatch,
# stub ticket-run, stub after-run adapter and a stub fleet; nothing touches
# live settings, state or credentials. Negative controls are marked and must
# be witnessed red before their gate goes green.
set -eu

SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
AP="$(cd "$SCRIPTS/.." && pwd -P)"
LANE_LAUNCH="$SCRIPTS/lane-launch.sh"
LANE_CONFIG="$SCRIPTS/lib/lane-config.js"
LANE_EVENT="$SCRIPTS/lib/lane-event.js"

# HOME to a scratch dir: never the live one.
WORLD_BASE="${TMPDIR:-/tmp}"
case "$(realpath -m "$WORLD_BASE")" in
  "$AP"|"$AP"/*) WORLD_BASE=/dev/shm ;;
esac
if ! mkdir -p "$WORLD_BASE" 2>/dev/null || [ ! -w "$WORLD_BASE" ]; then WORLD_BASE=/dev/shm; fi
TOP=$(mktemp -d "$WORLD_BASE/lane-launch-test-XXXXXX")
trap 'rm -rf "$TOP"' EXIT
export HOME="$TOP/home"
mkdir -p "$HOME"
# The REAL lane-pipe adapter (scripts/lane-pipe/after-run.sh) sources common.sh,
# which REQUIRES the installed config file (${XDG_CONFIG_HOME:-$HOME/.config}/
# autopilot/lane-pipe.env) with a non-empty STATE. Seed it under the scratch HOME
# so the real-rail cases can run the real adapter without touching live config.
mkdir -p "$HOME/.config/autopilot"
printf 'STATE=%q\nSEAT=%q\nREPO=%q\nHETERO_CLONE=%q\nWORKTREE_ROOT=%q\n' \
  "$TOP/state" "fixture-seat" "$TOP/repo" "$TOP/clone" "$TOP/worktrees" \
  > "$HOME/.config/autopilot/lane-pipe.env"

FAILURES=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; FAILURES=$((FAILURES + 1)); }

# make_world <prefix> — one isolated lane world.
# Layout: repo (closing repo, git, identity), clone (hetero dispatch clone),
# state, runs, briefs, worktrees, bin (stubs), config.json.
make_world() {
  local prefix="$1"
  local w="$TOP/$prefix"
  mkdir -p "$w"/{repo,clone,state,runs,briefs,worktrees,bin,livedir,locks,cap-store}
  chmod 700 "$w/state"
  # The rail requires the ticket lock dir to be a real 0700 dir owned by us
  # (dispatch-hetero.sh _ticket_lock_dir_safe); a plain mkdir leaves 755 and the
  # real-rail cases would die on that precondition instead of the behaviour under test.
  chmod 700 "$w/locks"
  printf '{"free_pct":50}\n' > "$w/disk-guard-fake-statfs.json"
  # Closing repo with a base commit and an identity (the rail snapshot needs one).
  git -C "$w/repo" init -q -b develop
  git -C "$w/repo" config user.name lane-test
  git -C "$w/repo" config user.email t@t
  git -C "$w/repo" commit -q --allow-empty -m base
  git -C "$w/repo" update-ref refs/remotes/origin/develop HEAD
  # Hetero clone: same base, origin pointing at the repo.
  git -C "$w/clone" init -q -b develop
  git -C "$w/clone" config user.name lane-test
  git -C "$w/clone" config user.email t@t
  git -C "$w/clone" remote add origin "$w/repo"
  git -C "$w/clone" commit -q --allow-empty -m base
  git -C "$w/clone" update-ref refs/remotes/origin/develop HEAD
  git -C "$w/clone" fetch -q origin 'refs/remotes/origin/*:refs/remotes/origin/*' 2>/dev/null || true
  printf 'Make a small clean update.\n' > "$w/brief.md"
  # A lane-pipe config for THIS world, so the REAL adapter (after-run.sh sources
  # common.sh, which requires the file with a non-empty STATE) can run hermetically
  # under the real-rail cases. run_lane_real exports LANE_PIPE_CONFIG at this path.
  mkdir -p "$w/state"
  printf 'STATE=%q\nSEAT=%q\nREPO=%q\nHETERO_CLONE=%q\nWORKTREE_ROOT=%q\n' \
    "$w/state" "fixture-seat" "$w/repo" "$w/clone" "$w/worktrees" \
    > "$w/lane-pipe.env"
  printf '%s\n' "$w"
}

# write_config <world> — a minimal valid schema-v1 config for the world.
write_config() {
  local w="$1"
  cat > "$w/config.json" <<CFG
{
  "schema": 1,
  "seat": "fixture-seat",
  "session": "00000000-0000-0000-0000-000000000001",
  "paths": {
    "repo": "$w/repo",
    "hetero_clone": "$w/clone",
    "worktree_parent": "$w/worktrees",
    "state": "$w/state",
    "runs": "$w/runs",
    "briefs": "$w/briefs",
    "dispatch": "$w/bin/dispatch-stub.sh",
    "ticket_run": "$w/bin/ticket-run-stub.sh",
    "lane_log": "$w/runs/lane.log"
  },
  "base": "origin/develop",
  "branch_template": "lane/{short}-{task}",
  "child_template": "{prefix}/{short}-{task}",
  "timeouts": { "wall": "20s", "idle": "10s", "hard": "60s", "closeout": "30s" },
  "dispatch_flags": ["no-campaign"],
  "after_run": "$w/bin/after-run-stub.sh",
  "engines": {
    "alpha": { "runner": "grok", "prefix": "qa", "max_parallel": 1, "fallback": [] }
  }
}
CFG
}

# write_stubs <world> — dispatch/ticket-run/after-run/fleet stubs.
# The dispatch stub's behavior is controlled by DISPATCH_MODE:
#   committed  — writes a commit on the branch, prints a committed result JSON
#   quota      — prints a rate-limited no-commit result JSON (rc 1)
#   dirty      — prints a dirty no-commit result JSON (rc 1)
#   busy       — prints lane_busy (rc 75)
write_stubs() {
  local w="$1"
  cat > "$w/bin/dispatch-stub.sh" <<'STUB'
#!/usr/bin/env bash
# Records the argv the launcher passed; behavior per $DISPATCH_MODE.
set -eu
printf '%s\n' "$@" > "$LANE_TEST_ARGS_FILE"
branch="" base="" task=""
# One parse loop: every flag the launcher passes, including the hook flags.
hook="" hook_tmo=600 lane_runs="" rid="" aid="" tr=""
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) branch="$2"; shift 2 ;;
    --base) base="$2"; shift 2 ;;
    --fleet-task) task="$2"; shift 2 ;;
    --after-run) hook="$2"; shift 2 ;;
    --after-run-timeout) hook_tmo="$2"; shift 2 ;;
    --lane-runs) lane_runs="$2"; shift 2 ;;
    --run-id) rid="$2"; shift 2 ;;
    --attempt-id) aid="$2"; shift 2 ;;
    --after-run-ticket-run) tr="$2"; shift 2 ;;
    *) shift ;;
  esac
done
run_id="${rid:-${LANE_TEST_RUN_ID:-hetero-test-run}}"
attempt="${aid:-${LANE_TEST_ATTEMPT_ID:-attempt-1}}"
runs="${lane_runs:-${LANE_TEST_RUNS_DIR:-$PWD}}"
mode="${DISPATCH_MODE:-committed}"
impl="$runs/$run_id/$attempt/impl.json"
# Real rail refusal shape: the hook runs only when the attempt dir already
# existed at entry (the launcher used to pre-create it). Record that first.
attempt_preexist=0
[ -d "$runs/$run_id/$attempt" ] && attempt_preexist=1
mkdir -p "$runs/$run_id/$attempt"
emit() { printf '{ "status": "%s", "runner": "grok", "model": "grok-4.5", "branch": "%s", "base": "%s", "commit": %s, "error": %s, "run_id": "%s" }\n' \
  "$1" "$branch" "$base" "${2:-null}" "${3:-null}" "$run_id"; }
# The stub IS the dispatcher for hook purposes: it honors the same flags the
# launcher passed (--run-id --attempt-id --lane-runs --after-run
# --after-run-timeout --after-run-ticket-run) and calls the hook exactly once
# per accepted attempt after the result JSON is final and before exit — the
# rail's contract (dispatch-hetero.sh lane_after_run_hook). Early refusals
# (busy) never call it. The receipt the hook path writes is the launcher's
# classification source.
maybe_call_hook() { # $1=class $2=dispatch_rc
  local cls="$1" drc="$2"
  [ -n "$hook" ] && [ -x "$hook" ] || return 0
  local receipt="$lane_runs/$rid/$aid/after-run.json"
  local hook_rc=0
  local tmo_num="${hook_tmo%s}"
  # The hook tree gets the test's tracing env explicitly: setsid+timeout+env
  # start a clean environment, and a hook that dies on an unbound variable
  # would silently skip its own recording.
  setsid timeout -k 10s "${tmo_num:-600}" env \
    LANE_IMPL_JSON="$impl" LANE_BRANCH="$branch" LANE_TICKET="$task" \
    LANE_DISPATCH_RC="$drc" LANE_REPO_ROOT="${LANE_TEST_REPO_ROOT:-/}" LANE_HETERO_CLONE="$LANE_TEST_CLONE" \
    LANE_PREPARED_BRIEF="${LANE_TEST_BRIEF:-/dev/null}" LANE_BASE_SHA="$base" LANE_TICKET_RUN="$tr" \
    LANE_RECEIPT="$receipt" LANE_RUN_ID="$rid" LANE_ATTEMPT_ID="$aid" \
    LANE_ATTEMPT_CLASS="$cls" \
    LANE_TEST_TICKETRUN_ARGS_FILE="${LANE_TEST_TICKETRUN_ARGS_FILE:-/dev/null}" \
    LANE_TEST_OUT_FILE="${LANE_TEST_OUT_FILE:-/dev/null}" \
    LANE_TEST_HOOK_ARGS_FILE="${LANE_TEST_HOOK_ARGS_FILE:-/dev/null}" \
    LANE_TEST_HOOK_ENV_FILE="${LANE_TEST_HOOK_ENV_FILE:-/dev/null}" \
    LANE_TEST_REPO_ROOT="${LANE_TEST_REPO_ROOT:-/}" LANE_TEST_BRIEF="${LANE_TEST_BRIEF:-/dev/null}" \
    "$hook" "$impl" "$branch" "$task" </dev/null >/dev/null 2>&1 || hook_rc=$?
  local hstatus="closeout_ok"
  case "$hook_rc" in 0) ;; 124|137) hstatus="closeout_timeout";; *) hstatus="closeout_failed";; esac
  mkdir -p "$(dirname "$receipt")"
  printf '{ "status": "%s", "closeout_rc": %s, "attempt_class": "%s", "dispatch_rc": %s }\n' \
    "$hstatus" "$hook_rc" "$cls" "$drc" > "$receipt"
}
case "$mode" in
  committed)
    # Deliver a commit on the branch inside the clone (the stub IS the engine).
    git -C "$LANE_TEST_CLONE" checkout -q --detach "$base" 2>/dev/null || true
    git -C "$LANE_TEST_CLONE" checkout -q -b "$branch" 2>/dev/null || true
    echo shipped > "$LANE_TEST_CLONE/deliverable.txt"
    git -C "$LANE_TEST_CLONE" add deliverable.txt
    git -C "$LANE_TEST_CLONE" -c user.name=lane-test -c user.email=t@t commit -q -m "dispatch-hetero(grok): edits on $branch"
    sha=$(git -C "$LANE_TEST_CLONE" rev-parse HEAD)
    printf '%s\n' "$sha" > "$impl"
    emit committed "\"$sha\""
    maybe_call_hook candidate 0
    exit 0
    ;;
  quota)
    printf '%s\n' '{"status":"engine_unavailable","error_category":"rate_limited","commit":null}' > "$impl"
    emit engine_unavailable null '"HTTP 429: rate limit reached, too many requests"'
    maybe_call_hook retryable_no_commit 1
    exit 1
    ;;
  dirty)
    printf '%s\n' '{"status":"dirty","commit":null}' > "$impl"
    emit dirty null '"edits left uncommitted"'
    maybe_call_hook terminal 1
    exit 1
    ;;
  busy)
    printf '{"status":"lane_busy","task":"%s","holder_pid":4242}\n' "$task"
    exit 75
    ;;
  refused)
    # Real rail already_merged: status refused, rc 3, no worker. If the launcher
    # pre-created the attempt dir, cleanup treats it as accepted and writes an
    # unknown receipt (closeout_rc 124) and may call the hook.
    printf '{"status":"refused","reason":"already_merged","fleet_task":"%s"}\n' "$task"
    if [ "$attempt_preexist" = 1 ]; then
      printf '{ "status": "unknown", "closeout_rc": 124, "attempt_class": "unknown", "dispatch_rc": 3 }\n' \
        > "$lane_runs/$rid/$aid/after-run.json"
      maybe_call_hook unknown 3
    fi
    exit 3
    ;;
  precond)
    # Real rail behaviour on a die_precondition under --after-run: no hook, an "unknown"
    # receipt with the sentinel closeout_rc 124, result JSON status precondition_failed.
    # Faithful to the root cause: refuses when its cwd is the intake repo (clone == repo).
    pwd -P > "$(dirname "$LANE_TEST_ARGS_FILE")/pwd.txt"
    printf '{"status":"precondition_failed","error":"stub precondition: %s","dispatcher_called":false,"model_calls":0,"branch":"%s","commit":null}\n' boom "$branch" | tee "$impl"
    mkdir -p "$lane_runs/$rid/$aid"
    printf '{ "status": "unknown", "closeout_rc": 124, "attempt_class": "unknown", "dispatch_rc": 1 }\n' > "$lane_runs/$rid/$aid/after-run.json"
    exit 2
    ;;
esac
STUB
  chmod +x "$w/bin/dispatch-stub.sh"
  cat > "$w/bin/ticket-run-stub.sh" <<'STUB'
#!/usr/bin/env bash
# Records its argv; the test asserts what the adapter passed.
set -eu
printf '%s\n' "$@" > "$LANE_TEST_TICKETRUN_ARGS_FILE"
printf '{"terminal":"dry_run"}\n' > "${LANE_TEST_OUT_FILE:-/dev/null}" 2>/dev/null || true
exit 0
STUB
  chmod +x "$w/bin/ticket-run-stub.sh"
  cat > "$w/bin/after-run-stub.sh" <<'STUB'
#!/usr/bin/env bash
# The fleet adapter stand-in: records the hook contract it received.
set -eu
printf '%s\n' "$@" > "$LANE_TEST_HOOK_ARGS_FILE"
printf '%s\n' "class=${LANE_ATTEMPT_CLASS:-} ticket=${LANE_TICKET:-} branch=${LANE_BRANCH:-}" > "$LANE_TEST_HOOK_ENV_FILE"
# A candidate with a ticket delegates to ticket-run (the real adapter does);
# everything else writes its own receipt line.
if [ "${LANE_ATTEMPT_CLASS:-}" = candidate ] && [ -n "${LANE_TICKET:-}" ]; then
  bash "${LANE_TICKET_RUN:-/bin/true}" --brief "${LANE_PREPARED_BRIEF:-/dev/null}" \
    --fleet-task "$LANE_TICKET" --branch "$LANE_BRANCH" --from-branch "$LANE_BRANCH" \
    --repo-root "${LANE_REPO_ROOT:-/}" ${LANE_BASE_SHA:+--base "$LANE_BASE_SHA"} \
    --out "$LANE_TEST_OUT_FILE" || exit $?
fi
if [ "${LANE_TEST_HOOK_SLEEP:-0}" != 0 ]; then
  sleep "$LANE_TEST_HOOK_SLEEP" &
  echo $! > "${LANE_TEST_HOOK_SLEEP_PID:-/dev/null}"
fi
exit 0
STUB
  chmod +x "$w/bin/after-run-stub.sh"
  # fleet stub: the adapter's child-end calls answer.
  cat > "$w/bin/fleet" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
  chmod +x "$w/bin/fleet"
}

run_lane() { # <world> <engine> [extra args...]
  local w="$1" engine="$2"; shift 2
  local task="${LANE_TASK:-01MA1HY7AEYEPF35RGCFV7XERG}"
  local short="${LANE_SHORT:-smoke}"
  env -i PATH="$w/bin:/usr/bin:/bin:$(dirname "$(command -v node)")" HOME="$HOME" \
    TMPDIR="$w" LANE_TEST_CLONE="$w/clone" LANE_TEST_ARGS_FILE="$w/args.txt" \
    LANE_TEST_REPO_ROOT="$w/repo" LANE_TEST_BRIEF="$w/brief.md" \
    LANE_TEST_HOOK_ARGS_FILE="$w/hook-args.txt" LANE_TEST_HOOK_ENV_FILE="$w/hook-env.txt" \
    LANE_TEST_TICKETRUN_ARGS_FILE="$w/ticketrun-args.txt" LANE_TEST_OUT_FILE="$w/ticketrun-out.json" \
    ${LANE_TEST_TICKETRUN_SEQ:+LANE_TEST_TICKETRUN_SEQ="$LANE_TEST_TICKETRUN_SEQ"} \
    ${LANE_TEST_GROK_MARKER:+GROK_FIXTURE_HELPER="$LANE_TEST_GROK_MARKER"} \
    ${LANE_TEST_SLOT_PROBE_FILE:+LANE_TEST_SLOT_PROBE_FILE="$LANE_TEST_SLOT_PROBE_FILE"} \
    LANE_TEST_STATE="$w/state" \
    LANE_TEST_RUNS_DIR="$w/runs" DISPATCH_MODE="${DISPATCH_MODE:-committed}" \
    LANE_TEST_HOOK_SLEEP="${LANE_TEST_HOOK_SLEEP:-0}" \
    LANE_TEST_HOOK_SLEEP_PID="${LANE_TEST_HOOK_SLEEP_PID:-/dev/null}" \
    bash "$LANE_LAUNCH" --config "$w/config.json" --engine "$engine" \
      --task "$task" --short "$short" --brief "$w/brief.md" "$@" 2>&1
}

# run_lane_real — run_lane for the REAL-rail cases: the same env, but the rail's own
# test-harness knobs are set so the real dispatch-hetero.sh runs hermetically (no
# live settings, no capability store writes, no endpoint pre-probe, no cloud
# fallback, disk guard faked). The grok binary is the world's real executable.
# The launcher runs in the world's CLONE dir: the rail resolves the dispatch clone
# (LANE_HETERO_CLONE, item 11) from its PRE-cd cwd, and in production that cwd IS
# the dispatch clone lane-launch runs from. Running from the world repo instead
# would make the intake repo and the dispatch clone the same directory and the
# rail would (correctly) refuse.
# AUTOPILOT_FAST_ROOT=off: scratch HOME lives under /tmp (or /fast/*/tmp), so
# resolve-repo-placement.js treats it as a sandbox and refuses the default
# /fast/<user> worktree parent (exit 3). The rail maps that to
# "cannot resolve worktree placement" before --worktree-parent is applied.
run_lane_real() {
  local w="$1" engine="$2"; shift 2
  local task="${LANE_TASK:-01MA1HY7AEYEPF35RGCFV7XERG}"
  local short="${LANE_SHORT:-smoke}"
  ( cd "$w/clone" && \
  env -i PATH="$w/bin:/usr/bin:/bin:$(dirname "$(command -v node)")" HOME="$HOME" \
    TMPDIR="$w" LANE_TEST_CLONE="$w/clone" LANE_TEST_ARGS_FILE="$w/args.txt" \
    LANE_TEST_REPO_ROOT="$w/repo" LANE_TEST_BRIEF="$w/brief.md" \
    LANE_TEST_TICKETRUN_ARGS_FILE="$w/ticketrun-args.txt" LANE_TEST_OUT_FILE="$w/ticketrun-out.json" \
    ${LANE_TEST_GROK_MARKER:+GROK_FIXTURE_HELPER="$LANE_TEST_GROK_MARKER"} \
    ${LANE_TEST_SLOT_PROBE_FILE:+LANE_TEST_SLOT_PROBE_FILE="$LANE_TEST_SLOT_PROBE_FILE"} \
    LANE_TEST_STATE="$w/state" \
    LANE_TEST_RUNS_DIR="$w/runs" \
    LANE_PIPE_CONFIG="$w/lane-pipe.env" \
    AUTOPILOT_FAST_ROOT=off \
    AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_DATA_CLASS_LANE_MODE=off \
    AUTOPILOT_NONCLAUDE_HOME_DENY=0 AUTOPILOT_DISPATCH_RUNS_DIR="$w/runs" \
    AUTOPILOT_TICKET_LOCK_DIR="$w/locks" AUTOPILOT_DISPATCH_USAGE=off \
    AUTOPILOT_RUNNER_HOME_FALLBACK=off AUTOPILOT_GROK_EFFORT_PROBE=0 \
    AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_STRIKE_WRITER=off \
    ENGINE_CAPABILITY_DIR="$w/cap-store" AUTOPILOT_HUB_BREAKER=0 \
    AUTOPILOT_LIVE_DIR="$w/livedir" DISPATCH_QUIET=1 DISPATCH_DETACH=0 \
    AUTOPILOT_SETTLE_MS=0 AUTOPILOT_EMPTY_GRACE_MS=0 AUTOPILOT_STABLE_POLLS=1 \
    AUTOPILOT_DISK_GUARD_FAKE_STATFS="$w/disk-guard-fake-statfs.json" \
    AUTOPILOT_FLEET_ADDRESS="testns/build/lane-test" \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$SCRIPTS/lib/test-gitconfig" \
    bash ${LANE_REAL_SCRIPT:-"$LANE_LAUNCH" --config "$w/config.json" --engine "$engine" \
      --task "$task" --short "$short" --brief "$w/brief.md"} "$@" 2>&1 )
}

# write_quota_then_committed_stub <world> — the dispatch stub counts attempts:
# the FIRST is a quota no-commit, every later one delivers a commit on the
# branch. Deterministic (no wall-clock dependence); used by the fallback cases.
write_quota_then_committed_stub() {
  local w="$1"
  cat > "$w/bin/dispatch-stub.sh" <<'STUB'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$@" > "$LANE_TEST_ARGS_FILE"
branch="" task=""
hook="" hook_tmo=600 lane_runs="" rid="" aid="" tr="" base=""
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) branch="$2"; shift 2 ;;
    --fleet-task) task="$2"; shift 2 ;;
    --base) base="$2"; shift 2 ;;
    --after-run) hook="$2"; shift 2 ;;
    --after-run-timeout) hook_tmo="$2"; shift 2 ;;
    --lane-runs) lane_runs="$2"; shift 2 ;;
    --run-id) rid="$2"; shift 2 ;;
    --attempt-id) aid="$2"; shift 2 ;;
    --after-run-ticket-run) tr="$2"; shift 2 ;;
    *) shift ;;
  esac
done
run_id="${rid:-${LANE_TEST_RUN_ID:-hetero-test-run}}"
attempt="${aid:-${LANE_TEST_ATTEMPT_ID:-attempt-1}}"
runs="${lane_runs:-${LANE_TEST_RUNS_DIR:-$PWD}}"
impl="$runs/$run_id/$attempt/impl.json"
mkdir -p "$runs/$run_id/$attempt"
# Same hook contract as the committed stub: one call per accepted attempt.
maybe_call_hook() { # $1=class $2=dispatch_rc
  local cls="$1" drc="$2"
  [ -n "$hook" ] && [ -x "$hook" ] || return 0
  local receipt="$lane_runs/$rid/$aid/after-run.json"
  local hook_rc=0
  local tmo_num="${hook_tmo%s}"
  setsid timeout -k 10s "${tmo_num:-600}" env \
    LANE_IMPL_JSON="$impl" LANE_BRANCH="$branch" LANE_TICKET="$task" \
    LANE_DISPATCH_RC="$drc" LANE_REPO_ROOT="${LANE_TEST_REPO_ROOT:-/}" LANE_HETERO_CLONE="$LANE_TEST_CLONE" \
    LANE_PREPARED_BRIEF="${LANE_TEST_BRIEF:-/dev/null}" LANE_BASE_SHA="$base" LANE_TICKET_RUN="$tr" \
    LANE_RECEIPT="$receipt" LANE_RUN_ID="$rid" LANE_ATTEMPT_ID="$aid" \
    LANE_ATTEMPT_CLASS="$cls" \
    LANE_TEST_TICKETRUN_ARGS_FILE="${LANE_TEST_TICKETRUN_ARGS_FILE:-/dev/null}" \
    LANE_TEST_OUT_FILE="${LANE_TEST_OUT_FILE:-/dev/null}" \
    LANE_TEST_HOOK_ARGS_FILE="${LANE_TEST_HOOK_ARGS_FILE:-/dev/null}" \
    LANE_TEST_HOOK_ENV_FILE="${LANE_TEST_HOOK_ENV_FILE:-/dev/null}" \
    "$hook" "$impl" "$branch" "$task" </dev/null >/dev/null 2>&1 || hook_rc=$?
  local hstatus="closeout_ok"
  case "$hook_rc" in 0) ;; 124|137) hstatus="closeout_timeout";; *) hstatus="closeout_failed";; esac
  mkdir -p "$(dirname "$receipt")"
  printf '{ "status": "%s", "closeout_rc": %s, "attempt_class": "%s", "dispatch_rc": %s }\n' \
    "$hstatus" "$hook_rc" "$cls" "$drc" > "$receipt"
}
# First attempt: quota, no commit. Later attempts: committed.
marker="$runs/.attempt-count"
n=$(cat "$marker" 2>/dev/null || echo 0)
n=$((n + 1)); echo "$n" > "$marker"
if [ "$n" = 1 ]; then
  printf '%s\n' '{"status":"engine_unavailable","error_category":"rate_limited","commit":null}' > "$impl"
  printf '{ "status": "engine_unavailable", "error_category": "rate_limited", "commit": null, "branch": "%s" }\n' "$branch"
  maybe_call_hook retryable_no_commit 1
  exit 1
fi
# Later attempts branch off the CURRENT checkout (the first attempt left the
# clone mid-tree); every attempt starts from the base SHA.
git -C "$LANE_TEST_CLONE" checkout -q --detach "$base" 2>/dev/null || true
git -C "$LANE_TEST_CLONE" checkout -q -b "$branch" 2>/dev/null || true
echo shipped > "$LANE_TEST_CLONE/deliverable.txt"
git -C "$LANE_TEST_CLONE" add deliverable.txt
git -C "$LANE_TEST_CLONE" -c user.name=lane-test -c user.email=t@t commit -q -m "dispatch-hetero(grok): edits on $branch"
sha=$(git -C "$LANE_TEST_CLONE" rev-parse HEAD)
printf '{ "status": "committed", "commit": "%s", "branch": "%s" }\n' "$sha" "$branch"
maybe_call_hook candidate 0
exit 0
STUB
  chmod +x "$w/bin/dispatch-stub.sh"
}

# write_real_dispatch_passthrough <world> <first-engine-key> <second-engine-key> — replaces the
# dispatch STUB with a thin PASSTHROUGH that execs the REAL rail (scripts/dispatch-hetero.sh)
# behind it, logging one argv line per call. This is the item redispatch-test-stub fixture: the
# redispatch test must not stub the contract under test (the hook classification, the no-commit
# closeout result, the lock-release condition), so the quota no-commit and the fallback run go
# through the real dispatch-hetero.sh + the real after-run adapter. The passthrough is NOT a
# fake engine and NOT a fake ps: it is the real dispatcher invoked with the launcher's argv,
# plus a slot probe that records whether the FIRST engine's capacity slot is still held when
# the SECOND engine's attempt starts (the lock-release condition; the same flock(2) primitive
# the launcher itself uses, over the same slot file). Engine behaviour comes from the REAL grok
# binary the rail execs: the double counts its own invocations through a file the test owns
# (quota-shaped failure with no files on the FIRST, a clean commit from the second on). Both
# engines are runner grok, so the probe identifies the attempt by the --model the launcher
# passed (the per-engine model).
write_real_dispatch_passthrough() {
  local w="$1" first="$2" second="$3"
  local first_model second_model
  first_model="$(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String((c.engines[process.argv[2]]||{}).model||""))' "$w/config.json" "$first")"
  second_model="$(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String((c.engines[process.argv[2]]||{}).model||""))' "$w/config.json" "$second")"
  # The holder dump the probe calls: a REAL /proc scan (no fake ps, no PATH shim)
  # written next to the probe output; best-effort, never fails the run.
  cat > "$w/bin/slot-holder-dump.sh" <<DUMP
#!/usr/bin/env bash
# Append every process holding an fd over the first engine's slot files to
# \${DUMP_OUT:-<default>}. Pure /proc readlink scan. Exit 0 always.
out="\${DUMP_OUT:-$w/state/holder-dump.txt}"
{
  echo "=== \$(date -u +%s.%N) probe-time holder dump ==="
  for p in /proc/[0-9]*; do
    pid="\${p##*/}"
    for f in "\$p"/fd/*; do
      t=\$(readlink "\$f" 2>/dev/null) || continue
      case "\$t" in
        */engines/$first/slot*)
          echo "pid=\$pid fd=\${f##*/} comm=\$(cat "\$p/comm" 2>/dev/null) target=\$t"
          ;;
      esac
    done
  done
} >> "\$out" 2>/dev/null
exit 0
DUMP
  chmod +x "$w/bin/slot-holder-dump.sh"
  cat > "$w/bin/dispatch-stub.sh" <<STUB
#!/usr/bin/env bash
# Passthrough to the REAL rail; logs argv; probes the first engine's slot at the second
# engine's attempt start. NOT a stub of the tested contract: the real dispatch-hetero.sh
# runs, classifies, calls the real adapter, and writes the real receipt.
set -eu
# Snapshot the FULL argv before any parsing: the model-probe loop below shifts
# \$@ down, and on this bash build an exec "\$@" after that consumption can pass
# an empty argv to the child (reproduced: shift-loop then exec "\$@" -> empty;
# array snapshot -> intact). The rail must receive the launcher's argv verbatim.
RAIL_ARGS=("\$@")
printf '%s\\n' "\$*" >> "\$LANE_TEST_ARGS_FILE"
# Which engine is this attempt? The launcher passes --model <per-engine model>.
model=""
while [ \$# -gt 0 ]; do
  case "\$1" in
    --model) model="\$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "\$model" = "$second_model" ]; then
  # The SECOND engine's attempt is starting: is the FIRST engine's slot still held?
  # Two traps, both reproduced in the debug harness:
  #  1. This passthrough INHERITS the launcher's open fds (the slot fd included —
  #     the launcher holds it across the dispatch call). An inherited fd over the
  #     slot file keeps its open file description alive, so ANY probe from this
  #     shell or its children reads "held" even after the launcher released.
  #     Close every inherited fd over the slot file BEFORE the rail starts.
  #  2. The probe itself must run in a FRESH process (env -i): a probe child of
  #     this shell would inherit whatever fds are still open here.
  for _f in /proc/\$\$/fd/*; do
    _t=\$(readlink "\$_f" 2>/dev/null)
    case "\$_t" in
      */engines/$first/slot.*) _n=\${_f##*/}; eval "exec \$_n>&-" ;;
    esac
  done
  # Holder dump at probe time (best effort): who still references the slot files.
  DUMP_OUT="\$LANE_TEST_STATE/holder-dump.txt" bash "$w/bin/slot-holder-dump.sh" 2>/dev/null || true
  probe_script="\$LANE_TEST_STATE/slot-probe.sh"
  cat > "\$probe_script" <<'PROBE'
#!/usr/bin/env bash
# \$1 = slot file. Exit 0 = released, 1 = held, 2 = missing.
slot="\$1"
[ -f "\$slot" ] || exit 2
exec 9>"\$slot"
if flock -n 9; then exit 0; fi
exit 1
PROBE
  chmod +x "\$probe_script"
  probe_out=""
  probe_rc=0
  env -i PATH="/usr/bin:/bin" bash "\$probe_script" "\$LANE_TEST_STATE/engines/$first/slot.1" || probe_rc=\$?
  case "\$probe_rc" in
    0) probe_out="released" ;;
    2) probe_out="missing" ;;
    *) probe_out="held" ;;
  esac
  printf '%s\\n' "\$probe_out" >> "\$LANE_TEST_SLOT_PROBE_FILE"
fi
exec bash "$SCRIPTS/dispatch-hetero.sh" "\${RAIL_ARGS[@]}"
STUB
  chmod +x "$w/bin/dispatch-stub.sh"
}

# --- Case 1: happy path — committed candidate reaches the adapter, run ends, events land.
w=$(make_world happy)
write_config "$w"
write_stubs "$w"
rc=0
out=$(run_lane "$w" alpha) || rc=$?
run_id=$(ls "$w/runs" | grep -v lane.log | head -1)
if [ "$rc" = 0 ] && [ -f "$w/runs/$run_id/events.jsonl" ] && grep -q '"event":"end"' "$w/runs/$run_id/events.jsonl"; then
  pass "happy path: run end event + rc 0"
else
  fail "happy path: rc=$rc out=$out"
fi
if [ -f "$w/hook-args.txt" ] && grep -q candidate "$w/hook-env.txt"; then
  pass "happy path: adapter saw candidate class"
else
  fail "happy path: adapter contract missing (hook-env: $(cat "$w/hook-env.txt" 2>/dev/null))"
fi
# The adapter delegates candidates to ticket-run --from-branch (item: closeout path).
if [ -f "$w/ticketrun-args.txt" ] && grep -qx -- '--from-branch' "$w/ticketrun-args.txt"; then
  pass "happy path: candidate delegated to ticket-run --from-branch"
else
  fail "happy path: ticket-run not called with --from-branch ($(cat "$w/ticketrun-args.txt" 2>/dev/null))"
fi
# Receipt: the run receipt carries the resolved config (reproduction independence).
if [ -f "$w/runs/$run_id/run.json" ]; then
  pass "happy path: run receipt written"
else
  fail "happy path: run receipt missing"
fi

# --- Case 2: lane_busy is a rejection, never an attempt.
# The launcher must surface the refusal as exit 75 (nothing dispatched,
# retryable later), judged by the result JSON status — not exit 0.
w=$(make_world busy)
write_config "$w"
write_stubs "$w"
rc=0
# set +e: the suite runs under set -eu; a failing launcher rc must be
# captured, not abort the capture (|| rc=$? is only reached with -e off).
set +e
out=$(DISPATCH_MODE=busy run_lane "$w" alpha 2>&1)
rc=$?
set -e
if [ "$rc" = 75 ] && printf '%s' "$out" | grep -q lane_busy; then
  pass "lane_busy: rc 75 with lane_busy"
else
  fail "lane_busy: rc=$rc out=$out"
fi
run_id=$(ls "$w/runs" | grep -v lane.log | head -1 || true)
if [ -n "$run_id" ] && grep -q '"event":"rejected"' "$w/runs/$run_id/events.jsonl" 2>/dev/null \
  && ! grep -q '"event":"start"' "$w/runs/$run_id/events.jsonl" 2>/dev/null; then
  pass "lane_busy: rejected event, no start fabricated"
else
  fail "lane_busy: event stream wrong (run_id=$run_id)"
fi
if [ ! -f "$w/hook-args.txt" ]; then
  pass "lane_busy: no hook call"
else
  fail "lane_busy: hook was called on a refusal"
fi

# --- Case 2b: dispatch refused (already_merged, rc 3, no worker) is a rejection.
# Must not call after-run, must not write a closeout_failed/unknown marker.
w=$(make_world refused)
write_config "$w"
write_stubs "$w"
rc=0
set +e
out=$(DISPATCH_MODE=refused run_lane "$w" alpha 2>&1)
rc=$?
set -e
run_id=$(ls "$w/runs" | grep -v lane.log | head -1 || true)
marker=0
if [ -n "$run_id" ] && grep -R -l -E '"status": "(closeout_failed|unknown)"' "$w/runs/$run_id" >/dev/null 2>&1; then
  marker=1
fi
if [ "$rc" = 2 ] && [ -n "$run_id" ] \
  && grep -q '"event":"rejected"' "$w/runs/$run_id/events.jsonl" 2>/dev/null \
  && ! grep -q '"event":"start"' "$w/runs/$run_id/events.jsonl" 2>/dev/null \
  && [ ! -f "$w/hook-args.txt" ] && [ "$marker" = 0 ] \
  && ! printf '%s' "$out" | grep -q closeout_failed; then
  pass "refused already_merged: rejected event, exit 2, no hook, no closeout_failed marker"
else
  fail "refused already_merged: rc=$rc marker=$marker hook=$( [ -f "$w/hook-args.txt" ] && echo yes || echo no ) out=$out events=$(cat "$w/runs/$run_id/events.jsonl" 2>/dev/null)"
fi
# Negative control: a mutant that treats refused as an accepted attempt writes
# closeout_failed (the pre-fix shape). Built after the green case by stripping
# the refused-rejection arm; skipped here until that arm exists — the live red
# of this case on the unfixed launcher is the first witness.

# --- Case 3 (item 1): quota no-commit -> ordered fallback within the run.
# The dispatch stub counts attempts: the FIRST is a quota no-commit, later
# ones deliver a commit — deterministic, no wall-clock dependence.
w=$(make_world fallback)
write_config "$w"
write_stubs "$w"
# A second engine with a fallback chain alpha -> beta.
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.engines.beta = { runner: "codex", prefix: "qb", max_parallel: 1, fallback: [] };
  c.engines.alpha.fallback = ["beta"];
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$w/config.json"
write_quota_then_committed_stub "$w"
rc=0
out=$(run_lane "$w" alpha) || rc=$?
# Both attempts share ONE run_id (plan: supervisor keeps the same run_id).
runs_seen=$(ls "$w/runs" | grep -c '^lane-' || true)
attempt_dirs=$(find "$w/runs" -maxdepth 2 -name 'a[0-9]*' -type d 2>/dev/null | wc -l)
if [ "$runs_seen" = 1 ] && [ "$attempt_dirs" -ge 2 ]; then
  pass "item 1: one run_id, two attempts (quota then committed fallback)"
else
  fail "item 1: runs=$runs_seen attempts=$attempt_dirs out=$out"
fi
# Events: start once, attempt twice, end once.
ev_file=$(find "$w/runs" -name events.jsonl | head -1)
starts=$(grep -c '"event":"start"' "$ev_file" 2>/dev/null || echo 0)
attempts=$(grep -c '"event":"attempt"' "$ev_file" 2>/dev/null || echo 0)
ends=$(grep -c '"event":"end"' "$ev_file" 2>/dev/null || echo 0)
if [ "$starts" = 1 ] && [ "$attempts" -ge 2 ] && [ "$ends" = 1 ]; then
  pass "item 1: events start=1 attempt>=2 end=1"
else
  fail "item 1: events start=$starts attempt=$attempts end=$ends"
fi

# --- Case 3c (fleet 01MA5P31X7ZBGZS5WVABSE8FGR): the child lease closed at run end is the one OPENED
# at start. alpha (prefix gk, the kimi route) opens gk-*; the quota no-commit falls back to beta
# (prefix a3b), which reloads CHILD_ID/engine. The end call must still close gk-* / alpha.
w=$(make_world childpersist)
write_config "$w"
write_stubs "$w"
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.engines.alpha.prefix = "gk";
  c.engines.beta = { runner: "codex", prefix: "a3b", max_parallel: 1, fallback: [] };
  c.engines.alpha.fallback = ["beta"];
  c.seat = "fixture-seat"; c.session = "00000000-0000-0000-0000-000000000001";
  c.lifecycle_adapter = process.argv[2];
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$w/config.json" "$w/bin/lifecycle-stub.sh"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "%s/lifecycle.log"\n' "$w" > "$w/bin/lifecycle-stub.sh"
chmod +x "$w/bin/lifecycle-stub.sh"
write_quota_then_committed_stub "$w"
rc=0
out=$(run_lane "$w" alpha) || rc=$?
start_child=$(grep '^start ' "$w/lifecycle.log" 2>/dev/null | sed -n 's/.*--child \([^ ]*\).*/\1/p' | head -1)
end_child=$(grep '^end ' "$w/lifecycle.log" 2>/dev/null | sed -n 's/.*--child \([^ ]*\).*/\1/p' | head -1)
end_engine=$(grep '^end ' "$w/lifecycle.log" 2>/dev/null | sed -n 's/.*--engine \([^ ]*\).*/\1/p' | head -1)
case "$start_child" in gk/*) ;; *) start_child="" ;; esac
if [ -n "$start_child" ] && [ "$end_child" = "$start_child" ] && [ "$end_engine" = alpha ]; then
  pass "child persistence: end closes the opened lease ($start_child, engine alpha) after a fallback attempt"
else
  fail "child persistence: start=$start_child end=$end_child engine=$end_engine log=$(cat "$w/lifecycle.log" 2>/dev/null)"
fi

# --- Case 4 (item 7 negative control): ticket-run must NOT run before the
# second engine starts. With quota on attempt 1, ticket-run stays at zero
# calls until a committed candidate exists; the quota attempt's adapter
# writes a skipped receipt WITHOUT ticket-run.
w=$(make_world ordering)
write_config "$w"
write_stubs "$w"
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.engines.beta = { runner: "codex", prefix: "qb", max_parallel: 1, fallback: [] };
  c.engines.alpha.fallback = ["beta"];
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$w/config.json"
# ticket-run stub records EVERY call with a sequence marker.
cat > "$w/bin/ticket-run-stub.sh" <<'STUB'
#!/usr/bin/env bash
set -eu
n_file="$LANE_TEST_TICKETRUN_SEQ"
n=$(cat "$n_file" 2>/dev/null || echo 0)
n=$((n + 1)); echo "$n" > "$n_file"
printf '%s\n' "call=$n argv=$*" >> "$LANE_TEST_TICKETRUN_ARGS_FILE"
exit 0
STUB
chmod +x "$w/bin/ticket-run-stub.sh"
write_quota_then_committed_stub "$w"
out=$(LANE_TEST_TICKETRUN_SEQ="$w/tr-seq" run_lane "$w" alpha) || true
tr_calls=$(cat "$w/tr-seq" 2>/dev/null || echo 0)
if [ "$tr_calls" -ge 1 ]; then
  pass "item 7: ticket-run called only for the committed candidate ($tr_calls call(s))"
else
  fail "item 7: ticket-run never called"
fi
# Negative control witness: with a quota-only run (no committed fallback),
# ticket-run must stay at ZERO calls. Every attempt is quota: the run must
# end fallback_exhausted with NO ticket-run call.
w2=$(make_world ordering-neg)
write_config "$w2"
write_stubs "$w2"
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.engines.alpha.fallback = [];
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$w2/config.json"
cat > "$w2/bin/dispatch-stub.sh" <<'STUB'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$@" > "$LANE_TEST_ARGS_FILE"
branch="" task=""
hook="" hook_tmo=600 lane_runs="" rid="" aid="" tr="" base=""
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) branch="$2"; shift 2 ;;
    --fleet-task) task="$2"; shift 2 ;;
    --base) base="$2"; shift 2 ;;
    --after-run) hook="$2"; shift 2 ;;
    --after-run-timeout) hook_tmo="$2"; shift 2 ;;
    --lane-runs) lane_runs="$2"; shift 2 ;;
    --run-id) rid="$2"; shift 2 ;;
    --attempt-id) aid="$2"; shift 2 ;;
    --after-run-ticket-run) tr="$2"; shift 2 ;;
    *) shift ;;
  esac
done
impl="$lane_runs/$rid/$aid/impl.json"
mkdir -p "$(dirname "$impl")"
printf '%s\n' '{"status":"engine_unavailable","error_category":"rate_limited","commit":null}' > "$impl"
printf '{ "status": "engine_unavailable", "error_category": "rate_limited", "commit": null }\n'
# The rail's contract: even a quota attempt is ACCEPTED, so the hook runs once
# and classifies retryable_no_commit — the launcher skips ticket-run on it.
hook_rc=0
setsid timeout -k 10s "${hook_tmo%s}" env \
  LANE_IMPL_JSON="$impl" LANE_BRANCH="$branch" LANE_TICKET="$task" \
  LANE_DISPATCH_RC=1 LANE_REPO_ROOT="${LANE_TEST_REPO_ROOT:-/}" LANE_HETERO_CLONE="$LANE_TEST_CLONE" \
  LANE_PREPARED_BRIEF="${LANE_TEST_BRIEF:-/dev/null}" LANE_BASE_SHA="$base" LANE_TICKET_RUN="$tr" \
  LANE_RECEIPT="$lane_runs/$rid/$aid/after-run.json" LANE_RUN_ID="$rid" LANE_ATTEMPT_ID="$aid" \
  LANE_ATTEMPT_CLASS=retryable_no_commit \
  "$hook" "$impl" "$branch" "$task" </dev/null >/dev/null 2>&1 || hook_rc=$?
mkdir -p "$(dirname "$impl")"
printf '{ "status": "closeout_ok", "closeout_rc": %s, "attempt_class": "retryable_no_commit", "dispatch_rc": 1 }\n' "$hook_rc" > "$lane_runs/$rid/$aid/after-run.json"
exit 1
STUB
chmod +x "$w2/bin/dispatch-stub.sh"
rc=0
out=$(LANE_TEST_TICKETRUN_SEQ="$w2/tr-seq" run_lane "$w2" alpha) || rc=$?
if [ ! -f "$w2/tr-seq" ]; then
  pass "item 7 negative control: quota-only run never calls ticket-run (rc=$rc)"
else
  fail "item 7 negative control: ticket-run called on a quota-only run"
fi

# --- Case 4b (item redispatch-test-stub): the REAL rail behind lane-launch — a quota
# no-commit on the first engine, then the fallback engine, through the REAL
# dispatch-hetero.sh + the REAL after-run adapter. Nothing under test is stubbed:
# the hook classification comes from the rail's own classify, the receipt is the
# rail's, and the lock-release condition is probed with the same flock primitive
# the launcher uses. The grok binary the rail execs is a REAL executable whose
# behaviour is keyed on a marker file (quota-shaped failure with no files while
# the marker exists; a clean commit once it is removed) — not a fake ps, not a
# PATH shim, no recursion.
w=$(make_world realredispatch)
write_config "$w"
write_stubs "$w"
# Two grok engines with distinct models (the passthrough probe keys on --model);
# alpha falls back to beta. The models differ so the probe can tell the attempts.
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.engines.alpha = { runner: "grok", model: "grok-4.5-lane-a", prefix: "qa", max_parallel: 1, fallback: ["beta"] };
  c.engines.beta = { runner: "grok", model: "grok-4.5-lane-b", prefix: "qb", max_parallel: 1, fallback: [] };
  c.after_run = "'"$SCRIPTS"'/lane-pipe/after-run.sh";
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$w/config.json"
# The REAL grok binary the rail execs: marker-driven. Marker present -> quota-shaped
# failure, no files (the rail classifies rate_limited/engine_unavailable, no commit).
# Marker absent -> a clean commit in the worktree. The behaviour file path reaches the
# worker through GROK_FIXTURE_HELPER (the grok test-fixture seam in the rail's worker
# env allowlist): the worker spawn is `env -i` + allowlist, so a bare LANE_TEST_* var
# would never arrive. Not a fake ps, not a PATH shim: the real executable, driven by a
# file the test owns.
cat > "$w/bin/grok" <<'GROK'
#!/usr/bin/env bash
set -eu
counter="${GROK_FIXTURE_HELPER:-}"
n=0
if [ -n "$counter" ] && [ -f "$counter" ]; then
  n="$(cat "$counter" 2>/dev/null || echo 0)"
  case "$n" in (*[!0-9]*|'') n=0 ;; esac
  n=$((n + 1))
  printf '%s\n' "$n" > "$counter"
fi
if [ "$n" -eq 1 ]; then
  printf 'HTTP 429: rate limit reached, too many requests\n' >&2
  exit 1
fi
echo shipped-from-the-lane-fixture > deliverable.txt
exit 0
GROK
chmod +x "$w/bin/grok"
# The counter file IS the behaviour state: the double quota-fails its FIRST
# invocation and commits from the second on. The test never has to reach between
# attempts (the rail worker is env -i; the state lives in the file, not in env).
printf '0\n' > "$w/grok-calls"
write_real_dispatch_passthrough "$w" alpha beta
rc=0
out=$(LANE_TEST_GROK_MARKER="$w/grok-calls" LANE_TEST_SLOT_PROBE_FILE="$w/slot-probe.txt" \
  run_lane_real "$w" alpha) || rc=$?
# (1) The REAL receipt classifies the first attempt retryable_no_commit and the run
# ends with the fallback's committed candidate.
run_id=$(ls "$w/runs" | grep '^lane-' | head -1)
attempt_dirs=$(find "$w/runs/$run_id" -maxdepth 1 -name 'a[0-9]*' -type d 2>/dev/null | wc -l)
first_receipt="$w/runs/$run_id/$(ls "$w/runs/$run_id" | grep '^a[0-9]*' | head -1)/after-run.json"
first_class=""
[ -f "$first_receipt" ] && first_class="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.attempt_class||""))}catch{}' "$first_receipt" 2>/dev/null || true)"
if [ "$attempt_dirs" -ge 2 ] && [ "$first_class" = "retryable_no_commit" ]; then
  pass "redispatch-test-stub: real rail receipt class retryable_no_commit on the quota attempt (attempts=$attempt_dirs)"
else
  fail "redispatch-test-stub: attempts=$attempt_dirs first_class='$first_class' rc=$rc out=$out"
fi
# (2) The first engine's slot was RELEASED before the second engine's attempt started.
probe="$(cat "$w/slot-probe.txt" 2>/dev/null | head -1)"
if [ "$probe" = "released" ]; then
  pass "redispatch-test-stub: first engine slot released before the second engine's slot"
else
  fail "redispatch-test-stub: slot probe='$probe' (expected released)"
fi
# (2b) The REAL adapter's own verdicts (the dispatcher receipt records closeout only):
# the quota attempt is a SUCCESSFUL skipped receipt; the fallback candidate is verified
# and delegated to ticket-run. This is the no-stub proof that the real closeout path ran.
second_dir="$w/runs/$run_id/$(ls "$w/runs/$run_id" | grep '^a[0-9]*' | tail -1)"
first_adapter="$w/runs/$run_id/$(ls "$w/runs/$run_id" | grep '^a[0-9]*' | head -1)/after-run.json.adapter.json"
second_adapter="$second_dir/after-run.json.adapter.json"
first_ad_status="" second_ad_status=""
[ -f "$first_adapter" ] && first_ad_status="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.status||""))}catch{}' "$first_adapter" 2>/dev/null || true)"
[ -f "$second_adapter" ] && second_ad_status="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.status||""))}catch{}' "$second_adapter" 2>/dev/null || true)"
tr_calls=""
[ -f "$w/ticketrun-args.txt" ] && tr_calls="$(grep -c -- '--from-branch' "$w/ticketrun-args.txt" 2>/dev/null || true)"
tr_calls="${tr_calls:-0}"
if [ "$first_ad_status" = "skipped" ] && [ "$second_ad_status" = "ok" ] && [ "$tr_calls" -ge 1 ]; then
  pass "redispatch-test-stub: real adapter skipped the quota attempt, closed the candidate, ticket-run called ($tr_calls)"
else
  fail "redispatch-test-stub: adapter1='$first_ad_status' adapter2='$second_ad_status' ticket-run=$tr_calls"
fi
# (3) The second engine's --runner reached the real rail (argv log, per call).
second_runner=""
if [ -f "$w/args.txt" ]; then
  second_runner="$(grep -c -- "--runner grok" "$w/args.txt" 2>/dev/null || true)"
  second_runner="${second_runner:-0}"
fi
if [ "$second_runner" -ge 2 ]; then
  pass "redispatch-test-stub: second engine dispatched with its own --runner (calls=$second_runner)"
else
  fail "redispatch-test-stub: --runner grok calls=$second_runner (expected >=2)"
fi
# (4) Negative control: with the fallback queue EMPTY, the same quota attempt must NOT
# redispatch — the run ends fallback_exhausted with ONE attempt and NO second slot probe.
# The end event's terminal token is checked too: rc=4 alone is shared with
# terminal_unknown, so the token is what distinguishes "exhausted, stop" from "unknown".
w2=$(make_world realredispatch-neg)
write_config "$w2"
write_stubs "$w2"
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.engines.alpha = { runner: "grok", model: "grok-4.5-lane-a", prefix: "qa", max_parallel: 1, fallback: [] };
  c.after_run = "'"$SCRIPTS"'/lane-pipe/after-run.sh";
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$w2/config.json"
cp "$w/bin/grok" "$w2/bin/grok"
printf '0\n' > "$w2/grok-calls"
write_real_dispatch_passthrough "$w2" alpha alpha-neg-second
rc=0
out=$(LANE_TEST_GROK_MARKER="$w2/grok-calls" LANE_TEST_SLOT_PROBE_FILE="$w2/slot-probe.txt" \
  run_lane_real "$w2" alpha) || rc=$?
neg_attempts=$(find "$w2/runs" -maxdepth 2 -name 'a[0-9]*' -type d 2>/dev/null | wc -l)
neg_probe="$(cat "$w2/slot-probe.txt" 2>/dev/null | head -1)"
neg_run=$(ls "$w2/runs" 2>/dev/null | grep '^lane-' | head -1)
neg_terminal=""
if [ -n "$neg_run" ] && [ -f "$w2/runs/$neg_run/events.jsonl" ]; then
  neg_terminal="$(node -e 'try{for(const l of require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n")){const e=JSON.parse(l);if(e.event==="end")process.stdout.write(String(e.terminal||""))}}catch{}' "$w2/runs/$neg_run/events.jsonl" 2>/dev/null || true)"
fi
if [ "$rc" = 4 ] && [ "$neg_attempts" = 1 ] && [ -z "$neg_probe" ] && [ "$neg_terminal" = "fallback_exhausted" ]; then
  pass "redispatch-test-stub negative control: empty fallback queue does not redispatch (rc=$rc attempts=$neg_attempts probe='$neg_probe' terminal=$neg_terminal)"
else
  fail "redispatch-test-stub negative control: rc=$rc attempts=$neg_attempts probe='$neg_probe' terminal='$neg_terminal' out=$out"
fi

# --- Case 4c (01MAZZKQ): ticket-run rc=5 (hot_path, merge waits for the train) is a
# deferred closeout — no closeout_failed marker, the next run of the same task and
# branch is admitted, the implementation worktree stays. rc=1 (red) is the control:
# closeout_failed, and the next run is refused. Real rail + real adapter.
for tr_rc in 5 1; do
  w=$(make_world "trrc$tr_rc")
  write_config "$w"
  write_stubs "$w"
  node -e '
    const fs = require("fs");
    const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    c.engines.alpha = { runner: "grok", model: "grok-4.5-lane-a", prefix: "qa", max_parallel: 1, fallback: [] };
    c.after_run = "'"$SCRIPTS"'/lane-pipe/after-run.sh";
    fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
  ' "$w/config.json"
  printf '#!/usr/bin/env bash\necho shipped > deliverable.txt\nexit 0\n' > "$w/bin/grok"
  chmod +x "$w/bin/grok"
  printf '#!/usr/bin/env bash\nexit %s\n' "$tr_rc" > "$w/bin/ticket-run-stub.sh"
  write_real_dispatch_passthrough "$w" alpha alpha-no-second
  rc=0
  out=$(run_lane_real "$w" alpha) || rc=$?
  run_id=$(ls "$w/runs" | grep '^lane-' | head -1)
  att=$(find "$w/runs/$run_id" -maxdepth 1 -name 'a[0-9]*' -type d | head -1)
  receipt_status=$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).status||""))}catch{}' "$att/after-run.json")
  adapter=$(cat "$att/after-run.json.adapter.json" 2>/dev/null || true)
  impl_wt=$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.path||j.worktree||""))}catch{}' "$att/impl.json")
  rc2=0
  out2=$(run_lane_real "$w" alpha) || rc2=$?
  refused=no
  printf '%s' "$out2" | grep -q 'refusing a new attempt' && refused=yes
  if [ "$tr_rc" = 5 ]; then
    if [ "$rc" = 0 ] && [ "$receipt_status" = closeout_ok ] && [ "$refused" = no ] \
      && printf '%s' "$adapter" | grep -q '"status":"deferred"' \
      && printf '%s' "$adapter" | grep -q '"reason":"hot_path"' \
      && [ -n "$impl_wt" ] && [ -d "$impl_wt" ]; then
      pass "ticket-run rc=5: deferred (hot_path), worktree kept, next dispatch admitted"
    else
      fail "ticket-run rc=5: rc=$rc receipt=$receipt_status refused=$refused wt=$impl_wt adapter=$adapter out=$out out2=$out2"
    fi
  else
    if [ "$rc" = 3 ] && [ "$receipt_status" = closeout_failed ] && [ "$refused" = yes ] \
      && printf '%s' "$adapter" | grep -q '"status":"failed_ticket_run"'; then
      pass "ticket-run rc=1: still closeout_failed, next dispatch refused"
    else
      fail "ticket-run rc=1: rc=$rc receipt=$receipt_status refused=$refused adapter=$adapter out=$out out2=$out2"
    fi
  fi
done

# --- Case 5: config refusal — unknown field refuses before any dispatch.
w=$(make_world badcfg)
write_config "$w"
write_stubs "$w"
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.bogus_field = 1;
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$w/config.json"
rc=0
out=$(run_lane "$w" alpha) || rc=$?
if [ "$rc" = 2 ] && ! ls "$w/runs" | grep -q '^lane-'; then
  pass "config refusal: unknown field refuses (rc=$rc), no run created"
else
  fail "config refusal: rc=$rc out=$out"
fi

# --- Case 6: item 8 — seat required only when lifecycle_adapter is set.
w=$(make_world seat)
write_config "$w"
write_stubs "$w"
# Without lifecycle_adapter: dropping seat must still validate.
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  delete c.seat;
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$w/config.json"
rc=0
out=$(node "$SCRIPTS/lib/lane-config.js" validate --file "$w/config.json" >/dev/null 2>&1) || rc=$?
if [ "$rc" = 0 ]; then
  pass "item 8: seat optional without lifecycle_adapter"
else
  fail "item 8: seat wrongly required without lifecycle_adapter (rc=$rc)"
fi
# With lifecycle_adapter: dropping seat must refuse.
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.lifecycle_adapter = "/bin/true";
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$w/config.json"
rc=0
out=$(node "$SCRIPTS/lib/lane-config.js" validate --file "$w/config.json" 2>/dev/null) || rc=$?
if [ "$rc" = 2 ] && printf '%s' "$out" | grep -q 'seat'; then
  pass "item 8: seat required with lifecycle_adapter"
else
  fail "item 8: seat not enforced with lifecycle_adapter (rc=$rc out=$out)"
fi

# --- Case 7: lane-event watcher — end-without-start / duplicate errors, and
# a start-without-end must NOT match (item: watcher never assumes completion).
w=$(make_world events)
ev="$w/events.jsonl"
node "$LANE_EVENT" append --file "$ev" --event start run_id=r1 task=t1 short=s1 engine=e1 >/dev/null
verdict=$(node "$LANE_EVENT" match --run-id r1 --file "$ev" 2>/dev/null) || true
if printf '%s' "$verdict" | grep -q '"status":"unknown"' && printf '%s' "$verdict" | grep -q '"matched":false'; then
  pass "events: start without end matches unknown (never completed)"
else
  fail "events: unknown verdict wrong: $verdict"
fi
node "$LANE_EVENT" append --file "$ev" --event end run_id=r1 task=t1 short=s1 engine=e1 impl_status=committed dispatch_rc=0 terminal=committed closeout_rc=0 >/dev/null
verdict=$(node "$LANE_EVENT" match --run-id r1 --file "$ev" 2>/dev/null) || true
if printf '%s' "$verdict" | grep -q '"matched":true' && printf '%s' "$verdict" | grep -q '"status":"end"'; then
  pass "events: end matches after start+end"
else
  fail "events: end verdict wrong: $verdict"
fi
# Negative control: a changed event word or run_id must NOT match.
rc=0
verdict=$(node "$LANE_EVENT" match --run-id r2 --file "$ev" 2>/dev/null) || rc=$?
if [ "$rc" = 2 ] && printf '%s' "$verdict" | grep -q 'run_id_not_found'; then
  pass "events negative control: unknown run_id errors (rc=2)"
else
  fail "events negative control: rc=$rc verdict=$verdict"
fi

# --- Case 8 (MUST-FIX manual-restart-open): a closeout_failed/unknown marker of the SAME
# task+branch REFUSES a new run (no new run_id minted); another task's marker does not.
# Hand-crafted marker: runs/lane-<run>/<attempt>/after-run.json with status closeout_failed
# plus the attempt's result.stdout carrying the recorded branch (the attribution source).
w=$(make_world manualrestart)
write_config "$w"
write_stubs "$w"
task="01MA1HY7AEYEPF35RGCFV7XERG"
short="smoke"
branch="lane/${short}-${task}"   # what expand() produces from branch_template "lane/{short}-{task}"
run_dir="$w/runs/lane-20251218T000000Z-4242"
att_dir="$run_dir/a1"
mkdir -p "$att_dir"
printf '{ "status": "closeout_failed", "closeout_rc": 1, "attempt_class": "candidate" }\n' > "$att_dir/after-run.json"
printf '{ "status": "committed", "runner": "grok", "model": "grok-4.5", "branch": "%s", "base": "x", "commit": null, "error": null }\n' "$branch" > "$att_dir/result.stdout"
rc=0
out=$(LANE_TASK="$task" run_lane "$w" alpha) || rc=$?
# Refusal: exit 2, the marker run's tree untouched, and NO new lane-* run dir minted.
runs_now=$(find "$w/runs" -maxdepth 1 -name 'lane-*' -type d | wc -l)
if [ "$rc" = 2 ] && [ "$runs_now" = 1 ] && grep -q 'manual handling required' <<<"$out"; then
  pass "item manual-restart-open: same-task closeout_failed marker refuses a new run (rc=$rc)"
else
  fail "item manual-restart-open: rc=$rc runs=$runs_now out=$out"
fi
# Negative control: the OLD comparison (recorded branch vs the UNEXPANDED template) never
# matches, so the marker was skipped and a new run was minted. Reproduce with a mutant
# launcher: same world state, mutant in a copied tree.
mut="$TOP/manualrestart-mut"
mkdir -p "$mut"
cp "$SCRIPTS/lane-launch.sh" "$mut/lane-launch.sh"
ln -s "$SCRIPTS/lib" "$mut/lib"
MUT_LAUNCH="$mut/lane-launch.sh" node <<'NODE'
'use strict';
const fs = require('fs');
const p = process.env.MUT_LAUNCH;
let s = fs.readFileSync(p, 'utf8');
const fixed = [
  '  rbtpl="$(expand "$tpl")"',
  '  btpl="${btpl//\\{short\\}/$SHORT}"; btpl="${btpl//\\{task\\}/$TASK}"; btpl="${btpl//\\{run_id\\}/}"',
  '  [ -n "$rbtpl" ] || rbtpl="$tpl"',
  '  short="${rbtpl%%\\{*}"          # the EXPANDED branch\'s literal prefix',
].join('\n');
if (!s.includes(fixed)) { process.stderr.write('mutation anchor not found\n'); process.exit(1); }
// Replace the fixed expansion block with the OLD one: prefix taken from the RAW
// template, no rbtpl anywhere.
const old = [
  '  btpl="${btpl//\\{short\\}/$SHORT}"; btpl="${btpl//\\{task\\}/$TASK}"; btpl="${btpl//\\{run_id\\}/}"',
  '  short="${tpl%%\\{*}"          # the template\'s literal prefix: "lane/" for lane/{short}-{task}"',
].join('\n');
s = s.replace(fixed, old);
// The case arms compare against $tpl again, not $rbtpl.
const armOld = '    "$rbtpl"|"$rbtpl"-*) return 0 ;;';
const armNew = '    "$tpl"|"$tpl"-*) return 0 ;;';
if (!s.includes(armOld)) { process.stderr.write('case-arm anchor not found\n'); process.exit(1); }
s = s.replace(armOld, armNew);
fs.writeFileSync(p, s);
NODE
if [ $? -ne 0 ]; then
  fail "item manual-restart-open negative control: mutant build failed"
else
  rc=0
  out=$(env -i PATH="$w/bin:/usr/bin:/bin:$(dirname "$(command -v node)")" HOME="$HOME" \
    TMPDIR="$w" LANE_TEST_CLONE="$w/clone" LANE_TEST_ARGS_FILE="$w/args.txt" \
    LANE_TEST_REPO_ROOT="$w/repo" LANE_TEST_BRIEF="$w/brief.md" \
    LANE_TEST_HOOK_ARGS_FILE="$w/hook-args.txt" LANE_TEST_HOOK_ENV_FILE="$w/hook-env.txt" \
    LANE_TEST_TICKETRUN_ARGS_FILE="$w/ticketrun-args.txt" LANE_TEST_OUT_FILE="$w/ticketrun-out.json" \
    LANE_TEST_STATE="$w/state" LANE_TEST_RUNS_DIR="$w/runs" DISPATCH_MODE=committed \
    bash "$mut/lane-launch.sh" --config "$w/config.json" --engine alpha \
      --task "$task" --short "$short" --brief "$w/brief.md" 2>&1) || rc=$?
  # The mutant skips the marker: it mints a NEW run and dispatches (the red witness — the
  # fixed launcher above refused).
  runs_after_mut=$(find "$w/runs" -maxdepth 1 -name 'lane-*' -type d | wc -l)
  if [ "$runs_after_mut" -gt 1 ]; then
    pass "item manual-restart-open negative control: the old unexpanded comparison skips the marker and mints a new run (runs=$runs_after_mut, rc=$rc)"
  else
    fail "item manual-restart-open negative control: mutant did NOT mint a new run (runs=$runs_after_mut rc=$rc out=$out)"
  fi
fi

# --- Case 9 (MUST-FIX receipt-clobber): ticket-run rc!=0 must still leave a VALID
# adapter receipt: after-run.json.adapter.json JSON.parse-able with ticket_run_rc=<rc>
# and status failed_ticket_run. The leading comma used to be dropped -> invalid JSON.
w=$(make_world ticketfail)
write_config "$w"
write_stubs "$w"
# ticket-run stub exits 3 (a terminal failure keeps its own --out state; the adapter
# reports failed_ticket_run WITHOUT re-dispatching).
cat > "$w/bin/ticket-run-stub.sh" <<'STUB'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$@" > "${LANE_TEST_TICKETRUN_ARGS_FILE:-/dev/null}"
printf '{"terminal":"dry_run"}\n' > "${LANE_TEST_OUT_FILE:-/dev/null}" 2>/dev/null || true
exit 3
STUB
chmod +x "$w/bin/ticket-run-stub.sh"
# Run the REAL adapter in HOOK mode directly (the same env block the rail's hook passes),
# class candidate with a verified commit on the branch, ticket-run fails rc 3.
task="01MA1HY7AEYEPF35RGCFV7XERG"
branch="lane/smoke-$task"
git -C "$w/clone" checkout -q -b "$branch" 2>/dev/null || true
echo receipt-clobber > "$w/clone/deliverable.txt"
git -C "$w/clone" add deliverable.txt
git -C "$w/clone" -c user.name=lane-test -c user.email=t@t commit -q -m "dispatch-hetero(grok): edits on $branch"
sha="$(git -C "$w/clone" rev-parse HEAD)"
# The closing repo must see the commit: fetch the branch (the adapter does this itself
# when the commit is missing, but make it deterministic: push via fetch into repo).
git -C "$w/repo" fetch -q "$w/clone" "refs/heads/${branch}:refs/heads/${branch}" 2>/dev/null || true
base="$(git -C "$w/repo" rev-parse origin/develop)"
impl="$w/runs/lane-x/a1/impl.json"
mkdir -p "$(dirname "$impl")"
printf '{ "status": "committed", "branch": "%s", "commit": "%s" }\n' "$branch" "$sha" > "$impl"
receipt="$w/runs/lane-x/a1/after-run.json"
rc=0
env -i PATH="$w/bin:/usr/bin:/bin:$(dirname "$(command -v node)")" HOME="$HOME" TMPDIR="$w" \
  LANE_PIPE_CONFIG="$w/lane-pipe.env" \
  LANE_IMPL_JSON="$impl" LANE_BRANCH="$branch" LANE_TICKET="$task" \
  LANE_DISPATCH_RC=1 LANE_REPO_ROOT="$w/repo" LANE_HETERO_CLONE="$w/clone" \
  LANE_PREPARED_BRIEF="$w/brief.md" LANE_BASE_SHA="$base" LANE_TICKET_RUN="$w/bin/ticket-run-stub.sh" \
  LANE_RECEIPT="$receipt" LANE_RUN_ID="lane-x" LANE_ATTEMPT_ID="a1" \
  LANE_ATTEMPT_CLASS="candidate" \
  bash "$SCRIPTS/lane-pipe/after-run.sh" "$impl" "$branch" "$task" >/dev/null 2>&1 || rc=$?
adapter="$receipt.adapter.json"
ad_status="" ad_trrc="" ad_ok=0
if [ -f "$adapter" ]; then
  parsed="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.status+" "+String(j.ticket_run_rc))}catch(e){process.stdout.write("UNPARSEABLE")}' "$adapter" 2>/dev/null)" || parsed="UNPARSEABLE"
  if [ "$parsed" != "UNPARSEABLE" ]; then
    ad_ok=1
    ad_status="${parsed%% *}"
    ad_trrc="${parsed##* }"
  fi
fi
if [ "$rc" = 1 ] && [ "$ad_ok" = 1 ] && [ "$ad_status" = "failed_ticket_run" ] && [ "$ad_trrc" = 3 ]; then
  pass "item receipt-clobber: ticket-run rc=3 leaves a valid adapter receipt (status=$ad_status ticket_run_rc=$ad_trrc, adapter rc=$rc)"
else
  fail "item receipt-clobber: adapter_rc=$rc ok=$ad_ok status='$ad_status' tr_rc='$ad_trrc' content=$(cat "$adapter" 2>/dev/null)"
fi
# Negative control: the OLD write (no leading comma) must produce UNPARSEABLE JSON —
# witness red on a mutant adapter copy. The mutant lands NEXT TO the real adapter
# (lane-pipe/): after-run.sh sources common.sh from its own dirname and common.sh
# derives AP from the same dirname, so a copy in another tree resolves a different
# AP and would not exercise the real write path. The fixed receipt is moved aside
# first so the mutant cannot be judged on it.
mv "$adapter" "$adapter.fixed-witness"
mut_adapter="$SCRIPTS/lane-pipe/.after-run-clobber-negctl.$$.sh"
cp "$SCRIPTS/lane-pipe/after-run.sh" "$mut_adapter"
chmod +x "$mut_adapter"
MUT_ADAPTER="$mut_adapter" node <<'NODE'
'use strict';
const fs = require('fs');
const p = process.env.MUT_ADAPTER;
const s = fs.readFileSync(p, 'utf8');
// The fixed line carries the leading comma; the mutant drops it (the OLD shape).
const fixed = 'write_receipt failed_ticket_run ",\\"ticket_run_rc\\":$tr_rc"';
const old = 'write_receipt failed_ticket_run "\\"ticket_run_rc\\":$tr_rc"';
if (!s.includes(fixed)) { process.stderr.write('comma-fix anchor not found\n'); process.exit(1); }
fs.writeFileSync(p, s.replace(fixed, old));
NODE
mut_build_rc=$?
if [ $mut_build_rc -ne 0 ]; then
  rm -f "$mut_adapter"
  fail "item receipt-clobber negative control: mutant build failed"
else
  rc=0
  env -i PATH="$w/bin:/usr/bin:/bin:$(dirname "$(command -v node)")" HOME="$HOME" TMPDIR="$w" \
    LANE_PIPE_CONFIG="$w/lane-pipe.env" \
    LANE_IMPL_JSON="$impl" LANE_BRANCH="$branch" LANE_TICKET="$task" \
    LANE_DISPATCH_RC=1 LANE_REPO_ROOT="$w/repo" LANE_HETERO_CLONE="$w/clone" \
    LANE_PREPARED_BRIEF="$w/brief.md" LANE_BASE_SHA="$base" LANE_TICKET_RUN="$w/bin/ticket-run-stub.sh" \
    LANE_RECEIPT="$receipt" LANE_RUN_ID="lane-x" LANE_ATTEMPT_ID="a1" \
    LANE_ATTEMPT_CLASS="candidate" \
    bash "$mut_adapter" "$impl" "$branch" "$task" >/dev/null 2>&1 || rc=$?
  rm -f "$mut_adapter"
  if [ -f "$adapter" ] && ! node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$adapter" 2>/dev/null; then
    pass "item receipt-clobber negative control: the old no-comma write yields unparseable JSON (red on the mutant)"
  else
    fail "item receipt-clobber negative control: mutant receipt parsed anyway (rc=$rc content=$(cat "$adapter" 2>/dev/null))"
  fi
  # Restore the fixed witness for the record.
  mv -f "$adapter.fixed-witness" "$adapter" 2>/dev/null || true
fi

# --- kimi engine cases (Fleet-Task 01MA5N8HHNY3RAA59AJC8Q92BC) ---------------------------------------
# A kimi world: the config carries a runner-kimi engine with model_by_size (the model
# mapping lives in the config, never in the launcher), a fleet stub answering `task show`
# with a configurable size, and paths.engine_stats. The dispatch stub records the argv AND
# the env the launcher gave it, so the `--kimi-bin <binary>` pass-through (and the absence
# of any local-allow env leak) are assertable.
# set_clone_origin <clone> <repo> <slug> — the clone's origin URL becomes the GitHub slug the
# kimi repo gate reads, while git still fetches from the local repo (url.insteadOf).
set_clone_origin() {
  git -C "$1" config remote.origin.url "https://github.com/$3"
  git -C "$1" config "url.$2.insteadOf" "https://github.com/$3"
}
write_kimi_world() {
  local w="$1"
  # make_world echoes the world path (for `w=$(make_world ...)`); this wrapper's caller
  # already has it, so swallow the echo — otherwise it leaks into the test log.
  make_world "$w" >/dev/null
  set_clone_origin "$w/clone" "$w/repo" "${KIMI_WORLD_SLUG:-cookys/autopilot}"
  write_config "$w"
  write_stubs "$w"
  node -e '
    const fs = require("fs");
    const w = process.argv[1];
    const c = JSON.parse(fs.readFileSync(w + "/config.json", "utf8"));
    c.paths.engine_stats = w + "/state/engine-stats.jsonl";
    c.engines.kimi = {
      runner: "kimi", prefix: "qk", max_parallel: 3,
      model_by_size: { XS: "kimi-for-coding", S: "kimi-for-coding", M: "k3.1-pro", L: "k3.1-pro", XL: "k3.1-pro" },
      fallback: []
    };
    fs.writeFileSync(w + "/config.json", JSON.stringify(c, null, 2));
  ' "$w"
  # fleet stub: `task show` prints a JSON with the size from LANE_TEST_FLEET_SIZE (default M);
  # every call is appended to LANE_TEST_FLEET_ARGS_FILE so child start/end are assertable.
  # `child` calls ALSO append their timestamp to LANE_TEST_FLEET_CHILD_SEQ_FILE (the
  # child-start ordering witness: nanosecond clock, one line per call).
  cat > "$w/bin/fleet" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${LANE_TEST_FLEET_ARGS_FILE:-/dev/null}"
if [ "$1" = "child" ] && [ -n "${LANE_TEST_FLEET_CHILD_SEQ_FILE:-}" ]; then
  printf '%s %s\n' "$(date -u +%s%N)" "$*" >> "$LANE_TEST_FLEET_CHILD_SEQ_FILE"
fi
if [ "$1" = "task" ] && [ "$2" = "show" ]; then
  printf '{"task_id":"%s","size":"%s"}\n' "${3:-}" "${LANE_TEST_FLEET_SIZE:-M}"
  exit 0
fi
exit 0
STUB
  chmod +x "$w/bin/fleet"
  # dispatch stub: record the launcher's argv and env for this attempt (the --kimi-bin
  # pass-through and the no-local-allow-env-leak assertions).
  cat > "$w/bin/dispatch-stub.sh" <<'STUB'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$@" > "$LANE_TEST_ARGS_FILE"
printf 'kimi_local_allow=%s\n' "${AUTOPILOT_KIMI_LOCAL_ALLOW:-unset}" > "$LANE_TEST_ENV_FILE"
branch=""; base=""; task=""
hook=""; hook_tmo=600; lane_runs=""; rid=""; aid=""; tr=""
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) branch="$2"; shift 2 ;;
    --base) base="$2"; shift 2 ;;
    --fleet-task) task="$2"; shift 2 ;;
    --after-run) hook="$2"; shift 2 ;;
    --after-run-timeout) hook_tmo="$2"; shift 2 ;;
    --lane-runs) lane_runs="$2"; shift 2 ;;
    --run-id) rid="$2"; shift 2 ;;
    --attempt-id) aid="$2"; shift 2 ;;
    --after-run-ticket-run) tr="$2"; shift 2 ;;
    *) shift ;;
  esac
done
run_id="${rid:-x}"; attempt="${aid:-a1}"
runs="${lane_runs:-$PWD}"
impl="$runs/$run_id/$attempt/impl.json"
mkdir -p "$runs/$run_id/$attempt"
maybe_call_hook() {
  local cls="$1" drc="$2"
  [ -n "$hook" ] && [ -x "$hook" ] || return 0
  local receipt="$lane_runs/$rid/$aid/after-run.json"
  local hook_rc=0
  local tmo_num="${hook_tmo%s}"
  setsid timeout -k 10s "${tmo_num:-600}" env \
    LANE_IMPL_JSON="$impl" LANE_BRANCH="$branch" LANE_TICKET="$task" \
    LANE_DISPATCH_RC="$drc" LANE_REPO_ROOT="${LANE_TEST_REPO_ROOT:-/}" LANE_HETERO_CLONE="$LANE_TEST_CLONE" \
    LANE_PREPARED_BRIEF="${LANE_TEST_BRIEF:-/dev/null}" LANE_BASE_SHA="$base" LANE_TICKET_RUN="$tr" \
    LANE_RECEIPT="$receipt" LANE_RUN_ID="$rid" LANE_ATTEMPT_ID="$aid" \
    LANE_ATTEMPT_CLASS="$cls" \
    LANE_TEST_TICKETRUN_ARGS_FILE="${LANE_TEST_TICKETRUN_ARGS_FILE:-/dev/null}" \
    LANE_TEST_OUT_FILE="${LANE_TEST_OUT_FILE:-/dev/null}" \
    LANE_TEST_HOOK_ARGS_FILE="${LANE_TEST_HOOK_ARGS_FILE:-/dev/null}" \
    LANE_TEST_HOOK_ENV_FILE="${LANE_TEST_HOOK_ENV_FILE:-/dev/null}" \
    "$hook" "$impl" "$branch" "$task" </dev/null >/dev/null 2>&1 || hook_rc=$?
  local hstatus="closeout_ok"
  case "$hook_rc" in 0) ;; 124|137) hstatus="closeout_timeout";; *) hstatus="closeout_failed";; esac
  mkdir -p "$(dirname "$receipt")"
  printf '{ "status": "%s", "closeout_rc": %s, "attempt_class": "%s", "dispatch_rc": %s }\n' "$hstatus" "$hook_rc" "$cls" "$drc" > "$receipt"
}
case "${DISPATCH_MODE:-committed}" in
  busy)
    # lane_busy refusal: the launcher's early exit (no commit, no hook).
    printf '{"status":"lane_busy","task":"%s","holder_pid":4242}\n' "$task"
    exit 0 ;;
  quota)
    # First attempt only: a retryable no-commit (the launcher falls back and re-dispatches).
    if [ ! -e "$runs/$run_id/.quota-seen" ]; then
      : > "$runs/$run_id/.quota-seen"
      printf '%s\n' '{"status":"engine_unavailable","error_category":"rate_limited","commit":null}' > "$impl"
      printf '{ "status": "engine_unavailable", "runner": "kimi", "branch": "%s", "base": "%s", "commit": null, "error": "HTTP 429: rate limit reached, too many requests" }\n' "$branch" "$base"
      maybe_call_hook retryable_no_commit 1
      exit 1
    fi ;;
esac
git -C "$LANE_TEST_CLONE" checkout -q --detach "$base" 2>/dev/null || true
git -C "$LANE_TEST_CLONE" checkout -q -b "$branch" 2>/dev/null || true
echo shipped > "$LANE_TEST_CLONE/deliverable.txt"
git -C "$LANE_TEST_CLONE" add deliverable.txt
git -C "$LANE_TEST_CLONE" -c user.name=lane-test -c user.email=t@t commit -q -m "dispatch(kimi): edits on $branch"
sha=$(git -C "$LANE_TEST_CLONE" rev-parse HEAD)
printf '%s\n' "$sha" > "$impl"
printf '{ "status": "committed", "runner": "kimi", "branch": "%s", "base": "%s", "commit": "%s" }\n' "$branch" "$base" "$sha"
maybe_call_hook candidate 0
exit 0
STUB
  chmod +x "$w/bin/dispatch-stub.sh"
}

# run_kimi <world> <engine> [extra args...] — like run_lane but with the fleet-stub env
# knobs (LANE_TEST_FLEET_SIZE, LANE_TEST_FLEET_ARGS_FILE, LANE_TEST_ENV_FILE) and a PATH
# that includes the world's bin (the fleet stub).
run_kimi() {
  local w="$1" engine="$2"; shift 2
  local task="${LANE_TASK:-01MA1HY7AEYEPF35RGCFV7XERG}"
  local short="${LANE_SHORT:-smoke}"
  env -i PATH="$w/bin:/usr/bin:/bin:$(dirname "$(command -v node)")" HOME="$HOME" \
    TMPDIR="$w" LANE_TEST_CLONE="$w/clone" LANE_TEST_ARGS_FILE="$w/args.txt" \
    LANE_TEST_ENV_FILE="$w/env.txt" \
    LANE_TEST_REPO_ROOT="$w/repo" LANE_TEST_BRIEF="$w/brief.md" \
    LANE_TEST_HOOK_ARGS_FILE="$w/hook-args.txt" LANE_TEST_HOOK_ENV_FILE="$w/hook-env.txt" \
    LANE_TEST_TICKETRUN_ARGS_FILE="$w/ticketrun-args.txt" LANE_TEST_OUT_FILE="$w/ticketrun-out.json" \
    LANE_TEST_FLEET_ARGS_FILE="$w/fleet-args.txt" \
    ${LANE_TEST_FLEET_CHILD_SEQ_FILE:+LANE_TEST_FLEET_CHILD_SEQ_FILE="$LANE_TEST_FLEET_CHILD_SEQ_FILE"} \
    LANE_TEST_STATE="$w/state" \
    LANE_TEST_RUNS_DIR="$w/runs" DISPATCH_MODE="${DISPATCH_MODE:-committed}" \
    ${LANE_TEST_FLEET_SIZE:+LANE_TEST_FLEET_SIZE="$LANE_TEST_FLEET_SIZE"} \
    ${LANE_TEST_FLEET_SEAT:+FLEET_SEAT="$LANE_TEST_FLEET_SEAT"} \
    ${LANE_TEST_FLEET_SESSION:+FLEET_SESSION="$LANE_TEST_FLEET_SESSION"} \
    bash "$LANE_LAUNCH" --config "$w/config.json" --engine "$engine" \
      --task "$task" --short "$short" --brief "$w/brief.md" "$@" 2>&1
}

# --- Case kimi-a: size S -> kimi-for-coding, M -> k3.1-pro (the config mapping, not the launcher).
w=$(make_world kimimodel)
write_kimi_world "$w"
rc=0
out=$(LANE_SHORT=kisizeS run_kimi "$w" kimi --size S) || rc=$?
model_s="$(grep -A1 -- '--model' "$w/args.txt" | tail -1)"
if [ "$rc" = 0 ] && [ "$model_s" = "kimi-for-coding" ]; then
  pass "kimi model_by_size: size S -> kimi-for-coding"
else
  fail "kimi model_by_size S: rc=$rc model='$model_s' out=$out"
fi
# M via the fleet-task read (no --size, config has no size): the launcher reads
# `fleet task show <id> --json` and picks the M model.
rm -rf "$w/runs"/* 2>/dev/null
rm -f "$w/args.txt" "$w/env.txt"
git -C "$w/clone" checkout -q --detach origin/develop 2>/dev/null || true
git -C "$w/clone" branch -D lane/kisizeS-01MA1HY7AEYEPF35RGCFV7XERG >/dev/null 2>&1 || true
rc=0
out=$(LANE_SHORT=kisizeM LANE_TEST_FLEET_SIZE=M run_kimi "$w" kimi) || rc=$?
model_m="$(grep -A1 -- '--model' "$w/args.txt" | tail -1)"
if [ "$rc" = 0 ] && [ "$model_m" = "k3.1-pro" ]; then
  pass "kimi model_by_size: no --size, fleet size M -> k3.1-pro"
else
  fail "kimi model_by_size M: rc=$rc model='$model_m' out=$out"
fi

# Config top-level size beats the fleet read (MUST-FIX kimi-config-size-skipped): config
# size=S, fleet says M, no --size -> the S model. Negative control: with the config-size
# read removed the fleet M wins and this goes red.
rm -rf "$w/runs"/* 2>/dev/null
rm -f "$w/args.txt" "$w/env.txt"
git -C "$w/clone" checkout -q --detach origin/develop 2>/dev/null || true
git -C "$w/clone" branch -D lane/kisizeC-01MA1HY7AEYEPF35RGCFV7XERG >/dev/null 2>&1 || true
node -e 'const fs=require("fs");const f=process.argv[1]+"/config.json";const c=JSON.parse(fs.readFileSync(f,"utf8"));c.size="S";fs.writeFileSync(f,JSON.stringify(c,null,2))' "$w"
rc=0
out=$(LANE_SHORT=kisizeC LANE_TEST_FLEET_SIZE=M run_kimi "$w" kimi) || rc=$?
model_c="$(grep -A1 -- '--model' "$w/args.txt" | tail -1)"
if [ "$rc" = 0 ] && [ "$model_c" = "kimi-for-coding" ]; then
  pass "kimi config size S beats fleet size M -> kimi-for-coding"
else
  fail "kimi config-size precedence: rc=$rc model='$model_c' out=$out"
fi

# --- Case kimi-b (concurrency): the 4th concurrent k3.1-pro lane is refused.
# max_parallel=3 slots under engines/<key>/; a 4th lane-launch of the SAME engine key
# contends for the SAME slot files (one shared state dir) and ends fallback_capacity_timeout
# (rc 4) once the closeout deadline passes without a free slot.
w=$(make_world kimiconc)
write_kimi_world "$w"
# A second world sharing the SAME state dir (slots) but its own repo/clone/runs dirs.
w2="$TOP/kimiconc2"
mkdir -p "$w2"/{repo,clone,runs,briefs,worktrees,bin,livedir,locks,cap-store}
chmod 700 "$w2/locks"
git -C "$w2/repo" init -q -b develop
git -C "$w2/repo" config user.name lane-test; git -C "$w2/repo" config user.email t@t
git -C "$w2/repo" commit -q --allow-empty -m base
git -C "$w2/repo" update-ref refs/remotes/origin/develop HEAD
git -C "$w2/clone" init -q -b develop
git -C "$w2/clone" config user.name lane-test; git -C "$w2/clone" config user.email t@t
git -C "$w2/clone" remote add origin "$w2/repo"
set_clone_origin "$w2/clone" "$w2/repo" cookys/autopilot
git -C "$w2/clone" commit -q --allow-empty -m base
git -C "$w2/clone" update-ref refs/remotes/origin/develop HEAD
printf 'Make a small clean update.\n' > "$w2/brief.md"
cp "$w/bin/"* "$w2/bin/" 2>/dev/null || true
# write_config for THIS world (paths point at w2), then repoint state/engine_stats at the
# shared world's state so both contend for the same engines/kimi/slot.* files.
cat > "$w2/config.json" <<CFG
{
  "schema": 1,
  "seat": "fixture-seat",
  "session": "00000000-0000-0000-0000-000000000001",
  "paths": {
    "repo": "$w2/repo",
    "hetero_clone": "$w2/clone",
    "worktree_parent": "$w2/worktrees",
    "state": "$w/state",
    "runs": "$w2/runs",
    "briefs": "$w2/briefs",
    "engine_stats": "$w/state/engine-stats.jsonl",
    "dispatch": "$w2/bin/dispatch-stub.sh",
    "ticket_run": "$w2/bin/ticket-run-stub.sh",
    "lane_log": "$w2/runs/lane.log"
  },
  "base": "origin/develop",
  "branch_template": "lane/{short}-{task}",
  "child_template": "{prefix}/{short}-{task}",
  "timeouts": { "wall": "20s", "idle": "10s", "hard": "60s", "closeout": "30s" },
  "dispatch_flags": ["no-campaign"],
  "after_run": "$w2/bin/after-run-stub.sh",
  "engines": {
    "kimi": {
      "runner": "kimi", "prefix": "qk", "max_parallel": 3,
      "model_by_size": { "XS": "kimi-for-coding", "S": "kimi-for-coding", "M": "k3.1-pro", "L": "k3.1-pro", "XL": "k3.1-pro" },
      "fallback": []
    }
  }
}
CFG
# Hold all 3 engine slots from outside (flock on slot.1..3 of the shared state), then the
# 4th lane-launch must not acquire within the closeout deadline and end fallback_capacity_timeout.
# The holders sleep longer than the closeout window (30s in the test config).
mkdir -p "$w/state/engines/kimi"
hold_pids=()
for slot in 1 2 3; do
  (
    exec 8>"$w/state/engines/kimi/slot.$slot"
    flock 8
    sleep 45
  ) &
  hold_pids+=($!)
done
sleep 1
rc=0
out=$(env -i PATH="$w2/bin:/usr/bin:/bin:$(dirname "$(command -v node)")" HOME="$HOME" \
  TMPDIR="$w2" LANE_TEST_CLONE="$w2/clone" LANE_TEST_ARGS_FILE="$w2/args.txt" \
  LANE_TEST_ENV_FILE="$w2/env.txt" \
  LANE_TEST_REPO_ROOT="$w2/repo" LANE_TEST_BRIEF="$w2/brief.md" \
  LANE_TEST_HOOK_ARGS_FILE="$w2/hook-args.txt" LANE_TEST_HOOK_ENV_FILE="$w2/hook-env.txt" \
  LANE_TEST_TICKETRUN_ARGS_FILE="$w2/ticketrun-args.txt" LANE_TEST_OUT_FILE="$w2/ticketrun-out.json" \
  LANE_TEST_FLEET_ARGS_FILE="$w2/fleet-args.txt" \
  LANE_TEST_STATE="$w2/state" LANE_TEST_RUNS_DIR="$w2/runs" DISPATCH_MODE=committed \
  LANE_TEST_FLEET_SIZE=S \
  bash "$LANE_LAUNCH" --config "$w2/config.json" --engine kimi \
    --task 01MAKIMICONC4000000000000000 --short conc4 --brief "$w2/brief.md" --size S 2>&1) || rc=$?
for p in "${hold_pids[@]}"; do kill "$p" 2>/dev/null || true; done
wait 2>/dev/null || true
if [ "$rc" = 4 ]; then
  pass "kimi concurrency: 4th lane refused while 3 slots held (rc=$rc fallback_capacity_timeout)"
else
  fail "kimi concurrency: rc=$rc out=$out"
fi

# --- Case kimi-c: a second lane of the SAME task refuses (task lane lock).
w=$(make_world kimilock)
write_kimi_world "$w"
task="01MAKIMILock00000000000000"
mkdir -p "$w/state/tasks"
(
  exec 9>"$w/state/tasks/$task.lock"
  flock 9
  sleep 8
) &
holder=$!
sleep 1
rc=0
out=$(LANE_TASK="$task" LANE_SHORT=locktest LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S) || rc=$?
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null || true
if [ "$rc" = 2 ] && printf '%s' "$out" | grep -q 'already has a live lane'; then
  pass "kimi task lock: second lane of the same task refuses (rc=$rc)"
else
  fail "kimi task lock: rc=$rc out=$out"
fi
# Negative control: a DIFFERENT task is not blocked by the held lock.
rc=0
out=$(LANE_TASK=01MAKIMIDIFF000000000000000 LANE_SHORT=diffok LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S) || rc=$?
if [ "$rc" = 0 ]; then
  pass "kimi task lock: a different task runs unblocked"
else
  fail "kimi task lock negative: rc=$rc out=$out"
fi

# --- Case kimi-bin (Fleet-Task 01MA5N8HHNY3RAA59AJC8Q92BC): a runner-kimi engine whose
# config entry carries `binary` reaches the LOCAL kimi CLI. A broker-less host has no
# socket, so without this pass-through the dispatch can only die_precondition on the
# missing broker path ("kimi broker path missing: ..."). The fake dispatch stub records
# argv; the kimi CLI itself is never called.
#
# arg_value <argv-file> <flag> — the value on the line AFTER <flag>, or the literal
# <ABSENT> when the flag is not in the argv at all. Reading a value by position means a
# missing flag cannot silently compare equal to the wanted path.
arg_value() { # $1=argv file $2=flag
  local f="$1" flag="$2" found=""
  # grep -A1 prints a `--` group separator between matches, so the value is line 3
  # when a separator precedes it; take the last line instead of a fixed index.
  found="$(grep -A1 -x -F -- "$flag" "$f" 2>/dev/null | tail -n 1)" || true
  printf '%s' "${found:-<ABSENT>}"
}
KIMI_BIN_FAKE="$TOP/kimibin-fake-cli"
printf '#!/usr/bin/env bash\nexit 0\n' > "$KIMI_BIN_FAKE"
chmod +x "$KIMI_BIN_FAKE"

# Positive: a runner-kimi engine under a key that is NOT literally "kimi" carries
# `binary`, and the dispatch argv must still carry `--kimi-bin <that path>`. The key is
# `kmoon` on purpose: the launcher's generic `--<key>-bin` spelling would emit
# `--kmoon-bin` (a flag no runner accepts), so this case goes red unless the kimi runner
# is special-cased onto `--kimi-bin`.
w=$(make_world kimibin)
write_kimi_world "$w"
node -e '
  const fs = require("fs");
  const f = process.argv[1] + "/config.json";
  const c = JSON.parse(fs.readFileSync(f, "utf8"));
  c.engines.kmoon = { ...c.engines.kimi, binary: process.argv[2] };
  fs.writeFileSync(f, JSON.stringify(c, null, 2));
' "$w" "$KIMI_BIN_FAKE"
rc=0
out=$(LANE_SHORT=kibinpos LANE_TEST_FLEET_SIZE=S run_kimi "$w" kmoon --size S) || rc=$?
kimi_bin_seen="$(arg_value "$w/args.txt" "--kimi-bin")"
if [ "$rc" = 0 ] && [ "$kimi_bin_seen" = "$KIMI_BIN_FAKE" ]; then
  pass "kimi binary: runner-kimi engine (key kmoon) -> dispatch argv has --kimi-bin $KIMI_BIN_FAKE"
else
  fail "kimi binary: rc=$rc seen='$kimi_bin_seen' want='$KIMI_BIN_FAKE' out=$out"
fi
# The launcher no longer injects the local-allow env: the dispatch env must not carry it.
if [ "$(cat "$w/env.txt" 2>/dev/null)" = "kimi_local_allow=unset" ]; then
  pass "kimi binary: no AUTOPILOT_KIMI_LOCAL_ALLOW injected into the dispatch env"
else
  fail "kimi binary env leak: env.txt='$(cat "$w/env.txt" 2>/dev/null)'"
fi

# Negative control: the SAME kmoon engine with `binary` removed dispatches WITHOUT
# --kimi-bin (it stays on the broker arm). A launcher that always adds --kimi-bin fails
# here; one that never adds it fails the case above.
rm -rf "$w/runs"/* 2>/dev/null
rm -f "$w/args.txt" "$w/env.txt"
git -C "$w/clone" checkout -q --detach origin/develop 2>/dev/null || true
git -C "$w/clone" branch -D lane/kibinnobin-01MA1HY7AEYEPF35RGCFV7XERG >/dev/null 2>&1 || true
node -e '
  const fs = require("fs");
  const f = process.argv[1] + "/config.json";
  const c = JSON.parse(fs.readFileSync(f, "utf8"));
  delete c.engines.kmoon.binary;
  fs.writeFileSync(f, JSON.stringify(c, null, 2));
' "$w"
rc=0
out=$(LANE_SHORT=kibinnobin LANE_TEST_FLEET_SIZE=S run_kimi "$w" kmoon --size S) || rc=$?
kimi_bin_absent="$(arg_value "$w/args.txt" "--kimi-bin")"
if [ "$rc" = 0 ] && [ "$kimi_bin_absent" = "<ABSENT>" ]; then
  pass "kimi binary negative control: no engine binary -> dispatch argv has no --kimi-bin"
else
  fail "kimi binary negative: rc=$rc seen='$kimi_bin_absent' out=$out"
fi

# Schema: `binary` must be an absolute path. A relative one is refused with the field
# named (rc != 0); the absolute path validates. The config carries a size so the
# model_by_size size rule does not mask the binary verdict.
node -e '
  const fs = require("fs");
  const f = process.argv[1] + "/config.json";
  const c = JSON.parse(fs.readFileSync(f, "utf8"));
  c.size = "S";
  c.engines.kimi.binary = "relative/kimi";
  fs.writeFileSync(f, JSON.stringify(c, null, 2));
' "$w"
rc=0
out=$(node "$LANE_CONFIG" validate --file "$w/config.json" --engine kimi 2>&1) || rc=$?
if [ "$rc" != 0 ] && printf '%s' "$out" | grep -q 'binary'; then
  pass "lane-config: engines.<key>.binary relative path refused"
else
  fail "lane-config relative binary: rc=$rc out=$out"
fi
node -e '
  const fs = require("fs");
  const f = process.argv[1] + "/config.json";
  const c = JSON.parse(fs.readFileSync(f, "utf8"));
  c.engines.kimi.binary = process.argv[2];
  fs.writeFileSync(f, JSON.stringify(c, null, 2));
' "$w" "$KIMI_BIN_FAKE"
rc=0
out=$(node "$LANE_CONFIG" validate --file "$w/config.json" --engine kimi 2>&1) || rc=$?
if [ "$rc" = 0 ]; then
  pass "lane-config: engines.<key>.binary absolute path accepted"
else
  fail "lane-config absolute binary: rc=$rc out=$out"
fi

# --- Case kimi-d: fleet child start/end carry the environment identity; without it they
# are skipped with a warning and the dispatch still proceeds.
w=$(make_world kimichild)
write_kimi_world "$w"
rm -rf "$w/runs"/* 2>/dev/null
rc=0
out=$(LANE_SHORT=childenv LANE_TEST_FLEET_SIZE=S LANE_TEST_FLEET_SEAT=seat-from-env LANE_TEST_FLEET_SESSION=11111111-2222-3333-4444-555555555555 run_kimi "$w" kimi --size S) || rc=$?
child_start=$(grep -c '^child start' "$w/fleet-args.txt" 2>/dev/null || true)
child_end=$(grep -c '^child end' "$w/fleet-args.txt" 2>/dev/null || true)
seat_seen="$(grep -o -- '--seat [^ ]*' "$w/fleet-args.txt" 2>/dev/null | head -1)"
if [ "$rc" = 0 ] && [ "$child_start" = 1 ] && [ "$child_end" = 1 ] && [ "$seat_seen" = "--seat seat-from-env" ]; then
  pass "kimi child events: start+end with env identity ($seat_seen)"
else
  fail "kimi child events: rc=$rc start=$child_start end=$child_end seat='$seat_seen' out=$out"
fi
# No identity (no FLEET_SEAT/FLEET_SESSION, config seat/session removed): skipped, still dispatches.
w2=$(make_world kimichild2)
write_kimi_world "$w2"
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1] + "/config.json", "utf8"));
  delete c.seat; delete c.session;
  fs.writeFileSync(process.argv[1] + "/config.json", JSON.stringify(c, null, 2));
' "$w2"
rm -rf "$w2/runs"/* 2>/dev/null
rc=0
out=$(LANE_SHORT=childnoenv LANE_TEST_FLEET_SIZE=S run_kimi "$w2" kimi --size S) || rc=$?
skipped="$(grep -c 'child_event_skipped' "$w2/runs/lane.log" 2>/dev/null || true)"
dispatched="$(ls "$w2/runs" 2>/dev/null | grep -c '^lane-' || true)"
# A skipped start does not fire fleet end (one-to-one pair), so one skip line
# is the contract: start skipped, end stays silent.
if [ "$rc" = 0 ] && [ "$skipped" -ge 1 ] && [ "$dispatched" -ge 1 ]; then
  pass "kimi child events: no identity -> skipped with warning, dispatch proceeds (skipped=$skipped runs=$dispatched)"
else
  fail "kimi child events no-identity: rc=$rc skipped=$skipped runs=$dispatched out=$out"
fi

# --- Case kimi-e: a non-develop base is fetched into the hetero clone before pinning.
w=$(make_world kimibase)
write_kimi_world "$w"
git -C "$w/repo" branch lane/feat-x origin/develop
git -C "$w/repo" push -q origin lane/feat-x 2>/dev/null || true
git -C "$w/clone" show-ref --verify --quiet refs/heads/lane/feat-x && git -C "$w/clone" update-ref -d refs/heads/lane/feat-x
git -C "$w/clone" update-ref -d refs/remotes/origin/lane/feat-x 2>/dev/null || true
rm -rf "$w/runs"/* 2>/dev/null
rc=0
out=$(LANE_SHORT=basefetch LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S --base lane/feat-x) || rc=$?
run_id="$(ls "$w/runs" | grep '^lane-' | head -1)"
receipt_base=""
[ -n "$run_id" ] && receipt_base="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.base||""))}catch{}' "$w/runs/$run_id/run.json" 2>/dev/null || true)"
if [ "$rc" = 0 ] && [ "$receipt_base" = "lane/feat-x" ]; then
  pass "kimi base fetch: non-develop base resolves after fetch (receipt base=$receipt_base)"
else
  fail "kimi base fetch: rc=$rc receipt_base='$receipt_base' out=$out"
fi

# --- Case kimi-f: engine-stats line per finished run with all required fields.
w=$(make_world kimistats)
write_kimi_world "$w"
rm -rf "$w/runs"/* 2>/dev/null
rc=0
out=$(LANE_SHORT=statrun LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S) || rc=$?
stats="$w/state/engine-stats.jsonl"
if [ ! -f "$stats" ]; then
  fail "kimi engine-stats: file missing (rc=$rc out=$out)"
else
  line="$(tail -1 "$stats")"
  missing="$(node -e '
    const o = JSON.parse(process.argv[1]);
    const need = ["ts","task","short","engine","model","run_id","status","duration_secs","seat"];
    const miss = need.filter(k => !(k in o));
    process.stdout.write(miss.join(","));
  ' "$line" 2>/dev/null || echo PARSE_FAIL)"
  if [ "$missing" = "" ]; then
    pass "kimi engine-stats: one JSON line with all fields (model=$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.model))' "$line" 2>/dev/null))"
  else
    fail "kimi engine-stats: missing fields [$missing] line=$line"
  fi
fi

# --- Case kimi-h (MUST-FIX child-start-after-dispatch): the fleet child `start`
# event must fire BEFORE the synchronous dispatch call, not after it returns.
# Witness: the fleet stub timestamps every `child` call (nanoseconds) into
# LANE_TEST_FLEET_CHILD_SEQ_FILE; the dispatch stub appends its own timestamp to
# the same file on entry. start-before-dispatch is the ordering under test.
w=$(make_world kimichildorder)
write_kimi_world "$w"
rm -rf "$w/runs"/* 2>/dev/null
seq_file="$w/child-seq.txt"
: > "$seq_file"
# The kimi dispatch stub (write_kimi_world) gets the ordering witness: append
# its own entry timestamp to the shared sequence file BEFORE any parsing.
node -e '
  const fs = require("fs");
  const p = process.argv[1] + "/bin/dispatch-stub.sh";
  let s = fs.readFileSync(p, "utf8");
  const anchor = "printf '"'"'%s\\n'"'"' \"$@\" > \"$LANE_TEST_ARGS_FILE\"\n";
  if (!s.includes(anchor)) { process.stderr.write("kimi dispatch stub anchor not found\n"); process.exit(1); }
  s = s.replace(anchor, anchor + "# Ordering witness: entry timestamp on the shared sequence file.\n[ -n \"${LANE_TEST_FLEET_CHILD_SEQ_FILE:-}\" ] && printf '"'"'%s dispatch-called\\n'"'"' \"$(date -u +%s%N)\" >> \"$LANE_TEST_FLEET_CHILD_SEQ_FILE\"\n");
  fs.writeFileSync(p, s);
' "$w"
rc=0
out=$(LANE_SHORT=childord LANE_TEST_FLEET_SIZE=S LANE_TEST_FLEET_CHILD_SEQ_FILE="$seq_file" \
  run_kimi "$w" kimi --size S) || rc=$?
start_ts="$(grep ' child start ' "$seq_file" 2>/dev/null | head -1 | cut -d' ' -f1)"
dispatch_ts="$(grep ' dispatch-called' "$seq_file" 2>/dev/null | head -1 | cut -d' ' -f1)"
if [ "$rc" = 0 ] && [ -n "$start_ts" ] && [ -n "$dispatch_ts" ] && [ "$start_ts" -lt "$dispatch_ts" ]; then
  pass "child-start-after-dispatch: fleet child start fires before the dispatch call (start=$start_ts dispatch=$dispatch_ts)"
else
  fail "child-start-after-dispatch: rc=$rc start_ts='$start_ts' dispatch_ts='$dispatch_ts' seq='$(head -3 "$seq_file" 2>/dev/null | tr '\n' '|')' out=$out"
fi

# --- Case kimi-i (MUST-FIX child-start-after-dispatch, lane_busy pair): a lane_busy
# early exit closes the child pair — exactly one `child start` and one `child end`.
w=$(make_world kimichildbusy)
write_kimi_world "$w"
rm -rf "$w/runs"/* 2>/dev/null
rc=0
set +e
out=$(LANE_SHORT=childbusy DISPATCH_MODE=busy LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S 2>&1)
rc=$?
set -e
start_n="$(grep -c '^child start' "$w/fleet-args.txt" 2>/dev/null || true)"
end_n="$(grep -c '^child end' "$w/fleet-args.txt" 2>/dev/null || true)"
if [ "$rc" = 75 ] && [ "$start_n" = 1 ] && [ "$end_n" = 1 ]; then
  pass "child-start-after-dispatch lane_busy: start=1 end=1 (one-to-one pair on the busy exit, rc 75)"
else
  fail "child-start-after-dispatch lane_busy: rc=$rc start=$start_n end=$end_n out=$out"
fi

# mk_launch_mutant <name> <python-replace-old> <python-replace-new>: copy the launcher
# under test into $TOP/<name>, applying ONE textual removal (the broken version is never
# committed); prints the mutant launcher path. Fails the build if the anchor is absent.
mk_launch_mutant() {
  local d="$TOP/$1"
  mkdir -p "$d"
  cp "$SCRIPTS/lane-launch.sh" "$d/lane-launch.sh"
  ln -sfn "$SCRIPTS/lib" "$d/lib"
  MUT_FILE="$d/lane-launch.sh" MUT_OLD="$2" MUT_NEW="$3" node -e '
    const fs = require("fs"); const p = process.env.MUT_FILE;
    let s = fs.readFileSync(p, "utf8");
    if (!s.includes(process.env.MUT_OLD)) { process.stderr.write("mutant anchor not found\n"); process.exit(1); }
    fs.writeFileSync(p, s.replace(process.env.MUT_OLD, process.env.MUT_NEW));
  ' || return 1
  printf '%s\n' "$d/lane-launch.sh"
}

# --- Case kimi-i-neg (negative control, MUST-FIX lane-busy-witness): the kimi stub now
# really answers lane_busy under DISPATCH_MODE=busy, so the lane_busy `fleet_child_end`
# is the ONLY thing that closes the pair on that exit. Mutant without it: end != 1.
mutb="$(mk_launch_mutant kimi-busy-mut $'      fleet_child_end\n      write_rejection "lane_busy" "$rc"' $'      write_rejection "lane_busy" "$rc"')" || mutb=""
if [ -z "$mutb" ]; then
  fail "child-start lane_busy negative control: mutant build failed"
else
  w=$(make_world kimibusymut)
  write_kimi_world "$w"
  rm -rf "$w/runs"/* 2>/dev/null
  out=$(LANE_LAUNCH="$mutb" LANE_SHORT=busymut DISPATCH_MODE=busy LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S 2>&1) || true
  start_n="$(grep -c '^child start' "$w/fleet-args.txt" 2>/dev/null || true)"
  end_n="$(grep -c '^child end' "$w/fleet-args.txt" 2>/dev/null || true)"
  if [ "$start_n" = 1 ] && [ "$end_n" != 1 ] && printf '%s' "$out" | grep -q lane_busy; then
    pass "child-start lane_busy negative control: mutant without the lane_busy end leaves start=$start_n end=$end_n (case kimi-i would go red)"
  else
    fail "child-start lane_busy negative control: start=$start_n end=$end_n out=$out"
  fi
fi

# --- Case kimi-k (MUST-FIX child-start-repeats): a retryable no-commit that falls back
# to a second engine re-enters the attempt body; the fleet must see ONE `child start`
# and ONE `child end` (not a start per attempt).
kimi_retry_world() {
  local w="$1"
  write_kimi_world "$w"
  node -e '
    const fs = require("fs");
    const c = JSON.parse(fs.readFileSync(process.argv[1] + "/config.json", "utf8"));
    c.engines.kimi2 = Object.assign({}, c.engines.kimi, { prefix: "qk2", fallback: [] });
    c.engines.kimi.fallback = ["kimi2"];
    fs.writeFileSync(process.argv[1] + "/config.json", JSON.stringify(c, null, 2));
  ' "$w"
  rm -rf "$w/runs"/* 2>/dev/null
}
w=$(make_world kimiretry)
kimi_retry_world "$w"
rc=0
out=$(LANE_SHORT=retrystart DISPATCH_MODE=quota LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S 2>&1) || rc=$?
attempts=$(find "$w/runs" -maxdepth 2 -name 'a[0-9]*' -type d 2>/dev/null | wc -l)
start_n="$(grep -c '^child start' "$w/fleet-args.txt" 2>/dev/null || true)"
end_n="$(grep -c '^child end' "$w/fleet-args.txt" 2>/dev/null || true)"
if [ "$attempts" -ge 2 ] && [ "$start_n" = 1 ] && [ "$end_n" = 1 ]; then
  pass "child-start-repeats: $attempts attempts (retryable fallback) -> start=1 end=1"
else
  fail "child-start-repeats: rc=$rc attempts=$attempts start=$start_n end=$end_n out=$out"
fi
mutk="$(mk_launch_mutant kimi-retry-mut $'  [ "$CHILD_START_FIRED" = 1 ] && return 0\n' '')" || mutk=""
if [ -z "$mutk" ]; then
  fail "child-start-repeats negative control: mutant build failed"
else
  w=$(make_world kimiretrymut)
  kimi_retry_world "$w"
  out=$(LANE_LAUNCH="$mutk" LANE_SHORT=retrymut DISPATCH_MODE=quota LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S 2>&1) || true
  start_n="$(grep -c '^child start' "$w/fleet-args.txt" 2>/dev/null || true)"
  if [ "$start_n" -ge 2 ]; then
    pass "child-start-repeats negative control: mutant without the guard sends start=$start_n (case kimi-k would go red)"
  else
    fail "child-start-repeats negative control: mutant start=$start_n out=$out"
  fi
fi

# --- Case kimi-j (MUST-FIX fetch-head-race): two lanes fetching DIFFERENT refs
# against the SAME clone must each pin their OWN ref. The shared FETCH_HEAD is
# overwritten by the second lane's fetch before the first's rev-parse would run
# (the race); pinning refs/remotes/origin/<ref> keeps each lane's pin correct.
# Deterministic witness: lane B's config base is lane/feat-b while the clone's
# FETCH_HEAD is pre-seeded with lane/feat-a's SHA — a FETCH_HEAD read pins the
# wrong SHA; the per-ref pin cannot.
w=$(make_world kimibaserace)
write_kimi_world "$w"
git -C "$w/repo" branch lane/feat-a origin/develop
echo feat-a > "$w/repo/feat-a.txt"; git -C "$w/repo" add feat-a.txt
git -C "$w/repo" -c user.name=lane-test -c user.email=t@t commit -q -m "feat-a content"
git -C "$w/repo" checkout -q -b lane/feat-b origin/develop
echo feat-b > "$w/repo/feat-b.txt"; git -C "$w/repo" add feat-b.txt
git -C "$w/repo" -c user.name=lane-test -c user.email=t@t commit -q -m "feat-b content"
git -C "$w/repo" checkout -q develop
git -C "$w/repo" merge -q --no-ff lane/feat-b -m "merge feat-b"
sha_a="$(git -C "$w/repo" rev-parse lane/feat-a)"
sha_b="$(git -C "$w/repo" rev-parse lane/feat-b)"
[ "$sha_a" != "$sha_b" ] || { fail "fetch-head-race: fixture refs collapsed to one SHA (a=$sha_a b=$sha_b)"; sha_a=""; }
if [ -n "$sha_a" ]; then
  git -C "$w/clone" fetch -q origin '+refs/heads/lane/feat-b:refs/remotes/origin/lane/feat-b' 2>/dev/null || true
  # The launcher's own fetch would rewrite FETCH_HEAD to sha_b, so a FETCH_HEAD read
  # could not be told from the per-ref pin. A `git` wrapper (first on the world PATH)
  # runs the real git, then resets FETCH_HEAD to feat-a's SHA after every fetch (the
  # OTHER lane's fetch winning the race): only refs/remotes/origin/lane/feat-b moves.
  real_git="$(command -v git)"
  printf '%s\n' '#!/usr/bin/env bash' \
    "\"$real_git\" \"\$@\"; rc=\$?" \
    'for a in "$@"; do if [ "$a" = fetch ]; then' \
    "  printf '%s\\t\\tlane/feat-a\\n' \"$sha_a\" > \"$w/clone/.git/FETCH_HEAD\"; fi; done" \
    'exit $rc' > "$w/bin/git"
  chmod +x "$w/bin/git"
  rm -rf "$w/runs"/* 2>/dev/null
  rc=0
  out=$(LANE_SHORT=racepin LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S --base lane/feat-b) || rc=$?
  run_id="$(ls "$w/runs" | grep '^lane-' | head -1)"
  receipt_base="" receipt_sha=""
  if [ -n "$run_id" ] && [ -f "$w/runs/$run_id/run.json" ]; then
    receipt_base="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.base||""))}catch{}' "$w/runs/$run_id/run.json" 2>/dev/null || true)"
    receipt_sha="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.base_sha||""))}catch{}' "$w/runs/$run_id/run.json" 2>/dev/null || true)"
  fi
  if [ "$rc" = 0 ] && [ "$receipt_base" = "lane/feat-b" ] && [ "$receipt_sha" = "$sha_b" ] && [ "$receipt_sha" != "$sha_a" ]; then
    pass "fetch-head-race: pin is the lane's own ref, not the shared FETCH_HEAD (base=$receipt_base sha=${receipt_sha:0:8})"
  else
    fail "fetch-head-race: rc=$rc base='$receipt_base' sha='$receipt_sha' want_base='lane/feat-b' want_sha='$sha_b' out=$out"
  fi
fi

# kimi-j negative control (MUST-FIX fetch-head-witness): a launcher that pins from the
# shared FETCH_HEAD (the old behaviour) lands on sha_a under the same wrapper world.
if [ -n "${sha_a:-}" ]; then
  mutj="$(mk_launch_mutant kimi-fh-mut 'rev-parse --verify "${_fetch_dst}^{commit}"' 'rev-parse --verify "FETCH_HEAD^{commit}"')" || mutj=""
  if [ -z "$mutj" ]; then
    fail "fetch-head-race negative control: mutant build failed"
  else
    git -C "$w/clone" fetch -q origin '+refs/heads/lane/feat-b:refs/remotes/origin/lane/feat-b' 2>/dev/null || true
    rm -rf "$w/runs"/* 2>/dev/null
    out=$(LANE_LAUNCH="$mutj" LANE_SHORT=racemut LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S --base lane/feat-b) || true
    run_id="$(ls "$w/runs" | grep '^lane-' | head -1)"
    mut_sha=""
    [ -n "$run_id" ] && [ -f "$w/runs/$run_id/run.json" ] && mut_sha="$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).base_sha||""))}catch{}' "$w/runs/$run_id/run.json" 2>/dev/null || true)"
    if [ "$mut_sha" = "$sha_a" ]; then
      pass "fetch-head-race negative control: a FETCH_HEAD pin lands on sha_a (${mut_sha:0:8}) — case kimi-j would go red"
    else
      fail "fetch-head-race negative control: mutant sha='$mut_sha' want_a='$sha_a' out=$out"
    fi
  fi
fi

# --- Case kimi-g (negative control): removing the max_parallel slot check makes case
# kimi-b go red. Witnessed on a MUTANT launcher copy (the broken version is never
# committed): the mutant drops the per-slot flock wait loop's deadline refusal, so the
# 4th lane never ends fallback_capacity_timeout. Reproduced by running the mutant
# against the same shared-state world and asserting the 4th lane does NOT refuse.
mut="$TOP/kimi-conc-mut"
mkdir -p "$mut"
cp "$SCRIPTS/lane-launch.sh" "$mut/lane-launch.sh"
ln -s "$SCRIPTS/lib" "$mut/lib"
MUT_LAUNCH="$mut/lane-launch.sh" node <<'NODE'
'use strict';
const fs = require('fs');
const p = process.env.MUT_LAUNCH;
let s = fs.readFileSync(p, 'utf8');
// The mutant makes cap_acquire ALWAYS succeed on the first slot: it returns 0 without
// ever taking the flock (the deadline refusal below is never reached).
const anchor = 'cap_acquire() { # $1=wait_deadline_epoch; 0 acquired (CAP_FD set), 1 deadline reached';
if (!s.includes(anchor)) { process.stderr.write('cap_acquire anchor not found\n'); process.exit(1); }
s = s.replace(anchor, anchor + '\n  return 0 # MUTANT: no slot check\n');
fs.writeFileSync(p, s);
NODE
if [ $? -ne 0 ]; then
  fail "kimi concurrency negative control: mutant build failed"
else
  # Mutant world: same shared-state setup as kimi-b (3 external slot holders + a 4th lane),
  # but the launcher under test is the MUTANT (no slot check): the 4th lane must NOT be
  # refused with fallback_capacity_timeout — that is the red witness for case kimi-b.
  mw=$(make_world kimiconcmut)
  write_kimi_world "$mw"
  # Point THIS world's state at the kimi-b world's shared state so the holders contend.
  node -e '
    const fs = require("fs");
    const c = JSON.parse(fs.readFileSync(process.argv[1] + "/config.json", "utf8"));
    c.paths.state = process.argv[2];
    c.paths.engine_stats = process.argv[2] + "/engine-stats.jsonl";
    fs.writeFileSync(process.argv[1] + "/config.json", JSON.stringify(c, null, 2));
  ' "$mw" "$w/state"
  mkdir -p "$w/state/engines/kimi"
  hold_pids=()
  for slot in 1 2 3; do
    (
      exec 8>"$w/state/engines/kimi/slot.$slot"
      flock 8
      sleep 45
    ) &
    hold_pids+=($!)
  done
  sleep 1
  rc=0
  out=$(env -i PATH="$mw/bin:/usr/bin:/bin:$(dirname "$(command -v node)")" HOME="$HOME" \
    TMPDIR="$mw" LANE_TEST_CLONE="$mw/clone" LANE_TEST_ARGS_FILE="$mw/args.txt" \
    LANE_TEST_ENV_FILE="$mw/env.txt" \
    LANE_TEST_REPO_ROOT="$mw/repo" LANE_TEST_BRIEF="$mw/brief.md" \
    LANE_TEST_HOOK_ARGS_FILE="$mw/hook-args.txt" LANE_TEST_HOOK_ENV_FILE="$mw/hook-env.txt" \
    LANE_TEST_TICKETRUN_ARGS_FILE="$mw/ticketrun-args.txt" LANE_TEST_OUT_FILE="$mw/ticketrun-out.json" \
    LANE_TEST_FLEET_ARGS_FILE="$mw/fleet-args.txt" \
    LANE_TEST_STATE="$mw/state" LANE_TEST_RUNS_DIR="$mw/runs" DISPATCH_MODE=committed \
    LANE_TEST_FLEET_SIZE=S \
    bash "$mut/lane-launch.sh" --config "$mw/config.json" --engine kimi \
      --task 01MAKIMIMUT0000000000000000 --short mut4 --brief "$mw/brief.md" --size S 2>&1) || rc=$?
  for p in "${hold_pids[@]}"; do kill "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
  if [ "$rc" != 4 ]; then
    pass "kimi concurrency negative control: the mutant (no slot check) does NOT refuse the 4th lane (rc=$rc) — case kimi-b would go red without the check"
  else
    fail "kimi concurrency negative control: mutant still refused (rc=$rc out=$out)"
  fi
fi

make_kimi_repo_world() { local w; w=$(make_world "$1"); write_kimi_world "$w"; printf '%s\n' "$w"; }
# --- Case kimi-repo: runner-kimi refuses a non-allowlisted repo BEFORE any outbound/dispatch
# (PM 01MA5Y4RDC condition 2). Stubs only; the dispatch stub records its argv, so an untouched
# args file proves nothing was sent.
w=$(KIMI_WORLD_SLUG=cookys/hangar make_kimi_repo_world kimihangar)
rc=0
out=$(LANE_SHORT=hangar LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S) || rc=$?
if [ "$rc" = 2 ] && printf '%s' "$out" | grep -q 'not on the CN repo allowlist' \
   && [ ! -e "$w/args.txt" ] && [ -z "$(ls -A "$w/briefs" 2>/dev/null)" ]; then
  pass "kimi repo gate: hangar-like repo refused rc=2 before any dispatch/brief"
else
  fail "kimi repo gate hangar: rc=$rc out=$out"
fi
w=$(KIMI_WORLD_SLUG=cookys/autopilot make_kimi_repo_world kimiapok)
rc=0
out=$(LANE_SHORT=apok LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S) || rc=$?
if [ "$rc" = 0 ] && [ -e "$w/args.txt" ]; then
  pass "kimi repo gate: autopilot-like repo passes to dispatch"
else
  fail "kimi repo gate autopilot: rc=$rc out=$out"
fi
# scp origin without user@ (host-alias:owner/repo) must also pass the gate.
w=$(make_kimi_repo_world kimiscporigin)
git -C "$w/clone" config remote.origin.url "host-alias:cookys/autopilot.git"
git -C "$w/clone" config "url.$w/repo.insteadOf" "host-alias:cookys/autopilot.git"
rc=0
out=$(LANE_SHORT=scpok LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S) || rc=$?
if [ "$rc" = 0 ] && [ -e "$w/args.txt" ]; then
  pass "kimi repo gate: scp origin without user@ passes to dispatch"
else
  fail "kimi repo gate scp origin: rc=$rc out=$out"
fi
# Negative control: a MUTANT launcher without the gate dispatches the hangar-like repo (red witness).
mutg="$TOP/kimi-gate-mut"
mkdir -p "$mutg"
cp "$SCRIPTS/lane-launch.sh" "$mutg/lane-launch.sh"
ln -s "$SCRIPTS/lib" "$mutg/lib"
sed -i 's/^kimi_repo_gate "\$ENGINE" || exit 2$/: # MUTANT: gate removed/; s/^    if ! kimi_repo_gate "\$cur"; then$/    if false; then/' "$mutg/lane-launch.sh"
w=$(KIMI_WORLD_SLUG=cookys/hangar make_kimi_repo_world kimihangarmut)
rc=0
out=$(LANE_LAUNCH="$mutg/lane-launch.sh" LANE_SHORT=hangarmut LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S) || rc=$?
if [ "$rc" = 0 ] && [ -e "$w/args.txt" ]; then
  pass "kimi repo gate negative control: mutant without the gate dispatches the hangar-like repo"
else
  fail "kimi repo gate negative control: mutant rc=$rc out=$out"
fi

# --- Case kimi-cid (MUST-FIX fleet-child-end-cid-mismatch): a fallback to an engine with a
# different prefix (qk -> qk2) must close the child it started: the end carries the START's id.
child_ids() { grep "^child $2" "$1/fleet-args.txt" 2>/dev/null | sed -n 's/.*--child \([^ ]*\).*/\1/p' | sort -u | tr '\n' ' '; }
w=$(make_world kimicid)
kimi_retry_world "$w"
LANE_SHORT=cidok DISPATCH_MODE=quota LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S >/dev/null 2>&1 || true
sids="$(child_ids "$w" start)"; eids="$(child_ids "$w" end)"
if [ -n "$sids" ] && [ "$sids" = "$eids" ]; then
  pass "fleet-child-end-cid: end carries the start's child id across a prefix-changing fallback ($sids)"
else
  fail "fleet-child-end-cid: start=[$sids] end=[$eids]"
fi
mutc="$(mk_launch_mutant kimi-cid-mut $'  if [ "$ev" = end ] && [ -n "$CHILD_START_CID" ]; then cid="$CHILD_START_CID"; else cid="$(expand "$CFG_CHILD_TPL")"; fi\n' $'  cid="$(expand "$CFG_CHILD_TPL")"\n')" || mutc=""
if [ -z "$mutc" ]; then
  fail "fleet-child-end-cid negative control: mutant build failed"
else
  w=$(make_world kimicidmut)
  kimi_retry_world "$w"
  LANE_LAUNCH="$mutc" LANE_SHORT=cidmut DISPATCH_MODE=quota LANE_TEST_FLEET_SIZE=S run_kimi "$w" kimi --size S >/dev/null 2>&1 || true
  sids="$(child_ids "$w" start)"; eids="$(child_ids "$w" end)"
  if [ "$sids" != "$eids" ]; then
    pass "fleet-child-end-cid negative control: mutant ends a different id (start=[$sids] end=[$eids])"
  else
    fail "fleet-child-end-cid negative control: mutant ids still equal [$sids]"
  fi
fi

# --- Case kimi-fb-gate (MUST-FIX kimi-repo-gate-fallback-orphans-run): a non-kimi primary on a
# non-allowlisted repo falling back to a kimi engine is refused WITHOUT skipping closeout:
# the child started is also ended, and nothing is dispatched to kimi.
kimi_fbgate_world() {
  write_kimi_world "$1"
  node -e '
    const fs = require("fs");
    const c = JSON.parse(fs.readFileSync(process.argv[1] + "/config.json", "utf8"));
    c.engines.alpha.fallback = ["kimi"];
    fs.writeFileSync(process.argv[1] + "/config.json", JSON.stringify(c, null, 2));
  ' "$1"
}
w=$(KIMI_WORLD_SLUG=cookys/hangar make_world kimifbgate)
KIMI_WORLD_SLUG=cookys/hangar kimi_fbgate_world "$w"
rc=0
out=$(LANE_SHORT=fbgate DISPATCH_MODE=quota LANE_TEST_FLEET_SIZE=S run_kimi "$w" alpha --size S) || rc=$?
start_n="$(grep -c '^child start' "$w/fleet-args.txt" 2>/dev/null || true)"
end_n="$(grep -c '^child end' "$w/fleet-args.txt" 2>/dev/null || true)"
if [ "$rc" != 0 ] && [ "$start_n" = 1 ] && [ "$end_n" = 1 ] && printf '%s' "$out" | grep -q 'not on the CN repo allowlist'; then
  pass "kimi fallback gate: refused mid-chain, closeout ran (start=1 end=1 rc=$rc)"
else
  fail "kimi fallback gate: rc=$rc start=$start_n end=$end_n out=$out"
fi
mutf="$(mk_launch_mutant kimi-fbgate-mut $'       return 2 ;;\n  esac\n}' $'       exit 2 ;;\n  esac\n}')" || mutf=""
if [ -z "$mutf" ]; then
  fail "kimi fallback gate negative control: mutant build failed"
else
  w=$(KIMI_WORLD_SLUG=cookys/hangar make_world kimifbgatemut)
  KIMI_WORLD_SLUG=cookys/hangar kimi_fbgate_world "$w"
  out=$(LANE_LAUNCH="$mutf" LANE_SHORT=fbgatemut DISPATCH_MODE=quota LANE_TEST_FLEET_SIZE=S run_kimi "$w" alpha --size S) || true
  start_n="$(grep -c '^child start' "$w/fleet-args.txt" 2>/dev/null || true)"
  end_n="$(grep -c '^child end' "$w/fleet-args.txt" 2>/dev/null || true)"
  if [ "$start_n" = 1 ] && [ "$end_n" = 0 ]; then
    pass "kimi fallback gate negative control: hard-exit mutant orphans the child (start=1 end=0)"
  else
    fail "kimi fallback gate negative control: start=$start_n end=$end_n"
  fi
fi

# --- Case flarb (Fleet-Task 01MA41SAV97XMER5KTQ3ZQJZXB): (1) the dispatcher runs from paths.hetero_clone,
# not the caller's cwd (it derives LANE_HETERO_CLONE from cwd); (2) a dispatch precondition refusal is
# reported as precondition_failed (exit 2, the error shown), never closeout_failed/closeout_rc=124, and
# does not leave a manual-handling marker that blocks the retry; (3) a missing lane-pipe config names the file.
w=$(make_world flarb); write_config "$w"; write_stubs "$w"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "%s/fleet-args.txt"\nexit 0\n' "$w" > "$w/bin/fleet"
rc=0
out=$(cd "$w/repo" && DISPATCH_MODE=precond LANE_SHORT=flarb run_lane "$w" alpha) || rc=$?
if [ "$rc" = 2 ] && [ "$(cat "$w/pwd.txt" 2>/dev/null)" = "$(cd "$w/clone" && pwd -P)" ] \
   && printf '%s' "$out" | grep -q 'precondition_failed: stub precondition: boom' \
   && ! printf '%s' "$out" | grep -q 'closeout_failed' \
   && ! grep -h '"terminal":"closeout_failed"' "$w"/runs/lane-*/events.jsonl >/dev/null 2>&1; then
  pass "flarb: dispatch runs from hetero_clone; precondition refusal is rc=2 precondition_failed (not closeout_failed 124)"
else
  fail "flarb precondition: rc=$rc pwd=$(cat "$w/pwd.txt" 2>/dev/null) out=$out"
fi
if [ "$(grep -c '^child start' "$w/fleet-args.txt" 2>/dev/null || true)" = 1 ] \
   && [ "$(grep -c '^child end' "$w/fleet-args.txt" 2>/dev/null || true)" = 1 ]; then
  pass "flarb: precondition_failed closes the child pair (start=1 end=1)"
else
  fail "flarb precondition child pair: $(grep '^child' "$w/fleet-args.txt" 2>/dev/null | tr '\n' '|')"
fi
rc=0
out=$(DISPATCH_MODE=committed LANE_SHORT=flarb run_lane "$w" alpha) || rc=$?
if [ "$rc" = 0 ]; then
  pass "flarb: a precondition refusal leaves no manual-handling marker (retry dispatches)"
else
  fail "flarb retry blocked by marker: rc=$rc out=$out"
fi
# Negative control: the pre-fix launcher (no cd, no precondition branch) is red on the same world.
mutf2="$TOP/flarb-mut"; mkdir -p "$mutf2"; ln -s "$SCRIPTS/lib" "$mutf2/lib"
sed 's/^    ( cd "\$CFG_PATHS_HETERO" \&\& exec env/    ( exec env/; s/^    if \[ "\$IMPL_STATUS" = "precondition_failed" \]/    if false \&\& [ "$IMPL_STATUS" = "precondition_failed" ]/' "$SCRIPTS/lane-launch.sh" > "$mutf2/lane-launch.sh"
w=$(make_world flarbmut); write_config "$w"; write_stubs "$w"
rc=0
out=$(cd "$w/repo" && LANE_LAUNCH="$mutf2/lane-launch.sh" DISPATCH_MODE=precond LANE_SHORT=flarbmut run_lane "$w" alpha) || rc=$?
if [ "$rc" = 3 ] && [ "$(cat "$w/pwd.txt" 2>/dev/null)" = "$(cd "$w/repo" && pwd -P)" ]; then
  pass "flarb negative control: pre-fix launcher runs dispatch from the repo cwd and ends closeout_failed rc=3"
else
  fail "flarb negative control: rc=$rc pwd=$(cat "$w/pwd.txt" 2>/dev/null) out=$out"
fi
mc="$TOP/flarb-missing-cfg"; mkdir -p "$mc"
rc=0
out=$(env -i PATH="/usr/bin:/bin" HOME="$mc" LANE_PIPE_CONFIG="$mc/nope.env" bash -c 'source "$1"' _ "$SCRIPTS/lane-pipe/common.sh" 2>&1) || rc=$?
if [ "$rc" = 1 ] && printf '%s' "$out" | grep -q "config file not found: $mc/nope.env"; then
  pass "flarb: missing lane-pipe config reports the file and how to create it"
else
  fail "flarb missing lane-pipe config: rc=$rc out=$out"
fi

# --- Case no-branch marker: result.stdout without a branch field is attributed
# by run.json task. Another task does not block; the same task fail-closes.
w=$(make_world nobranch)
write_config "$w"
write_stubs "$w"
mkdir -p "$w/runs/lane-20251220T000000Z-6111/a1"
printf '{ "status": "closeout_failed", "closeout_rc": 1, "attempt_class": "unknown" }\n' \
  > "$w/runs/lane-20251220T000000Z-6111/a1/after-run.json"
printf '{ "status": "refused", "reason": "already_merged" }\n' \
  > "$w/runs/lane-20251220T000000Z-6111/a1/result.stdout"
printf '%s\n' '{"run_id":"lane-20251220T000000Z-6111","task":"01MA1HY7AEYEPF35RGCFV7XERH","short":"smoke"}' \
  > "$w/runs/lane-20251220T000000Z-6111/run.json"
rc=0
out=$(run_lane "$w" alpha) || rc=$?
if [ "$rc" = 0 ]; then
  pass "no-branch marker: another task run.json does not refuse"
else
  fail "no-branch marker other task: rc=$rc out=$out"
fi
w=$(make_world nobranchsame)
write_config "$w"
write_stubs "$w"
mkdir -p "$w/runs/lane-20251220T000000Z-6222/a1"
printf '{ "status": "closeout_failed", "closeout_rc": 1, "attempt_class": "unknown" }\n' \
  > "$w/runs/lane-20251220T000000Z-6222/a1/after-run.json"
printf '{ "status": "refused", "reason": "already_merged" }\n' \
  > "$w/runs/lane-20251220T000000Z-6222/a1/result.stdout"
printf '%s\n' '{"run_id":"lane-20251220T000000Z-6222","task":"01MA1HY7AEYEPF35RGCFV7XERG","short":"smoke"}' \
  > "$w/runs/lane-20251220T000000Z-6222/run.json"
rc=0
out=$(run_lane "$w" alpha) || rc=$?
if [ "$rc" = 2 ] && printf '%s' "$out" | grep -q 'refusing a new attempt'; then
  pass "no-branch marker: same task fail-closed"
else
  fail "no-branch marker same task: rc=$rc out=$out"
fi

# --- Case lock-inherit: a sleeping closeout child must not keep the task lock
# after the lane ends.
w=$(make_world lockinherit)
write_config "$w"
write_stubs "$w"
node -e 'const fs=require("fs"); const p=process.argv[1]; const c=JSON.parse(fs.readFileSync(p,"utf8")); c.engines.alpha.max_parallel=2; fs.writeFileSync(p, JSON.stringify(c,null,2));' "$w/config.json"
rc=0
out=$(LANE_TEST_HOOK_SLEEP=15 LANE_TEST_HOOK_SLEEP_PID="$w/hook-sleep.pid" run_lane "$w" alpha) || rc=$?
sleep_pid=$(cat "$w/hook-sleep.pid" 2>/dev/null || true)
rc2=0
out2=$(LANE_SHORT=smoke2 run_lane "$w" alpha) || rc2=$?
[ -n "$sleep_pid" ] && kill "$sleep_pid" 2>/dev/null || true
if [ "$rc" = 0 ] && [ "$rc2" = 0 ] && ! printf '%s' "$out2" | grep -q 'already has a live lane'; then
  pass "task lock: sleeping closeout child does not hold the lock after lane end"
else
  fail "task lock inherit: rc=$rc rc2=$rc2 out2=$out2"
fi
# Negative control: mutant without the fd close leaves the child holding the lock.
mutl="$TOP/lock-mut"
mkdir -p "$mutl"
cp "$SCRIPTS/lane-launch.sh" "$mutl/lane-launch.sh"
ln -s "$SCRIPTS/lib" "$mutl/lib"
sed -i 's/) >"$RESULT_JSON_FILE" 2>>"$CFG_PATHS_LANE_LOG" {TASK_LOCK_FD}>&- || rc=$?/) >"$RESULT_JSON_FILE" 2>>"$CFG_PATHS_LANE_LOG" || rc=$?/' "$mutl/lane-launch.sh"
w=$(make_world lockinheritmut)
write_config "$w"
write_stubs "$w"
node -e 'const fs=require("fs"); const p=process.argv[1]; const c=JSON.parse(fs.readFileSync(p,"utf8")); c.engines.alpha.max_parallel=2; fs.writeFileSync(p, JSON.stringify(c,null,2));' "$w/config.json"
rc=0
out=$(LANE_LAUNCH="$mutl/lane-launch.sh" LANE_TEST_HOOK_SLEEP=15 LANE_TEST_HOOK_SLEEP_PID="$w/hook-sleep.pid" run_lane "$w" alpha) || rc=$?
sleep_pid=$(cat "$w/hook-sleep.pid" 2>/dev/null || true)
rc2=0
out2=$(LANE_LAUNCH="$mutl/lane-launch.sh" LANE_SHORT=smoke2 run_lane "$w" alpha) || rc2=$?
[ -n "$sleep_pid" ] && kill "$sleep_pid" 2>/dev/null || true
if [ "$rc2" = 2 ] && printf '%s' "$out2" | grep -q 'already has a live lane'; then
  pass "task lock negative control: mutant child inherits the lock and blocks the next lane"
else
  fail "task lock negative control: rc2=$rc2 out2=$out2"
fi

# --- dead engine swaps once, on both paths (Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2) ------------
# The engines are fake binaries behind the REAL rail; the test kills the engine process itself
# (kill -KILL on the pid the fake recorded for THIS world, never a process scan).
# mode per call: die (sleep until killed) | ask (exit 0, no files: a real no-commit answer).
write_fake_engines() { # <world> <grok-mode> <codex-mode>
  local w="$1" name mode
  for name in grok codex; do
    mode="$2"; [ "$name" = codex ] && mode="$3"
    cat > "$w/bin/$name" <<FAKE
#!/usr/bin/env bash
if [ "\${1:-} \${2:-}" = "exec --help" ]; then echo "--dangerously-bypass-hook-trust"; exit 0; fi
case "\${1:-}" in --version|-V|--help|models) echo "$name 9.9.9"; exit 0 ;; esac
echo "$name" >> "$w/engine-calls"
if [ "$mode" = die ]; then
  echo \$\$ > "$w/engine.pid"
  exec sleep 120
fi
echo "Which file should I change?"
exit 0
FAKE
    chmod +x "$w/bin/$name"
  done
  : > "$w/engine-calls"
  : > "$w/killed"
}

kill_engines() { # <world> <runner-pid>: SIGKILL every engine that announces itself
  local w="$1" runner="$2" victim
  while kill -0 "$runner" 2>/dev/null; do
    if [ -s "$w/engine.pid" ]; then
      victim="$(cat "$w/engine.pid")"; rm -f "$w/engine.pid"
      sleep 1
      # Only our own fake: a sleep whose cwd is inside this world.
      case "$(cat "/proc/$victim/comm" 2>/dev/null) $(readlink "/proc/$victim/cwd" 2>/dev/null)" in
        "sleep $(realpath "$w")/"*) kill -KILL "$victim" && echo "$victim" >> "$w/killed" ;;
      esac
    fi
    sleep 0.2
  done
}

lane_swap_world() { # <name> <grok-mode> <codex-mode>
  local w
  w=$(make_world "$1")
  write_config "$w"; write_stubs "$w"
  node -e '
    const fs = require("fs");
    const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    c.engines.alpha = { runner: "grok", model: "grok-4.5", prefix: "qa", max_parallel: 1 };
    c.after_run = process.argv[2];
    c.timeouts = { wall: "90s", idle: "60s", hard: "150s", closeout: "60s" };
    fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
  ' "$w/config.json" "$SCRIPTS/lane-pipe/after-run.sh"
  write_fake_engines "$w" "$2" "$3"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "%s"\nexec bash "%s/dispatch-hetero.sh" "$@"\n' \
    "$w/rail-calls" "$SCRIPTS" > "$w/bin/dispatch-stub.sh"
  : > "$w/rail-calls"
  printf '%s\n' "$w"
}

calls() { local n; n=$(wc -l < "$1/$2"); printf '%s' "${n// /}"; }
runners() { grep -o -- '--runner [a-z]*' "$1/rail-calls" | awk '{print $2}' | tr '\n' ' '; }

# Path b: lane-launch, no `fallback` key.
for spec in "lldie1 die ask 2" "lldie2 die die 2" "llask ask ask 1"; do
  read -r name gmode cmode want <<< "$spec"
  w=$(lane_swap_world "$name" "$gmode" "$cmode")
  run_lane_real "$w" alpha > "$w/out.log" 2>&1 &
  runner=$!
  kill_engines "$w" "$runner"
  wait "$runner" || true
  dies=0; [ "$gmode" = die ] && dies=$((dies+1)); [ "$want" = 2 ] && [ "$cmode" = die ] && dies=$((dies+1))
  got="$(calls "$w" rail-calls)"; eng="$(calls "$w" engine-calls)"
  want_runners="grok "; [ "$want" = 2 ] && want_runners="grok codex "
  if [ "$got" = "$want" ] && [ "$eng" = "$want" ] && [ "$(calls "$w" killed)" = "$dies" ] && [ "$(runners "$w")" = "$want_runners" ]; then
    pass "engine-swap lane-launch $name: $got dispatches ($(runners "$w"))"
  else
    fail "engine-swap lane-launch $name: dispatches=$got engines=$eng runners=$(runners "$w") $(tail -5 "$w/out.log") $(tail -5 "$w/runs/lane.log")"
  fi
done

# The rail's own watchdog killing a hung engine is a timeout, not a dead engine: no swap.
w=$(lane_swap_world lltmo die die)
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.timeouts = { wall: "15s", idle: "10s", hard: "40s", closeout: "60s" };
  fs.writeFileSync(process.argv[1], JSON.stringify(c, null, 2));
' "$w/config.json"
run_lane_real "$w" alpha > "$w/out.log" 2>&1 || true
if ! grep -q codex "$w/engine-calls" && ! grep -q -- '--runner codex' "$w/rail-calls" \
   && ! grep -q engine-swap "$w/runs/lane.log"; then
  pass "engine-swap lane-launch timeout: watchdog kill does not swap ($(runners "$w"))"
else
  fail "engine-swap lane-launch timeout: runners=$(runners "$w") $(tail -5 "$w/out.log") $(tail -5 "$w/runs/lane.log")"
fi

# Path a: lane-pipe/launch.sh -> LEGACY after-run.sh. The `local` seat is mapped onto the grok
# fixture (a real local runner needs an endpoint); everything else is the real rail.
for spec in "lpdie1 die ask 2" "lpdie2 die die 2" "lpask ask ask 1"; do
  read -r name gmode cmode want <<< "$spec"
  w=$(make_world "$name"); write_stubs "$w"
  write_fake_engines "$w" "$gmode" "$cmode"
  : > "$w/rail-calls"
  mkdir -p "$w/ap/scripts" "$w/state/runs"
  cat > "$w/ap/scripts/dispatch-hetero.sh" <<PASS
#!/usr/bin/env bash
args=()
while [ \$# -gt 0 ]; do
  case "\$1" in
    --runner) if [ "\$2" = local ]; then args+=(--runner grok); else args+=(--runner "\$2"); fi
              printf -- '--runner %s\n' "\${args[\${#args[@]}-1]}" >> "$w/rail-calls"; shift 2 ;;
    --model) case "\$2" in gpt-*) args+=(--model "\$2") ;; *) args+=(--model grok-4.5) ;; esac; shift 2 ;;
    --endpoint|--sandbox|--pin-reason) shift 2 ;;
    *) args+=("\$1"); shift ;;
  esac
done
exec bash "$SCRIPTS/dispatch-hetero.sh" "\${args[@]}"
PASS
  chmod +x "$w/ap/scripts/dispatch-hetero.sh"
  printf 'AP=%q\nENDPOINT=fixture\nSESSION=fixture\nMODEL=fixture-local\n' "$w/ap" >> "$w/lane-pipe.env"
  LANE_REAL_SCRIPT="$SCRIPTS/lane-pipe/launch.sh local 01MA1HY7AEYEPF35RGCFV7XERG $name $w/brief.md" \
    run_lane_real "$w" unused > "$w/out.log" 2>&1 &
  runner=$!
  kill_engines "$w" "$runner"
  wait "$runner" || true
  dies=0; [ "$gmode" = die ] && dies=$((dies+1)); [ "$want" = 2 ] && [ "$cmode" = die ] && dies=$((dies+1))
  got="$(calls "$w" rail-calls)"; eng="$(calls "$w" engine-calls)"
  if [ "$got" = "$want" ] && [ "$eng" = "$want" ] && [ "$(calls "$w" killed)" = "$dies" ]; then
    pass "engine-swap launch.sh $name: $got dispatches ($(runners "$w"))"
  else
    fail "engine-swap launch.sh $name: dispatches=$got engines=$eng runners=$(runners "$w") $(tail -5 "$w/out.log") $(tail -5 "$w/state/runs/lane.log" 2>/dev/null) $(tail -3 "$w"/state/runs/*.log 2>/dev/null | cut -c1-600)"
  fi
done

# --- Case kimi-example-prefix: shipped example configs must name the CLI aliases
# kimi-code/kimi-for-coding and kimi-code/k3.1-pro (the unprefixed forms are not
# accepted by the local kimi CLI). Negative control: the unprefixed strings fail
# this assertion.
example_prefix_ok() {
  local f="$1"
  node -e '
    const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const m = (c.engines && c.engines.kimi && c.engines.kimi.model_by_size) || {};
    const want = { XS: "kimi-code/kimi-for-coding", S: "kimi-code/kimi-for-coding", M: "kimi-code/k3.1-pro", L: "kimi-code/k3.1-pro", XL: "kimi-code/k3.1-pro" };
    for (const [k, v] of Object.entries(want)) if (m[k] !== v) process.exit(1);
  ' "$f"
}
for ex in "$AP/references/lane-launch.example.json" "$AP/platforms/codex/plugin/references/lane-launch.example.json"; do
  if example_prefix_ok "$ex"; then
    pass "kimi example model_by_size carries kimi-code/ prefix ($ex)"
  else
    fail "kimi example model_by_size missing kimi-code/ prefix ($ex): $(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify((c.engines.kimi||{}).model_by_size||{}))' "$ex")"
  fi
done
# Negative control: an unprefixed copy must fail the same check (red witness).
badex="$TOP/example-unprefixed.json"
node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  c.engines.kimi.model_by_size = { XS: "kimi-for-coding", S: "kimi-for-coding", M: "k3.1-pro", L: "k3.1-pro", XL: "k3.1-pro" };
  fs.writeFileSync(process.argv[2], JSON.stringify(c));
' "$AP/references/lane-launch.example.json" "$badex"
if example_prefix_ok "$badex"; then
  fail "kimi example prefix negative control: unprefixed models were accepted"
else
  pass "kimi example prefix negative control: unprefixed models fail the check"
fi

printf '\n%s\n' "test-lane-launch: $FAILURES failure(s)"
[ "$FAILURES" = 0 ]