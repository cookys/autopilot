#!/usr/bin/env bash
# 派工起的 claude 一律關掉自動更新（Fleet-Task 01MAD3WH9H4FGKWFCME0H944AR）：
# 本機審查用 `claude -p --setting-sources project` 起子行程，不讀使用者設定，帳號設定裡的
# 「關自動更新」沒作用；子行程必須從環境收到 DISABLE_AUTOUPDATER=1。本檔覆蓋：
#   (1) dispatch-review.sh cc-shim — 假 claude 實跑一次，斷言子行程收到 1。
#   (2) dispatch-author.sh cc-shim — 同上。
#   (3) dispatch-hetero.sh cc-shim（worker `env -i` allowlist 路徑）— 假 claude 實跑一次，
#       斷言 worker 子行程收到 1（env -i 之後只靠 WORKER_ENV_ARGS 補帶）。
#   (4) 反面控制：把 export 那行拿掉的 dispatch-review.sh 副本要紅（子行程收不到 1）。
#   (5) 靜態檢查：三支派工腳本的 export 在第一個起子行程之前；三支自起 claude 的 JS
#       的 spawn env 帶 DISABLE_AUTOUPDATER: '1'。
# 全程用假 claude（只把收到的 DISABLE_AUTOUPDATER 寫進檔案），不連網、不碰真設定。
. "$(dirname "$0")/lib.sh"
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID ANTHROPIC_CUSTOM_HEADERS DISABLE_AUTOUPDATER 2>/dev/null || true
pin_fake_build_host
install_cli_sentinels

ENVF="$TEST_TMP/claude-env.txt"
DIFF="$TEST_TMP/d.diff"; printf 'diff --git a/x b/x\n+x\n' > "$DIFF"
export AUTOPILOT_ENDPOINT_TESTEP_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_TESTEP_TOKEN="t"

# --- (1) dispatch-review.sh cc-shim: the child env carries DISABLE_AUTOUPDATER=1 ---
cat > "$TEST_TMP/claude-review" <<EOF
#!/usr/bin/env bash
printf '%s' "\${DISABLE_AUTOUPDATER-@UNSET@}" > "$ENVF"
PROMPT="\$(cat)"
begin="\$(printf '%s\n' "\$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)\$/\1/p' | sed -n '1p')"
end="\$(printf '%s\n' "\$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)\$/\1/p' | sed -n '1p')"
echo "\$begin"
echo "VERDICT: SHIP-AS-IS"
echo "FINDINGS: none"
echo "NO-FINDING-PROOF: checked=fixture; evidence=slice traced; conclusion=no concrete blocking discrepancy observed"
echo "\$end"
EOF
chmod +x "$TEST_TMP/claude-review"
: > "$ENVF"
OUT="$(env -u AUTOPILOT_SESSION_ID AUTOPILOT_FLEET_GATEWAY_ENDPOINTS=TESTEP \
  bash "$REPO_ROOT/scripts/dispatch-review.sh" --runner cc-shim --model mini --endpoint TESTEP \
  --diff-file "$DIFF" --bin "$TEST_TMP/claude-review" --timeout 30s 2>&1 < /dev/null)"; EXIT=$?
assert_eq "$EXIT" "0" "(1) dispatch-review cc-shim run exit 0 (out tail: $(printf '%s' "$OUT" | tail -c 200))"
assert_eq "$(cat "$ENVF")" "1" \
  "(1) dispatch-review cc-shim child saw DISABLE_AUTOUPDATER=1 (got: '$(cat "$ENVF")')"

# --- (2) dispatch-author.sh cc-shim: same assertion ---
cat > "$TEST_TMP/claude-author" <<EOF
#!/usr/bin/env bash
printf '%s' "\${DISABLE_AUTOUPDATER-@UNSET@}" > "$ENVF"
PROMPT="\$(cat)"
begin="\$(printf '%s\n' "\$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\{32\}>>>\)\$/\1/p' | sed -n '1p')"
end="\$(printf '%s\n' "\$PROMPT" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)\$/\1/p' | sed -n '1p')"
printf '%s\n%s\n%s\n' "\$begin" "one authored line" "\$end"
EOF
chmod +x "$TEST_TMP/claude-author"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
git -C "$SBX" -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false init -q
git -C "$SBX" -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"; printf 'write one line\n' > "$PROMPT"
: > "$ENVF"
OUT="$(cd "$SBX" && env -u AUTOPILOT_SESSION_ID ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t" \
  bash "$REPO_ROOT/scripts/dispatch-author.sh" --runner cc-shim --model mini \
  --prompt-file "$PROMPT" --bin "$TEST_TMP/claude-author" --timeout 30s 2>&1 < /dev/null)"; EXIT=$?
assert_eq "$EXIT" "0" "(2) dispatch-author cc-shim run exit 0 (out tail: $(printf '%s' "$OUT" | tail -c 200))"
assert_eq "$(cat "$ENVF")" "1" \
  "(2) dispatch-author cc-shim child saw DISABLE_AUTOUPDATER=1 (got: '$(cat "$ENVF")')"

# --- (3) dispatch-hetero.sh cc-shim (plain host sandbox): the `env -i` worker pass ---
GITC="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
HSBX="$TEST_TMP/hetero-repo"; mkdir -p "$HSBX"; $GITC -C "$HSBX" init -q; $GITC -C "$HSBX" commit -q --allow-empty -m base
HPROMPT="$TEST_TMP/hetero-prompt.txt"; echo "say ok" > "$HPROMPT"
HENVF="$TEST_TMP/hetero-env.txt"
BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
# The stub records what the worker's `env -i` pass left behind, leaves one edit (the rail's
# wrapper-commit commits it, so the run lands exit 0) and answers with the harness envelope.
cat > "$BINDIR/claude" <<EOF
#!/usr/bin/env bash
printf '%s' "\${DISABLE_AUTOUPDATER-@UNSET@}" > "$HENVF"
cat >/dev/null
echo edited > hetero-noautoupdate-edit.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF
chmod +x "$BINDIR/claude"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t"
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_LIVE_DIR="$TEST_TMP/live"; mkdir -p "$AUTOPILOT_LIVE_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
: > "$HENVF"
HOUT="$(cd "$HSBX" && timeout 120 env -u REPO_ROOT -u CONSUMING_REPO_ROOT PATH="$BINDIR:$PATH" \
  "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" \
  --model MiniMax-M3 --prompt-file "$HPROMPT" --context-window off \
  --branch "feat/no-autoupdate-$RANDOM$RANDOM" 2>"$TEST_TMP/hetero-stderr")"; HEXIT=$?
assert_eq "$HEXIT" "0" "(3) dispatch-hetero cc-shim run exit 0 (out tail: $(printf '%s' "$HOUT" | tail -c 200); stderr tail: $(tail -c 200 "$TEST_TMP/hetero-stderr" 2>/dev/null))"
assert_eq "$(cat "$HENVF")" "1" \
  "(3) dispatch-hetero worker child (env -i) saw DISABLE_AUTOUPDATER=1 (got: '$(cat "$HENVF")')"

# --- (4) negative control: the same review rail WITHOUT the export line must be red ---
NEGDIR="$TEST_TMP/scripts"; mkdir -p "$NEGDIR"
for _entry in "$REPO_ROOT"/scripts/*; do ln -s "$_entry" "$NEGDIR/$(basename "$_entry")"; done
# Replace the SYMLINK with the export-less copy (the redirect would otherwise
# follow the link and overwrite the rail under test).
rm "$NEGDIR/dispatch-review.sh"
sed '/^export DISABLE_AUTOUPDATER=1$/d' "$REPO_ROOT/scripts/dispatch-review.sh" > "$NEGDIR/dispatch-review.sh"
chmod +x "$NEGDIR/dispatch-review.sh"
: > "$ENVF"
OUT="$(env -u AUTOPILOT_SESSION_ID AUTOPILOT_FLEET_GATEWAY_ENDPOINTS=TESTEP \
  bash "$NEGDIR/dispatch-review.sh" --runner cc-shim --model mini --endpoint TESTEP \
  --diff-file "$DIFF" --bin "$TEST_TMP/claude-review" --timeout 30s 2>&1 < /dev/null)"; EXIT=$?
assert_eq "$EXIT" "0" "(4) negative-control copy runs (out tail: $(printf '%s' "$OUT" | tail -c 200))"
assert_eq "$(cat "$ENVF")" "@UNSET@" \
  "(4) negative control: without the export line the child does NOT see DISABLE_AUTOUPDATER (got: '$(cat "$ENVF")')"
assert_not_contains "$(cat "$NEGDIR/dispatch-review.sh")" "export DISABLE_AUTOUPDATER=1" \
  "(4) the negative-control copy really lost the export line"

# --- (5) static: the export precedes the first child spawn in each rail; the three JS launchers carry it ---
for _script in dispatch-review.sh dispatch-author.sh dispatch-hetero.sh; do
  _file="$REPO_ROOT/scripts/$_script"
  _export_line="$(grep -n '^export DISABLE_AUTOUPDATER=1$' "$_file" | head -1 | cut -d: -f1)"
  case "$_export_line" in
    ''|*[!0-9]*) fail "(5) $_script: the export line is missing or not a plain top-level statement" ;;
  esac
  # First NON-comment line that is a child spawn (the rails' headers mention
  # claude -p in comments; only real code lines count).
  _first_spawn="$(grep -vn '^[[:space:]]*#' "$_file" | grep -m1 -E 'run_worker |env -i |claude -p|claude-account\.js|CC_BIN=' | cut -d: -f1)"
  if [ -n "$_first_spawn" ]; then
    [ "$_export_line" -lt "$_first_spawn" ] || fail "(5) $_script: export (line $_export_line) must precede the first child spawn (line $_first_spawn)"
  fi
done
for _js in kimi-clean-dispatch.js qualification-review-provider.js verify-tasks.js; do
  assert_contains "$(cat "$REPO_ROOT/scripts/$_js")" "DISABLE_AUTOUPDATER: '1'" \
    "(5) $_js spawns claude with DISABLE_AUTOUPDATER: '1'"
done

finalize_test
