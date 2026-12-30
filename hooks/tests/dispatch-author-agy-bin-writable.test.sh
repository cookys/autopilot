#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# dispatch-author-agy-bin-writable.test.sh — agy rewrites ~/.gemini/antigravity-cli/bin/agentapi on every run.
# Under the author rail's `bwrap --ro-bind / /` that dir was read-only, so any run_command failed with EROFS
# (<host>, hangar 01M8QYP6MS). The rail must mount a tmpfs on bin/ like log/ and crashes/.
# Negative control: DISPATCH_AUTHOR_SCRIPT=<pre-fix dispatch-author.sh> turns the write assertion red.
. "$(dirname "$0")/lib.sh"

export HOME="$HOOK_HOME"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session_isolation"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export AUTOPILOT_STRIKE_WRITER=off
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
mkdir -p "$HOME/.gemini/antigravity-cli/log" "$HOME/.gemini/antigravity-cli/crashes" "$HOME/.gemini/antigravity-cli/bin"

if ! command -v script >/dev/null 2>&1 || ! command -v bwrap >/dev/null 2>&1; then
  echo "SKIP [$TEST_NAME] script or bwrap missing"; exit 1  # whole-suite skip: not a pass
fi

SCRIPT="${DISPATCH_AUTHOR_SCRIPT:-$REPO_ROOT/scripts/dispatch-author.sh}"
PROMPT="$TEST_TMP/prompt.txt"; printf '%s' "Write one bullet." > "$PROMPT"

STUB="$TEST_TMP/runner-agy-bin"
cat > "$STUB" <<EOF
#!/usr/bin/env bash
printf x > "$HOME/.gemini/antigravity-cli/bin/agentapi" 2>/dev/null
RC=\$?
begin=""; end=""
for a in "\$@"; do
  [ -z "\$begin" ] && begin=\$(printf '%s\n' "\$a" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>\$' | head -n1)
  [ -z "\$end" ] && end=\$(printf '%s\n' "\$a" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>\$' | head -n1)
done
if [ -n "\$begin" ] && [ -n "\$end" ]; then printf '%s\nbinwrite-rc=%s\n%s\n' "\$begin" "\$RC" "\$end"; else echo "binwrite-rc=\$RC"; fi
EOF
chmod +x "$STUB"
make_agy_stdin_stub "$STUB"

OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_AUTHOR_KILL_GRACE_SECS=2 \
  "$SCRIPT" --runner agy --model gpt-test --prompt-file "$PROMPT" --bin "$STUB" --timeout 10s 2>&1 || true)"
RAW="$(printf '%s' "$OUT" | sed -n 's/.*"raw_log": "\([^"]*\)".*/\1/p' | head -n1)"
assert_eq "$(grep -ao 'binwrite-rc=[0-9]*' "$RAW" 2>/dev/null | head -n1)" "binwrite-rc=0" "agy can write bin/agentapi inside the bwrap sandbox"
assert_eq "$([ -e "$HOME/.gemini/antigravity-cli/bin/agentapi" ] && echo present || echo absent)" "absent" "the write is tmpfs-only: it never reaches the host bin/"
finalize_test
