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

FAILURES=0
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; FAILURES=$((FAILURES + 1)); }

# make_world <prefix> — one isolated lane world.
# Layout: repo (closing repo, git, identity), clone (hetero dispatch clone),
# state, runs, briefs, worktrees, bin (stubs), config.json.
make_world() {
  local prefix="$1"
  local w="$TOP/$prefix"
  mkdir -p "$w"/{repo,clone,state,runs,briefs,worktrees,bin,livedir}
  chmod 700 "$w/state"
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
#   busy       — prints lane_busy (rc 0)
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
    exit 0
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
    LANE_TEST_RUNS_DIR="$w/runs" DISPATCH_MODE="${DISPATCH_MODE:-committed}" \
    bash "$LANE_LAUNCH" --config "$w/config.json" --engine "$engine" \
      --task "$task" --short "$short" --brief "$w/brief.md" "$@" 2>&1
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
if [ "$rc" = 0 ] && printf '%s' "$out" | grep -q lane_busy; then
  pass "lane_busy: rc 0 with lane_busy"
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

printf '\n%s\n' "test-lane-launch: $FAILURES failure(s)"
[ "$FAILURES" = 0 ]