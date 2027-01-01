#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# g4 reverse probes: non-codex /run/user mask, blind review without bwrap, auth.json symlink.
# HOME is always a mktemp sandbox. Never reads the real ~/.claude.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels

export AUTOPILOT_STRIKE_WRITER=off
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
export DISPATCH_QUIET=1
export AUTOPILOT_SETTLE_MS=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/dispatch-runs"
mkdir -p "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR" "$AUTOPILOT_DISPATCH_RUNS_DIR"
: > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TEST_TMP/fleet-stub"
chmod +x "$TEST_TMP/fleet-stub"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/fleet-stub"
export FLEET_BIN="$TEST_TMP/fleet-stub"
unset AUTOPILOT_NONCLAUDE_HOME_DENY CODEX_HOME CLAUDE_CONFIG_DIR 2>/dev/null || true

SBX_HOME="$TEST_TMP/sbx-home"
mkdir -p "$SBX_HOME/.claude" "$SBX_HOME/.codex" "$SBX_HOME/.local/state/autopilot"
printf '{"oauth":"CANARY_CLAUDE_JSON_G4"}\n' > "$SBX_HOME/.claude.json"
printf 'claude-home-secret-g4\n' > "$SBX_HOME/.claude/secret.txt"
export HOME="$SBX_HOME"

# 1. Non-codex deny prefix must hide a file under /run/user/$UID. /dev/shm stays writable.
if ! command -v bwrap >/dev/null 2>&1 || ! bwrap --bind / / --dev-bind /dev /dev --proc /proc true >/dev/null 2>&1; then
  echo "FAIL [nonclaude-home-deny-g4] bwrap cannot start on this host"
  finalize_test
  exit 1
fi
RUN_USER="/run/user/$(id -u)"
CANARY="$RUN_USER/nhd-g4-canary-$$"
if [ -d "$RUN_USER" ] && printf 'CANARY_RUN_USER_G4\n' > "$CANARY" 2>/dev/null; then
  G4_BUS="$(
    export HOME="$SBX_HOME"
    # shellcheck disable=SC1091
    source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
    trap 'nonclaude_home_deny_cleanup' EXIT
    nonclaude_home_deny_prepare grok grok-4.7 g4-bus >/dev/null
    nonclaude_home_deny_build_prefix
    bus_out="$("${NONCLAUDE_HOME_DENY_PREFIX[@]}" cat "$CANARY" 2>&1)" || true
    shm_out="$("${NONCLAUDE_HOME_DENY_PREFIX[@]}" sh -c 'f=/dev/shm/nhd-g4-shm-$$; echo SHM_OK > "$f" && cat "$f"' 2>&1)" || true
    printf 'BUS=%s\nSHM=%s\n' "$(printf '%s' "$bus_out" | tr '\n' ' ')" "$(printf '%s' "$shm_out" | tr '\n' ' ')"
  )"
  rm -f "$CANARY"
  assert_not_contains "$G4_BUS" "CANARY_RUN_USER_G4" "non-codex bwrap: /run/user/\$UID file is not readable"
  assert_contains "$G4_BUS" "SHM_OK" "non-codex bwrap: /dev/shm tmpfs stays writable"

  # Same mask on the hetero sandbox argv, which replaces the deny prefix when sandbox is on.
  FNS="$TEST_TMP/sandbox-fns.sh"
  for f in current_runner_name sandbox_setup; do
    awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$REPO_ROOT/scripts/dispatch-hetero.sh" >> "$FNS"
  done
  printf 'CANARY_RUN_USER_G4\n' > "$CANARY"
  SBX_OUT="$(
    export HOME="$SBX_HOME" WT="$TEST_TMP/wt-sandbox" RUNNER_RESOLVED=1
    mkdir -p "$WT"
    # shellcheck disable=SC1091
    . "$FNS"
    sandbox_setup >/dev/null || { echo SETUP_FAILED; exit 0; }
    bus_out="$("${SANDBOX_ARGV[@]}" cat "$CANARY" 2>&1)" || true
    shm_out="$("${SANDBOX_ARGV[@]}" sh -c 'f=/dev/shm/nhd-g4-sbx-$$; echo SHM_OK > "$f" && cat "$f"' 2>&1)" || true
    printf 'BUS=%s\nSHM=%s\n' "$(printf '%s' "$bus_out" | tr '\n' ' ')" "$(printf '%s' "$shm_out" | tr '\n' ' ')"
    rm -rf "$SANDBOX_TMP"
  )"
  rm -f "$CANARY"
  assert_not_contains "$SBX_OUT" "SETUP_FAILED" "hetero sandbox argv builds"
  assert_not_contains "$SBX_OUT" "CANARY_RUN_USER_G4" "hetero sandbox: /run/user/\$UID file is not readable"
  assert_contains "$SBX_OUT" "SHM_OK" "hetero sandbox: /dev/shm tmpfs stays writable"
else
  echo "FAIL [nonclaude-home-deny-g4] could not plant /run/user canary"
  finalize_test
  exit 1
fi

# 2. Blind cleanroom must not start when the deny bwrap is absent.
# A stub CLEANROOM_BWRAP used to skip deny prepare and still launch.
NO_BWRAP_PATH="$TEST_TMP/nobwrap-path"
mkdir -p "$NO_BWRAP_PATH"
for d in /bin /usr/bin; do
  [ -d "$d" ] || continue
  for p in "$d"/*; do
    b="$(basename "$p")"
    [ "$b" = "bwrap" ] && continue
    [ -e "$NO_BWRAP_PATH/$b" ] && continue
    ln -s "$p" "$NO_BWRAP_PATH/$b" 2>/dev/null || true
  done
done
if [ -n "$(command -v node 2>/dev/null || true)" ]; then
  ln -sfn "$(command -v node)" "$NO_BWRAP_PATH/node"
fi
STUB_BWRAP="$TEST_TMP/stub-bwrap"
printf '#!/usr/bin/env bash\nexit 0\n' > "$STUB_BWRAP"
chmod +x "$STUB_BWRAP"
LAUNCH_LOG="$TEST_TMP/launch.log"
: > "$LAUNCH_LOG"
LAUNCHER="$TEST_TMP/stub-launcher.sh"
cat > "$LAUNCHER" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$LAUNCH_LOG"
# argv arrives as several words; a here-string would join them into one line and -x would never match.
if grep -qx -- '--preflight' < <(printf '%s\n' "$@"); then
  exit 0
fi
echo WORKER_STARTED >> "$LAUNCH_LOG"
exit 0
EOF
chmod +x "$LAUNCHER"
PKT="$TEST_TMP/pkt"
mkdir -p "$PKT/tree"
printf '{}\n' > "$PKT/MANIFEST.json"
printf 'x\n' > "$PKT/tree/README.md"
DIFF_FILE="$TEST_TMP/one.diff"
printf '%s\n' 'diff --git a/a b/a' '--- a/a' '+++ b/a' '@@ -1 +1 @@' '-a' '+b' > "$DIFF_FILE"
STUB_AGY="$TEST_TMP/stub-agy"
printf '#!/usr/bin/env bash\nexit 0\n' > "$STUB_AGY"
chmod +x "$STUB_AGY"
# versioned --version so the agy model gate can pass if it runs that far
if [ -f "$REPO_ROOT/hooks/tests/lib/dispatch-review-fixtures.sh" ]; then
  # shellcheck disable=SC1091
  . "$REPO_ROOT/hooks/tests/lib/dispatch-review-fixtures.sh"
  make_agy_stub_versioned "$STUB_AGY" || true
fi
export AGY_STUB_MODELS="$(printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)')"
BLIND_ERR="$TEST_TMP/blind.err"
BLIND_OUT="$TEST_TMP/blind.out"
set +e
PATH="$NO_BWRAP_PATH" HOME="$SBX_HOME" \
  AUTOPILOT_BLIND_DISCOVERY=1 \
  AUTOPILOT_REVIEW_PACKET_DIR="$PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$STUB_BWRAP" \
  AUTOPILOT_CLEANROOM_LAUNCHER="$LAUNCHER" \
  AUTOPILOT_KIMI_LOCAL_ALLOW=1 \
  "$REPO_ROOT/scripts/dispatch-review.sh" \
  --runner agy --model gemini-3.7-flash-high --diff-file "$DIFF_FILE" --bin "$STUB_AGY" --timeout 30 \
  >"$BLIND_OUT" 2>"$BLIND_ERR"
BLIND_RC=$?
set -e
assert_neq "0" "$BLIND_RC" "blind cleanroom without deny bwrap exits non-zero"
assert_not_contains "$(cat "$LAUNCH_LOG")" "WORKER_STARTED" "blind cleanroom without deny bwrap does not start the worker"
ERR_LINES="$(grep -c . "$BLIND_ERR" || true)"
assert_eq "1" "$ERR_LINES" "blind cleanroom without deny bwrap prints one stderr line"
assert_contains "$(cat "$BLIND_ERR")" "nonclaude_home_deny_bwrap_unavailable" "blind cleanroom without deny bwrap names the deny bwrap failure"

# 3. auth.json symlink into the claude home must not be copied. A regular file still is.
# The regular file must be OAuth-shaped: nonclaude_home_deny_prepare_codex_home runs the
# login-copy gate (lib/login-copy.js), which reads the access_token JWT `exp` (Unix
# seconds) and refuses an unreadable one. Built at runtime (three segments, middle =
# base64url-encoded exp far in the future); the marker lives in the signature segment
# so the byte-survival assertion below still proves the copy happened.
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp:32503680000})}.fake-regular-auth`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL" } }) + "\n", { mode: 0o600 });
' "$SBX_HOME/.codex/auth.json"
REG="$(
  export HOME="$SBX_HOME" CODEX_HOME="$SBX_HOME/.codex"
  # shellcheck disable=SC1091
  source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
  if nonclaude_home_deny_prepare_codex_home; then
    printf 'RC=0\n'
    cat "$NONCLAUDE_HOME_DENY_CODEX_HOME/auth.json" 2>/dev/null || true
    nonclaude_home_deny_cleanup
  else
    printf 'RC=1\n'
  fi
)"
assert_contains "$REG" "RC=0" "regular auth.json is copied"
assert_contains "$REG" "fake-regular-auth" "regular auth.json bytes survive"

ln -sfn "$SBX_HOME/.claude/secret.txt" "$SBX_HOME/.codex/auth.json"
SYM="$(
  export HOME="$SBX_HOME" CODEX_HOME="$SBX_HOME/.codex"
  # shellcheck disable=SC1091
  source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
  if nonclaude_home_deny_prepare_codex_home; then
    printf 'RC=0\n'
    if [ -n "${NONCLAUDE_HOME_DENY_CODEX_HOME:-}" ] && [ -f "$NONCLAUDE_HOME_DENY_CODEX_HOME/auth.json" ]; then
      echo COPIED
      cat "$NONCLAUDE_HOME_DENY_CODEX_HOME/auth.json"
    else
      echo NOT_COPIED
    fi
    nonclaude_home_deny_cleanup
  else
    printf 'RC=1\n'
    echo NOT_COPIED
  fi
)"
assert_not_contains "$SYM" "claude-home-secret-g4" "symlink auth.json does not copy claude home bytes"
assert_not_contains "$SYM" $'RC=0\nCOPIED' "symlink auth.json is not imported as a copied file"
assert_contains "$SYM" "NOT_COPIED" "symlink auth.json leaves no copied auth.json"

finalize_test
