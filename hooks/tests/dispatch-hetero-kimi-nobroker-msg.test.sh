#!/usr/bin/env bash
# Verify kimi broker missing-path error message (names every missing path, both env seams, the
# broker-paths config file and --kimi-bin, including the work root when the socket itself
# exists), the group-unresolvable
# refusal (no hard-coded group, socket path in the message; the worker-start one-liner surfaces
# the client's message, not an uncaught-exception source location), and the
# present-socket unknown-quota fallback.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
unset AUTOPILOT_KIMI_LOCAL_ALLOW
unset AUTOPILOT_KIMI_BROKER_GROUP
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
# Read-only /tmp hosts: pin the ticket lock to the per-test sandbox like the other dispatch suites.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.t/locks"

mkdir -p "$HOME" "$AUTOPILOT_LIVE_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR" \
  "$AUTOPILOT_DISPATCH_RUNS_DIR" "$AUTOPILOT_KIMI_BROKER_WORK_ROOT" "$AUTOPILOT_TICKET_LOCK_DIR" "$TEST_TMP/repo/.claude"
chmod 700 "$AUTOPILOT_LIVE_DIR" "$AUTOPILOT_TICKET_LOCK_DIR"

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
        --no-campaign --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off \
        --branch "kimi-$label" --base develop --timeout 60s \
        --prompt-file "$TEST_TMP/prompt" \
        --runner kimi --model kimi-code/kimi-for-coding
  ) > "$TEST_TMP/$label.json" 2> "$TEST_TMP/$label.stderr"
  DISPATCH_RC=$?
}

# The refusal also names the broker-paths config file seam (feat/broker-paths-file): mirror the
# script's own default so the exact-message contract tracks dispatch-hetero.sh byte for byte.
BROKER_PATHS_FILE="${AUTOPILOT_BROKER_PATHS_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/autopilot/broker-paths.json}"

NEW_PATH_MSG() { # missing-paths... -> the exact one-line refusal
  printf 'kimi broker path missing: %s (set AUTOPILOT_KIMI_BROKER_SOCK/AUTOPILOT_KIMI_BROKER_WORK_ROOT, configure %s, or use --kimi-bin for the local CLI)' "$*" "$BROKER_PATHS_FILE"
}

# Case 1: socket path does not exist -> explicit missing-path message before any spend, never
# "quota status unknown". The work root exists here, so only the socket is named.
ABSENT_SOCK="$SOCK_BASE/absent-kimi-broker.sock"
rm -f "$ABSENT_SOCK"
run_kimi_dispatch absent "$ABSENT_SOCK"
assert_eq "$DISPATCH_RC" 2 "absent socket keeps precondition exit code 2"
ABSENT_JSON="$(cat "$TEST_TMP/absent.json")"
assert_contains "$ABSENT_JSON" "$(NEW_PATH_MSG "$ABSENT_SOCK")" \
  "absent socket names the missing path plus both env seams and --kimi-bin"
assert_not_contains "$ABSENT_JSON" "quota status unknown" \
  "absent socket does not report quota status unknown"
node - "$TEST_TMP/absent.json" "$ABSENT_SOCK" "$BROKER_PATHS_FILE" <<'NODE'
const assert = require('assert/strict');
const fs = require('fs');
const payload = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
assert.equal(payload.status, 'precondition_failed');
assert.equal(payload.error, `kimi broker path missing: ${process.argv[3]} (set AUTOPILOT_KIMI_BROKER_SOCK/AUTOPILOT_KIMI_BROKER_WORK_ROOT, configure ${process.argv[4]}, or use --kimi-bin for the local CLI)`);
NODE
assert_eq "$?" 0 "absent socket JSON payload parses cleanly with exact error"

# Case 1b: socket path does not exist even if fleet quota reports has_quota -> still refuses with missing-path message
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
assert_contains "$(cat "$TEST_TMP/absent-has-quota.json")" "$(NEW_PATH_MSG "$ABSENT_SOCK")" \
  "absent socket does not fall through to has_quota"

# Case 1c (negative control): both the socket and the work root are missing -> one line names both.
run_kimi_dispatch absent-both "$ABSENT_SOCK" AUTOPILOT_KIMI_BROKER_WORK_ROOT="$TEST_TMP/absent-work-root"
assert_eq "$DISPATCH_RC" 2 "absent socket and work root keep precondition exit code 2"
assert_contains "$(cat "$TEST_TMP/absent-both.json")" "$(NEW_PATH_MSG "$ABSENT_SOCK" "$TEST_TMP/absent-work-root")" \
  "both missing paths are named on one line"

# Case 2 (negative control): regular file exists at socket path, quota unreadable -> keeps "quota status unknown"
FILE_SOCK="$SOCK_BASE/present-regular-file.sock"
: > "$FILE_SOCK"
run_kimi_dispatch file-sock "$FILE_SOCK"
assert_eq "$DISPATCH_RC" 2 "regular-file socket stub keeps precondition exit code 2"
FILE_JSON="$(cat "$TEST_TMP/file-sock.json")"
assert_contains "$FILE_JSON" "kimi broker unavailable (quota status unknown; not claiming exhausted)" \
  "negative control: existing file with unreadable quota keeps quota status unknown"
assert_not_contains "$FILE_JSON" "kimi broker path missing" \
  "negative control: existing file does not claim the broker path is missing"

# Case 2b (negative control): socket exists but the configured work root does not -> the
# missing-path refusal still fires and names the work root; a present socket alone must not
# skip the check and fall through to "quota status unknown".
WR_ABSENT="$TEST_TMP/absent-work-root-2b"
rm -rf "$WR_ABSENT"
run_kimi_dispatch file-sock-no-workroot "$FILE_SOCK" AUTOPILOT_KIMI_BROKER_WORK_ROOT="$WR_ABSENT"
assert_eq "$DISPATCH_RC" 2 "present socket with absent work root keeps precondition exit code 2"
NO_WR_JSON="$(cat "$TEST_TMP/file-sock-no-workroot.json")"
assert_contains "$NO_WR_JSON" "$(NEW_PATH_MSG "$WR_ABSENT")" \
  "absent work root is named on the missing-path refusal when the socket exists"
assert_not_contains "$NO_WR_JSON" "$FILE_SOCK" \
  "present socket is not claimed missing"
assert_not_contains "$NO_WR_JSON" "quota status unknown" \
  "absent work root is not rephrased as quota status unknown"

# Case 3 (negative control): no group configured and the socket group unreadable (000 dir) ->
# the refusal names the socket path and AUTOPILOT_KIMI_BROKER_GROUP, never a hard-coded group.
G_DIR="$SOCK_BASE/g-denied"
mkdir -p "$G_DIR"
chmod 000 "$G_DIR"
run_kimi_dispatch group-unreadable "$G_DIR/sock"
chmod 755 "$G_DIR" || true
assert_eq "$DISPATCH_RC" 2 "unreadable socket group keeps precondition exit code 2"
GROUP_JSON="$(cat "$TEST_TMP/group-unreadable.json")"
assert_contains "$GROUP_JSON" "kimi broker group unknown (socket: $G_DIR/sock)" \
  "group refusal names the socket path"
assert_contains "$GROUP_JSON" "AUTOPILOT_KIMI_BROKER_GROUP" \
  "group refusal names the env seam that fixes it"
assert_not_contains "$GROUP_JSON" "lanegit" \
  "group refusal carries no hard-coded group name"
assert_not_contains "$GROUP_JSON" "quota" \
  "group refusal is not rephrased as a quota problem"

# Case 5 (negative control): worker-start group resolution — the socket vanished after the
# availability check and no group env is set, so brokerGroup throws. The one-liner must
# surface the client's message (socket path + env seam) as stderr line 1 with a non-zero
# exit, not an uncaught-exception source location. Run the exact expression from the script.
BG_LINE="$(grep -F 'brokerGroup(process.argv[2])' "$REPO_ROOT/scripts/dispatch-hetero.sh" | head -1)"
assert_neq "$BG_LINE" "" "worker-start group one-liner found in dispatch-hetero.sh"
BG_EXPR="$(printf '%s\n' "$BG_LINE" | sed -n "s/.*node -e '\(.*\)'.*$/\1/p")"
assert_neq "$BG_EXPR" "" "worker-start group one-liner extracted"
BG_RC=0
env -u AUTOPILOT_KIMI_BROKER_GROUP AUTOPILOT_KIMI_BROKER_SOCK="$ABSENT_SOCK" \
  node -e "$BG_EXPR" "$REPO_ROOT/scripts/lib/cursor-broker-client.js" kimi \
  >"$TEST_TMP/bg.stdout" 2>"$TEST_TMP/bg.stderr" || BG_RC=$?
assert_neq "$BG_RC" 0 "unresolvable broker group at worker start exits non-zero"
BG_FIRST="$(sed -n '1p' "$TEST_TMP/bg.stderr")"
assert_contains "$BG_FIRST" "$ABSENT_SOCK" "stderr line 1 names the vanished socket path"
assert_contains "$BG_FIRST" "AUTOPILOT_KIMI_BROKER_GROUP" "stderr line 1 names the env seam that fixes it"
assert_not_contains "$BG_FIRST" "[eval]" "stderr line 1 is the client message, not an uncaught-exception location"

# Case 4: codex plugin mirror stays byte-identical to scripts/dispatch-hetero.sh
cmp -s "$REPO_ROOT/scripts/dispatch-hetero.sh" "$REPO_ROOT/platforms/codex/plugin/scripts/dispatch-hetero.sh"
assert_eq "$?" 0 "codex plugin mirror matches scripts/dispatch-hetero.sh"

finalize_test
