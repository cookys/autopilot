#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# dispatch-author — raw authoring dispatch smoke tests (local engines only, no network).
# Covers: exact prompt forwarding, empty-output fail-closed, output parseability,
# and precondition failures on missing CLI args / missing env constraints.
. "$(dirname "$0")/lib.sh"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; seed_fake_claude_credentials "$CLAUDE_CONFIG_DIR"

# Settle-wait knobs (scripts/lib/output-quiescence.sh): shrink the empty-output grace and the stable-poll
# window so each dispatch does not pay 4-30 s of real waiting.  The late-flush cases below unset the grace
# override so they still exercise the runner's real default grace.
export AUTOPILOT_EMPTY_GRACE_MS=2500 AUTOPILOT_STABLE_POLLS=2

# Isolate from ambient session markers and inherited fleet task env
unset AUTOPILOT_FLEET_TASK AUTOPILOT_UPSTREAM_TASK_ID 2>/dev/null || true
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session_isolation"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

SCRIPT="$REPO_ROOT/scripts/dispatch-author.sh"
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=main -c commit.gpgsign=false"
PROMPT="$TEST_TMP/prompt.txt"
printf '%s' "Write a verification plan for the change and include exactly three bullet items." > "$PROMPT"

# A runner with no author spawn branch is refused before any child, with the reason on stderr
# and manifest final_status runner_unsupported (not runner_failed, not a silent exit 3).
# anthropic-compatible stays supported: it is the in-process verification-author transport
# (§8b and the contract suite). opencode is on the effort-default list and has no spawn branch.
UNSUP_RUNS="$TEST_TMP/author-unsupported-runs"
mkdir -p "$UNSUP_RUNS"
UNSUP_MARKER="$TEST_TMP/unsupported-child-marker"
rm -f "$UNSUP_MARKER"
UNSUP_BIN="$TEST_TMP/runner-unsupported-sentinel"
cat > "$UNSUP_BIN" <<EOF
#!/bin/sh
echo RAN > "$UNSUP_MARKER"
exit 0
EOF
chmod +x "$UNSUP_BIN"
OUT="$(AUTOPILOT_DISPATCH_RUNS_DIR="$UNSUP_RUNS" DISPATCH_QUIET=1 "$SCRIPT" --runner opencode --model mini --prompt-file "$PROMPT" --bin "$UNSUP_BIN" --run-id author-unsupported-opencode 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "unsupported runner exits 2"
assert_contains "$OUT" "dispatch-author: runner 'opencode' is not supported for authoring (supported: codex, agy, grok, kimi, cc-shim, anthropic-compatible, claude-native, cursor)" "unsupported runner names the reason on stderr"
assert_contains "$OUT" '"status": "runner_unsupported"' "unsupported runner status is runner_unsupported"
assert_file_absent "$UNSUP_MARKER" "unsupported runner spawns no child"
UNSUP_MANIFEST="$UNSUP_RUNS/author-unsupported-opencode.manifest.json"
assert_file_exists "$UNSUP_MANIFEST" "unsupported runner writes a manifest"
assert_contains "$(cat "$UNSUP_MANIFEST")" '"final_status": "runner_unsupported"' "manifest final_status is runner_unsupported"

# --- 1. codex — raw prompt bytes preserved; no review-template leakage ---
RECEIVED="$TEST_TMP/prompt.received.codex"
STUB_COD="$TEST_TMP/runner-codex"
cat > "$STUB_COD" <<EOF
#!/usr/bin/env bash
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
    if [ "\$i" -lt "\${#args[@]}" ]; then
      sidecar="\${args[\$i]}"
    fi
  fi
  i=\$((i + 1))
done

if [ -e /dev/fd/7 ]; then
  cat >&7
else
  cat >/dev/null
fi
if [ -n "\$sidecar" ]; then
  printf '%s' "OK-WRITTEN" > "\$sidecar"
fi
echo "OK-WRITTEN"
EOF
chmod +x "$STUB_COD"

OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB_COD" 7>"$RECEIVED" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "codex authored exit 0"
assert_file_exists "$RECEIVED" "codex stub received prompt body"
cmp -s "$PROMPT" "$RECEIVED"
assert_eq "0" "$?" "codex receives exact prompt bytes"
assert_contains "$OUT" '"status": "authored"' "codex status authored"
assert_not_contains "$OUT" "You are a code reviewer" "codex prompt is not reviewer-wrapped"
assert_not_contains "$OUT" "Diff under review" "codex prompt is not diff-wrapper"

# Wrapped non-codex prompt is a dispatcher output-format contract, not an identity override.
WRAP_DUMP="$TEST_TMP/wrapped-prompt.dump"
STUB_WRAP="$TEST_TMP/runner-wrap-dump"
cat > "$STUB_WRAP" <<EOF
#!/usr/bin/env bash
prompt=\$(cat || true)
printf '%s\n' "\$prompt" > "$WRAP_DUMP"
begin=\$(printf '%s\n' "\$prompt" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' | head -n1)
end=\$(printf '%s\n' "\$prompt" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -n1)
if [ -n "\$begin" ] && [ -n "\$end" ]; then
  printf '%s\n%s\n%s\n' "\$begin" "OK-WRITTEN" "\$end"
else
  echo "OK-WRITTEN"
fi
EOF
chmod +x "$STUB_WRAP"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner claude-native --model claude-fable-5-1 --prompt-file "$PROMPT" --bin "$STUB_WRAP" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "wrap-dump authored exit 0"
WRAP_BODY="$(cat "$WRAP_DUMP")"
assert_not_contains "$WRAP_BODY" "You are an authoring engine" "wrapped prompt is not an identity override"
assert_not_contains "$WRAP_BODY" "Do NOT echo these instructions" "wrapped prompt does not echo-instruction ban"
assert_contains "$WRAP_BODY" "<<<AUTOPILOT-AUTHOR-" "wrapped prompt keeps BEGIN marker line"
assert_contains "$WRAP_BODY" "NONCE=" "wrapped prompt keeps NONCE line"
assert_contains "$WRAP_BODY" "AUTHORING TASK:" "wrapped prompt keeps AUTHORING TASK"

# --- 2. empty output → empty_output, exit 1, fail-closed ---
STUB_EMPTY="$TEST_TMP/runner-empty"
cat > "$STUB_EMPTY" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$STUB_EMPTY"

OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB_EMPTY" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "empty output exits 1"
assert_contains "$OUT" '"status": "empty_output"' "empty output mapped to empty_output"
assert_not_contains "$OUT" '"status": "precondition_failed"' "empty output is not precondition_failed"

# --- 2.1: runner non-zero with output → runner_failed, exit 3 ---
STUB_PARTIAL_FAIL="$TEST_TMP/runner-codex-partial-fail"
cat > "$STUB_PARTIAL_FAIL" <<'EOF'
#!/usr/bin/env bash
echo "partial-output"
exit 42
EOF
chmod +x "$STUB_PARTIAL_FAIL"

OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB_PARTIAL_FAIL" 2>&1)"; EXIT=$?
assert_eq "3" "$EXIT" "partial output with non-zero runner exits 3"
assert_contains "$OUT" '"status": "runner_failed"' "non-zero runner maps to runner_failed"
assert_contains "$OUT" '"error": "runner exited 42"' "runner_failed includes exit code"
RUNNER_RAW_LOG_PATH="$(python3 -c "import json,sys; print(json.loads(sys.stdin.read()).get('raw_log', ''))" <<<"$OUT")"
assert_file_exists "$RUNNER_RAW_LOG_PATH" "runner_failed raw_log exists"
assert_contains "$(cat "$RUNNER_RAW_LOG_PATH")" "partial-output" "runner_failed raw_log retains partial output"

# Result categories must also reach the finished usage row.
AU_CATEGORY_STATE="$TEST_TMP/category-state"
mkdir -p "$AU_CATEGORY_STATE"
STUB_TIMEOUT="$TEST_TMP/runner-timeout"
printf '#!/usr/bin/env bash\nexit 124\n' > "$STUB_TIMEOUT"
chmod +x "$STUB_TIMEOUT"
for AU_CASE in engine_exit timeout authored; do
  case "$AU_CASE" in
    engine_exit) AU_BIN="$STUB_PARTIAL_FAIL"; AU_EXPECT_EXIT=3 ;;
    timeout) AU_BIN="$STUB_TIMEOUT"; AU_EXPECT_EXIT=3 ;;
    authored) AU_BIN="$STUB_COD"; AU_EXPECT_EXIT=0 ;;
  esac
  OUT="$(AUTOPILOT_STATE_DIR="$AU_CATEGORY_STATE" AUTOPILOT_DISPATCH_USAGE=on DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$AU_BIN" --run-id "category-$AU_CASE" 2>&1)"; EXIT=$?
  assert_eq "$AU_EXPECT_EXIT" "$EXIT" "$AU_CASE exit remains unchanged"
  node -e '
    const fs = require("fs"), path = require("path");
    const [dir, kind, result] = process.argv.slice(1);
    const json = JSON.parse(result);
    const rows = fs.readdirSync(dir).filter(x => /^dispatch-usage-.*\.jsonl$/.test(x)).flatMap(x => fs.readFileSync(path.join(dir,x), "utf8").trim().split("\n").map(JSON.parse));
    const row = rows.filter(x => x.run_id === `category-${kind}`).pop();
    if (!row || row.status !== json.status) process.exit(1);
    if (kind === "authored") {
      if (Object.hasOwn(json, "error_category") || row.error_category !== null) process.exit(1);
    } else if (json.error_category !== kind || row.error_category !== kind || (kind === "engine_exit" && json.engine_exit !== 42)) process.exit(1);
  ' "$AU_CATEGORY_STATE" "$AU_CASE" "$OUT"
  assert_eq "0" "$?" "$AU_CASE result and finished usage category"
done

# --- 3. normal output JSON parseable + raw_log path exists ---
STUB_OK="$TEST_TMP/runner-ok"
cat > "$STUB_OK" <<'EOF'
#!/usr/bin/env bash
echo "OpenAI Codex v0.test.0" >&2
echo "--------" >&2
echo "session id: 00000000-0000-4000-8000-000000000000" >&2
echo "--------" >&2

sidecar=""
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  if [ "${args[$i]}" = "--output-last-message" ]; then
    i=$((i + 1))
    if [ "$i" -lt "${#args[@]}" ]; then
      sidecar="${args[$i]}"
    fi
  fi
  i=$((i + 1))
done

cat >/dev/null 2>&1 || true
msg="Authoring result for ${MODEL}."
if [ -n "$sidecar" ]; then
  printf '%s\n' "$msg" > "$sidecar"
fi
printf '%s\n' "$msg"
EOF
chmod +x "$STUB_OK"

OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "normal output exits 0"
assert_contains "$OUT" '"status": "authored"' "normal output returns authored status"

# --- RED: 100-byte preamble ending in `[` (non-codex fake-runner seam) ---
# RED at 6d19cd18ca676318440fac9e40b7fa7a95971a0e: observed
#   status: authored  exit: 0  error: null
#   (first 100 bytes of OUT JSON: {"runner": "grok", "model": "grok-build", "status": "authored", "raw_log": )
STUB_PREAMBLE="$TEST_TMP/runner-preamble-trunc"
cat > "$STUB_PREAMBLE" <<'EOF'
#!/usr/bin/env bash
# 99 bytes of filler + '[' = 100 bytes, exit 0
printf '%s' 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx['
exit 0
EOF
chmod +x "$STUB_PREAMBLE"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner grok --model grok-build --prompt-file "$PROMPT" --bin "$STUB_PREAMBLE" 2>&1)"; EXIT=$?
assert_eq "5" "$EXIT" "preamble-only draft exits 5"
assert_contains "$OUT" '"status": "truncated"' "preamble-only maps to truncated"
assert_contains "$OUT" "frame_missing" "preamble-only truncated reason is frame_missing"

python3 -c 'import json,sys; json.load(sys.stdin)' <<<"$OUT"
assert_eq "0" "$?" "author output is valid JSON"
RAW_LOG_PATH="$(python3 -c "import json,sys; print(json.loads(sys.stdin.read()).get('raw_log', ''))" <<<"$OUT")"
assert_not_contains "$RAW_LOG_PATH" '$' "raw_log path extracted cleanly"
if [ -n "$RAW_LOG_PATH" ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "raw_log path is absent"
fi

# --- 4. precondition: missing runner ---
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --model gpt-5.5 --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing --runner exits 2"
assert_contains "$OUT" '"status": "precondition_failed"' "missing --runner => precondition_failed"
assert_contains "$OUT" "--runner is required" "missing --runner message"

# --- 4.1. Deliberately buggy verification-author dispatches require an exact
#       polarity receipt before any runner is spawned.
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" \
  --bin "$STUB_COD" --require-polarity-receipt 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "required polarity receipt without path exits 2"
assert_contains "$OUT" "requires --polarity-receipt" "missing polarity receipt path is named"
POLARITY_BAD="$TEST_TMP/bad-polarity.json"
printf '%s\n' '{}' > "$POLARITY_BAD"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" \
  --bin "$STUB_COD" --polarity-receipt "$POLARITY_BAD" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "malformed polarity receipt exits 2"
assert_contains "$OUT" "shipping validation requires --polarity-base-sha" "polarity shipping path requires controller-known candidate identity"

# --- 4.2: shipping polarity validates against independently observed commits ---
POL_REPO="$TEST_TMP/polarity-repo"
$GIT init "$POL_REPO" >/dev/null 2>&1
printf '%s\n' 'echo 3' > "$POL_REPO/calc.sh"
printf '%s\n' '#!/usr/bin/env bash' '[ "$(bash calc.sh)" = "5" ]' > "$POL_REPO/calc.test.sh"
chmod +x "$POL_REPO/calc.test.sh"
$GIT -C "$POL_REPO" add calc.sh calc.test.sh >/dev/null 2>&1
$GIT -C "$POL_REPO" commit -m base >/dev/null 2>&1
POL_BASE="$($GIT -C "$POL_REPO" rev-parse HEAD)"
printf '%s\n' 'echo 5' > "$POL_REPO/calc.sh"
printf '%s\n' '#!/usr/bin/env bash' '[ "$(bash calc.sh)" = "5" ] # head artifact' > "$POL_REPO/calc.test.sh"
chmod +x "$POL_REPO/calc.test.sh"
$GIT -C "$POL_REPO" add -A >/dev/null 2>&1
$GIT -C "$POL_REPO" commit -m head >/dev/null 2>&1
POL_HEAD="$($GIT -C "$POL_REPO" rev-parse HEAD)"
POL_VERIFY="$POL_REPO/calc.test.sh"
POL_RECEIPT="$TEST_TMP/polarity-valid.json"
"$REPO_ROOT/scripts/verify-red-green.sh" --base "$POL_BASE" --head "$POL_HEAD" \
  --verify-cmd "$POL_VERIFY" --repo "$POL_REPO" --assertion-artifact calc.test.sh --receipt-out "$POL_RECEIPT" >/dev/null
# The Grok-shaped transport owns a live stdin under its timeout wrapper.  Keep
# this polarity acceptance fixture independent of stdin so a valid receipt
# cannot be mistaken for a transport hang.
STUB_GROK="$TEST_TMP/runner-grok"
cat > "$STUB_GROK" <<'EOF'
#!/usr/bin/env bash
pf=""
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  if [ "${args[$i]}" = "--prompt-file" ]; then
    i=$((i + 1)); pf="${args[$i]}"
  fi
  i=$((i + 1))
done
begin=""; end=""
if [ -n "$pf" ] && [ -f "$pf" ]; then
  begin=$(grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' "$pf" | head -n1)
  end=$(grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' "$pf" | head -n1)
fi
if [ -n "$begin" ] && [ -n "$end" ]; then
  printf '%s\n%s\n%s\n' "$begin" "grok polarity fixture" "$end"
else
  printf '%s\n' "grok polarity fixture"
fi
EOF
chmod +x "$STUB_GROK"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner grok --model gpt-test --prompt-file "$PROMPT" \
  --bin "$STUB_GROK" --require-polarity-receipt --polarity-receipt "$POL_RECEIPT" \
  --repo-root "$POL_REPO" --polarity-base-sha "$POL_BASE" --polarity-head-sha "$POL_HEAD" \
  --polarity-verify-cmd "$POL_VERIFY" --polarity-assertion-artifact calc.test.sh 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "independently observed polarity receipt permits dispatch"
assert_contains "$OUT" '"polarity_receipt_digest": "' "dispatch result carries polarity receipt digest"
assert_not_contains "$OUT" '\\"' "polarity receipt digest serialization has no literal quote escapes"
POL_FORGED="$TEST_TMP/polarity-forged.json"
node - "$POL_RECEIPT" "$POL_FORGED" <<'NODE'
const fs = require('fs');
const crypto = require('crypto');
const source = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
source.base_exit_code = 0;
const canonical = (value) => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' : (value && typeof value === 'object' ? '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}' : JSON.stringify(value));
const body = { ...source }; delete body.receipt_digest;
source.receipt_digest = crypto.createHash('sha256').update(canonical(body)).digest('hex');
fs.writeFileSync(process.argv[3], JSON.stringify(source));
NODE
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner grok --model gpt-test --prompt-file "$PROMPT" \
  --bin "$STUB_GROK" --require-polarity-receipt --polarity-receipt "$POL_FORGED" \
  --repo-root "$POL_REPO" --polarity-base-sha "$POL_BASE" --polarity-head-sha "$POL_HEAD" \
  --polarity-verify-cmd "$POL_VERIFY" --polarity-assertion-artifact calc.test.sh 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "forged self-digested polarity receipt is rejected"
assert_contains "$OUT" "red-before/green-after" "forged polarity rejection names observed transition"

# --- 5. precondition: missing binary ---
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$TEST_TMP/no-bin" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing runner binary exits 2"
assert_contains "$OUT" '"status": "precondition_failed"' "missing binary => precondition_failed"
assert_not_contains "$OUT" "authored" "missing binary does not report authored"

# --- 6. precondition: cc-shim env preconditions ---
STUB_NOENV="$TEST_TMP/runner-ccshim"
cat > "$STUB_NOENV" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null 2>&1 || true
echo "ccshim out"
EOF
chmod +x "$STUB_NOENV"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; DISPATCH_QUIET=1 "$SCRIPT" --runner cc-shim --model mini --prompt-file "$PROMPT" --bin "$STUB_NOENV" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing cc-shim env exits 2"
assert_contains "$OUT" '"status": "precondition_failed"' "cc-shim env missing => precondition_failed"
assert_not_contains "$OUT" '"status": "authored"' "cc-shim missing env not authored"

# --- 7. optional: agy path can run when script(1) exists and prompt is still raw ---
if command -v script >/dev/null 2>&1; then
  STUB_AGY_OK="$TEST_TMP/runner-agy-ok"
  cat > "$STUB_AGY_OK" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "models" ]; then
  printf '%s\n' 'gemini-3.6-flash-low' 'gemini-3.6-flash-medium' 'gemini-3.6-flash-high'
  exit 0
fi
begin=""; end=""
contains=0
for a in "$@"; do
  if [ -z "$begin" ]; then
    begin=$(printf '%s\n' "$a" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' | head -n1)
  fi
  if [ -z "$end" ]; then
    end=$(printf '%s\n' "$a" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -n1)
  fi
  grep -q "Write a verification plan for the change" < <(printf '%s' "$a") && contains=1
done
body=""
skip_next=0
for a in "$@"; do
  if [ "$skip_next" = "1" ]; then skip_next=0; continue; fi
  if [ "$a" = "-p" ]; then
    body="${body}ARG=-p"$'\n'
    skip_next=1
    continue
  fi
  body="${body}ARG=${a}"$'\n'
done
[ "$contains" = "1" ] && body="${body}CONTAINS_ORIGINAL=1"$'\n'
body="${body}ok from agy"
if [ -n "$begin" ] && [ -n "$end" ]; then
  printf '%s\n%s\n%s\n' "$begin" "$body" "$end"
else
  printf '%s\n' "$body"
fi
EOF
  chmod +x "$STUB_AGY_OK"
  make_agy_stdin_stub "$STUB_AGY_OK"
  STUB_BIN_DIR="$TEST_TMP/fake-bin"
  mkdir -p "$STUB_BIN_DIR"
  ln -sf "$STUB_AGY_OK" "$STUB_BIN_DIR/agy"
  ORIGINAL_PATH="$PATH"
  PATH="$STUB_BIN_DIR:$PATH"

  # Keep a shadow copy for AGY_CWD temp command assertions.
  OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gpt-test --prompt-file "$PROMPT" --bin agy 2>&1)"; EXIT=$?
  PATH="$ORIGINAL_PATH"
  assert_eq "0" "$EXIT" "agy path with script wrapper exits 0"
  assert_contains "$OUT" '"status": "authored"' "agy path returns authored"
  AGY_RAW_LOG_PATH="$(python3 -c "import json,sys; print(json.loads(sys.stdin.read()).get('raw_log', ''))" <<<"$OUT")"
  assert_file_exists "$AGY_RAW_LOG_PATH" "agy path raw_log exists"
  AGY_RAW_LOG_TEXT="$(cat "$AGY_RAW_LOG_PATH")"
  assert_contains "$AGY_RAW_LOG_TEXT" "CONTAINS_ORIGINAL=1" "agy -p payload still contains the original authoring prompt"
  assert_contains "$AGY_RAW_LOG_TEXT" "ok from agy" "agy raw_log contains stub output"

  OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-flash --prompt-file "$PROMPT" --bin "$STUB_AGY_OK" 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "agy generic alias exits 0"
  assert_contains "$OUT" '"model": "gemini-3.6-flash-high"' "agy generic alias resolves to the newest canonical tier before spend"
  AGY_ALIAS_LOG_PATH="$(python3 -c "import json,sys; print(json.loads(sys.stdin.read()).get('raw_log', ''))" <<<"$OUT")"
  assert_contains "$(cat "$AGY_ALIAS_LOG_PATH")" 'ARG=gemini-3.6-flash-high' "agy runner receives the resolved canonical model"

  # (The old agy argv-payload ceiling refusal is gone: the prompt travels on stdin. Large-prompt
  # delivery is covered by agy-stdin-transport.test.sh.)

  STUB_AGY_FAIL="$TEST_TMP/runner-agy-fail"
  cat > "$STUB_AGY_FAIL" <<'EOF'
#!/usr/bin/env bash
echo "partial from agy"
exit 7
EOF
  chmod +x "$STUB_AGY_FAIL"
  make_agy_stdin_stub "$STUB_AGY_FAIL"
  ln -sf "$STUB_AGY_FAIL" "$STUB_BIN_DIR/agy"
  PATH="$STUB_BIN_DIR:$PATH"
  OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner agy --model gpt-test --prompt-file "$PROMPT" --bin agy 2>&1)"; EXIT=$?
  OUT_LOUD="$("$SCRIPT" --runner agy --model gpt-test --prompt-file "$PROMPT" --bin agy 2>&1)"
  assert_eq "3" "$EXIT" "agy non-zero runner exits 3"
  assert_contains "$OUT" '"status": "runner_failed"' "agy non-zero maps to runner_failed"
  assert_contains "$OUT" '"error": "runner exited 7"' "agy runner_failed includes exit code"
  assert_contains "$OUT_LOUD" "dispatch-author: runner_failed: runner exited 7" "runner_failed verdict also on stderr, exit stays 3"

  # --- 7.2: agy empty-output path should fail-closed. Since the BL-0021 response-side check the stdin
  # helper itself refuses a SUCCESS with an empty response (agy_empty_response), so the rail reports
  # runner_failed (exit 3) rather than the post-settle empty_output (exit 1) ---
  STUB_AGY_EMPTY="$TEST_TMP/runner-agy-empty"
  cat > "$STUB_AGY_EMPTY" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  chmod +x "$STUB_AGY_EMPTY"
  make_agy_stdin_stub "$STUB_AGY_EMPTY"
  ln -sf "$STUB_AGY_EMPTY" "$STUB_BIN_DIR/agy"
  PATH="$STUB_BIN_DIR:$PATH"
  OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner agy --model gpt-test --prompt-file "$PROMPT" --bin agy 2>&1)"; EXIT=$?
  assert_eq "3" "$EXIT" "agy empty-output exit 3 (runner_failed)"
  assert_contains "$OUT" '"status": "runner_failed"' "agy empty-output maps to runner_failed"
  assert_contains "$(cat "$(printf '%s' "$OUT" | grep -o '"raw_log": "[^"]*"' | head -1 | cut -d'"' -f4)" 2>/dev/null)$OUT" "agy_empty_response" "agy empty-output: agy_empty_response reason surfaced"
  assert_not_contains "$OUT" '"status": "authored"' "agy empty-output is not authored"
fi

# Regression Test 4: grok flush-before-exit stub.
# The non-Claude home-deny sandbox (bwrap --unshare-pid --die-with-parent) reaps the runner's
# whole tree when the runner main exits, so a grok runner must flush its answer BEFORE its
# main process returns; output delivered only after that exit never lands. The post-exit
# shape itself is pinned by the next case below.
STUB_GROK_FLUSH_EARLY="$TEST_TMP/runner-grok-flush-early"
cat > "$STUB_GROK_FLUSH_EARLY" <<'EOF'
#!/usr/bin/env bash
pf=""
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  if [ "${args[$i]}" = "--prompt-file" ]; then
    i=$((i + 1)); pf="${args[$i]}"
  fi
  i=$((i + 1))
done
begin=""; end=""
if [ -n "$pf" ] && [ -f "$pf" ]; then
  begin=$(grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' "$pf" | head -n1)
  end=$(grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' "$pf" | head -n1)
fi
if [ -n "$begin" ] && [ -n "$end" ]; then
  printf '%s\n%s\n%s\n' "$begin" "the answer" "$end"
else
  echo "the answer"
fi
exit 0
EOF
chmod +x "$STUB_GROK_FLUSH_EARLY"

OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner grok --model grok-build --prompt-file "$PROMPT" --bin "$STUB_GROK_FLUSH_EARLY" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "grok flush-before-exit exits 0"
assert_contains "$OUT" '"status": "authored"' "grok flush-before-exit returns authored status"
# Parse the result JSON out of a stream that may carry stderr lines before it (e.g. the
# AUTOPILOT_NONCLAUDE_HOME_DENY=0 warning a bwrap-less host prints for every grok dispatch).
RAW_LOG_PATH="$(python3 -c '
import json, sys
s = sys.stdin.read()
i = s.find("{")
print(json.loads(s[i:]).get("raw_log", "") if i >= 0 else "")' <<<"$OUT")"
assert_file_exists "$RAW_LOG_PATH" "grok flush-before-exit raw_log exists"
assert_contains "$(cat "$RAW_LOG_PATH")" "the answer" "grok raw_log contains the flushed answer"

# Regression Test 4b: a grok runner whose answer arrives only AFTER the main process exits
# (background subshell, 1s later). Under the non-Claude home-deny sandbox that tree is reaped
# at runner exit, the answer never lands, and the rail classifies the run honestly as
# empty_output (exit 1). 12-10 到 12-19 真實撰寫 23 次、空輸出 0 次：真 grok 不會在主行程結束後才吐，
# 所以這個收掉是刻意且無實害的。With the deny sandbox off (bwrap unavailable or =0) the orphan
# survives, the settle window catches the late write, and the same shape is authored (exit 0).
STUB_GROK_LATE_FLUSH="$TEST_TMP/runner-grok-late-flush"
cat > "$STUB_GROK_LATE_FLUSH" <<'EOF'
#!/usr/bin/env bash
pf=""
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  if [ "${args[$i]}" = "--prompt-file" ]; then
    i=$((i + 1)); pf="${args[$i]}"
  fi
  i=$((i + 1))
done
(
  sleep 1
  begin=""; end=""
  if [ -n "$pf" ] && [ -f "$pf" ]; then
    begin=$(grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' "$pf" | head -n1)
    end=$(grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' "$pf" | head -n1)
  fi
  if [ -n "$begin" ] && [ -n "$end" ]; then
    printf '%s\n%s\n%s\n' "$begin" "the answer" "$end"
  else
    echo "the answer"
  fi
) &
exit 0
EOF
chmod +x "$STUB_GROK_LATE_FLUSH"

DENY_ACTIVE=1
[ "${AUTOPILOT_NONCLAUDE_HOME_DENY:-1}" = "0" ] && DENY_ACTIVE=0
command -v bwrap >/dev/null 2>&1 && bwrap --bind / / --dev-bind /dev /dev --proc /proc true >/dev/null 2>&1 || DENY_ACTIVE=0
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner grok --model grok-build --prompt-file "$PROMPT" --bin "$STUB_GROK_LATE_FLUSH" 2>&1)"; EXIT=$?
if [ "$DENY_ACTIVE" = "1" ]; then
  assert_eq "1" "$EXIT" "grok post-exit flush reaped by the deny sandbox exits 1"
  assert_contains "$OUT" '"status": "empty_output"' "grok post-exit flush reaped by the deny sandbox is empty_output"
else
  assert_eq "0" "$EXIT" "grok post-exit flush without the deny sandbox exits 0"
  assert_contains "$OUT" '"status": "authored"' "grok post-exit flush without the deny sandbox is authored"
fi

# --- RED: tool-narration fences inside a draft (non-codex fake-runner seam) ---
# RED at 6d19cd18ca676318440fac9e40b7fa7a95971a0e: observed
#   status: authored  exit: 0  error: null
#   raw_log body included the ```tool fence and was treated as a complete draft.
STUB_TOOL_NARR="$TEST_TMP/runner-tool-narration"
cat > "$STUB_TOOL_NARR" <<'EOF'
#!/usr/bin/env bash
body=$'draft with narration\n```tool\ncall something\n```'
pf=""
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  if [ "${args[$i]}" = "--prompt-file" ]; then
    i=$((i + 1))
    pf="${args[$i]}"
  fi
  i=$((i + 1))
done
begin=""; end=""
if [ -n "$pf" ] && [ -f "$pf" ]; then
  begin=$(grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' "$pf" | head -n1)
  end=$(grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' "$pf" | head -n1)
fi
if [ -n "$begin" ] && [ -n "$end" ]; then
  printf '%s\n%s\n%s\n' "$begin" "$body" "$end"
else
  printf '%s\n' "$body"
fi
exit 0
EOF
chmod +x "$STUB_TOOL_NARR"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner grok --model grok-build --prompt-file "$PROMPT" --bin "$STUB_TOOL_NARR" 2>&1)"; EXIT=$?
assert_eq "5" "$EXIT" "tool-narration draft exits 5"
assert_contains "$OUT" '"status": "truncated"' "tool-narration maps to truncated"
assert_contains "$OUT" "tool_narration" "tool-narration truncated reason is tool_narration"

# Regression Test 5: grok truly-empty stub
STUB_GROK_EMPTY="$TEST_TMP/runner-grok-empty"
cat > "$STUB_GROK_EMPTY" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$STUB_GROK_EMPTY"

OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner grok --model grok-build --prompt-file "$PROMPT" --bin "$STUB_GROK_EMPTY" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "grok truly-empty exits 1"
assert_contains "$OUT" '"status": "empty_output"' "grok truly-empty maps to empty_output"

# --- 8. --endpoint flag parity ---
# Configure a fake endpoint via environment variables
export AUTOPILOT_ENDPOINT_TESTEP_URL="http://127.0.0.1:9999"
export AUTOPILOT_ENDPOINT_TESTEP_TOKEN="fake-token-value-12345"

STUB_CC_ENV_DUMP="$TEST_TMP/runner-cc-env-dump"
cat > "$STUB_CC_ENV_DUMP" <<'EOF'
#!/usr/bin/env bash
prompt=$(cat || true)
begin=$(printf '%s\n' "$prompt" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' | head -n1)
end=$(printf '%s\n' "$prompt" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -n1)
body="BASE:$ANTHROPIC_BASE_URL
TOKEN:$ANTHROPIC_AUTH_TOKEN
HOT:$AUTOPILOT_HOT_HOSTS
dummy response"
if [ -n "$begin" ] && [ -n "$end" ]; then
  printf '%s\n%s\n%s\n' "$begin" "$body" "$end"
else
  printf '%s\n' "$body"
fi
exit 0
EOF
chmod +x "$STUB_CC_ENV_DUMP"

# Run cc-shim with --endpoint TESTEP
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; DISPATCH_QUIET=1 "$SCRIPT" --runner cc-shim --model mini --prompt-file "$PROMPT" --bin "$STUB_CC_ENV_DUMP" --endpoint TESTEP 2>&1)"
EXIT=$?
assert_eq "0" "$EXIT" "cc-shim with resolved --endpoint exits 0"
assert_contains "$OUT" '"status": "authored"' "cc-shim resolved endpoint reports authored"
RAW_LOG_PATH="$(python3 -c "import json,sys; print(json.loads(sys.stdin.read()).get('raw_log', ''))" <<<"$OUT")"
assert_file_exists "$RAW_LOG_PATH" "cc-shim raw_log exists"
assert_contains "$(cat "$RAW_LOG_PATH")" "BASE:http://127.0.0.1:9999" "cc-shim stub received ANTHROPIC_BASE_URL"
assert_contains "$(cat "$RAW_LOG_PATH")" "TOKEN:fake-token-value-12345" "cc-shim stub received ANTHROPIC_AUTH_TOKEN"

# The child's HOME is a scratch dir: config hot_hosts must reach it as AUTOPILOT_HOT_HOSTS.
HOT_CFG="$TEST_TMP/hot-config.json"
printf '{"hot_hosts":["host-e","host-f"]}\n' > "$HOT_CFG"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN AUTOPILOT_HOT_HOSTS; AUTOPILOT_CONFIG_FILE="$HOT_CFG" DISPATCH_QUIET=1 "$SCRIPT" --runner cc-shim --model mini --prompt-file "$PROMPT" --bin "$STUB_CC_ENV_DUMP" --endpoint TESTEP 2>&1)"
RAW_LOG_PATH="$(python3 -c "import json,sys; print(json.loads(sys.stdin.read()).get('raw_log', ''))" <<<"$OUT")"
assert_contains "$(cat "$RAW_LOG_PATH")" "HOT:host-e,host-f" "cc-shim child received the config hot-host list"

# Unknown endpoint name -> precondition_failed exit 2
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner cc-shim --model mini --prompt-file "$PROMPT" --bin "$STUB_CC_ENV_DUMP" --endpoint UNKNOWN_EP 2>&1)"
EXIT=$?
assert_eq "2" "$EXIT" "unknown --endpoint exits 2"
assert_contains "$OUT" '"status": "precondition_failed"' "unknown endpoint reports precondition_failed"

# Non-cc-shim with --endpoint -> precondition_failed exit 2
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB_COD" --endpoint TESTEP 2>&1)"
EXIT=$?
assert_eq "2" "$EXIT" "non-cc-shim with --endpoint exits 2"
assert_contains "$OUT" '"status": "precondition_failed"' "non-cc-shim endpoint reports precondition_failed"
assert_contains "$OUT" "--endpoint applies only to --runner anthropic-compatible or cc-shim" "correct runner restriction error message"

# `--endpoint @none` is the roster convention for "native auth" (review-loop-config.md);
# the resolver reads it as endpoint=null. A CLI-direct caller copying the roster value
# verbatim must not die at the runner restriction (<host>, 2026-09-12: both seats dead).
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB_COD" --endpoint @none 2>&1)"
EXIT=$?
assert_not_contains "$OUT" "--endpoint applies only to" "--endpoint @none is not an endpoint: no runner restriction error"
assert_not_contains "$OUT" '"status": "precondition_failed"' "--endpoint @none reaches the runner"
assert_eq "0" "$EXIT" "--endpoint @none: exit 0 with the codex stub"

# --- 8b. anthropic-compatible seam + endpoint gate behavior ---
STUB_ANTHRO_JS="$TEST_TMP/runner-anthropic-compatible-ok.js"
cat > "$STUB_ANTHRO_JS" <<'EOF'
#!/usr/bin/env node
const fs = require('fs');
let prompt = '';
const idx = process.argv.indexOf('--prompt-file');
if (idx >= 0 && process.argv[idx + 1]) {
  try { prompt = fs.readFileSync(process.argv[idx + 1], 'utf8'); } catch (e) { prompt = ''; }
}
const begin = (prompt.match(/^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$/m) || [])[0];
const end = (prompt.match(/^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$/m) || [])[0];
const body = "authoring body line 1\nauthoring body line 2";
if (begin && end) process.stdout.write(begin + "\n" + body + "\n" + end + "\n");
else process.stdout.write(body);
EOF
chmod +x "$STUB_ANTHRO_JS"

OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner anthropic-compatible --model mini --prompt-file "$PROMPT" --bin "$STUB_ANTHRO_JS" 2>&1)"
EXIT=$?
assert_eq "0" "$EXIT" "anthropic-compatible with fake-js exits 0"
assert_contains "$OUT" '"status": "authored"' "anthropic-compatible reports authored"
ANTHRO_RAW_LOG_PATH="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("raw_log", ""))' <<<"$OUT")"
ANTHRO_EXPECT=$'authoring body line 1\nauthoring body line 2'
assert_eq "$ANTHRO_EXPECT" "$(cat "$ANTHRO_RAW_LOG_PATH")" "anthropic-compatible fake body is written to raw_log"

STUB_ANTHRO_FAIL_JS="$TEST_TMP/runner-anthropic-compatible-fail.js"
cat > "$STUB_ANTHRO_FAIL_JS" <<'EOF'
#!/usr/bin/env node
process.exit(7);
EOF
chmod +x "$STUB_ANTHRO_FAIL_JS"

OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner anthropic-compatible --model mini --prompt-file "$PROMPT" --bin "$STUB_ANTHRO_FAIL_JS" 2>&1)"
EXIT=$?
assert_eq "3" "$EXIT" "anthropic-compatible non-zero fake-js exits 3"
assert_contains "$OUT" '"status": "runner_failed"' "anthropic-compatible non-zero maps to runner_failed"

OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner anthropic-compatible --model mini --prompt-file "$PROMPT" --bin "$STUB_ANTHRO_JS" --endpoint UNKNOWN_EP 2>&1)"
EXIT=$?
assert_eq "2" "$EXIT" "anthropic-compatible unknown endpoint exits 2"
assert_contains "$OUT" '"status": "precondition_failed"' "anthropic-compatible unknown endpoint precondition failed"
assert_not_contains "$OUT" "--endpoint applies only to --runner cc-shim" "anthropic-compatible endpoint gate no longer cc-shim-only"
assert_contains "$OUT" "--endpoint 'UNKNOWN_EP' not ready" "anthropic-compatible endpoint resolution reports not-ready"

# Non-loopback http:// under --runner anthropic-compatible is refused BEFORE spawning:
# stderr carries the transport reason, exit is 2, no child runs, manifest final_status is precondition_failed.
ANTHRO_URL_RUNS="$TEST_TMP/anthro-url-runs"
mkdir -p "$ANTHRO_URL_RUNS"
ANTHRO_SPAWN_MARKER="$TEST_TMP/anthro-url-spawn-marker"
STUB_ANTHRO_MARKER_JS="$TEST_TMP/runner-anthropic-marker.js"
cat > "$STUB_ANTHRO_MARKER_JS" <<'EOF'
#!/usr/bin/env node
const fs = require('fs');
if (process.env.TEST_ANTHRO_SPAWN_MARKER) {
  fs.writeFileSync(process.env.TEST_ANTHRO_SPAWN_MARKER, 'SPAWNED\n');
}
let prompt = '';
const idx = process.argv.indexOf('--prompt-file');
if (idx >= 0 && process.argv[idx + 1]) {
  try { prompt = fs.readFileSync(process.argv[idx + 1], 'utf8'); } catch (e) { prompt = ''; }
}
const begin = (prompt.match(/^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$/m) || [])[0];
const end = (prompt.match(/^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$/m) || [])[0];
const body = "authoring body line 1\nauthoring body line 2";
if (begin && end) process.stdout.write(begin + "\n" + body + "\n" + end + "\n");
else process.stdout.write(body);
EOF
chmod +x "$STUB_ANTHRO_MARKER_JS"

rm -f "$ANTHRO_SPAWN_MARKER"
ANTHRO_ERR_FILE="$TEST_TMP/anthro-nonloopback.stderr"
OUT="$(AUTOPILOT_DISPATCH_RUNS_DIR="$ANTHRO_URL_RUNS" TEST_ANTHRO_SPAWN_MARKER="$ANTHRO_SPAWN_MARKER" AUTOPILOT_ENDPOINT_TESTLAN_URL="http://169.254.10.50:8080" AUTOPILOT_ENDPOINT_TESTLAN_TOKEN="t" AUTOPILOT_ENDPOINT_TESTLAN_TRANSPORT="plaintext-private" DISPATCH_QUIET=1 "$SCRIPT" --runner anthropic-compatible --model mini --prompt-file "$PROMPT" --bin "$STUB_ANTHRO_MARKER_JS" --endpoint TESTLAN --run-id anthro-nonloopback-http 2>"$ANTHRO_ERR_FILE")"
EXIT=$?
assert_eq "2" "$EXIT" "anthropic-compatible non-loopback http endpoint exits 2 before spawn"
assert_contains "$(cat "$ANTHRO_ERR_FILE")" "base URL must use https:// unless it is an http:// loopback test endpoint; a non-loopback http:// endpoint is the cc-shim rail (--runner cc-shim), not this anthropic-compatible transport" "anthropic-compatible non-loopback http prints exact reason on stderr"
assert_contains "$OUT" '"status": "precondition_failed"' "anthropic-compatible non-loopback http emits precondition_failed"
assert_file_absent "$ANTHRO_SPAWN_MARKER" "anthropic-compatible non-loopback http does not spawn child"
ANTHRO_MANIFEST="$ANTHRO_URL_RUNS/anthro-nonloopback-http.manifest.json"
assert_file_exists "$ANTHRO_MANIFEST" "anthropic-compatible non-loopback http writes manifest"
assert_contains "$(cat "$ANTHRO_MANIFEST")" '"final_status": "precondition_failed"' "anthropic-compatible non-loopback http manifest final_status is precondition_failed"

rm -f "$ANTHRO_SPAWN_MARKER"
OUT="$(AUTOPILOT_DISPATCH_RUNS_DIR="$ANTHRO_URL_RUNS" TEST_ANTHRO_SPAWN_MARKER="$ANTHRO_SPAWN_MARKER" AUTOPILOT_ENDPOINT_TESTLOOP_URL="http://127.0.0.1:18080" AUTOPILOT_ENDPOINT_TESTLOOP_TOKEN="t" DISPATCH_QUIET=1 "$SCRIPT" --runner anthropic-compatible --model mini --prompt-file "$PROMPT" --bin "$STUB_ANTHRO_MARKER_JS" --endpoint TESTLOOP --run-id anthro-loopback-http 2>&1)"
EXIT=$?
assert_eq "0" "$EXIT" "anthropic-compatible loopback http endpoint reaches runner unchanged"
assert_contains "$OUT" '"status": "authored"' "anthropic-compatible loopback http status is authored"
assert_file_exists "$ANTHRO_SPAWN_MARKER" "anthropic-compatible loopback http spawns child"

rm -f "$ANTHRO_SPAWN_MARKER"
OUT="$(AUTOPILOT_DISPATCH_RUNS_DIR="$ANTHRO_URL_RUNS" TEST_ANTHRO_SPAWN_MARKER="$ANTHRO_SPAWN_MARKER" AUTOPILOT_ENDPOINT_TESTHTTPS_URL="https://api.example.test/anthropic" AUTOPILOT_ENDPOINT_TESTHTTPS_TOKEN="t" DISPATCH_QUIET=1 "$SCRIPT" --runner anthropic-compatible --model mini --prompt-file "$PROMPT" --bin "$STUB_ANTHRO_MARKER_JS" --endpoint TESTHTTPS --run-id anthro-https-ep 2>&1)"
EXIT=$?
assert_eq "0" "$EXIT" "anthropic-compatible https endpoint reaches runner unchanged"
assert_contains "$OUT" '"status": "authored"' "anthropic-compatible https status is authored"
assert_file_exists "$ANTHRO_SPAWN_MARKER" "anthropic-compatible https spawns child"

# --- 9. late-flush and per-runner settle bound under cc-shim ---
STUB_CC_LATE_FLUSH="$TEST_TMP/runner-cc-late-flush"
cat > "$STUB_CC_LATE_FLUSH" <<'EOF'
#!/usr/bin/env bash
prompt=$(cat || true)
(
  sleep 2
  begin=$(printf '%s\n' "$prompt" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' | head -n1)
  end=$(printf '%s\n' "$prompt" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -n1)
  if [ -n "$begin" ] && [ -n "$end" ]; then
    printf '%s\n%s\n%s\n' "$begin" "late response" "$end"
  else
    echo "late response"
  fi
) &
exit 0
EOF
chmod +x "$STUB_CC_LATE_FLUSH"

# With the default cc-shim grace (grace override unset), a 2s late flush should be caught and status should be authored
OUT="$(unset AUTOPILOT_EMPTY_GRACE_MS; export ANTHROPIC_BASE_URL="http://127.0.0.1:9999/v1" ANTHROPIC_AUTH_TOKEN="fake"; DISPATCH_QUIET=1 "$SCRIPT" --runner cc-shim --model mini --prompt-file "$PROMPT" --bin "$STUB_CC_LATE_FLUSH" 2>&1)"
EXIT=$?
assert_eq "0" "$EXIT" "cc-shim 2s late-flush exits 0 with 10s settle default"
assert_contains "$OUT" '"status": "authored"' "cc-shim 2s late-flush is authored"
RAW_LOG_PATH="$(python3 -c "import json,sys; print(json.loads(sys.stdin.read()).get('raw_log', ''))" <<<"$OUT")"
assert_contains "$(cat "$RAW_LOG_PATH")" "late response" "cc-shim raw_log contains late response"

# Truly-empty cc-shim -> empty_output, exit 1
STUB_CC_EMPTY="$TEST_TMP/runner-cc-empty"
cat > "$STUB_CC_EMPTY" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$STUB_CC_EMPTY"

OUT="$(export ANTHROPIC_BASE_URL="http://127.0.0.1:9999/v1" ANTHROPIC_AUTH_TOKEN="fake"; DISPATCH_QUIET=1 "$SCRIPT" --runner cc-shim --model mini --prompt-file "$PROMPT" --bin "$STUB_CC_EMPTY" 2>&1)"
EXIT=$?
assert_eq "1" "$EXIT" "cc-shim truly-empty exits 1"
assert_contains "$OUT" '"status": "empty_output"' "cc-shim truly-empty is empty_output"

# AUTOPILOT_SETTLE_MS=500 shortens the wait, so the 2s late flush is not caught -> empty_output, exit 1
OUT="$(export ANTHROPIC_BASE_URL="http://127.0.0.1:9999/v1" ANTHROPIC_AUTH_TOKEN="fake" AUTOPILOT_SETTLE_MS=500; DISPATCH_QUIET=1 "$SCRIPT" --runner cc-shim --model mini --prompt-file "$PROMPT" --bin "$STUB_CC_LATE_FLUSH" 2>&1)"
EXIT=$?
assert_eq "1" "$EXIT" "cc-shim 2s late-flush with 500ms settle exits 1 (fails to capture)"
assert_contains "$OUT" '"status": "empty_output"' "cc-shim 2s late-flush with 500ms settle is empty_output"

# Malformed AUTOPILOT_SETTLE_MS exits 2
OUT="$(export ANTHROPIC_BASE_URL="http://127.0.0.1:9999/v1" ANTHROPIC_AUTH_TOKEN="fake" AUTOPILOT_SETTLE_MS=abc; DISPATCH_QUIET=1 "$SCRIPT" --runner cc-shim --model mini --prompt-file "$PROMPT" --bin "$STUB_CC_EMPTY" 2>&1)"
EXIT=$?
assert_eq "2" "$EXIT" "malformed AUTOPILOT_SETTLE_MS exits 2"
assert_contains "$OUT" '"status": "precondition_failed"' "malformed AUTOPILOT_SETTLE_MS reports precondition_failed"

# --- agy effort follows resolved model id (v2.36.55) ---
count_fold_notes() {
  printf '%s\n' "$1" | grep -c 'model id encodes the tier' || true
}
normalize_argv() {
  sed -E \
    -e 's#[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}#UUID#g' \
    -e 's#/tmp/[^[:space:]]+#PATH#g' \
    -e 's#'"$TEST_TMP"'[^[:space:]]*#PATH#g'
}

if command -v script >/dev/null 2>&1; then
  STUB_AGY_EFFORT="$TEST_TMP/runner-agy-effort"
  cat > "$STUB_AGY_EFFORT" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "models" ]; then
  printf '%s\n' 'gemini-3.6-flash-low' 'gemini-3.6-flash-medium' 'gemini-3.6-flash-high' 'gemini-3.6-flash'
  exit 0
fi
begin=""; end=""
for a in "\$@"; do
  [ -z "\$begin" ] && begin=\$(printf '%s\n' "\$a" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' | head -n1)
  [ -z "\$end" ] && end=\$(printf '%s\n' "\$a" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -n1)
done
body=""
skip_next=0
for a in "\$@"; do
  if [ "\$skip_next" = "1" ]; then skip_next=0; continue; fi
  if [ "\$a" = "-p" ]; then
    body="\${body}ARG=-p"\$'\\n'
    skip_next=1
    continue
  fi
  body="\${body}ARG=\${a}"\$'\\n'
done
body="\${body}ok from agy effort"
if [ -n "\$begin" ] && [ -n "\$end" ]; then
  printf '%s\\n%s\\n%s\\n' "\$begin" "\$body" "\$end"
else
  printf '%s\\n' "\$body"
fi
EOF
  chmod +x "$STUB_AGY_EFFORT"
  make_agy_stdin_stub "$STUB_AGY_EFFORT"
  author_agy_effort() {
    python3 -c '
import json,sys,re
out=sys.stdin.read()
# JSON contract may be mixed with notes; find last {
i=out.rfind("{")
raw=""
if i>=0:
  try:
    raw=json.loads(out[i:]).get("raw_log") or ""
  except Exception:
    pass
text=open(raw).read() if raw else out
m=re.search(r"ARG=--effort\nARG=(\S+)|ARG=--effort\nARG=([^\n]+)", text)
# ARG= lines are one per argv token
vals=[ln[4:] for ln in text.splitlines() if ln.startswith("ARG=")]
eff=""
for i,v in enumerate(vals):
  if v=="--effort" and i+1 < len(vals):
    eff=vals[i+1]
    break
print(eff)
' <<<"$1"
  }

  # RED at base fe225ff5: gemini-flash-medium default effort reached stub as --effort high
  OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-flash-medium \
    --prompt-file "$PROMPT" --bin "$STUB_AGY_EFFORT" 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "author gemini-flash-medium default effort exit 0"
  assert_eq "medium" "$(author_agy_effort "$OUT")" \
    "author alias gemini-flash-medium default effort reaches stub as --effort medium"

  # RED at base fe225ff5: gemini-flash-high --effort low, no fold note
  OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-flash-high \
    --effort low --prompt-file "$PROMPT" --bin "$STUB_AGY_EFFORT" 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "author gemini-flash-high --effort low exit 0"
  assert_eq "high" "$(author_agy_effort "$OUT")" \
    "author gemini-flash-high --effort low reaches stub as --effort high"
  assert_eq "1" "$(count_fold_notes "$OUT")" "author fold note exactly one line when values differ"
  assert_contains "$OUT" "agy effort low (clamped low) folded to high: model id encodes the tier" \
    "author fold note names requested, folded tier, and model-id reason"

  # (preservation, green at base)
  OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-flash-high \
    --effort high --prompt-file "$PROMPT" --bin "$STUB_AGY_EFFORT" 2>&1)"; EXIT=$?
  assert_eq "high" "$(author_agy_effort "$OUT")" \
    "author gemini-flash-high --effort high stays --effort high"
  assert_eq "0" "$(count_fold_notes "$OUT")" "author zero fold notes when clamp matches suffix"

  OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-flash-high \
    --prompt-file "$PROMPT" --bin "$STUB_AGY_EFFORT" 2>&1)"; EXIT=$?
  assert_eq "high" "$(author_agy_effort "$OUT")" \
    "author gemini-flash-high default xhigh reaches stub as --effort high"
  assert_eq "0" "$(count_fold_notes "$OUT")" "author zero fold notes for default xhigh on -high id"

  OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-3.6-flash \
    --prompt-file "$PROMPT" --bin "$STUB_AGY_EFFORT" 2>&1)"; EXIT=$?
  # live agy (2026-12-02): a bare id with no tier suffix rejects --effort ("--effort is not supported for model"),
  # so no effort flag may reach the runner (RED before: --effort high was sent -> runner_failed in the log only).
  assert_eq "" "$(author_agy_effort "$OUT")" \
    "author bare agy id (no tier suffix) is sent without --effort"
  OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-pro-orchestrator \
    --prompt-file "$PROMPT" --bin "$STUB_AGY_EFFORT" 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "author agy non-tier id exit 0"
  assert_eq "" "$(author_agy_effort "$OUT")" "author agy non-tier id: stub argv has no --effort"
  # a -xhigh id keeps its own tier (was folded to high, which agy refuses as a conflict)
  OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-4-neon-xhigh \
    --prompt-file "$PROMPT" --bin "$STUB_AGY_EFFORT" 2>&1)"; EXIT=$?
  assert_eq "xhigh" "$(author_agy_effort "$OUT")" "author agy -xhigh id sends --effort xhigh (supports-effort path unchanged)"
  assert_eq "0" "$(count_fold_notes "$OUT")" "author -xhigh id under default xhigh: no fold note"

  # no --model: agy takes the roster default instead of precondition_failed
  OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy \
    --prompt-file "$PROMPT" --bin "$STUB_AGY_EFFORT" 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "author agy without --model exits 0 (roster default)"
  assert_contains "$OUT" '"model": "gemini-4-hydrogen-low"' "author agy without --model picks the roster author model"
  assert_contains "$OUT" '"status": "authored"' "author agy without --model is authored"
  assert_eq "low" "$(author_agy_effort "$OUT")" "author agy roster default carries its own tier effort"
fi

# BL-0545: a refused run (precondition_failed) exits 2 and says why on stderr; cursor has no roster default model.
PRE_ERR="$TEST_TMP/pre.err"
OUT="$("$SCRIPT" --runner cursor --prompt-file "$PROMPT" --bin "$UNSUP_BIN" 2>"$PRE_ERR")"; EXIT=$?
assert_eq "2" "$EXIT" "precondition_failed exits 2 (not 0)"
assert_contains "$OUT" '"status": "precondition_failed"' "no roster default for cursor stays precondition_failed"
assert_contains "$(cat "$PRE_ERR")" "dispatch-author: precondition_failed: --model is required" "precondition verdict is one stderr line"

AUTHOR_GROK_ARGV="$TEST_TMP/author-grok.argv"
cat > "$TEST_TMP/author-grok-argv" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$AUTHOR_GROK_ARGV"
pf=""
args=("\$@")
i=0
while [ "\$i" -lt "\${#args[@]}" ]; do
  if [ "\${args[\$i]}" = "--prompt-file" ]; then
    i=\$((i + 1)); pf="\${args[\$i]}"
  fi
  i=\$((i + 1))
done
begin=""; end=""
if [ -n "\$pf" ] && [ -f "\$pf" ]; then
  begin=\$(grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' "\$pf" | head -n1)
  end=\$(grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' "\$pf" | head -n1)
fi
if [ -n "\$begin" ] && [ -n "\$end" ]; then
  printf '%s\n%s\n%s\n' "\$begin" "grok-ok" "\$end"
else
  echo grok-ok
fi
EOF
chmod +x "$TEST_TMP/author-grok-argv"
OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner grok --model grok-4.6 \
  --prompt-file "$PROMPT" --bin "$TEST_TMP/author-grok-argv" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "author grok argv capture exit 0"
assert_eq "$(normalize_argv < "$AUTHOR_GROK_ARGV")" "$(printf '%s\n' \
  --prompt-file PATH --cwd PATH --model grok-4.6 --reasoning-effort xhigh \
  --tools read_file,list_dir,grep \
  --no-alt-screen --output-format plain --disable-web-search)" \
  "author grok argv matches frozen literal (read-only tool set, no shell)"

# Regression: headless grok cannot ask for approval, so when the model is allowed a shell/edit tool
# its first such call is cancelled and the run ends after the opening narration (truncated /
# frame_missing). Stub mimics that: without a read-only --tools list it prints one narration line;
# with it, it prints the full wrapped multi-message answer.
cat > "$TEST_TMP/author-grok-trunc" <<'STUBEOF'
#!/usr/bin/env bash
pf=""; tools=""; a=("$@"); i=0
while [ "$i" -lt "${#a[@]}" ]; do
  [ "${a[$i]}" = "--prompt-file" ] && pf="${a[$((i+1))]}"
  [ "${a[$i]}" = "--tools" ] && tools="${a[$((i+1))]}"
  i=$((i+1))
done
if [ "$tools" != "read_file,list_dir,grep" ]; then
  echo "I will read the repos first, then write the design."
  exit 0
fi
begin=$(grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' "$pf" | head -n1)
end=$(grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' "$pf" | head -n1)
printf '%s\n%s\n\n%s\n%s\n' "$begin" "part-one-from-first-message" "part-two-from-later-message" "$end"
STUBEOF
chmod +x "$TEST_TMP/author-grok-trunc"
OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner grok --model grok-4.7 \
  --prompt-file "$PROMPT" --bin "$TEST_TMP/author-grok-trunc" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "grok author with read-only tools returns the full multi-message answer"
assert_contains "$OUT" '"status": "authored"' "grok author status authored (not truncated)"

AUTHOR_CODEX_ARGV="$TEST_TMP/author-codex.argv"
OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner codex --model gpt-5.5 \
  --prompt-file "$PROMPT" --bin "$STUB_COD" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "author codex argv capture exit 0"
# STUB_COD already records the prompt; pin a frozen argv fragment via a wrapper dump.
cat > "$TEST_TMP/author-codex-argv" <<EOF
#!/usr/bin/env bash
if [ -e /dev/fd/8 ]; then
  printf '%s\n' "\$@" >&8
else
  printf '%s\n' "\$@" > "$AUTHOR_CODEX_ARGV"
fi
exec "$STUB_COD" "\$@"
EOF
chmod +x "$TEST_TMP/author-codex-argv"
OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner codex --model gpt-5.5 \
  --prompt-file "$PROMPT" --bin "$TEST_TMP/author-codex-argv" 8>"$AUTHOR_CODEX_ARGV" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "author codex argv wrapper exit 0"
assert_file_exists "$AUTHOR_CODEX_ARGV" "author codex stub recorded argv"
# Frozen literal (codex transport, default effort xhigh, no --repo-root): the oracle
# must not be derived from the capture it checks (codex r1 MUST-FIX, 2026-09-16).
# Under default nonclaude-home-deny outer bwrap (--ro-bind / /), inner codex uses
# --sandbox danger-full-access because nested --sandbox read-only cannot create a userns.
assert_eq "$(normalize_argv < "$AUTHOR_CODEX_ARGV")" "$(printf '%s\n' \
  exec --model gpt-5.5 --sandbox danger-full-access -c 'approval_policy="never"' \
  -c 'shell_environment_policy.inherit=all' --skip-git-repo-check \
  -c 'model_reasoning_effort="xhigh"' \
  --disable fast_mode --disable ultrafast_mode --output-last-message PATH)" \
  "author codex argv matches frozen literal (preservation, green at base)"
# approval_policy="never" added deliberately in 874f6d9974 (codex 0.174 approval-warning block).
# shell_environment_policy.inherit=all added so dispatcher env (FLEET_READ_ONLY_SOCKET)
# reaches the fleet CLI the codex worker runs (codex filters shell env by default).

AUTHOR_CC_ARGV="$TEST_TMP/author-cc.argv"
cat > "$TEST_TMP/author-cc-argv" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$AUTHOR_CC_ARGV"
prompt=\$(cat || true)
begin=\$(printf '%s\n' "\$prompt" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' | head -n1)
end=\$(printf '%s\n' "\$prompt" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -n1)
if [ -n "\$begin" ] && [ -n "\$end" ]; then
  printf '%s\n%s\n%s\n' "\$begin" "cc-ok" "\$end"
else
  echo cc-ok
fi
EOF
chmod +x "$TEST_TMP/author-cc-argv"
OUT="$(env ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t" AUTOPILOT_SETTLE_MS=0 \
  DISPATCH_QUIET=1 "$SCRIPT" --runner cc-shim --model mini --prompt-file "$PROMPT" \
  --bin "$TEST_TMP/author-cc-argv" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "author cc-shim argv capture exit 0"
assert_eq "$(normalize_argv < "$AUTHOR_CC_ARGV" | sed -E 's#^\{"hooks":.*#SETTINGS_JSON#')" "$(printf '%s\n' \
  -p --session-id UUID --model mini --setting-sources project --strict-mcp-config --tools '' --settings SETTINGS_JSON)" \
  "author cc-shim argv matches frozen literal (no --effort given => none sent; the script's xhigh default is not forwarded)"

# Same contract as dispatch-review: seat effort rides to `claude -p --effort`; default sends nothing; invalid
# is refused up front. This is the path dispatch-consult / dispatch-discuss / dispatch-plan-review reach via
# dispatch-author.sh. Negative control: drop ${6:+--effort "$6"} from the bash -c templates in
# scripts/dispatch-author.sh and the "forwards" assertions go red.
for _au_runner in cc-shim claude-native; do
  rm -f "$AUTHOR_CC_ARGV"
  OUT="$(env ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t" AUTOPILOT_SETTLE_MS=0 \
    DISPATCH_QUIET=1 "$SCRIPT" --runner "$_au_runner" --model haiku --prompt-file "$PROMPT" \
    --bin "$TEST_TMP/author-cc-argv" 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "author $_au_runner without --effort exit 0"
  assert_not_contains "$(cat "$AUTHOR_CC_ARGV")" "--effort" "author $_au_runner without --effort sends no --effort"
  for _au_eff in low medium high xhigh max; do
    rm -f "$AUTHOR_CC_ARGV"
    OUT="$(env ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t" AUTOPILOT_SETTLE_MS=0 \
      DISPATCH_QUIET=1 "$SCRIPT" --runner "$_au_runner" --model haiku --prompt-file "$PROMPT" \
      --bin "$TEST_TMP/author-cc-argv" --effort "$_au_eff" 2>&1)"; EXIT=$?
    assert_eq "0" "$EXIT" "author $_au_runner --effort $_au_eff exit 0"
    assert_contains "$(tr '\n' ' ' < "$AUTHOR_CC_ARGV")" "--effort $_au_eff " "author $_au_runner forwards --effort $_au_eff to claude"
  done
  rm -f "$AUTHOR_CC_ARGV"
  OUT="$(env ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t" AUTOPILOT_SETTLE_MS=0 \
    DISPATCH_QUIET=1 "$SCRIPT" --runner "$_au_runner" --model haiku --prompt-file "$PROMPT" \
    --bin "$TEST_TMP/author-cc-argv" --effort default 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "author $_au_runner --effort default exit 0"
  assert_not_contains "$(cat "$AUTHOR_CC_ARGV")" "--effort" "author $_au_runner --effort default sends no --effort"
  rm -f "$AUTHOR_CC_ARGV"
  OUT="$(env ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t" AUTOPILOT_SETTLE_MS=0 \
    DISPATCH_QUIET=1 "$SCRIPT" --runner "$_au_runner" --model haiku --prompt-file "$PROMPT" \
    --bin "$TEST_TMP/author-cc-argv" --effort ultra 2>&1)"; EXIT=$?
  assert_eq "2" "$EXIT" "author $_au_runner invalid --effort ultra exits 2"
  assert_contains "$OUT" "precondition_failed" "author $_au_runner invalid effort is a precondition failure"
  assert_file_absent "$AUTHOR_CC_ARGV" "author $_au_runner invalid effort never launched claude"
done

# Well-framed non-codex draft → authored; artifact/raw_log has no frame lines.
STUB_FRAMED_OK="$TEST_TMP/runner-framed-ok"
cat > "$STUB_FRAMED_OK" <<'EOF'
#!/usr/bin/env bash
pf=""
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  if [ "${args[$i]}" = "--prompt-file" ]; then
    i=$((i + 1)); pf="${args[$i]}"
  fi
  i=$((i + 1))
done
begin=""; end=""
if [ -n "$pf" ] && [ -f "$pf" ]; then
  begin=$(grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' "$pf" | head -n1)
  end=$(grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' "$pf" | head -n1)
fi
printf '%s\n%s\n%s\n' "$begin" "complete framed draft body" "$end"
EOF
chmod +x "$STUB_FRAMED_OK"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner grok --model grok-build --prompt-file "$PROMPT" --bin "$STUB_FRAMED_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "well-framed draft exits 0"
assert_contains "$OUT" '"status": "authored"' "well-framed draft returns authored"
RAW_LOG_PATH="$(python3 -c "import json,sys; print(json.loads(sys.stdin.read()).get('raw_log', ''))" <<<"$OUT")"
assert_file_exists "$RAW_LOG_PATH" "well-framed raw_log exists"
assert_contains "$(cat "$RAW_LOG_PATH")" "complete framed draft body" "well-framed artifact is the inner body"
assert_not_contains "$(cat "$RAW_LOG_PATH")" "AUTOPILOT-AUTHOR-" "authored artifact has no AUTHOR frame line"
assert_not_contains "$(cat "$RAW_LOG_PATH")" "AUTOPILOT-END-" "authored artifact has no END frame line"

# Frame present but foreign nonce → truncated
STUB_FOREIGN="$TEST_TMP/runner-foreign-nonce"
cat > "$STUB_FOREIGN" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' '<<<AUTOPILOT-AUTHOR-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa>>>' 'foreign nonce body' '<<<AUTOPILOT-END-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa>>>'
exit 0
EOF
chmod +x "$STUB_FOREIGN"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner grok --model grok-build --prompt-file "$PROMPT" --bin "$STUB_FOREIGN" 2>&1)"; EXIT=$?
assert_eq "5" "$EXIT" "foreign nonce exits 5"
assert_contains "$OUT" '"status": "truncated"' "foreign nonce maps to truncated"
assert_contains "$OUT" "frame_missing" "foreign nonce truncated reason is frame_missing"

# Both nonce markers present but on ONE line (not separate lines) → named frame_format,
# not frame_missing; the general author path still rejects it (exit 5, never authored).
STUB_ONELINE="$TEST_TMP/runner-oneline-frame"
cat > "$STUB_ONELINE" <<'EOS'
#!/usr/bin/env bash
pf=""; prev=""
for a in "$@"; do
  if [ "$prev" = "--prompt-file" ]; then pf="$a"; fi
  prev="$a"
done
[ -n "$pf" ] || pf="$(printf '%s\n' "$@" | grep -m1 -E 'dispatch-author-wrap-' || true)"
begin=$(cat "$pf" 2>/dev/null | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' | head -n1)
end=$(cat "$pf" 2>/dev/null | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -n1)
printf '%sOK%s\n' "$begin" "$end"
EOS
chmod +x "$STUB_ONELINE"
OUT="$(DISPATCH_QUIET=1 "$SCRIPT" --runner grok --model grok-build --prompt-file "$PROMPT" --bin "$STUB_ONELINE" 2>&1)"; EXIT=$?
assert_eq "5" "$EXIT" "single-line frame exits 5 on the general author path"
assert_contains "$OUT" '"status": "truncated"' "single-line frame is still truncated for authors"
assert_contains "$OUT" '"error": "frame_format"' "single-line frame is named frame_format, not frame_missing"
assert_contains "$OUT" '"frame_derived": "' "frame_format result carries the run's derived marker id"

# Exported AUTOPILOT_ROOT_RUN_ID appears in the manifest (hetero-style lineage).
LINEAGE_RUNS="$TEST_TMP/author-lineage-runs"
mkdir -p "$LINEAGE_RUNS"
OUT="$(
  AUTOPILOT_DISPATCH_RUNS_DIR="$LINEAGE_RUNS" \
  AUTOPILOT_PARENT_RUN_ID="parent-run-abc" \
  AUTOPILOT_ROOT_RUN_ID="root-run-xyz" \
  AUTOPILOT_DISPATCH_DEPTH=2 \
  DISPATCH_QUIET=1 "$SCRIPT" --runner grok --model grok-build --prompt-file "$PROMPT" \
    --bin "$STUB_FRAMED_OK" --run-id author-lineage-root-probe 2>&1
)"; EXIT=$?
assert_eq "0" "$EXIT" "lineage probe authored exit 0"
MANIFEST="$LINEAGE_RUNS/author-lineage-root-probe.manifest.json"
assert_file_exists "$MANIFEST" "lineage manifest exists"
assert_contains "$(cat "$MANIFEST")" '"root_run_id": "root-run-xyz"' "exported AUTOPILOT_ROOT_RUN_ID appears in the manifest"
assert_contains "$(cat "$MANIFEST")" '"parent_run_id": "parent-run-abc"' "exported AUTOPILOT_PARENT_RUN_ID appears in the manifest"
assert_contains "$(cat "$MANIFEST")" '"depth": 2' "exported AUTOPILOT_DISPATCH_DEPTH appears in the manifest"

# --- symlinked TMPDIR: the agy bwrap scratch cwd must be bound by its real path ---
# bwrap cannot mkdir a bind destination that traverses a symlink ("Can't mkdir ...: No such file or
# directory"), so a legitimately symlinked TMPDIR made every agy dispatch a runner_failed.
# RED at f197fc09: FAIL agy dispatch under a symlinked TMPDIR exits 0: expected '3', got '0' (assert_eq arg order: it exited 3); FAIL ... returns authored: '"status": "authored"' not found
if command -v bwrap >/dev/null 2>&1 && [ -n "${STUB_AGY_OK:-}" ] && [ -x "$STUB_AGY_OK" ]; then
  SYM_REAL="$TEST_TMP/symlink-tmp-real"; SYM_LINK="$TEST_TMP/symlink-tmp-link"
  mkdir -p "$SYM_REAL"; ln -s "$SYM_REAL" "$SYM_LINK"
  OUT="$(TMPDIR="$SYM_LINK" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-3.6-flash-high --prompt-file "$PROMPT" --bin "$STUB_AGY_OK" 2>&1)"; EXIT=$?
  assert_eq "0" "$EXIT" "agy dispatch under a symlinked TMPDIR exits 0"
  assert_contains "$OUT" '"status": "authored"' "agy dispatch under a symlinked TMPDIR returns authored"
  # Negative control: a prompt file / scratch genuinely unreadable is still refused (containment unchanged).
  OUT="$(TMPDIR="$SYM_LINK" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 "$SCRIPT" --runner agy --model gemini-3.6-flash-high --prompt-file "$TEST_TMP/no-such-prompt.txt" --bin "$STUB_AGY_OK" 2>&1)"; EXIT=$?
  assert_eq "2" "$EXIT" "symlinked TMPDIR does not loosen precondition checks (missing prompt still refused)"
fi

# --- symlinked TMPDIR: a tracked verify command reached through a symlink is still the in-repo command ---
# verify-red-green resolves REPO with pwd -P; a --verify-cmd spelled through a symlink never matched it,
# so the command was treated as external and no receipt was produced (polarity group then failed).
# RED at f197fc09: FAIL verify-red-green through a symlinked repo path writes a receipt: file not found
POL_LINK="$TEST_TMP/polarity-repo-link"
ln -s "$POL_REPO" "$POL_LINK"
POL_RECEIPT_LINK="$TEST_TMP/polarity-link.json"
"$REPO_ROOT/scripts/verify-red-green.sh" --base "$POL_BASE" --head "$POL_HEAD" \
  --verify-cmd "$POL_LINK/calc.test.sh" --repo "$POL_LINK" --assertion-artifact calc.test.sh --receipt-out "$POL_RECEIPT_LINK" >/dev/null 2>&1
assert_file_exists "$POL_RECEIPT_LINK" "verify-red-green through a symlinked repo path writes a receipt"
# Negative control: an executable outside the repo is still external, never bound as the assertion.
POL_OUTSIDE="$TEST_TMP/outside-verify.sh"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "$POL_OUTSIDE"; chmod +x "$POL_OUTSIDE"
OUT="$("$REPO_ROOT/scripts/verify-red-green.sh" --base "$POL_BASE" --head "$POL_HEAD" \
  --verify-cmd "$POL_OUTSIDE" --repo "$POL_LINK" --assertion-artifact calc.test.sh 2>&1)"; EXIT=$?
assert_eq "3" "$EXIT" "an out-of-repo verify command is still INCONCLUSIVE under a symlinked repo path"
assert_contains "$OUT" 'verification-command-does-not-execute-bound-assertion' "out-of-repo verify command is named as not binding the assertion"

# ─── Parent progress log (the PM Console admission gate was removed on PM ruling 2026-12-19,
#     01MA7Q5280E081C83MCY7SBA7E; these cases cover the fail-soft progress lines that remain) ───
AU_TASK_ID="01M7R609WK44HJP629E6C93Q9N"
AU_PM_REPO="$TEST_TMP/au-pm-repo"
mkdir -p "$AU_PM_REPO/.git" "$AU_PM_REPO/.claude"
printf 'ref: refs/heads/main\n' > "$AU_PM_REPO/.git/HEAD"
printf '{"schema":"autopilot.console/1","mode":"program"}\n' > "$AU_PM_REPO/.claude/console.json"

AU_FLEET_LOG="$TEST_TMP/au-fleet-argv.log"
AU_FLEET_OPEN="$TEST_TMP/au-fleet-open"
cat > "$AU_FLEET_OPEN" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$AU_FLEET_LOG"
if [ "\${1:-}" = "task" ] && [ "\${2:-}" = "show" ]; then
  printf '{"id":"%s","status":"open"}\n' "\${3:-$AU_TASK_ID}"
fi
exit 0
EOF
AU_FLEET_EXIT3="$TEST_TMP/au-fleet-exit3"
cat > "$AU_FLEET_EXIT3" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "task" ] && [ "${2:-}" = "show" ]; then
  printf '{"status":"open"}\n'; exit 0
fi
exit 3
EOF
chmod +x "$AU_FLEET_OPEN" "$AU_FLEET_EXIT3"

# Path-based codex stub (no --bin): the dispatch runs without a --bin override.
AU_PATH_BIN="$TEST_TMP/au-path-bin"
mkdir -p "$AU_PATH_BIN"
cp "$STUB_COD" "$AU_PATH_BIN/codex"
chmod +x "$AU_PATH_BIN/codex"

# AUTOPILOT_DISPATCH_USAGE=off suppresses dispatch-usage.js's unconditional `fleet whoami` probe.
rm -f "$AU_FLEET_LOG"
OUT="$(env -u AUTOPILOT_UPSTREAM_TASK_ID PATH="$AU_PATH_BIN:$PATH" FLEET_BIN="$AU_FLEET_OPEN" AUTOPILOT_FLEET_TASK="$AU_TASK_ID" AUTOPILOT_DISPATCH_ROLE="author-test" AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --repo-root "$AU_PM_REPO" --run-id au-pm-open-1 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "author PM open Fleet-Task exits 0"
assert_contains "$OUT" '"status": "authored"' "author PM open Fleet-Task returns authored"
AU_LOG_CONTENT="$(cat "$AU_FLEET_LOG")"
assert_contains "$AU_LOG_CONTENT" "task update $AU_TASK_ID [dispatch:author-test] au-pm-open-1 start" "author emits start progress line"
assert_contains "$AU_LOG_CONTENT" "task update $AU_TASK_ID [dispatch:author-test] au-pm-open-1 authored sha=- log=" "author emits final progress line"

OUT="$(env -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID PATH="$AU_PATH_BIN:$PATH" FLEET_BIN="/nonexistent/missing-fleet-bin" AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --repo-root "$AU_PM_REPO" --fleet-task "$AU_TASK_ID" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "author missing FLEET_BIN fails open (exit 0)"

# Fail-soft progress: exit 3 stub never changes stdout JSON or exit code; no id writes no line
rm -f "$AU_FLEET_LOG"
OUT="$(env -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID FLEET_BIN="$AU_FLEET_OPEN" AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB_COD" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "author no-task exits 0"
AU_NOTASK_LINES="$(cat "$AU_FLEET_LOG" 2>/dev/null | grep -c 'task update' || true)"
assert_eq "0" "$AU_NOTASK_LINES" "author no-task writes no progress line"

OUT="$(env -u AUTOPILOT_FLEET_TASK FLEET_BIN="$AU_FLEET_EXIT3" AUTOPILOT_UPSTREAM_TASK_ID="$AU_TASK_ID" AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1 "$SCRIPT" --runner codex --model gpt-5.5 --prompt-file "$PROMPT" --bin "$STUB_COD" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "author fail-soft keeps exit 0 when FLEET_BIN exits 3"
assert_contains "$OUT" '"status": "authored"' "author fail-soft keeps authored JSON"

# --runner local maps onto cc-shim + bwrap, with the endpoint read from routing-table
# roles.implementer.endpoint (01M9K9EM79K96S5PTNVZQ6WQER — qwen4_35b_local today, never hardcoded
# here), and refuses a conflicting endpoint.
# The local endpoint name comes from the table so this case follows the table when it moves.
LOCAL_EP="$(node -e 'const r=require(process.argv[1]).role("implementer")||{};process.stdout.write(String(r.endpoint||""))' "$REPO_ROOT/scripts/lib/routing-table.js")"
LOCAL_EP_VAR="AUTOPILOT_ENDPOINT_${LOCAL_EP^^}_URL"
LOCAL_MODEL="$(node -e 'const r=require(process.argv[1]).role("implementer")||{};process.stdout.write(String(r.model||""))' "$REPO_ROOT/scripts/lib/routing-table.js")"
[ -n "$LOCAL_EP" ] || { echo "FAIL: routing-table roles.implementer.endpoint is empty" >&2; exit 1; }
STUB_LOCAL_AUTHOR="$TEST_TMP/runner-local-author"
cat > "$STUB_LOCAL_AUTHOR" <<'EOF'
#!/usr/bin/env bash
prompt=$(cat || true)
begin=$(printf '%s\n' "$prompt" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' | head -n1)
end=$(printf '%s\n' "$prompt" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -n1)
tool="${ENABLE_TOOL_SEARCH-<unset>}"
if [ -n "${CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC+x}" ]; then dis=set; else dis=unset; fi
anc=""
p=$$
i=0
while [ "$i" -lt 6 ]; do
  p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  [ -n "$p" ] && [ "$p" != 0 ] || break
  c=$(ps -o comm= -p "$p" 2>/dev/null | tr -d ' ')
  anc="$anc $c"
  i=$((i + 1))
done
body="BASE:${ANTHROPIC_BASE_URL}
TOOL_SEARCH:${tool}
DISABLE_TRAFFIC:${dis}
ANC:${anc}
ARGV:$*"
if [ -n "$begin" ] && [ -n "$end" ]; then
  printf '%s\n%s\n%s\n' "$begin" "$body" "$end"
else
  printf '%s\n' "$body"
fi
exit 0
EOF
chmod +x "$STUB_LOCAL_AUTHOR"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env AUTOPILOT_TEST_CN_GATE_OFF=1 \
  "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${LOCAL_EP^^}_TOKEN=fake-test-token" \
  DISPATCH_QUIET=1 "$SCRIPT" --runner local --model "$LOCAL_MODEL" --prompt-file "$PROMPT" --bin "$STUB_LOCAL_AUTHOR" --context-window off 2>&1)"
EXIT=$?
[ "$EXIT" -eq 0 ] || printf 'dispatch-author diagnostic (local): %s\n' "$OUT" >&2
assert_eq "0" "$EXIT" "author --runner local exits 0"
assert_contains "$OUT" '"runner": "local"' "author local result runner is local"
assert_contains "$OUT" '"resolved_runner": "cc-shim"' "author local result resolved_runner is cc-shim"
assert_contains "$OUT" "\"endpoint\": \"$LOCAL_EP\"" "author local result endpoint is the routing-table implementer endpoint"
AU_LOCAL_LOG="$(python3 -c "import json,sys; print(json.loads(sys.stdin.read()).get('raw_log', ''))" <<<"$OUT")"
assert_contains "$(cat "$AU_LOCAL_LOG")" "BASE:http://127.0.0.1:9" "author local reached cc-shim with the local endpoint base url"
assert_contains "$(cat "$AU_LOCAL_LOG")" "TOOL_SEARCH:false" "author local child sets ENABLE_TOOL_SEARCH=false"
assert_contains "$(cat "$AU_LOCAL_LOG")" "DISABLE_TRAFFIC:unset" "author local child does not set CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"
assert_contains "$(cat "$AU_LOCAL_LOG")" "bwrap" "author local child runs under bwrap"
assert_contains "$(cat "$AU_LOCAL_LOG")" "ARGV:-p " "author local argv is the cc-shim -p form"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env AUTOPILOT_TEST_CN_GATE_OFF=1 \
  "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${LOCAL_EP^^}_TOKEN=fake-test-token" \
  DISPATCH_QUIET=1 "$SCRIPT" --runner local --endpoint other --model "$LOCAL_MODEL" --prompt-file "$PROMPT" --bin "$STUB_LOCAL_AUTHOR" --context-window off 2>&1)"
EXIT=$?
assert_eq "2" "$EXIT" "author --runner local --endpoint other exits 2"
assert_contains "$OUT" "precondition_failed" "author local endpoint conflict is a precondition failure"
assert_contains "$OUT" "conflicts with --endpoint other" "author local endpoint conflict names --endpoint other"
assert_contains "$OUT" "hint:" "author local endpoint conflict carries a hint"

# --- 01M9K9EM79K96S5PTNVZQ6WQER: local rate-limit retry + --runner local default model ---
# Pitfall 1: a gateway 429 / concurrency_limit_exceeded is a throttle, not a bad model name. The
# local rail (cc-shim on a local endpoint) retries per Retry-After (default 5s) plus 0-30% jitter,
# up to AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES (4); spent budget => rate_limited/7, never
# runner_failed-as-unrecognized_model. A cloud gateway 429 is NOT retried here.
# Pitfall 2: --runner local without --model defaults to the routing table's implementer
# model/endpoint (never hardcoded) and prints one stderr line naming the default used.
# Every non-authored failure carries a "hint: <parameter to change>" line in stderr AND the JSON.
# Fake gateway per the technique above (a --bin stub counts its invocations); negative controls
# remove the fix via sed_mutant and must turn the case red.
# The endpoint name AND its URL env var name come from the routing table (LOCAL_EP / LOCAL_EP_VAR,
# computed above), never a literal: a table move must not point this case at an old name/URL
# (01M9K9EM79K96S5PTNVZQ6WQER, hardcoded-local-endpoint).
RL_EP="$LOCAL_EP"
# --runner local wraps the child in bwrap; a host where the kernel blocks unprivileged user
# namespaces cannot run that child (the sibling local case above fails the same way there).
# Skip case (d) then instead of asserting a wrong expectation. Probe with a real command:
# `bwrap --ro-bind / / /bin/true` exits non-zero exactly when the namespace cannot be created.
RL_BWRAP_OK=1
command -v bwrap >/dev/null 2>&1 && bwrap --ro-bind / / /bin/true >/dev/null 2>&1 || RL_BWRAP_OK=0
RL_COUNT="$TEST_TMP/rl-gateway-count"
STUB_RL="$TEST_TMP/runner-rl-gateway"
cat > "$STUB_RL" <<EOF
#!/usr/bin/env bash
n=\$(cat "$RL_COUNT" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$RL_COUNT"
prompt=\$(cat || true)
begin=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
end=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
if [ "\$n" -le "\${RL_TIMES:-1}" ]; then
  printf 'API Error: 429 {"type":"error","error":{"type":"concurrency_limit_exceeded","message":"too many concurrent requests"},"retry_after":1}\\n'
  exit 1
fi
printf '%s\\nOK authored\\n%s\\n' "\$begin" "\$end"
EOF
chmod +x "$STUB_RL"

# A cancellation during the retry wait must reach the relaunched child.
RL_SIGNAL_COUNT="$TEST_TMP/rl-signal-count"
RL_SIGNAL_PID="$TEST_TMP/rl-signal-pid"
STUB_RL_SIGNAL="$TEST_TMP/runner-rl-signal"
cat > "$STUB_RL_SIGNAL" <<EOF
#!/usr/bin/env bash
n=\$(cat "$RL_SIGNAL_COUNT" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$RL_SIGNAL_COUNT"
cat >/dev/null || true
if [ "\$n" -eq 1 ]; then
  echo 'API Error: 429 retry_after: 1'
  exit 1
fi
echo "\$\$" > "$RL_SIGNAL_PID"
exec sleep 60
EOF
chmod +x "$STUB_RL_SIGNAL"
env "$LOCAL_EP_VAR=http://127.0.0.1:9" "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=" \
  AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=1 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner cc-shim --endpoint "$RL_EP" --model qwen4-a3b --prompt-file "$PROMPT" --bin "$STUB_RL_SIGNAL" --context-window off > "$TEST_TMP/rl-signal-output" 2>&1 &
RL_SIGNAL_PARENT=$!
for _ in $(seq 1 150); do [ -s "$RL_SIGNAL_PID" ] && break; sleep 0.1; done
if [ -s "$RL_SIGNAL_PID" ]; then
  RL_SIGNAL_CHILD=$(cat "$RL_SIGNAL_PID")
  kill -TERM "$RL_SIGNAL_PARENT"
  wait "$RL_SIGNAL_PARENT" 2>/dev/null || true
  kill -0 "$RL_SIGNAL_CHILD" 2>/dev/null && { kill -TERM "$RL_SIGNAL_CHILD" 2>/dev/null || true; fail "retry cancellation left child running"; }
else
  kill -TERM "$RL_SIGNAL_PARENT" 2>/dev/null || true
  wait "$RL_SIGNAL_PARENT" 2>/dev/null || true
  fail "retry child did not launch for cancellation test"
fi

# (a) local gateway 429 once, then a well-formed answer: retried, reaches authored (rc 0).
rm -f "$RL_COUNT"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=" AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=3 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner cc-shim --endpoint "$RL_EP" --model qwen4-a3b --prompt-file "$PROMPT" --bin "$STUB_RL" --context-window off 2>&1)"
EXIT=$?
assert_eq "$EXIT" "0" "author local 429-then-success exits 0"
assert_contains "$OUT" '"status": "authored"' "author local 429-then-success is authored"
assert_eq "$(cat "$RL_COUNT" 2>/dev/null)" "2" "author local 429 retry re-runs the gateway (2 invocations)"

# (a-quiet) negative control for the unconditional backoff: DISPATCH_QUIET=1 must NOT skip the
# retry sleep. STUB_RL_Q answers every attempt with retry_after:2, so the FIXED script really
# sleeps >=2s per retry (RETRIES=3 => >=6s total, plus jitter) while the mutant that restores the
# quiet-skipped sleep re-hits the gateway at once (~0s). The mutant is checked in counted form
# (a PATH-stubbed sleep records every call; see the fake-sleep block below), not by a wall clock:
# a busy host can push the mutant run itself past any fixed seconds bound.
RL_COUNT_Q="$TEST_TMP/rl-gateway-count-quiet"
STUB_RL_Q="$TEST_TMP/runner-rl-gateway-quiet"
cat > "$STUB_RL_Q" <<EOF
#!/usr/bin/env bash
n=\$(cat "$RL_COUNT_Q" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$RL_COUNT_Q"
cat >/dev/null || true
printf 'API Error: 429 {"type":"error","error":{"type":"concurrency_limit_exceeded","message":"too many concurrent requests"},"retry_after":2}\\n'
exit 1
EOF
chmod +x "$STUB_RL_Q"
MUTDIR_QUIET="$TEST_TMP/mut-rl-quiet-repo"
mkdir -p "$MUTDIR_QUIET/scripts"
cp -a "$REPO_ROOT/scripts/." "$MUTDIR_QUIET/scripts/"
sed_mutant "$REPO_ROOT/scripts/dispatch-author.sh" "$MUTDIR_QUIET/scripts/dispatch-author.sh" 's/^\( *\)sleep "\$_rl_sleep"/\1[ -n "${DISPATCH_QUIET:-}" ] || sleep "$_rl_sleep"/'
rm -f "$RL_COUNT_Q"
RL_QUIET_T0=$SECONDS
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=" AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=3 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner cc-shim --endpoint "$RL_EP" --model qwen4-a3b --prompt-file "$PROMPT" --bin "$STUB_RL_Q" --context-window off 2>&1)"
EXIT=$?
RL_QUIET_REAL=$((SECONDS - RL_QUIET_T0))
assert_eq "$EXIT" "7" "author quiet 429-always exits 7 (fix: the backoff really sleeps)"
[ "$RL_QUIET_REAL" -ge 6 ] || fail "author quiet retry did not sleep the computed backoff despite DISPATCH_QUIET=1 (negative control): elapsed=${RL_QUIET_REAL}s, want >=6 (3 retries x retry_after 2)"
# The mutant bound used to be a wall clock (<6s), which mis-redict on a busy host: the mutant run
# itself can take over 6s before any sleep. Counted form instead: a PATH-stubbed sleep records
# every call and returns at once, so the same pair of runs proves (a) the original calls sleep
# with the computed backoff (>=3 recorded sleeps, each >= retry_after 2) and (b) the
# quiet-skipping mutant records none. The >=6s wall control above keeps the real-sleep proof.
SLEEP_LOG="$TEST_TMP/rl-sleep-log"
FAKE_BIN="$TEST_TMP/fake-sleep-bin"
mkdir -p "$FAKE_BIN"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "%s"\nexit 0\n' "$SLEEP_LOG" > "$FAKE_BIN/sleep"
chmod +x "$FAKE_BIN/sleep"
mustrun_count_ge2() {
  local _n=0 _s
  while IFS= read -r _s; do
    case $_s in ''|*[!0-9]*) continue ;; esac
    [ "$_s" -ge 2 ] || fail "author quiet retry (fake sleep) slept less than the computed backoff: sleep ${_s}s < retry_after 2"
    _n=$((_n + 1))
  done < "$1"
  printf '%s' "$_n"
}
rm -f "$RL_COUNT_Q"
: > "$SLEEP_LOG"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=" AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=3 DISPATCH_QUIET=1 \
  PATH="$FAKE_BIN:$PATH" \
  "$SCRIPT" --runner cc-shim --endpoint "$RL_EP" --model qwen4-a3b --prompt-file "$PROMPT" --bin "$STUB_RL_Q" --context-window off 2>&1)"
EXIT=$?
assert_eq "$EXIT" "7" "author quiet 429-always (fake sleep) exits 7"
RL_SLEEPS="$(mustrun_count_ge2 "$SLEEP_LOG")"
[ "$RL_SLEEPS" -ge 3 ] || fail "author quiet retry did not record the computed backoff sleeps (fake-sleep positive control): ${RL_SLEEPS} sleeps >=2s recorded, want >=3 (3 retries x retry_after 2)"
rm -f "$RL_COUNT_Q"
: > "$SLEEP_LOG"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=" AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=3 DISPATCH_QUIET=1 \
  PATH="$FAKE_BIN:$PATH" \
  bash "$MUTDIR_QUIET/scripts/dispatch-author.sh" --runner cc-shim --endpoint "$RL_EP" --model qwen4-a3b --prompt-file "$PROMPT" --bin "$STUB_RL_Q" --context-window off 2>&1)"
EXIT=$?
assert_eq "$EXIT" "7" "author quiet 429-always mutant also exits 7 (the fix is the sleep, not the status)"
RL_SLEEPS_MUT="$(mustrun_count_ge2 "$SLEEP_LOG")"
[ "$RL_SLEEPS_MUT" -eq 0 ] || fail "author quiet retry mutant still slept (negative control broken): ${RL_SLEEPS_MUT} sleeps >=2s recorded, want 0"

# (a-neg) negative control: without the retry loop the same run stays runner_failed/3 and the
# gateway is invoked exactly once. Mutant = the retry gate short-circuits to false.
# The mutant is a full scripts/-relative copy (cp -a + one real file swapped), so its sibling
# lib/ helpers still resolve; the pristine tree is never touched.
MUTDIR="$TEST_TMP/mut-rl-repo"
mkdir -p "$MUTDIR/scripts"
cp -a "$REPO_ROOT/scripts/." "$MUTDIR/scripts/"
sed_mutant "$REPO_ROOT/scripts/dispatch-author.sh" "$MUTDIR/scripts/dispatch-author.sh" 's/local_retry_allowed; then/false; then/'
rm -f "$RL_COUNT"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=" AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=3 DISPATCH_QUIET=1 \
  bash "$MUTDIR/scripts/dispatch-author.sh" --runner cc-shim --endpoint "$RL_EP" --model qwen4-a3b --prompt-file "$PROMPT" --bin "$STUB_RL" --context-window off 2>&1)"
EXIT=$?
[ "$EXIT" -eq 3 ] || printf 'author local 429-neg diagnostic: rc=%s\n%s\n' "$EXIT" "$OUT" >&2
assert_eq "$EXIT" "3" "author local 429 without the retry fix stays runner_failed (negative control)"
assert_eq "$(cat "$RL_COUNT" 2>/dev/null)" "1" "author local 429 without the retry fix invokes the gateway once (negative control)"

# (b) budget spent, still throttled: rate_limited exit 7 with a hint, never unrecognized_model.
rm -f "$RL_COUNT"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=" AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=2 RL_TIMES=9 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner cc-shim --endpoint "$RL_EP" --model qwen4-a3b --prompt-file "$PROMPT" --bin "$STUB_RL" --context-window off 2>&1)"
EXIT=$?
RL_STUB="$(cat "$RL_COUNT" 2>/dev/null)"
assert_eq "$EXIT" "7" "author local 429-always exits 7"
assert_contains "$OUT" '"status": "rate_limited"' "author local 429-always is rate_limited"
assert_contains "$OUT" "hint:" "author local 429-always carries a hint"
assert_not_contains "$OUT" "unrecognized_model" "author local 429-always never reads as unrecognized_model"
assert_eq "$RL_STUB" "3" "author local 429-always spends the budget (1 run + 2 retries)"

# (b-bearer) retry-drops-bearer: the first launch ends with `export -n ANTHROPIC_AUTH_TOKEN`, so a
# retry that forked without re-exporting ran with no bearer at all — a token-requiring local
# endpoint could never authenticate its 429 recovery. The stub records SET/UNSET per attempt to an
# observation file (never the value) and 429s once; a NON-EMPTY fake token is required here so the
# negative control can go red: with an empty token even the pre-fix script forks unset. The endpoint
# needs no live gateway: the URL is loopback:9 and the stub never dials it.
RL_COUNT_B="$TEST_TMP/rl-bearer-count"
RL_TOKENS_B="$TEST_TMP/rl-bearer-tokens"
STUB_RL_B="$TEST_TMP/runner-rl-gateway-bearer"
cat > "$STUB_RL_B" <<EOF
#!/usr/bin/env bash
n=\$(cat "$RL_COUNT_B" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$RL_COUNT_B"
if [ -n "\${ANTHROPIC_AUTH_TOKEN:-}" ]; then tok=SET; else tok=UNSET; fi
echo "CALL\$n TOKEN:\$tok" >> "$RL_TOKENS_B"
prompt=\$(cat || true)
begin=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
end=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
if [ "\$n" -le 1 ]; then
  printf 'API Error: 429 {"type":"error","error":{"type":"concurrency_limit_exceeded"},"retry_after":1}\\n'
  exit 1
fi
printf '%s\\nOK authored\\n%s\\n' "\$begin" "\$end"
EOF
chmod +x "$STUB_RL_B"
rm -f "$RL_COUNT_B" "$RL_TOKENS_B"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=fake-test-token" AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=2 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner cc-shim --endpoint "$RL_EP" --model qwen4-a3b --prompt-file "$PROMPT" --bin "$STUB_RL_B" --context-window off 2>&1)"
EXIT=$?
RL_TOKENS_B_OBS="$(tr '\n' '|' < "$RL_TOKENS_B" 2>/dev/null)"
assert_eq "$EXIT" "0" "author local 429-then-success with a bearer reaches authored"
assert_contains "$RL_TOKENS_B_OBS" "CALL1 TOKEN:SET|" "author local first launch forks with the bearer exported"
assert_contains "$RL_TOKENS_B_OBS" "CALL2 TOKEN:SET|" "author local retry forks with the bearer re-exported (retry-drops-bearer fix)"
# Negative control: delete the per-launch re-export line. Then the retry (and every fork after the
# first `export -n`) runs with no bearer; the mutant must show the retry attempt UNSET.
MUTDIR_B="$TEST_TMP/mut-rl-bearer-repo"
mkdir -p "$MUTDIR_B/scripts"
cp -a "$REPO_ROOT/scripts/." "$MUTDIR_B/scripts/"
sed_mutant "$REPO_ROOT/scripts/dispatch-author.sh" "$MUTDIR_B/scripts/dispatch-author.sh" '/^  \[ -n "${ANTHROPIC_AUTH_TOKEN:-}" \] && export ANTHROPIC_AUTH_TOKEN$/d'
rm -f "$RL_COUNT_B" "$RL_TOKENS_B"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=fake-test-token" AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=2 DISPATCH_QUIET=1 \
  bash "$MUTDIR_B/scripts/dispatch-author.sh" --runner cc-shim --endpoint "$RL_EP" --model qwen4-a3b --prompt-file "$PROMPT" --bin "$STUB_RL_B" --context-window off 2>&1)"
EXIT=$?
RL_TOKENS_B_MUT="$(tr '\n' '|' < "$RL_TOKENS_B" 2>/dev/null)"
assert_contains "$RL_TOKENS_B_MUT" "CALL2 TOKEN:UNSET|" "author local retry loses the bearer without the re-export (negative control)"

# (c) a cloud gateway 429 is NOT retried: the retry is local-only.
rm -f "$RL_COUNT"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env AUTOPILOT_ENDPOINT_TESTEP_URL=http://127.0.0.1:9999 \
  AUTOPILOT_ENDPOINT_TESTEP_TOKEN=fake-token-value-12345 AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=2 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner cc-shim --endpoint TESTEP --model mini --prompt-file "$PROMPT" --bin "$STUB_RL" --context-window off 2>&1)"
EXIT=$?
assert_eq "$EXIT" "3" "author cloud 429 is not retried (runner_failed)"
assert_eq "$(cat "$RL_COUNT" 2>/dev/null)" "1" "author cloud 429 invokes the gateway once"

# (d) --runner local without --model: the routing table's implementer model becomes the default,
# named on stderr once. The stub echoes the --model argv back; the expected model is read from
# the same table the script reads (never hardcoded here). Needs a working bwrap (see RL_BWRAP_OK).
LOCAL_MODEL="$(node -e 'const r=require(process.argv[1]).role("implementer")||{};process.stdout.write(String(r.model||""))' "$REPO_ROOT/scripts/lib/routing-table.js")"
[ -n "$LOCAL_MODEL" ] || { echo "FAIL: routing-table roles.implementer.model is empty" >&2; exit 1; }
if [ "$RL_BWRAP_OK" -eq 0 ]; then
  echo "SKIP author local default-model cases: bwrap cannot create a user namespace on this host"
else
STUB_RL_ARGV="$TEST_TMP/runner-rl-argv"
cat > "$STUB_RL_ARGV" <<EOF
#!/usr/bin/env bash
prompt=\$(cat || true)
begin=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
end=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
model="<none>"
i=0; args=("\$@")
while [ "\$i" -lt "\${#args[@]}" ]; do
  if [ "\${args[\$i]}" = "--model" ]; then i=\$((i+1)); model="\${args[\$i]}"; fi
  i=\$((i+1))
done
printf '%s\\nMODEL:%s\\n%s\\n' "\$begin" "\$model" "\$end"
EOF
chmod +x "$STUB_RL_ARGV"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=" AUTOPILOT_TEST_CN_GATE_OFF=1 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner local --prompt-file "$PROMPT" --bin "$STUB_RL_ARGV" --context-window off 2>&1)"
EXIT=$?
if [ "$EXIT" -eq 0 ]; then
  # bwrap available: the child ran and echoed the model it received. OUT merges stderr into
  # stdout (the `2>&1` above), and this case is not silent — the default-model stderr line and
  # any dispatch warning precede the result JSON. json.loads over the whole stream then dies and
  # RL_LOG comes back empty even though the run succeeded, so pull the raw_log path out of the
  # result line directly (the same extraction the agy effort helper above uses).
  RL_LOG="$(printf '%s\n' "$OUT" | grep -o '"raw_log": *"[^"]*"' | tail -1 | sed 's/.*"raw_log": *"//; s/"$//')"
  assert_contains "$(cat "$RL_LOG" 2>/dev/null)" "MODEL:$LOCAL_MODEL" "author local without --model reaches the runner with the routing-table model"
else
  printf 'author local default-model diagnostic: rc=%s\n%s\n' "$EXIT" "$OUT" >&2
fi
assert_contains "$OUT" "--runner local with no --model; using routing-table implementer default $LOCAL_MODEL @ $RL_EP" "author local without --model prints the default-model stderr line"
# The local run must end authored: a bwrap-blocked host makes this case fail loudly here (with
# the diagnostic above) instead of silently degrading to a weaker assertion.
assert_eq "$EXIT" "0" "author local without --model exits 0"

# (d-neg) negative control: remove the default-model fallback and the stderr line disappears.
# Same scripts/-relative copy technique as (a-neg) so lib/ helpers resolve.
MUTDIR2="$TEST_TMP/mut-rl-model-repo"
mkdir -p "$MUTDIR2/scripts"
cp -a "$REPO_ROOT/scripts/." "$MUTDIR2/scripts/"
sed_mutant "$REPO_ROOT/scripts/dispatch-author.sh" "$MUTDIR2/scripts/dispatch-author.sh" 's/LOCAL_RUNNER_MODEL_DEFAULT=1/LOCAL_RUNNER_MODEL_DEFAULT=0/'
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=" AUTOPILOT_TEST_CN_GATE_OFF=1 DISPATCH_QUIET=1 \
  bash "$MUTDIR2/scripts/dispatch-author.sh" --runner local --prompt-file "$PROMPT" --bin "$STUB_RL_ARGV" --context-window off 2>&1)"
assert_not_contains "$OUT" "using routing-table implementer default" "author local default-model line is gone without the fix (negative control)"
fi

# (e) retry-scratch-stale under --runner local: the retry used to mktemp a fresh CCSHIM_CWD while
# _LOCAL_WRAP still bound the first attempt's already-removed directory, so the second attempt built
# bwrap around a deleted path. The FIXED script rebuilds scratch + wrap per attempt (ccshim_scratch_setup),
# so a 429-then-success run reaches authored. Needs a working bwrap (same RL_BWRAP_OK probe as above).
if [ "$RL_BWRAP_OK" -eq 0 ]; then
  echo "SKIP author local retry scratch rebuild: bwrap cannot create a user namespace on this host"
else
# The stub runs inside bwrap with / read-only and only its per-attempt scratch writable, so it cannot
# keep a counter file. A FIFO still opens on a read-only mount: a background feeder outside the
# sandbox hands one verdict per open ("1" then "2"), and the feeder's own count is the invocation count.
RL_COUNT_L="$TEST_TMP/rl-local-retry-count"
RL_FIFO_L="$TEST_TMP/rl-local-retry-fifo"
mkfifo "$RL_FIFO_L"
( for v in 1 2; do echo "$v" > "$RL_FIFO_L" && echo "$v" > "$RL_COUNT_L"; done ) &
RL_FEEDER_L=$!
STUB_RL_L="$TEST_TMP/runner-rl-local-retry"
cat > "$STUB_RL_L" <<EOF
#!/usr/bin/env bash
read -r n < "$RL_FIFO_L"
prompt=\$(cat || true)
begin=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
end=\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')
if [ "\$n" -le 1 ]; then
  printf 'API Error: 429 {"type":"error","error":{"type":"concurrency_limit_exceeded"},"retry_after":1}\\n'
  exit 1
fi
printf '%s\\nOK authored\\n%s\\n' "\$begin" "\$end"
EOF
chmod +x "$STUB_RL_L"
rm -f "$RL_COUNT_L"
OUT="$(unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN; env "$LOCAL_EP_VAR=http://127.0.0.1:9" \
  "AUTOPILOT_ENDPOINT_${RL_EP^^}_TOKEN=" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES=3 DISPATCH_QUIET=1 \
  "$SCRIPT" --runner local --prompt-file "$PROMPT" --bin "$STUB_RL_L" --context-window off 2>&1)"
EXIT=$?
kill "$RL_FEEDER_L" 2>/dev/null; wait "$RL_FEEDER_L" 2>/dev/null
if [ "$EXIT" -ne 0 ]; then printf 'author local retry diagnostic: rc=%s\n%s\n' "$EXIT" "$OUT" >&2; fi
assert_eq "$EXIT" "0" "author --runner local 429-then-success exits 0 (scratch rebuilt per attempt)"
assert_eq "$(cat "$RL_COUNT_L" 2>/dev/null)" "2" "author --runner local 429 retry re-runs the gateway (2 invocations)"
assert_contains "$OUT" '"status": "authored"' "author --runner local 429-then-success is authored"
fi

# --- 01MAHB15Z5J0B876MW1Z67MVT2: qwen_local endpoint effort default ---
# The qwen_local backend (Qwen 27B) rejects the CLI's own default effort (high): a cc-shim
# launch against that endpoint sends medium when no effort was explicit, an explicit
# --effort wins unchanged, and another endpoint is untouched. argv captured by the stub.
export AUTHOR_QWEN_ARGS="$TEST_TMP/author-qwen-args"
STUB_CC_EFFORT="$TEST_TMP/runner-cc-effort"
cat > "$STUB_CC_EFFORT" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$AUTHOR_QWEN_ARGS"
prompt=$(cat || true)
begin=$(printf '%s\n' "$prompt" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' | head -n1)
end=$(printf '%s\n' "$prompt" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -n1)
if [ -n "$begin" ] && [ -n "$end" ]; then
  printf '%s\n%s\n%s\n' "$begin" "dummy response" "$end"
else
  printf '%s\n' "dummy response"
fi
exit 0
EOF
chmod +x "$STUB_CC_EFFORT"
QWEN_EP_ENV=(AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake-test-token"
  AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN="fake-test-token")
run_qwen_case() { # <dispatch args...>
  rm -f "$AUTHOR_QWEN_ARGS"
  env "${QWEN_EP_ENV[@]}" AUTOPILOT_TEST_CN_GATE_OFF=1 DISPATCH_QUIET=1 \
    "$SCRIPT" --prompt-file "$PROMPT" --bin "$STUB_CC_EFFORT" --timeout 10s "$@" > "$TEST_TMP/qwen-out" 2>&1 || true
}
run_qwen_case --runner cc-shim --endpoint qwen_local --model Qwen3.8-27B-QUASAR-NVFP4
assert_contains "$(cat "$AUTHOR_QWEN_ARGS" 2>/dev/null)" $'--effort\nmedium' 'qwen_local endpoint sends medium when no effort is explicit'
run_qwen_case --runner cc-shim --endpoint qwen_local --model Qwen3.8-27B-QUASAR-NVFP4 --effort low
assert_contains "$(cat "$AUTHOR_QWEN_ARGS" 2>/dev/null)" $'--effort\nlow' 'qwen_local explicit low wins'
assert_not_contains "$(cat "$AUTHOR_QWEN_ARGS" 2>/dev/null)" 'medium' 'qwen_local explicit low is not overridden by medium'
run_qwen_case --runner cc-shim --endpoint glm_local --model GLM-5.3-Flash
assert_not_contains "$(cat "$AUTHOR_QWEN_ARGS" 2>/dev/null)" '--effort' 'glm_local endpoint stays effortless'

finalize_test
