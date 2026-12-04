#!/usr/bin/env bash
# codex-no-fast — unit reasons plus one dispatch-author codex spawn.
# Default argv must pin flex and disable fast modes. A fast request exits
# non-zero with a reason and never starts the stub.
. "$(dirname "$0")/lib.sh"

unset CODEX_SERVICE_TIER OPENAI_SERVICE_TIER CODEX_FAST CODEX_FAST_MODE

LIB="$REPO_ROOT/scripts/lib/codex-no-fast.sh"
# shellcheck source=/dev/null
. "$LIB"

reason="$(codex_no_fast_reason "gpt-5.5-fast")"
assert_neq "" "$reason" "model suffix -fast is refused"
reason="$(codex_no_fast_reason "gpt-5.5:priority")"
assert_neq "" "$reason" "model suffix :priority is refused"
CODEX_SERVICE_TIER=fast
reason="$(codex_no_fast_reason "gpt-5.5")"
assert_neq "" "$reason" "CODEX_SERVICE_TIER=fast is refused"
unset CODEX_SERVICE_TIER
CODEX_FAST=1
reason="$(codex_no_fast_reason "gpt-5.5")"
assert_neq "" "$reason" "CODEX_FAST=1 is refused"
unset CODEX_FAST
reason="$(codex_no_fast_reason "gpt-5.5")"
assert_eq "" "$reason" "plain model with empty env is allowed"
reason="$(codex_no_fast_reason "")"
assert_eq "" "$reason" "empty model with empty env is allowed"

reason="$(codex_no_fast_flag_reason "--fast" "")"
assert_neq "" "$reason" "--fast is refused"
reason="$(codex_no_fast_flag_reason "--service-tier" "fast")"
assert_neq "" "$reason" "--service-tier fast is refused"
reason="$(codex_no_fast_flag_reason "--service-tier=priority" "")"
assert_neq "" "$reason" "--service-tier=priority is refused"
reason="$(codex_no_fast_flag_reason "--model" "gpt-5.5")"
assert_eq "" "$reason" "unrelated flag is allowed"
reason="$(codex_no_fast_flag_reason "--sandbox" "read-only")"
assert_eq "" "$reason" "another unrelated flag is allowed"

SCRIPT="$REPO_ROOT/scripts/dispatch-author.sh"
PROMPT="$TEST_TMP/prompt.txt"
printf '%s' "Write three bullets." > "$PROMPT"
ARGV="$TEST_TMP/codex.argv"
MARKER="$TEST_TMP/codex.ran"
STUB="$TEST_TMP/codex-stub"
cat > "$STUB" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "\$@" > "$ARGV"
touch "$MARKER"
echo "OpenAI Codex v0.test.0" >&2
echo "--------" >&2
echo "session id: 00000000-0000-4000-8000-000000000000" >&2
echo "--------" >&2
sidecar=""
args=("\$@")
i=0
while [ "\$i" -lt "\${#args[@]}" ]; do
  if [ "\${args[\$i]}" = "--output-last-message" ]; then
    i=\$((i + 1))
    sidecar="\${args[\$i]}"
  fi
  i=\$((i + 1))
done
if [ -n "\$sidecar" ]; then
  printf '%s' "OK-WRITTEN" > "\$sidecar"
fi
echo "OK-WRITTEN"
EOF
chmod +x "$STUB"

unset CODEX_SERVICE_TIER OPENAI_SERVICE_TIER CODEX_FAST CODEX_FAST_MODE
rm -f "$ARGV" "$MARKER"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "default codex dispatch exits 0"
assert_file_exists "$MARKER" "default dispatch calls the stub"
ARGS="$(cat "$ARGV")"
assert_contains "$ARGS" 'service_tier="flex"' "argv pins service_tier=flex"
assert_contains "$ARGS" "--disable" "argv passes --disable"
assert_contains "$ARGS" "fast_mode" "argv disables fast_mode"
assert_contains "$ARGS" "ultrafast_mode" "argv disables ultrafast_mode"
# A fast request is a token that asks for Fast, not the disable pin.
assert_not_contains "$ARGS" "--fast" "argv has no --fast"
assert_not_contains "$ARGS" 'service_tier="fast"' "argv has no service_tier=fast"
assert_not_contains "$ARGS" "service_tier=fast" "argv has no unquoted service_tier=fast"
assert_not_contains "$ARGS" "priority" "argv has no priority tier"
python3 - "$ARGV" <<'PY'
import sys
lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
bad = []
i = 0
while i < len(lines):
    tok = lines[i]
    nxt = lines[i + 1] if i + 1 < len(lines) else ""
    low = tok.lower()
    if low in ("--fast", "--codex-fast"):
        bad.append(tok)
    elif low == "--service-tier" or low.startswith("--service-tier="):
        bad.append(tok)
    elif low == "-c" and "service_tier" in nxt and "flex" not in nxt:
        bad.append(nxt)
    elif low == "--disable" and nxt in ("fast_mode", "ultrafast_mode"):
        i += 2
        continue
    i += 1
if bad:
    sys.stderr.write("fast request tokens: " + " ".join(bad) + "\n")
    sys.exit(1)
PY
assert_eq "$?" "0" "argv contains no fast request outside the disable pin"

rm -f "$MARKER"
OUT="$(CODEX_FAST=1 DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB" 2>&1)"; EXIT=$?
assert_neq "$EXIT" "0" "CODEX_FAST=1 exits non-zero"
assert_contains "$OUT" "codex fast mode is refused" "CODEX_FAST=1 prints the refusal"
assert_contains "$OUT" "CODEX_FAST" "CODEX_FAST=1 names the variable"
assert_file_absent "$MARKER" "CODEX_FAST=1 does not call the stub"

rm -f "$MARKER"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --fast --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB" 2>&1)"; EXIT=$?
assert_neq "$EXIT" "0" "--fast exits non-zero"
assert_contains "$OUT" "Fast mode" "--fast prints a reason"
assert_file_absent "$MARKER" "--fast does not call the stub"

rm -f "$MARKER"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --service-tier priority --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB" 2>&1)"; EXIT=$?
assert_neq "$EXIT" "0" "--service-tier priority exits non-zero"
assert_contains "$OUT" "priority" "--service-tier priority prints a reason"
assert_file_absent "$MARKER" "--service-tier priority does not call the stub"

finalize_test
