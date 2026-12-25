# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
#!/usr/bin/env bash
# dispatch-hetero Codex effort regression; no live runner or network.
# TMPDIR hygiene: lib.sh creates TEST_TMP under $TMPDIR (mktemp -d -t). On a host whose
# /tmp is a read-only mount — or when the caller cleared TMPDIR (`env -u TMPDIR`, as the
# task's verify command does) — that fails before the first assertion. Fall back to a
# writable per-user runtime dir (XDG_RUNTIME_DIR → /run/user/<uid> → /dev/shm) only in
# that case; a normal writable /tmp or explicit TMPDIR is untouched.
if ! { [ -n "${TMPDIR:-}" ] && [ -d "$TMPDIR" ] && [ -w "$TMPDIR" ]; } \
   && ! { [ -z "${TMPDIR:-}" ] && [ -d /tmp ] && [ -w /tmp ]; }; then
  __tt_tmp_base="${XDG_RUNTIME_DIR:-}"
  { [ -n "$__tt_tmp_base" ] && [ -d "$__tt_tmp_base" ] && [ -w "$__tt_tmp_base" ]; } || __tt_tmp_base="/run/user/$(id -u)"
  { [ -d "$__tt_tmp_base" ] && [ -w "$__tt_tmp_base" ]; } || __tt_tmp_base="/dev/shm"
  mkdir -p "$__tt_tmp_base/autopilot-test-tmp" && export TMPDIR="$__tt_tmp_base/autopilot-test-tmp"
  unset __tt_tmp_base
fi
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
export AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json"
fresh_pace_fixture "$REPO_ROOT/scripts/fixtures/pace-select/quota-default.json" "$TEST_TMP/quota-default.fresh.json"
export AUTOPILOT_PACE_FILE="$TEST_TMP/quota-default.fresh.json"
# engine-preflight skips codex without a non-empty auth file; a placeholder keeps the test independent of the host login.
# The pre-start login-copy gate (scripts/lib/login-copy.js) also reads the access_token JWT `exp`
# (Unix seconds) and refuses an unreadable one, so the placeholder carries one — built at runtime
# (three segments, middle = base64url-encoded exp a few days out), never a hardcoded token string.
mkdir -p "$TEST_TMP/codex-home"
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400;
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp})}.FAKE-SIGNATURE-NOT-REAL`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL" } }) + "\n", { mode: 0o600 });
' "$TEST_TMP/codex-home/auth.json"
export CODEX_HOME="$TEST_TMP/codex-home"
export DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

# 489214c616 made every non-Claude worker (codex included) refuse unless a bwrap home-deny
# sandbox can start. A host whose kernel forbids unprivileged user namespaces fails that probe,
# and the suite would then go red for a reason unrelated to effort. Probe once and disable the
# deny sandbox ONLY when bwrap cannot start — the same isolation dispatch-hetero-grok-identity
# uses. Never a skip: the effort assertions below still run either way.
if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
fi

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Create codex-argv.txt.\n' > "$PROMPT"

# Same probe responses and argv capture as dispatch-hetero.test.sh.
STUB_CODEX="$TEST_TMP/codex"
CODEX_ARGV="$TEST_TMP/codex.argv"
# 2ae7b161ff spawns every worker under `env -i` plus a fixed allowlist, so an arbitrary
# variable the suite exports no longer reaches the stub. The capture path is therefore baked
# into the stub body as a literal (unquoted heredoc expands $CODEX_ARGV here, in the suite,
# while the stub's own runtime variables stay escaped), not read back from its environment.
cat > "$STUB_CODEX" <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
# The dispatch runs codex contained (private /tmp), so the argv goes into the worktree,
# where the dispatch commits it; the test reads it back from the dispatched branch.
printf '%s\n' "\$@" > codex-argv.txt
EOF
chmod +x "$STUB_CODEX"

run_codex() {
  local label="$1"
  shift
  # Each case must produce its own capture; a failed dispatch cannot reuse argv.
  : > "$CODEX_ARGV"
  OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
    --branch "feat/$label" --prompt-file "$PROMPT" --codex-bin "$STUB_CODEX" \
    --timeout 30s "$@" 2>&1)"
  local code=$?
  assert_eq 0 "$code" "$label dispatch exit ($OUT)"
  git -C "$SBX" show "feat/$label:codex-argv.txt" > "$CODEX_ARGV" 2>/dev/null || true
}

# 1. An unpinned Codex call defaults to low, never xhigh.
run_codex codex-default --runner codex --model gpt-5.3-codex-spark
ARGV="$(cat "$CODEX_ARGV")"
assert_contains "$ARGV" 'model_reasoning_effort="low"' 'case 1: default codex effort is low (impl default, scorecard event 38)'
assert_not_contains "$ARGV" 'xhigh' 'case 1: default codex effort excludes xhigh'

# 2. An explicit xhigh request wins over the default cap.
run_codex codex-explicit --runner codex --model gpt-5.3-codex-spark --effort xhigh
assert_contains "$(cat "$CODEX_ARGV")" 'model_reasoning_effort="xhigh"' 'case 2: explicit xhigh wins'

# 3. Auto with no named model takes Codex from the pace fixture, then caps effort.
# AUTOPILOT_LOCAL_FALLBACK_PRESET=null skips the implicit local probe (saturated local
# engine would go straight to grok); this case exercises the pace-ranking path.
AUTOPILOT_LOCAL_FALLBACK_PRESET=null run_codex codex-auto --runner auto
assert_contains "$OUT" 'pace: chose codex' 'case 3: pace input selects codex'
assert_contains "$(cat "$CODEX_ARGV")" 'model_reasoning_effort="low"' 'case 3: auto codex effort is low'

finalize_test
