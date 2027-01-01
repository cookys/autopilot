# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# manifest usage: the agy native envelope's usage object must land on BOTH the result JSON
# ("usage") and the manifest sidecar ("usage"), and dispatch-usage-report.js must then sum
# tokens_in from it. Stub agy only, no network. The envelope is hardcoded at stub-creation
# time (the worker env is scrubbed by env -i, so no AGY_STUB_* env can reach it).
# suite-timeout-secs: 180

# The dispatch's private dirs (runs/manifests, worker scratch) go through
# scripts/lib/runtime-paths.js, which refuses any chain below a parent not owned by this
# user or root. Some sandboxes make the ambient TMPDIR chain unusable (here /tmp is
# read-only and owned by another uid), so lib.sh's mktemp -d -t fails and every path below
# collapses to "/". Pick the first candidate the trust check accepts BEFORE sourcing lib.sh,
# so TEST_TMP and this suite's RUNS_DIR both live under a usable base.
MU_REAL_NODE="$(command -v node)"
MU_REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
mu_private_ok() { # $1 = candidate runs dir
  "$MU_REAL_NODE" -e '
    const rp = require(process.argv[1]);
    const env = Object.assign({}, process.env, { AUTOPILOT_DISPATCH_RUNS_DIR: process.argv[2] });
    process.exit(rp.evaluateRunsDir(env).decision === "refuse" ? 1 : 0);
  ' "$MU_REPO_ROOT/scripts/lib/runtime-paths.js" "$1" 2>/dev/null
}
MU_PRIVATE_BASE=""
for _mu_cand in "${TMPDIR:-/tmp}" /dev/shm "$HOME"; do
  [ -n "$_mu_cand" ] && [ -d "$_mu_cand" ] && [ -w "$_mu_cand" ] || continue
  if mu_private_ok "$_mu_cand/mu-runs-probe"; then MU_PRIVATE_BASE="$_mu_cand"; break; fi
done
unset _mu_cand
if [ -z "$MU_PRIVATE_BASE" ]; then
  echo "FAIL: no usable private-dir base (runs/manifests) found" >&2
  exit 1
fi
MU_TMPDIR="$MU_PRIVATE_BASE/mu-tmp-$$"
mkdir -p "$MU_TMPDIR" || { echo "FAIL: cannot create $MU_TMPDIR" >&2; exit 1; }
export TMPDIR="$MU_TMPDIR"

. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

# Chain lib.sh's EXIT trap: the scratch TMPDIR may live outside TEST_TMP (e.g. /dev/shm);
# clean it up, then hand back to the standard TEST_TMP cleanup.
cleanup_mu_private() {
  if [ "$BASHPID" = "$__TEST_TOP_BASHPID" ]; then
    # $TMPDIR was re-pointed by lib.sh since; remove the directory this file made.
    case "${MU_TMPDIR:-}" in "$MU_PRIVATE_BASE"/mu-tmp-*) rm -rf "$MU_TMPDIR" 2>/dev/null || true ;; esac
  fi
  cleanup_test_tmp
}
trap cleanup_mu_private EXIT

TEST_NAME="dispatch-hetero-manifest-usage"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_UPSTREAM_TASK_ID 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL 2>/dev/null || true
for _mu_git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_mu_git_cfg_i}" "GIT_CONFIG_VALUE_${_mu_git_cfg_i}"
done
unset _mu_git_cfg_i

# This sandbox forbids nested user namespaces, so the bwrap probe of the non-Claude-home
# deny sandbox cannot run here; the documented override keeps the suite about usage.
# The gate has its own suites.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
# Not a containment test: pin the worker mount mode so a sudo env_reset wrapper cannot
# drop the env the stubs read (same pattern as dispatch-hetero-wall-timeout).
export WORKER_MOUNT_FORCE_MODE=no_root
# Never touch the real usage ledger or the worktree via the report's default --out.
export AUTOPILOT_STATE_DIR="$TEST_TMP/mu-state"
export AUTOPILOT_DISPATCH_USAGE=off
export DISPATCH_QUIET=1
ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"
mkdir -p "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_STATE_DIR"
export ENGINE_CAPABILITY_DIR
EMPTY_SESSION="$TEST_TMP/session-mode-empty"
mkdir -p "$EMPTY_SESSION"
export AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION"

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'S backlog fix: correct the status string typo in the backlog note.\n' > "$PROMPT"
RUNS_DIR="$TEST_TMP/runs"
mkdir -p "$RUNS_DIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS_DIR"

# The stub prints the legacy envelope the agy-stdin-adapter relaunches it with (-p <prompt>).
# Values are hardcoded here, at creation time: the worker runs under env -i with a per-runner
# allowlist, so no env var can reach the stub.
STUB="$TEST_TMP/agy-ok"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
case " $* " in
  *" -p "*)
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "test: manifest usage"
    cat <<'JSON'
{"conversation_id":"mu-fixture","duration_seconds":1,"num_turns":1,"response":"self-report: DONE","status":"SUCCESS","usage":{"cache_read_tokens":0,"input_tokens":111,"output_tokens":22,"thinking_tokens":0,"total_tokens":133}}
JSON
    exit 0
    ;;
esac
exit 0
EOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"

status_line() {
  printf '%s\n' "$1" | grep '^{ "status"' | tail -1
}

OUT="$(cd "$SBX" && "$SCRIPT" --branch mu --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason "test fixture" --no-verify-tip --no-verify-reason test-stub-scores-own-output 2>&1)"
RC=$?
assert_eq "0" "$RC" "agy manifest-usage dispatch exits 0: $OUT"
RESULT_JSON="$(status_line "$OUT")"
assert_contains "$RESULT_JSON" '"status": "committed"' "dispatch is committed"

RUN_ID="$(printf '%s\n' "$OUT" | node -e '
  let d = ""; process.stdin.on("data", (c) => d += c).on("end", () => {
    for (const line of d.split("\n")) {
      if (!line.startsWith("{ \"status\"")) continue;
      try { const o = JSON.parse(line); if (typeof o.run_id === "string") { process.stdout.write(o.run_id); return; } } catch {}
    }
  });')"
assert_file_exists "$RUNS_DIR/$RUN_ID.manifest.json" "manifest written for $RUN_ID"

node - "$RUNS_DIR/$RUN_ID.manifest.json" <<'NODE'
const fs = require('fs');
const m = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const u = m.usage;
if (!u || typeof u !== 'object') throw new Error('manifest usage missing or not an object');
if (u.input_tokens !== 111) throw new Error(`usage.input_tokens: expected 111, got ${u.input_tokens}`);
if (u.output_tokens !== 22) throw new Error(`usage.output_tokens: expected 22, got ${u.output_tokens}`);
NODE
assert_eq "0" "$?" "manifest usage carries input_tokens 111 and output_tokens 22"

REPORT_OUT="$TEST_TMP/usage-report.json"
REPORT="$(node "$REPO_ROOT/scripts/dispatch-usage-report.js" --runs-dir "$RUNS_DIR" --out "$REPORT_OUT" --json 2>&1)"
REPORT_RC=$?
assert_eq "0" "$REPORT_RC" "dispatch-usage-report exits 0: $REPORT"
TOKENS_IN="$(printf '%s\n' "$REPORT" | node -e '
  let d = ""; process.stdin.on("data", (c) => d += c).on("end", () => {
    try {
      const o = JSON.parse(d);
      for (const runner of Object.values(o.by_runner || {})) {
        for (const group of Object.values(runner.by_model || {})) {
          if (group.tokens_in != null) { process.stdout.write(String(group.tokens_in)); return; }
        }
      }
    } catch {}
  });')"
assert_eq "111" "$TOKENS_IN" "usage report sums tokens_in 111 from the manifest"

# --- early-result paths print a parseable result line with usage null ---
# A nonexistent --worktree-parent trips die_precondition (precondition_failed, exit 2)
# before any worktree is created. The result line must still parse as JSON and carry
# "usage": null — the early-return statuses (precondition_failed / capability_refused /
# engine_unavailable / resource_budget_exhausted) must never hand the caller an empty
# string. lib.sh exports a hermetic AUTOPILOT_FLEET_TASK and points FLEET_BIN at a
# nonexistent binary, so the Fleet-Task gate fails open here and the run reaches the
# --worktree-parent check.
PRE_OUT="$(cd "$SBX" && "$SCRIPT" --branch mu-pre --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy \
  --worktree-parent "$TEST_TMP/nonexistent-parent" --pin-reason "test fixture" --no-verify-tip --no-verify-reason test-stub-scores-own-output 2>&1)"
PRE_RC=$?
assert_eq "2" "$PRE_RC" "nonexistent --worktree-parent dispatch exits 2 (precondition_failed): $PRE_OUT"
PRE_RESULT="$(status_line "$PRE_OUT")"
assert_contains "$PRE_RESULT" '"status": "precondition_failed"' "precondition failure publishes precondition_failed"
PRE_PARSE="$(printf '%s\n' "$PRE_RESULT" | node -e '
  let d = ""; process.stdin.on("data", (c) => d += c).on("end", () => {
    try {
      const o = JSON.parse(d);
      process.stdout.write(o.usage === null ? "usage-null" : `usage-not-null:${JSON.stringify(o.usage)}`);
    } catch (e) {
      process.stdout.write("PARSE-FAIL");
    }
  });')"
assert_eq "usage-null" "$PRE_PARSE" "precondition_failed result line parses via node and usage is null"

finalize_test
