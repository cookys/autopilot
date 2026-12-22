#!/usr/bin/env bash
# Token seat (AUTOPILOT_TOKEN_SEAT=1 + CLAUDE_CODE_OAUTH_TOKEN) may seed an empty
# mode-0700 CLAUDE_CONFIG_DIR when no source .credentials.json exists. Ordinary
# seats and a declared seat with no token still fail closed. HOME and
# CLAUDE_CONFIG_DIR are fixtures under $TEST_TMP; the real config dir is never read.
. "$(dirname "$0")/lib.sh"

unset CLAUDE_CODE_OAUTH_TOKEN AUTOPILOT_TOKEN_SEAT CLAUDE_SECURESTORAGE_CONFIG_DIR ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_CUSTOM_HEADERS
export HOME="$TEST_TMP/home"
mkdir -p "$HOME/.claude"
export CLAUDE_CONFIG_DIR="$TEST_TMP/empty-config"
mkdir -p "$CLAUDE_CONFIG_DIR"
PARENT="$TEST_TMP/parent"
mkdir -p "$PARENT"
SCRIPT="$REPO_ROOT/scripts/lib/seed-claude-config.js"
DUMMY_TOKEN="dummy-not-a-secret"

reset_parent() { rm -rf "$PARENT"; mkdir -p "$PARENT"; }
left() { find "$PARENT" -mindepth 1 -maxdepth 1 -type d -name 'claude-config-*' 2>/dev/null | wc -l | tr -d ' '; }

# positive: seat + token + no credentials file
reset_parent
AUTOPILOT_TOKEN_SEAT=1 CLAUDE_CODE_OAUTH_TOKEN="$DUMMY_TOKEN" node "$SCRIPT" --check >/dev/null 2>"$TEST_TMP/pos-check.err"
assert_eq "$?" "0" "positive: --check exits 0 when the token seat has no credentials file"
assert_eq "$(cat "$TEST_TMP/pos-check.err")" "" "positive: --check prints nothing"

reset_parent
SHOT="$(AUTOPILOT_TOKEN_SEAT=1 CLAUDE_CODE_OAUTH_TOKEN="$DUMMY_TOKEN" node "$SCRIPT" --parent "$PARENT" 2>"$TEST_TMP/pos-shot.err")"
assert_eq "$?" "0" "positive: single-shot exits 0"
test -d "$SHOT"
assert_eq "$?" "0" "positive: single-shot prints an existing dir"
assert_eq "$(stat -c %a "$SHOT")" "700" "positive: seeded dir mode is 700"
assert_eq "$(ls -A "$SHOT" | wc -l | tr -d ' ')" "0" "positive: seeded dir has no credentials file"
case "$SHOT" in
  "$PARENT"/claude-config-*) ;;
  *) fail "positive: single-shot dir is not under --parent: $SHOT" ;;
esac
rm -rf "$SHOT"

reset_parent
SEEN="$TEST_TMP/pos-seen"
rm -f "$SEEN"
AUTOPILOT_TOKEN_SEAT=1 CLAUDE_CODE_OAUTH_TOKEN="$DUMMY_TOKEN" node "$SCRIPT" --exec --parent "$PARENT" -- bash -c 'printf "%s %s\n" "$CLAUDE_CONFIG_DIR" "$(stat -c %a "$CLAUDE_CONFIG_DIR")" > "$1"; ls -A "$CLAUDE_CONFIG_DIR" >> "$1"' _ "$SEEN"
assert_eq "$?" "0" "positive: --exec child exits 0"
CFG_LINE="$(sed -n '1p' "$SEEN")"
CFG_DIR="${CFG_LINE%% *}"
case "$CFG_DIR" in
  "$PARENT"/claude-config-*) ;;
  *) fail "positive: child CLAUDE_CONFIG_DIR is not the seeded dir: $CFG_DIR" ;;
esac
assert_eq "${CFG_LINE##* }" "700" "positive: child saw mode 700"
assert_eq "$(sed -n '2p' "$SEEN")" "" "positive: child saw no credentials file"
test ! -d "$CFG_DIR"
assert_eq "$?" "0" "positive: seeded dir is removed after --exec"
assert_eq "$(left)" "0" "positive: no claude-config-* dir left"

# sweep and collect still accept a dir that has no credentials file
reset_parent
mkdir -p "$PARENT/claude-config-empty" "$PARENT/claude-config-kept"
printf '%s\n' '{"fake":"not-a-secret"}' > "$PARENT/claude-config-kept/.credentials.json"
SWEEP="$(node "$SCRIPT" --sweep "$PARENT" 2>"$TEST_TMP/sweep.err")"
assert_eq "$?" "1" "sweep: a sibling that has credentials is still listed"
assert_eq "$SWEEP" "$(cd "$PARENT/claude-config-kept" && pwd)/.credentials.json" "sweep: empty seed dir is not a hit"
test -d "$PARENT/claude-config-empty"
assert_eq "$?" "0" "sweep: empty seed dir is not deleted"

CF_BIN="$TEST_TMP/cfbin"
CF_LOG="$TEST_TMP/cf.log"
mkdir -p "$CF_BIN"
cat > "$CF_BIN/codeforge" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "$CODEFORGE_LOG"
exit 0
EOF
chmod +x "$CF_BIN/codeforge"
reset_parent
rm -f "$CF_LOG"
# lib.sh sets AUTOPILOT_CODEFORGE_COLLECT=off so suites never call the real collector.
env -u AUTOPILOT_CODEFORGE_COLLECT PATH="$CF_BIN:$PATH" CODEFORGE_LOG="$CF_LOG" \
  AUTOPILOT_TOKEN_SEAT=1 CLAUDE_CODE_OAUTH_TOKEN="$DUMMY_TOKEN" \
  node "$SCRIPT" --exec --parent "$PARENT" -- true >/dev/null 2>"$TEST_TMP/collect.err"
assert_eq "$?" "0" "collect: --exec of an empty seed dir still exits with the child status"
assert_contains "$(cat "$CF_LOG")" "usage collect --claude-dir" "collect: empty seed dir is still offered to codeforge"
assert_eq "$(left)" "0" "collect: dir removed after collect"

# negative: ordinary seat, no file
reset_parent
node "$SCRIPT" --check >/dev/null 2>"$TEST_TMP/neg-ordinary.err"
assert_eq "$?" "2" "negative: seat unset and no credentials file exits 2"
assert_contains "$(cat "$TEST_TMP/neg-ordinary.err")" "source credentials missing or unreadable" "negative: ordinary seat names the missing file"
assert_contains "$(cat "$TEST_TMP/neg-ordinary.err")" "Agent tool with model: fable" "negative: ordinary seat refusal names the in-session remedy"

# negative: declared seat, no token
reset_parent
AUTOPILOT_TOKEN_SEAT=1 node "$SCRIPT" --check >/dev/null 2>"$TEST_TMP/neg-notoken.err"
assert_eq "$?" "2" "negative: seat=1 without a token exits 2"
assert_contains "$(cat "$TEST_TMP/neg-notoken.err")" "token seat refused" "negative: seat=1 without a token is the token-seat refusal"
assert_not_contains "$(cat "$TEST_TMP/neg-notoken.err")" "$DUMMY_TOKEN" "negative: refusal does not print a token"

# negative: seat + token + credentials file present still copies mode 0600
reset_parent
# A real OAuth-shaped fixture (far-future expiry, fake refresh) so the
# login-copy gate admits it; the copy blanks the refresh field.
printf '{"claudeAiOauth":{"accessToken":"FAKE-ACCESS-NOT-REAL","refreshToken":"FAKE-REFRESH-NOT-REAL","expiresAt":9999999999999}}\n' > "$CLAUDE_CONFIG_DIR/.credentials.json"
SHOT2="$(AUTOPILOT_TOKEN_SEAT=1 CLAUDE_CODE_OAUTH_TOKEN="$DUMMY_TOKEN" node "$SCRIPT" --parent "$PARENT" 2>"$TEST_TMP/neg-copy.err")"
assert_eq "$?" "0" "negative: seat + token + source file still seeds"
assert_eq "$(stat -c %a "$SHOT2/.credentials.json")" "600" "negative: copied credentials stay mode 0600"
grep -q '"refreshToken": ""' "$SHOT2/.credentials.json" || fail "negative: copied credentials keep a live refresh field"
assert_not_contains "$(cat "$SHOT2/.credentials.json")" "FAKE-REFRESH" "negative: copy carries no refresh credential"
assert_not_contains "$(cat "$TEST_TMP/neg-copy.err")" "FAKE-REFRESH" "negative: stderr does not contain credential bytes"
rm -rf "$SHOT2"
rm -f "$CLAUDE_CONFIG_DIR/.credentials.json"

# precondition text carries the seed's one-line stderr (both rails)
STUB="$TEST_TMP/claude-stub"
cat > "$STUB" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$STUB"
printf 'diff --git a/a b/a\n' > "$TEST_TMP/d.diff"
printf 'prompt\n' > "$TEST_TMP/p.txt"
export TMPDIR="$TEST_TMP/tmproot"
mkdir -p "$TMPDIR"
export AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID
REV_OUT="$(bash "$REPO_ROOT/scripts/dispatch-review.sh" --runner claude-native --model haiku --diff-file "$TEST_TMP/d.diff" --bin "$STUB" --timeout 20s 2>/dev/null || true)"
assert_contains "$REV_OUT" "source credentials missing or unreadable" "review precondition includes the seed reason"
assert_not_contains "$REV_OUT" "source .credentials.json missing/unreadable" "review precondition is not the fixed guess"
AUTH_OUT="$(bash "$REPO_ROOT/scripts/dispatch-author.sh" --runner claude-native --model haiku --prompt-file "$TEST_TMP/p.txt" --bin "$STUB" --timeout 20s 2>/dev/null || true)"
assert_contains "$AUTH_OUT" "source credentials missing or unreadable" "author precondition includes the seed reason"
assert_not_contains "$AUTH_OUT" "source .credentials.json missing/unreadable" "author precondition is not the fixed guess"
assert_contains "$AUTH_OUT" "Agent tool with model: fable" "author precondition carries the in-session remedy"

finalize_test
