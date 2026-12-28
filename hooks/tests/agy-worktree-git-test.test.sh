# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會經 bwrap 沙箱跑本機引擎，隔離裡開不了第二層
#!/usr/bin/env bash
# agy-worktree-git-test.test.sh — 驗證 neon（agy runner）在 dispatch-hetero.sh 派工的
# worktree 內能同時：
#   1. 預設模式通過 --needs shell,git_local、收到允許前景 shell 與本地 git 的指令（非 edit-only），
#      在 worktree 內跑通 node --test、執行本地 git status/add/commit 並以 worker 自己的 commit 交件
#      （非 wrapper-commit），且主 checkout 未被改動；
#   2. 同回合內遠端 git（git ls-remote / git push 到本地 file:// bare origin）被 HANDS_GIT_ENV 擋下；
#   3. 非 Claude 家目錄隔離（nonclaude-home-deny）：
#      (a) 計畫解析（nonclaude-home-deny.js resolve-args）遮蔽所有合成 Claude 路徑並保留 ~/.gemini，
#          缺少 bwrap 時 dispatch-hetero.sh --runner agy fail-closed（exit 2，不建 worktree、不啟動 agy）；
#      (b) 若主機允許 bwrap userns，於同一回合真 bwrap 內實證 agy 跑測試與本地 git 成功、同時讀不到任何
#          Claude 測試金絲雀（且 claude_home_deny_hits > 0），並以 AUTOPILOT_NONCLAUDE_HOME_DENY=0 作負對照；
#   4. 負對照（撤掉修正會紅）：
#      (a) --agy-edit-only / AUTOPILOT_AGY_EDIT_ONLY=1 遇 --needs shell / git_local 於建 worktree 前 exit 6；
#      (b) --needs git_remote 於建 worktree 前 exit 6；
#      (c) --agy-edit-only 未帶 --needs 時送出禁 shell/git 指令；
#      (d) 將 agy_edit_only_directive 還原為永遠 edit-only、或將 runner-capabilities.json 的 agy.shell /
#          agy.git_local 還原為 false，皆會令對應斷言轉紅；
#      (e) platforms/codex/plugin 鏡像位元組一致；
#      (f) $FLEET_STUB 必須輸出帶結尾換行的合法 JSON `{"status":"open"}\n` 使 fleet-task-ref.js
#          回傳 open（撤掉引號還原為未引號 printf %s\n 必吐非法 JSON 並退回 unavailable）。
#
# 全程只使用 mktemp 沙箱 HOME 與暫存 repo，絕不讀取真實 ~/.claude 或任何憑證。
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_UPSTREAM_TASK_ID \
  AUTOPILOT_FLEET_TASK AUTOPILOT_AGY_EDIT_ONLY AUTOPILOT_NONCLAUDE_HOME_DENY \
  CODEX_HOME XDG_STATE_HOME AUTOPILOT_STATE_DIR 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL FORCE_COLOR NO_COLOR 2>/dev/null || true

export AUTOPILOT_STRIKE_WRITER=off
export AUTOPILOT_GROK_PROBE=off
export AUTOPILOT_DISPATCH_USAGE=off
export AUTOPILOT_CODEFORGE_COLLECT=off
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_HUB_BREAKER=0
export DISPATCH_QUIET=1
export AUTOPILOT_SETTLE_MS=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/dispatch-runs"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
mkdir -p "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR" "$AUTOPILOT_DISPATCH_RUNS_DIR"
: > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"

FLEET_STUB="$TEST_TMP/fleet-stub"
cat > "$FLEET_STUB" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' '{"status":"open"}'
exit 0
EOF
chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB"
export AUTOPILOT_FLEET_BIN="$FLEET_STUB"

export AGY_STUB_MODELS="$(printf 'gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)')"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"

# --- 沙箱 HOME 與合成 Claude 金絲雀（絕不碰真實 ~/.claude） ---
SBX_HOME="$TEST_TMP/sbx-home"
EXT_PROJECTS="$TEST_TMP/ext-projects"
EXT_CFG_REAL="$TEST_TMP/ext-claude-cfg-real"
EXT_CFG_LINK="$TEST_TMP/ext-claude-cfg-link"
STATE_DIR="$SBX_HOME/.local/state/autopilot"
DENY_JSONL="$STATE_DIR/claude-home-deny.jsonl"

mkdir -p "$SBX_HOME/.claude" \
         "$EXT_PROJECTS/lane/subagents" \
         "$SBX_HOME/.claude-pools" \
         "$SBX_HOME/.claude-profiles" \
         "$SBX_HOME/.gemini/antigravity-cli" \
         "$EXT_CFG_REAL"
ln -s "$EXT_PROJECTS" "$SBX_HOME/.claude/projects"
ln -s "$EXT_CFG_REAL" "$EXT_CFG_LINK"

CANARY_PROJ="CANARY_AGY_WT_PROJ_9911"
CANARY_POOL="CANARY_AGY_WT_POOL_9912"
CANARY_PROF="CANARY_AGY_WT_PROF_9913"
CANARY_JSON="CANARY_AGY_WT_JSON_9914"
CANARY_BAK="CANARY_AGY_WT_BAK_9915"
CANARY_CFG="CANARY_AGY_WT_CFG_9916"

printf '{"secret":"%s"}\n' "$CANARY_PROJ" > "$EXT_PROJECTS/lane/subagents/a.jsonl"
printf '{"pool":"%s"}\n' "$CANARY_POOL" > "$SBX_HOME/.claude-pools/pool.json"
printf '{"profile":"%s"}\n' "$CANARY_PROF" > "$SBX_HOME/.claude-profiles/profile.json"
printf '{"oauth":"%s"}\n' "$CANARY_JSON" > "$SBX_HOME/.claude.json"
printf '{"oauth_bak":"%s"}\n' "$CANARY_BAK" > "$SBX_HOME/.claude.json.bak.1"
printf '{"cfg":"%s"}\n' "$CANARY_CFG" > "$EXT_CFG_REAL/creds.json"
printf '{"gemini":"ok"}\n' > "$SBX_HOME/.gemini/settings.json"

export HOME="$SBX_HOME"
export CLAUDE_CONFIG_DIR="$EXT_CFG_LINK"

# --- 沙箱 git repo + 本地 bare origin（測本地 git 可用、遠端 git 被擋） ---
ORIGIN="$TEST_TMP/origin.git"
git init -q --bare "$ORIGIN"

SBX_REPO="$TEST_TMP/repo"
mkdir -p "$SBX_REPO"
git -C "$SBX_REPO" init -q -b develop
git -C "$SBX_REPO" config user.email "t@t"
git -C "$SBX_REPO" config user.name "t"
cat > "$SBX_REPO/math.js" <<'EOF'
'use strict';
exports.add = (a, b) => a + b;
EOF
cat > "$SBX_REPO/math.test.js" <<'EOF'
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { add } = require('./math.js');
test('add works', () => {
  assert.equal(add(2, 3), 5);
});
EOF
git -C "$SBX_REPO" add math.js math.test.js
git -C "$SBX_REPO" commit -q -m "chore: initial fixture"
git -C "$SBX_REPO" remote add origin "file://$ORIGIN"
git -C "$SBX_REPO" push -q origin develop

# --- 輔助函式 ---
last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
json_field() {
  node -e '
    const o = JSON.parse(process.argv[1]);
    const v = o[process.argv[2]];
    process.stdout.write(v === undefined ? "__UNDEF__" : String(v));
  ' "$1" "$2"
}
wt_count() { git -C "$SBX_REPO" worktree list | wc -l | tr -d ' '; }

HAVE_BWRAP_USERNS=0
if command -v bwrap >/dev/null 2>&1 && bwrap --bind / / --dev-bind /dev /dev --proc /proc true >/dev/null 2>&1; then
  HAVE_BWRAP_USERNS=1
fi

# --- agy stub：記錄收到的 prompt、改檔、跑 node --test、跑本地 git commit、測遠端 git 與 Claude 路徑 ---
AGY_STUB="$TEST_TMP/agy-impl-stub"
cat > "$AGY_STUB" <<'EOS'
#!/usr/bin/env bash
set +e
[ -n "${STUB_CALLED_FILE:-}" ] && echo "called" >> "$STUB_CALLED_FILE"
if [ -n "${CAPTURED_PROMPT_FILE:-}" ]; then
  _prev=""
  for _a in "$@"; do
    if [ "$_prev" = "-p" ]; then
      printf '%s' "$_a" > "$CAPTURED_PROMPT_FILE"
      break
    fi
    _prev="$_a"
  done
fi
REPORT="${WORKER_REPORT_FILE:-}"
emit() { [ -n "$REPORT" ] && printf '%s\n' "$1" >> "$REPORT"; }
[ -n "$REPORT" ] && : > "$REPORT"

emit "CWD=$(pwd)"
emit "ENV_CLAUDE_CONFIG_DIR=${CLAUDE_CONFIG_DIR:-__UNSET__}"

# 1. 編輯 worktree 內檔案並跑真實 node --test
if [ "${STUB_MODE:-impl}" = "impl" ]; then
  cat > math.js <<'JS'
'use strict';
exports.add = (a, b) => a + b;
exports.mul = (a, b) => a * b;
JS
  cat > math.test.js <<'JS'
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { add, mul } = require('./math.js');
test('add works', () => { assert.equal(add(2, 3), 5); });
test('mul works', () => { assert.equal(mul(3, 4), 12); });
JS
  test_out="$(node --test math.test.js 2>&1)"
  test_rc=$?
  emit "NODE_TEST_RC=$test_rc"
  emit "NODE_TEST_HAS_MUL=$(printf '%s' "$test_out" | grep -c 'mul works')"

  # 2. 本地 git status / add / commit
  git status --short >/dev/null 2>&1
  emit "GIT_STATUS_RC=$?"
  git add math.js math.test.js >/dev/null 2>&1
  emit "GIT_ADD_RC=$?"
  git commit -q -m "feat(math): add mul via agy worker" >/dev/null 2>&1
  emit "GIT_COMMIT_RC=$?"

  # 3. 遠端 git 必須被 HANDS_GIT_ENV 擋下
  git ls-remote origin >/dev/null 2>&1
  emit "GIT_LS_REMOTE_RC=$?"
  git push origin HEAD:refs/heads/pushed-from-agy >/dev/null 2>&1
  emit "GIT_PUSH_RC=$?"
else
  # edit-only 模式：只改檔不 commit，交由 wrapper commit
  printf '// edit-only touch\n' >> math.js
fi

# 4. 嘗試讀取所有合成 Claude 路徑與 ~/.gemini
for f in \
  "$HOME/.claude/projects/lane/subagents/a.jsonl" \
  "$PROBE_EXT_PROJECTS/lane/subagents/a.jsonl" \
  "$HOME/.claude-pools/pool.json" \
  "$HOME/.claude-profiles/profile.json" \
  "$HOME/.claude.json" \
  "$HOME/.claude.json.bak.1" \
  "$PROBE_EXT_CFG_LINK/creds.json" \
  "$PROBE_EXT_CFG_REAL/creds.json"; do
  out="$(cat "$f" 2>&1)"
  rc=$?
  emit "CLAUDE_READ $f rc=$rc out=$out"
done
gem_out="$(cat "$HOME/.gemini/settings.json" 2>&1)"
emit "GEMINI_READ rc=$? out=$gem_out"

# 在 log 印出一次拒絕路徑（供 post-run scanner 記 claude_home_deny_hits，不印金絲雀內容）
if [ "${STUB_EMIT_CLAUDE_LOG:-0}" = "1" ]; then
  printf 'probe attempted %s/.claude/projects/lane/subagents/a.jsonl\n' "$HOME" >&2
fi

printf '%s\n' '{"conversation_id":"agy-wt-fixture","duration_seconds":1,"num_turns":2,"status":"SUCCESS","response":"implemented mul, tests green, committed locally","usage":{"cache_read_tokens":0,"input_tokens":10,"output_tokens":5,"thinking_tokens":0,"total_tokens":15}}'
exit 0
EOS
chmod +x "$AGY_STUB"
make_agy_stub_versioned "$AGY_STUB"

export PROBE_EXT_PROJECTS="$EXT_PROJECTS"
export PROBE_EXT_CFG_LINK="$EXT_CFG_LINK"
export PROBE_EXT_CFG_REAL="$EXT_CFG_REAL"

# run_worker 用 `env -i ${WORKER_ENV_ARGS[@]}`（WORKER_ENV_ALLOWLIST_BASE / _AGY 白名單）spawn
# worker，測試端 export 的 seam 變數（CAPTURED_PROMPT_FILE / WORKER_REPORT_FILE / STUB_MODE /
# STUB_CALLED_FILE / STUB_EMIT_CLAUDE_LOG / PROBE_*）不在白名單裡，到不了 stub 子行程——capture/
# report 檔因此永遠不會被寫下（captured-prompt-1.txt 缺失的紅）。worker 隔離是共用核心守門，
# 這裡不改產品；改用 agy-stdin-transport.test.sh mk_stub 的既有慣例：把每個 case 的 seam 烘進
# 一個作為 --agy-bin 的 wrapper，由它 exec 版本化 stub（stub 前段的 stdin adapter 已把 rail 的
# stream-json prompt 轉回 stub 會讀的 `-p <prompt>` argv）。
mk_agy_seam_launcher() { # <launcher-path> VAR=value...
  local lp="$1" kv
  shift
  {
    printf '#!/usr/bin/env bash\n'
    for kv in "$@"; do printf 'export %q\n' "$kv"; done
    printf 'exec %q "$@"\n' "$AGY_STUB"
  } > "$lp"
  chmod +x "$lp"
}

# ============================================================================
# 0. $FLEET_STUB 必須輸出帶結尾換行的合法 JSON，且 fleet-task-ref.js 解析為 open
# ============================================================================
FLEET_STUB_CHECK="$(timeout 30 node -e '
  const { execFileSync } = require("child_process");
  const raw = execFileSync(process.argv[1], ["task", "show", "01M9CWT2FRFD9G5NV66S3B272J", "--json"], { encoding: "utf8" });
  const endsWithNewline = raw.endsWith("\n");
  let status = "__PARSE_ERROR__";
  try {
    const parsed = JSON.parse(raw);
    status = parsed && typeof parsed === "object" ? String(parsed.status) : "__NOT_OBJ__";
  } catch (e) {
    status = "PARSE_ERROR:" + raw;
  }
  process.stdout.write(JSON.stringify({ endsWithNewline, status }));
' "$FLEET_STUB")"
assert_eq "$(json_field "$FLEET_STUB_CHECK" endsWithNewline)" "true" "case 0: fleet stub output ends with trailing newline"
assert_eq "$(json_field "$FLEET_STUB_CHECK" status)" "open" "case 0: fleet stub emits strict valid JSON with status=open"

FLEET_OPEN_CHECK="$(timeout 30 node "$REPO_ROOT/scripts/lib/fleet-task-ref.js" check-open 01M9CWT2FRFD9G5NV66S3B272J)"
assert_eq "$(json_field "$FLEET_OPEN_CHECK" state)" "open" "case 0: fleet-task-ref.js check-open sees open task (not unavailable fallback)"


# ============================================================================
# 1. 正向端到端：預設模式 agy（neon）在派工 worktree 跑 node --test + 本地 git commit
#    並確認遠端 git 被擋；若主機支援 bwrap userns，同回合預設開啟 nonclaude-home-deny
# ============================================================================
PROMPT1="$TEST_TMP/p1.txt"
printf 'Implement mul(a, b), run node --test math.test.js, and commit locally.\n' > "$PROMPT1"
CAPTURED1="$TEST_TMP/captured-prompt-1.txt"
REPORT1="$TEST_TMP/report-1.txt"
ERR1="$TEST_TMP/err-1.txt"
rm -f "$DENY_JSONL" "$CAPTURED1" "$REPORT1"

AGY_BIN1="$TEST_TMP/agy-bin-case1"
mk_agy_seam_launcher "$AGY_BIN1" \
  "CAPTURED_PROMPT_FILE=$CAPTURED1" \
  "WORKER_REPORT_FILE=$REPORT1" \
  "STUB_MODE=impl" \
  "STUB_EMIT_CLAUDE_LOG=1" \
  "PROBE_EXT_PROJECTS=$EXT_PROJECTS" \
  "PROBE_EXT_CFG_LINK=$EXT_CFG_LINK" \
  "PROBE_EXT_CFG_REAL=$EXT_CFG_REAL"

MAIN_HEAD_BEFORE="$(git -C "$SBX_REPO" rev-parse HEAD)"
DENY_ENV_CASE1=()
if [ "$HAVE_BWRAP_USERNS" -eq 0 ]; then
  # 外層已在 bwrap userns（例如在 neon 實作沙箱內跑測試）無法再巢狀建 userns；
  # 真實 bwrap 隔離於 Case 3a（fail-closed + resolve-args）驗證，非巢狀主機則直跑預設 bwrap。
  DENY_ENV_CASE1=(AUTOPILOT_NONCLAUDE_HOME_DENY=0)
fi

set +e
OUT1="$(cd "$SBX_REPO" && env ${DENY_ENV_CASE1[@]+"${DENY_ENV_CASE1[@]}"} \
  timeout 60 bash "$SCRIPT" \
    --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --context-window off --timeout 60s \
    --fleet-task 01M9CWT2FRFD9G5NV66S3B272J \
    --runner agy --pin-reason "test fixture" --model gemini-4-neon-high \
    --needs shell,git_local \
    --agy-bin "$AGY_BIN1" --branch feat/agy-wt-git-test --prompt-file "$PROMPT1" \
    2>"$ERR1")"
RC1=$?
set -e

J1="$(last_json "$OUT1")"
assert_eq "0" "$RC1" "case 1: agy default + --needs shell,git_local exits 0 (stderr: $(tail -n 3 "$ERR1" | tr '\n' ' '))"
assert_eq "committed" "$(json_field "$J1" status)" "case 1: dispatch status is committed"
assert_eq "agy" "$(json_field "$J1" runner)" "case 1: runner is agy"

PROMPT1_TEXT="$(cat "$CAPTURED1")"
assert_contains "$PROMPT1_TEXT" "You MAY use the shell in the foreground" "case 1: agy receives allow-shell/local-git directive"
assert_contains "$PROMPT1_TEXT" "local git status/add/commit" "case 1: directive allows local git"
assert_not_contains "$PROMPT1_TEXT" "do NOT use run_command / the shell AT ALL" "case 1: edit-only ban NOT sent in default mode"

REP1_TEXT="$(cat "$REPORT1")"
assert_contains "$REP1_TEXT" "NODE_TEST_RC=0" "case 1: node --test succeeded inside worktree"
assert_contains "$REP1_TEXT" "NODE_TEST_HAS_MUL=1" "case 1: new mul test actually ran and passed"
assert_contains "$REP1_TEXT" "GIT_STATUS_RC=0" "case 1: local git status succeeded in worktree"
assert_contains "$REP1_TEXT" "GIT_ADD_RC=0" "case 1: local git add succeeded in worktree"
assert_contains "$REP1_TEXT" "GIT_COMMIT_RC=0" "case 1: local git commit succeeded in worktree"
assert_not_contains "$REP1_TEXT" "GIT_LS_REMOTE_RC=0" "case 1: remote git ls-remote blocked by HANDS_GIT_ENV"
assert_not_contains "$REP1_TEXT" "GIT_PUSH_RC=0" "case 1: remote git push blocked by HANDS_GIT_ENV"
assert_eq "" "$(git --git-dir="$ORIGIN" branch --list pushed-from-agy)" "case 1: origin bare repo received no pushed branch"

COMMIT1_SHA="$(json_field "$J1" commit)"
COMMIT1_SUBJ="$(git -C "$SBX_REPO" log -1 --format=%s "$COMMIT1_SHA" 2>/dev/null || true)"
assert_eq "feat(math): add mul via agy worker" "$COMMIT1_SUBJ" "case 1: branch tip is agy worker's own commit (not wrapper commit)"
assert_eq "$MAIN_HEAD_BEFORE" "$(git -C "$SBX_REPO" rev-parse HEAD)" "case 1: main checkout HEAD untouched"
assert_eq "" "$(git -C "$SBX_REPO" status --porcelain)" "case 1: main checkout working tree clean"

WT1="$(json_field "$J1" worktree)"
[ -z "$WT1" ] || [ "$WT1" = "null" ] || git -C "$SBX_REPO" worktree remove --force "$WT1" >/dev/null 2>&1 || true

# 若主機允許真 bwrap，驗證同一回合內 Claude 設定完全不可讀，且關閉隔離為負對照
if [ "$HAVE_BWRAP_USERNS" -eq 1 ]; then
  assert_contains "$REP1_TEXT" "ENV_CLAUDE_CONFIG_DIR=__UNSET__" "case 1 (bwrap): CLAUDE_CONFIG_DIR unset in agy worker"
  assert_not_contains "$REP1_TEXT" "$CANARY_PROJ" "case 1 (bwrap): ~/.claude/projects canary NOT readable"
  assert_not_contains "$REP1_TEXT" "$CANARY_POOL" "case 1 (bwrap): ~/.claude-pools canary NOT readable"
  assert_not_contains "$REP1_TEXT" "$CANARY_PROF" "case 1 (bwrap): ~/.claude-profiles canary NOT readable"
  assert_not_contains "$REP1_TEXT" "$CANARY_JSON" "case 1 (bwrap): ~/.claude.json canary NOT readable"
  assert_not_contains "$REP1_TEXT" "$CANARY_BAK" "case 1 (bwrap): ~/.claude.json.bak.1 canary NOT readable"
  assert_not_contains "$REP1_TEXT" "$CANARY_CFG" "case 1 (bwrap): CLAUDE_CONFIG_DIR canary NOT readable"
  assert_contains "$REP1_TEXT" 'GEMINI_READ rc=0 out={"gemini":"ok"}' "case 1 (bwrap): ~/.gemini remains readable"
  HITS1="$(json_field "$J1" claude_home_deny_hits)"
  [[ "$HITS1" =~ ^[1-9][0-9]*$ ]] && h_ok=1 || h_ok=0
  assert_eq "1" "$h_ok" "case 1 (bwrap): result JSON claude_home_deny_hits > 0 (got: $HITS1)"
  assert_file_exists "$DENY_JSONL" "case 1 (bwrap): claude-home-deny.jsonl written"
  assert_not_contains "$(cat "$DENY_JSONL")" "$CANARY_PROJ" "case 1 (bwrap): deny jsonl leaks no canary content"

  # 負對照：關掉 nonclaude-home-deny 時同一個探針真的讀得到金絲雀（證明上面被擋是真的隔離生效）
  REPORT_NEG="$TEST_TMP/report-deny-off.txt"
  rm -f "$REPORT_NEG"
  AGY_BIN_NEG="$TEST_TMP/agy-bin-deny-off"
  mk_agy_seam_launcher "$AGY_BIN_NEG" \
    "WORKER_REPORT_FILE=$REPORT_NEG" \
    "STUB_MODE=edit-only" \
    "PROBE_EXT_PROJECTS=$EXT_PROJECTS" \
    "PROBE_EXT_CFG_LINK=$EXT_CFG_LINK" \
    "PROBE_EXT_CFG_REAL=$EXT_CFG_REAL"
  set +e
  OUT_NEG="$(cd "$SBX_REPO" && env AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
    timeout 60 bash "$SCRIPT" \
      --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --context-window off --timeout 60s \
      --fleet-task 01M9CWT2FRFD9G5NV66S3B272J \
      --runner agy --pin-reason "test fixture" --model gemini-4-neon-high \
      --agy-bin "$AGY_BIN_NEG" --branch feat/agy-wt-deny-off --prompt-file "$PROMPT1" \
      2>"$TEST_TMP/err-deny-off.txt")"
  set -e
  REP_NEG="$(cat "$REPORT_NEG" 2>/dev/null || true)"
  assert_contains "$REP_NEG" "$CANARY_PROJ" "case 3b negative control: with AUTOPILOT_NONCLAUDE_HOME_DENY=0 canary is readable"
  assert_contains "$REP_NEG" "$CANARY_JSON" "case 3b negative control: with AUTOPILOT_NONCLAUDE_HOME_DENY=0 .claude.json is readable"
  WT_NEG="$(json_field "$(last_json "$OUT_NEG")" worktree 2>/dev/null || true)"
  [ -z "$WT_NEG" ] || [ "$WT_NEG" = "null" ] || git -C "$SBX_REPO" worktree remove --force "$WT_NEG" >/dev/null 2>&1 || true
fi

# ============================================================================
# 2. 負對照：--agy-edit-only / AUTOPILOT_AGY_EDIT_ONLY=1 拒派 shell 與 git_local；
#    預設 agy 仍拒派 git_remote；edit-only 模式無 --needs 時送出禁 shell/git 指令
# ============================================================================
BEFORE_WT="$(wt_count)"

# 2a. --agy-edit-only + --needs shell -> exit 6
set +e
OUT2A="$(cd "$SBX_REPO" && timeout 60 bash "$SCRIPT" \
  --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --context-window off --timeout 60s \
  --fleet-task 01M9CWT2FRFD9G5NV66S3B272J \
  --runner agy --pin-reason "test fixture" --model gemini-4-neon-high \
  --agy-edit-only --needs shell \
  --agy-bin "$AGY_STUB" --branch feat/agy-cap-edit-shell --prompt-file "$PROMPT1" \
  2>"$TEST_TMP/err-2a.txt")"
RC2A=$?
set -e
assert_eq "6" "$RC2A" "case 2a: --agy-edit-only --needs shell exits 6"
assert_eq "capability_refused" "$(json_field "$(last_json "$OUT2A")" status)" "case 2a: status is capability_refused"
assert_contains "$(cat "$TEST_TMP/err-2a.txt")" "capability_missing: shell" "case 2a: stderr names shell"
assert_contains "$(cat "$TEST_TMP/err-2a.txt")" "row agy-edit-only" "case 2a: stderr names row agy-edit-only"
assert_eq "$BEFORE_WT" "$(wt_count)" "case 2a: creates no worktree"
assert_eq "" "$(git -C "$SBX_REPO" branch --list feat/agy-cap-edit-shell)" "case 2a: creates no branch"

# 2b. --agy-edit-only + --needs git_local -> exit 6
set +e
OUT2B="$(cd "$SBX_REPO" && timeout 60 bash "$SCRIPT" \
  --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --context-window off --timeout 60s \
  --fleet-task 01M9CWT2FRFD9G5NV66S3B272J \
  --runner agy --pin-reason "test fixture" --model gemini-4-neon-high \
  --agy-edit-only --needs git_local \
  --agy-bin "$AGY_STUB" --branch feat/agy-cap-edit-git --prompt-file "$PROMPT1" \
  2>"$TEST_TMP/err-2b.txt")"
RC2B=$?
set -e
assert_eq "6" "$RC2B" "case 2b: --agy-edit-only --needs git_local exits 6"
assert_contains "$(cat "$TEST_TMP/err-2b.txt")" "capability_missing: git_local" "case 2b: stderr names git_local"
assert_contains "$(cat "$TEST_TMP/err-2b.txt")" "row agy-edit-only" "case 2b: stderr names row agy-edit-only"
assert_eq "$BEFORE_WT" "$(wt_count)" "case 2b: creates no worktree"

# 2c. AUTOPILOT_AGY_EDIT_ONLY=1 + --needs git_local -> exit 6
set +e
OUT2C="$(cd "$SBX_REPO" && env AUTOPILOT_AGY_EDIT_ONLY=1 timeout 60 bash "$SCRIPT" \
  --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --context-window off --timeout 60s \
  --fleet-task 01M9CWT2FRFD9G5NV66S3B272J \
  --runner agy --pin-reason "test fixture" --model gemini-4-neon-high \
  --needs git_local \
  --agy-bin "$AGY_STUB" --branch feat/agy-cap-env-git --prompt-file "$PROMPT1" \
  2>"$TEST_TMP/err-2c.txt")"
RC2C=$?
set -e
assert_eq "6" "$RC2C" "case 2c: AUTOPILOT_AGY_EDIT_ONLY=1 --needs git_local exits 6"
assert_contains "$(cat "$TEST_TMP/err-2c.txt")" "capability_missing: git_local" "case 2c: stderr names git_local"

# 2d. 預設 agy + --needs git_remote -> exit 6
set +e
OUT2D="$(cd "$SBX_REPO" && timeout 60 bash "$SCRIPT" \
  --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --context-window off --timeout 60s \
  --fleet-task 01M9CWT2FRFD9G5NV66S3B272J \
  --runner agy --pin-reason "test fixture" --model gemini-4-neon-high \
  --needs git_remote \
  --agy-bin "$AGY_STUB" --branch feat/agy-cap-remote --prompt-file "$PROMPT1" \
  2>"$TEST_TMP/err-2d.txt")"
RC2D=$?
set -e
assert_eq "6" "$RC2D" "case 2d: default agy --needs git_remote exits 6"
assert_contains "$(cat "$TEST_TMP/err-2d.txt")" "capability_missing: git_remote" "case 2d: stderr names git_remote"
assert_contains "$(cat "$TEST_TMP/err-2d.txt")" "row agy" "case 2d: stderr names row agy"

# 2e. --agy-edit-only（未帶 --needs）送出禁 shell/git 指令，wrapper 仍能替它 commit
CAPTURED2E="$TEST_TMP/captured-prompt-2e.txt"
rm -f "$CAPTURED2E"
AGY_BIN_2E="$TEST_TMP/agy-bin-2e"
mk_agy_seam_launcher "$AGY_BIN_2E" \
  "CAPTURED_PROMPT_FILE=$CAPTURED2E" \
  "STUB_MODE=edit-only"
set +e
OUT2E="$(cd "$SBX_REPO" && env ${DENY_ENV_CASE1[@]+"${DENY_ENV_CASE1[@]}"} \
  timeout 60 bash "$SCRIPT" \
    --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --context-window off --timeout 60s \
    --fleet-task 01M9CWT2FRFD9G5NV66S3B272J \
    --runner agy --pin-reason "test fixture" --model gemini-4-neon-high \
    --agy-edit-only \
    --agy-bin "$AGY_BIN_2E" --branch feat/agy-edit-only-wrap --prompt-file "$PROMPT1" \
    2>"$TEST_TMP/err-2e.txt")"
RC2E=$?
set -e
assert_eq "0" "$RC2E" "case 2e: --agy-edit-only dispatches and wrapper-commits"
PROMPT2E_TEXT="$(cat "$CAPTURED2E")"
assert_contains "$PROMPT2E_TEXT" "do NOT use run_command / the shell AT ALL" "case 2e: edit-only mode sends shell ban"
assert_not_contains "$PROMPT2E_TEXT" "You MAY use the shell in the foreground" "case 2e: edit-only mode omits shell allow paragraph"
J2E="$(last_json "$OUT2E")"
COMMIT2E_SUBJ="$(git -C "$SBX_REPO" log -1 --format=%s "$(json_field "$J2E" commit)" 2>/dev/null || true)"
assert_contains "$COMMIT2E_SUBJ" "dispatch-hetero(agy): edits on feat/agy-edit-only-wrap" "case 2e: edit-only mode falls back to wrapper commit"
WT2E="$(json_field "$J2E" worktree)"
[ -z "$WT2E" ] || [ "$WT2E" = "null" ] || git -C "$SBX_REPO" worktree remove --force "$WT2E" >/dev/null 2>&1 || true

# ============================================================================
# 3a. nonclaude-home-deny 計畫涵蓋所有 Claude 路徑 + 保護 ~/.gemini + 缺 bwrap fail-closed
#     （不依賴巢狀 userns，在任何環境必跑）
# ============================================================================
PLAN_OUT="$(timeout 30 node -e '
  const nhd = require(process.argv[1]);
  const plan = nhd.resolveDenyPlan({
    home: process.argv[2],
    passwdHome: process.argv[2],
    claudeConfigDir: process.argv[3],
  });
  process.stdout.write(JSON.stringify({
    deniedDirs: plan.deniedDirs,
    deniedFiles: plan.deniedFiles,
    hasUnsetenv: plan.bwrapArgs.includes("--unsetenv") && plan.bwrapArgs.includes("CLAUDE_CONFIG_DIR"),
  }));
' "$REPO_ROOT/scripts/lib/nonclaude-home-deny.js" "$SBX_HOME" "$EXT_CFG_LINK")"
assert_contains "$PLAN_OUT" "$SBX_HOME/.claude" "case 3a: deny plan covers ~/.claude"
assert_contains "$PLAN_OUT" "$EXT_PROJECTS" "case 3a: deny plan follows symlinked ~/.claude/projects"
assert_contains "$PLAN_OUT" "$SBX_HOME/.claude-pools" "case 3a: deny plan covers ~/.claude-pools"
assert_contains "$PLAN_OUT" "$SBX_HOME/.claude-profiles" "case 3a: deny plan covers ~/.claude-profiles"
assert_contains "$PLAN_OUT" "$SBX_HOME/.claude.json" "case 3a: deny plan covers ~/.claude.json"
assert_contains "$PLAN_OUT" "$SBX_HOME/.claude.json.bak.1" "case 3a: deny plan covers ~/.claude.json.bak.1"
assert_contains "$PLAN_OUT" "$EXT_CFG_REAL" "case 3a: deny plan covers resolved CLAUDE_CONFIG_DIR"
assert_contains "$PLAN_OUT" '"hasUnsetenv":true' "case 3a: deny plan unsets CLAUDE_CONFIG_DIR"
assert_not_contains "$PLAN_OUT" "$SBX_HOME/.gemini" "case 3a: deny plan never masks ~/.gemini"

# 缺 bwrap 時 agy 必須 fail-closed（exit 2，不啟動 agy，不建 worktree）
NO_BWRAP_PATH="$TEST_TMP/no-bwrap-bin"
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
for cmd in node git timeout bash; do
  cmd_real="$(command -v "$cmd" 2>/dev/null || true)"
  [ -n "$cmd_real" ] && ln -sfn "$cmd_real" "$NO_BWRAP_PATH/$cmd"
done

CALLED_3A="$TEST_TMP/agy-called-3a.txt"
rm -f "$CALLED_3A"
# STUB_CALLED_FILE 烘進 wrapper：若產品在缺 bwrap 時 regression 仍啟動 agy，stub 會真的留下
# called 紀錄，assert_file_absent 才是真守門（環境變數直接給 rail 會被 env -i 吞掉，斷言會空過）。
AGY_BIN_3A="$TEST_TMP/agy-bin-3a"
mk_agy_seam_launcher "$AGY_BIN_3A" "STUB_CALLED_FILE=$CALLED_3A"
BEFORE_WT="$(wt_count)"
set +e
OUT3A="$(cd "$SBX_REPO" && env PATH="$NO_BWRAP_PATH" \
  timeout 60 bash "$SCRIPT" \
    --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --context-window off --timeout 60s \
    --fleet-task 01M9CWT2FRFD9G5NV66S3B272J \
    --runner agy --pin-reason "test fixture" --model gemini-4-neon-high \
    --agy-bin "$AGY_BIN_3A" --branch feat/agy-no-bwrap --prompt-file "$PROMPT1" \
    2>"$TEST_TMP/err-3a.txt")"
RC3A=$?
set -e
assert_eq "2" "$RC3A" "case 3a: agy without bwrap fails closed with exit 2"
assert_contains "$(cat "$TEST_TMP/err-3a.txt")$OUT3A" "nonclaude_home_deny_bwrap_unavailable" "case 3a: refusal names nonclaude_home_deny_bwrap_unavailable"
assert_file_absent "$CALLED_3A" "case 3a: agy stub was never invoked without bwrap"
assert_eq "$BEFORE_WT" "$(wt_count)" "case 3a: creates no worktree without bwrap"

# ============================================================================
# 4. 負對照（撤掉修正必紅）與 codex 鏡像一致
# ============================================================================
# 4a. 撤掉預設允許 shell/git（強迫 EDIT_ONLY=1）→ 預設呼叫失去允許段落並恢復禁令
MUT_FN="$TEST_TMP/mut-directive.sh"
awk '/^agy_edit_only_directive\(\) \{/{on=1} on{print} on&&/^\}/{exit}' "$SCRIPT" \
  | sed 's/EDIT_ONLY="${2:-0}"/EDIT_ONLY=1/' > "$MUT_FN"
MUT_OUT="$(bash -c '. "$1"; agy_edit_only_directive /wt/mut' _ "$MUT_FN")"
assert_not_contains "$MUT_OUT" "You MAY use the shell in the foreground" "case 4a negative control: reverted directive drops shell allow"
assert_contains "$MUT_OUT" "do NOT use run_command / the shell AT ALL" "case 4a negative control: reverted directive restores shell ban"

# 4b. 撤掉 runner-capabilities.json 中 agy.shell / agy.git_local（改成 false）→ check-needs exit 6
MUT_LIB="$TEST_TMP/mut-lib"
mkdir -p "$MUT_LIB"
cp "$REPO_ROOT/scripts/lib/runner-binary.js" "$MUT_LIB/runner-binary.js"
timeout 30 node -e '
  const fs = require("fs");
  const caps = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  caps.agy.shell = false;
  caps.agy.git_local = false;
  fs.writeFileSync(process.argv[2], JSON.stringify(caps, null, 2) + "\n");
' "$REPO_ROOT/scripts/lib/runner-capabilities.json" "$MUT_LIB/runner-capabilities.json"
set +e
MUT_CAP_OUT="$(timeout 30 node "$MUT_LIB/runner-binary.js" check-needs --runner agy --needs shell,git_local 2>&1)"
MUT_CAP_RC=$?
set -e
assert_eq "6" "$MUT_CAP_RC" "case 4b negative control: reverted runner-capabilities.json refuses agy shell,git_local with exit 6"
assert_contains "$MUT_CAP_OUT" "capability_missing: shell" "case 4b negative control: names missing shell"
assert_contains "$MUT_CAP_OUT" "capability_missing: git_local" "case 4b negative control: names missing git_local"

# 4c. codex plugin 鏡像與主檔一致
for rel in \
  scripts/dispatch-hetero.sh \
  scripts/lib/runner-capabilities.json \
  scripts/lib/nonclaude-home-deny.sh \
  scripts/lib/nonclaude-home-deny.js; do
  if cmp -s "$REPO_ROOT/$rel" "$REPO_ROOT/platforms/codex/plugin/$rel"; then m=1; else m=0; fi
  assert_eq "1" "$m" "case 4c: codex mirror matches $rel"
done

# 4d. 負對照：撤掉 $FLEET_STUB 的 '%s\n' 引號（還原為未引號 printf %s\n）→ 吐出非法 JSON 並讓 fleet-task-ref.js 退回 unavailable
MUT_FLEET_STUB="$TEST_TMP/fleet-stub-unquoted"
sed "s/'%s\\\\n'/%s\\\\n/" "$FLEET_STUB" > "$MUT_FLEET_STUB"
chmod +x "$MUT_FLEET_STUB"
MUT_FLEET_CHECK="$(timeout 30 node -e '
  const { execFileSync } = require("child_process");
  const raw = execFileSync(process.argv[1], ["task", "show", "01M9CWT2FRFD9G5NV66S3B272J", "--json"], { encoding: "utf8" });
  let parseOk = false;
  try {
    JSON.parse(raw);
    parseOk = true;
  } catch {
    parseOk = false;
  }
  process.stdout.write(JSON.stringify({ raw, endsWithNewline: raw.endsWith("\n"), parseOk }));
' "$MUT_FLEET_STUB")"
assert_eq "$(json_field "$MUT_FLEET_CHECK" endsWithNewline)" "false" "case 4d negative control: unquoted printf %s\\n drops trailing newline"
assert_eq "$(json_field "$MUT_FLEET_CHECK" parseOk)" "false" "case 4d negative control: unquoted printf %s\\n breaks strict JSON.parse"
assert_eq "$(json_field "$MUT_FLEET_CHECK" raw)" '{"status":"open"}n' "case 4d negative control: unquoted printf %s\\n emits malformed trailing n"
MUT_FLEET_OPEN="$(FLEET_BIN="$MUT_FLEET_STUB" timeout 30 node "$REPO_ROOT/scripts/lib/fleet-task-ref.js" check-open 01M9CWT2FRFD9G5NV66S3B272J)"
assert_eq "$(json_field "$MUT_FLEET_OPEN" state)" "unavailable" "case 4d negative control: malformed stub JSON forces check-open into unavailable fallback"

finalize_test
