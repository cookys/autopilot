#!/usr/bin/env bash
# g5: a symlinked ~/.codex directory with a regular auth.json must succeed, and
# a symlinked auth.json must not be copied by the managed-home or cleanroom paths.
# HOME is always a mktemp sandbox. Never reads the real ~/.claude or ~/.codex.
. "$(dirname "$0")/lib.sh"

export AUTOPILOT_STRIKE_WRITER=off
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
export DISPATCH_QUIET=1
unset AUTOPILOT_NONCLAUDE_HOME_DENY CODEX_HOME CLAUDE_CONFIG_DIR 2>/dev/null || true
: > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"

SBX_HOME="$TEST_TMP/sbx-home"
mkdir -p "$SBX_HOME/.claude" "$SBX_HOME/real-codex"
printf 'claude-home-secret-g5\n' > "$SBX_HOME/.claude/secret.txt"
# OAuth-shaped fake login: a JWT access_token whose exp is far in the future
# (2999) so the login-copy gate admits it, blanks the refresh field, and the
# marker survives in the signature segment so the assertion below still
# proves the copy happened. Built at runtime; never a hardcoded token.
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp:32503680000})}.regular-auth-via-codex-dir-symlink`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { id_token: "FAKE-ID-NOT-REAL", access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL", account_id: "FAKE-ACCOUNT-NOT-REAL" } }) + "\n", { mode: 0o600 });
' "$SBX_HOME/real-codex/auth.json"
ln -sfn "$SBX_HOME/real-codex" "$SBX_HOME/.codex"
export HOME="$SBX_HOME"

# 1. ~/.codex is a symlink to another directory; auth.json inside it is a regular file.
DIR_SYM="$(
  export HOME="$SBX_HOME"
  unset CODEX_HOME
  # shellcheck disable=SC1091
  source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
  if nonclaude_home_deny_prepare_codex_home; then
    printf 'RC=0\n'
    cat "$NONCLAUDE_HOME_DENY_CODEX_HOME/auth.json" 2>/dev/null || true
    nonclaude_home_deny_cleanup
  else
    printf 'RC=1 ERR=%s\n' "${NONCLAUDE_HOME_DENY_ERR:-}"
  fi
)"
assert_contains "$DIR_SYM" "RC=0" "symlinked ~/.codex directory with a regular auth.json succeeds"
assert_contains "$DIR_SYM" "regular-auth-via-codex-dir-symlink" "regular auth.json behind a directory symlink is copied"

# 2. prepare_managed_codex_home must not follow an auth.json symlink into a fake claude home.
FAKE_CLAUDE="$TEST_TMP/fake-claude-home"
mkdir -p "$FAKE_CLAUDE" "$TEST_TMP/controller-codex"
printf 'claude-home-secret-g5-managed\n' > "$FAKE_CLAUDE/secret.txt"
ln -sfn "$FAKE_CLAUDE/secret.txt" "$TEST_TMP/controller-codex/auth.json"
FNS="$TEST_TMP/managed-fn.sh"
awk '$0 == "prepare_managed_codex_home() {" {p=1} p {print} p && $0 == "}" {exit}' \
  "$REPO_ROOT/scripts/dispatch-hetero.sh" > "$FNS"
MANAGED_ERR="$TEST_TMP/managed.err"
MANAGED_OUT="$TEST_TMP/managed.out"
set +e
(
  export HOME="$SBX_HOME" CODEX_HOME="$TEST_TMP/controller-codex" SANDBOX=off
  unset MANAGED_CODEX_HOME
  # shellcheck disable=SC1091
  source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
  # shellcheck disable=SC1091
  source "$FNS"
  prepare_managed_codex_home
) >"$MANAGED_OUT" 2>"$MANAGED_ERR"
MANAGED_RC=$?
set -e
MANAGED_HITS="$(find "$TEST_TMP" -type f -name auth.json -exec grep -l -- 'claude-home-secret-g5-managed' {} + 2>/dev/null || true)"
assert_neq "0" "$MANAGED_RC" "prepare_managed_codex_home rejects a symlink auth.json"
assert_eq "1" "$(grep -c . "$MANAGED_ERR" || true)" "prepare_managed_codex_home prints one stderr line"
assert_contains "$(cat "$MANAGED_ERR")" "nonclaude_home_deny_auth_symlink" "prepare_managed_codex_home names the symlink refusal"
assert_eq "" "$MANAGED_HITS" "prepare_managed_codex_home does not copy the symlink target"

# 3. cleanroom-launch must not copy a symlink auth.json into the seat.
CR_CLAUDE="$TEST_TMP/fake-claude-cleanroom"
mkdir -p "$CR_CLAUDE" "$TEST_TMP/bin-dir" "$TEST_TMP/packet/tree"
printf 'claude-home-secret-g5-cleanroom\n' > "$CR_CLAUDE/secret.txt"
ln -sfn "$CR_CLAUDE/secret.txt" "$TEST_TMP/auth-link.json"
printf 'x\n' > "$TEST_TMP/packet/tree/README.md"
printf 'prompt\n' > "$TEST_TMP/prompt.txt"
printf '#!/bin/sh\nexit 0\n' > "$TEST_TMP/bin-dir/codex"
printf 'host\n' > "$TEST_TMP/bin-dir/codex-code-mode-host"
chmod +x "$TEST_TMP/bin-dir/codex"
SEAT="$TEST_TMP/seat-root"
CR_ERR="$TEST_TMP/cleanroom.err"
CR_OUT="$TEST_TMP/cleanroom.out"
set +e
HOME="$SBX_HOME" "$REPO_ROOT/scripts/lib/cleanroom-launch.sh" \
  --profile codex --packet-dir "$TEST_TMP/packet" --prompt-file "$TEST_TMP/prompt.txt" \
  --out "$TEST_TMP/cr.out" --err "$TEST_TMP/cr.err" --timeout 5s --model m --effort low \
  --bin-dir "$TEST_TMP/bin-dir" --auth-file "$TEST_TMP/auth-link.json" \
  --seat-root "$SEAT" --keep-seat \
  >"$CR_OUT" 2>"$CR_ERR"
CR_RC=$?
set -e
CR_HITS=""
if [ -d "$SEAT" ]; then
  CR_HITS="$(find "$SEAT" -type f -name auth.json -exec grep -l -- 'claude-home-secret-g5-cleanroom' {} + 2>/dev/null || true)"
fi
assert_neq "0" "$CR_RC" "cleanroom-launch rejects a symlink auth.json"
assert_eq "1" "$(grep -c . "$CR_ERR" || true)" "cleanroom-launch prints one stderr line"
assert_contains "$(cat "$CR_ERR")" "nonclaude_home_deny_auth_symlink" "cleanroom-launch names the symlink refusal"
assert_eq "" "$CR_HITS" "cleanroom-launch does not copy the symlink target"

finalize_test
