#!/usr/bin/env bash
# Verify kimi broker missing-socket error message vs present-socket unknown-quota fallback.
. "$(dirname "$0")/lib.sh"
unset AUTOPILOT_KIMI_LOCAL_ALLOW
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH

export HOME="$TEST_TMP/home"
if [ -z "${AUTOPILOT_LIVE_DIR:-}" ]; then
  export AUTOPILOT_LIVE_DIR="${TEST_SHORT_TMP:-$TEST_TMP}/live"
fi
export ENGINE_CAPABILITY_DIR="$TEST_TMP/capability"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
export AUTOPILOT_KIMI_BROKER_WORK_ROOT="$TEST_TMP/shared"
export AUTOPILOT_FLEET_QUOTA_JSON_FILE="$TEST_TMP/missing-quota.json"
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_TMP_LOG_RETENTION_DAYS=0
export DISPATCH_DETACH=0

mkdir -p "$HOME" "$AUTOPILOT_LIVE_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR" \
  "$AUTOPILOT_DISPATCH_RUNS_DIR" "$AUTOPILOT_KIMI_BROKER_WORK_ROOT" "$TEST_TMP/repo/.claude"
chmod 700 "$AUTOPILOT_LIVE_DIR"

SBX="$TEST_TMP/repo"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.name=test -c user.email=t@t commit -q --allow-empty -m base
printf 'scaffold_tiers: off\n' > "$SBX/.claude/dispatch-config.md"
printf 'Smoke prompt.\n' > "$TEST_TMP/prompt"

SOCK_BASE="${TEST_SHORT_TMP:-$TEST_TMP}"

run_kimi_dispatch() {
  local label="$1"
  local sock="$2"
  shift 2
  (
    cd "$SBX" && env AUTOPILOT_KIMI_BROKER_SOCK="$sock" "$@" \
      bash "$REPO_ROOT/scripts/dispatch-hetero.sh" \
        --no-campaign --no-verify-tip --context-window off \
        --branch "kimi-$label" --base develop --timeout 60s \
        --prompt-file "$TEST_TMP/prompt" \
        --runner kimi --model kimi-code/kimi-for-coding
  ) > "$TEST_TMP/$label.json" 2> "$TEST_TMP/$label.stderr"
  DISPATCH_RC=$?
}

# Case 1: socket path does not exist -> explicit no-broker message, never "quota status unknown"
ABSENT_SOCK="$SOCK_BASE/absent-kimi-broker.sock"
rm -f "$ABSENT_SOCK"
run_kimi_dispatch absent "$ABSENT_SOCK"
assert_eq "$DISPATCH_RC" 2 "absent socket keeps precondition exit code 2"
ABSENT_JSON="$(cat "$TEST_TMP/absent.json")"
assert_contains "$ABSENT_JSON" "此主機沒有 kimi broker（socket: ${ABSENT_SOCK}）" \
  "absent socket reports host has no kimi broker with socket path"
assert_not_contains "$ABSENT_JSON" "quota status unknown" \
  "absent socket does not report quota status unknown"
node - "$TEST_TMP/absent.json" "$ABSENT_SOCK" <<'NODE'
const assert = require('assert/strict');
const fs = require('fs');
const payload = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
assert.equal(payload.status, 'precondition_failed');
assert.equal(payload.error, `此主機沒有 kimi broker（socket: ${process.argv[3]}）`);
NODE
assert_eq "$?" 0 "absent socket JSON payload parses cleanly with exact error"

# Case 1b: socket path does not exist even if fleet quota reports has_quota -> still refuses with no-broker message
cat > "$TEST_TMP/has-quota.json" <<'JSON'
{
  "harness": {
    "kimi": {
      "pct_5h": 15,
      "pct_7d": 20
    }
  }
}
JSON
run_kimi_dispatch absent-has-quota "$ABSENT_SOCK" AUTOPILOT_FLEET_QUOTA_JSON_FILE="$TEST_TMP/has-quota.json"
assert_eq "$DISPATCH_RC" 2 "absent socket refuses with exit code 2 even when fleet quota reports has_quota"
assert_contains "$(cat "$TEST_TMP/absent-has-quota.json")" "此主機沒有 kimi broker（socket: ${ABSENT_SOCK}）" \
  "absent socket does not fall through to has_quota"

# Case 2 (negative control): regular file exists at socket path, quota unreadable -> keeps "quota status unknown"
FILE_SOCK="$SOCK_BASE/present-regular-file.sock"
: > "$FILE_SOCK"
run_kimi_dispatch file-sock "$FILE_SOCK"
assert_eq "$DISPATCH_RC" 2 "regular-file socket stub keeps precondition exit code 2"
FILE_JSON="$(cat "$TEST_TMP/file-sock.json")"
assert_contains "$FILE_JSON" "kimi broker unavailable (quota status unknown; not claiming exhausted)" \
  "negative control: existing file with unreadable quota keeps quota status unknown"
assert_not_contains "$FILE_JSON" "此主機沒有 kimi broker" \
  "negative control: existing file does not claim host has no kimi broker"

# Case 3: codex plugin mirror stays byte-identical to scripts/dispatch-hetero.sh
cmp -s "$REPO_ROOT/scripts/dispatch-hetero.sh" "$REPO_ROOT/platforms/codex/plugin/scripts/dispatch-hetero.sh"
assert_eq "$?" 0 "codex plugin mirror matches scripts/dispatch-hetero.sh"

finalize_test
