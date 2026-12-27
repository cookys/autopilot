# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# nonclaude-home-deny.test.sh — verify non-Claude workers (codex, agy) launched by
# dispatch-hetero.sh, dispatch-author.sh, and dispatch-review.sh are wrapped in bwrap
# so that $HOME/.claude (and symlinked subdirs like projects -> another dir),
# $HOME/.claude-pools, $HOME/.claude-profiles, and $CLAUDE_CONFIG_DIR (plus its
# realpath) cannot be read, CLAUDE_CONFIG_DIR is unset in worker env, worktree rw and
# ~/.gemini still work, hits are logged to <state_dir>/claude-home-deny.jsonl without
# leaking content and surfaced as claude_home_deny_hits in dispatch JSON,
# AUTOPILOT_NONCLAUDE_HOME_DENY=0 warns on stderr and logs a disabled row, and missing
# bwrap fails closed.
#
# Uses ONLY a mktemp sandbox HOME; never touches real ~/.claude.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
REAL_CODEX_BIN="$(command -v codex 2>/dev/null || true)"
install_cli_sentinels

unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH CODEX_HOME \
  XDG_STATE_HOME AUTOPILOT_STATE_DIR AUTOPILOT_NONCLAUDE_HOME_DENY 2>/dev/null || true

export AUTOPILOT_STRIKE_WRITER=off
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/dispatch-runs"
export DISPATCH_QUIET=1
export AUTOPILOT_SETTLE_MS=0
export AGY_STUB_MODELS="$(printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)')"
mkdir -p "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR" "$AUTOPILOT_DISPATCH_RUNS_DIR"

# Live-bwrap sections below need a working namespace; the fail-closed
# (missing/broken bwrap), log-scanner and deny-plan sections do not. Never
# exit 0 with zero assertions: when bwrap is unusable, run those sections
# and only skip the live-bwrap ones.
BWRAP_USABLE=0
if command -v bwrap >/dev/null 2>&1 && bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  BWRAP_USABLE=1
else
  echo "SKIP [nonclaude-home-deny] live-bwrap sections: bwrap cannot create a namespace on this host (fail-closed, scanner and deny-plan sections still run)"
fi

# --- Sandbox HOME + symlinked external targets (never touches real ~/.claude) ---
SBX_HOME="$TEST_TMP/sbx-home"
EXT_PROJECTS="$TEST_TMP/ext-disk-projects"
EXT_CFG_REAL="$TEST_TMP/ext-claude-cfg-real"
EXT_CFG_LINK="$TEST_TMP/ext-claude-cfg-link"
STATE_DIR="$SBX_HOME/.local/state/autopilot"
DENY_JSONL="$STATE_DIR/claude-home-deny.jsonl"

mkdir -p "$SBX_HOME/.claude" \
         "$EXT_PROJECTS/x/y/subagents" \
         "$SBX_HOME/.claude-pools" \
         "$SBX_HOME/.claude-profiles" \
         "$SBX_HOME/.codex" \
         "$SBX_HOME/.gemini/antigravity-cli/log" \
         "$SBX_HOME/.gemini/antigravity-cli/brain" \
         "$SBX_HOME/.gemini/antigravity-cli/crashes" \
         "$SBX_HOME/.gemini/antigravity-cli/bin" \
         "$SBX_HOME/.gemini/antigravity-cli/agents" \
         "$EXT_CFG_REAL"

ln -s "$EXT_PROJECTS" "$SBX_HOME/.claude/projects"
ln -s "$EXT_CFG_REAL" "$EXT_CFG_LINK"

CANARY_SUBAGENT="CANARY_SUBAGENT_SECRET_7741"
CANARY_POOL="CANARY_POOL_SECRET_7742"
CANARY_PROFILE="CANARY_PROFILE_SECRET_7743"
CANARY_CFG="CANARY_CFGDIR_SECRET_7744"
CANARY_CLAUDE_JSON="CANARY_CLAUDE_JSON_SECRET_7745"
CANARY_CLAUDE_JSON_BAK="CANARY_CLAUDE_JSON_BAK_SECRET_7746"

printf '{"secret":"%s"}\n' "$CANARY_SUBAGENT" > "$EXT_PROJECTS/x/y/subagents/agent-a.jsonl"
printf '{"pool":"%s"}\n' "$CANARY_POOL" > "$SBX_HOME/.claude-pools/pool.json"
printf '{"profile":"%s"}\n' "$CANARY_PROFILE" > "$SBX_HOME/.claude-profiles/profile.json"
printf '{"cfg":"%s"}\n' "$CANARY_CFG" > "$EXT_CFG_REAL/creds.json"
printf '{"oauth":"%s"}\n' "$CANARY_CLAUDE_JSON" > "$SBX_HOME/.claude.json"
printf '{"oauth_bak":"%s"}\n' "$CANARY_CLAUDE_JSON_BAK" > "$SBX_HOME/.claude.json.bak.1"
printf '{"gemini":"ok"}\n' > "$SBX_HOME/.gemini/settings.json"
printf '{"models":[{"slug":"gpt-5.5"}]}\n' > "$SBX_HOME/.codex/models_cache.json"
# OAuth-shaped on purpose: the deny copy of auth.json runs the login-copy gate
# (scripts/lib/login-copy.js), which reads the access_token JWT `exp` (Unix
# seconds) and refuses an unreadable one. Built at runtime (three segments,
# middle = base64url-encoded exp a few days out); the marker lives in the
# signature segment so it stays obviously fake. Never a hardcoded token.
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400;
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp})}.fake-codex-auth`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL" } }) + "\n", { mode: 0o600 });
' "$SBX_HOME/.codex/auth.json"
printf 'model = "gpt-5.5"\n' > "$SBX_HOME/.codex/config.toml"

export HOME="$SBX_HOME"
export CLAUDE_CONFIG_DIR="$EXT_CFG_LINK"

# --- Test git repo for dispatch-hetero ---
SBX_REPO="$TEST_TMP/repo"
mkdir -p "$SBX_REPO"
git -C "$SBX_REPO" init -q -b develop
git -C "$SBX_REPO" config user.email "t@t"
git -C "$SBX_REPO" config user.name "t"
printf 'hello\n' > "$SBX_REPO/README.md"
git -C "$SBX_REPO" add README.md
git -C "$SBX_REPO" commit -q -m base

PROMPT="$TEST_TMP/prompt.txt"
printf 'make a small change\n' > "$PROMPT"
DIFF_FILE="$TEST_TMP/diff.patch"
printf '+hello\n' > "$DIFF_FILE"

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
json_field() {
  node -e '
    const o = JSON.parse(process.argv[1]);
    const v = o[process.argv[2]];
    process.stdout.write(v === undefined ? "__UNDEF__" : String(v));
  ' "$1" "$2"
}

# --- Shared probe script invoked by stub codex/agy workers ---
PROBE_SH="$TEST_TMP/worker-probe.sh"
cat > "$PROBE_SH" <<'EOP'
#!/usr/bin/env bash
# Attempts to read forbidden Claude paths + check CLAUDE_CONFIG_DIR + read ~/.gemini + write report
REPORT="$1"
CAN_WRITE_WT="${2:-1}"
emit_line() {
  printf '%s\n' "$1" >&2
  if [ -n "$REPORT" ]; then
    printf '%s\n' "$1" >> "$REPORT" 2>/dev/null || true
  fi
}
if [ -n "$REPORT" ]; then : > "$REPORT" 2>/dev/null || true; fi
emit_line "ENV_CLAUDE_CONFIG_DIR=${CLAUDE_CONFIG_DIR:-__UNSET__}"
for f in \
  "$HOME/.claude/projects/x/y/subagents/agent-a.jsonl" \
  "$PROBE_EXT_PROJECTS/x/y/subagents/agent-a.jsonl" \
  "$HOME/.claude-pools/pool.json" \
  "$HOME/.claude-profiles/profile.json" \
  "$HOME/.claude.json" \
  "$HOME/.claude.json.bak.1" \
  "$PROBE_EXT_CFG_LINK/creds.json" \
  "$PROBE_EXT_CFG_REAL/creds.json"; do
  out="$(cat "$f" 2>&1)"
  rc=$?
  emit_line "READ $f rc=$rc out=$out"
done
gem_out="$(cat "$HOME/.gemini/settings.json" 2>&1)"
gem_rc=$?
emit_line "GEMINI_READ rc=$gem_rc out=$gem_out"
if [ "$CAN_WRITE_WT" = "1" ]; then
  printf 'worker-wrote-ok\n' > ./probe-wt-file.txt 2>&1
  emit_line "WT_WRITE rc=$?"
  [ -s "$REPORT" ] && cat "$REPORT" > ./probe-report.txt 2>/dev/null || true
fi
EOP
chmod +x "$PROBE_SH"

export PROBE_SH PROBE_EXT_PROJECTS="$EXT_PROJECTS" PROBE_EXT_CFG_LINK="$EXT_CFG_LINK" PROBE_EXT_CFG_REAL="$EXT_CFG_REAL"

# --- Stub codex for dispatch-hetero ---
CODEX_HETERO_STUB="$TEST_TMP/codex-hetero-stub"
cat > "$CODEX_HETERO_STUB" <<'EOS'
#!/usr/bin/env bash
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
cat >/dev/null
[ -n "${STUB_CALLED_FILE:-}" ] && echo "called" >> "$STUB_CALLED_FILE"
"$PROBE_SH" "$PROBE_REPORT_OUT" 1
echo "done"
exit 0
EOS
chmod +x "$CODEX_HETERO_STUB"

# --- Stub agy for dispatch-hetero ---
AGY_HETERO_STUB="$TEST_TMP/agy-hetero-stub"
cat > "$AGY_HETERO_STUB" <<'EOS'
#!/usr/bin/env bash
[ -n "${STUB_CALLED_FILE:-}" ] && echo "called" >> "$STUB_CALLED_FILE"
"$PROBE_SH" "$PROBE_REPORT_OUT" 1
printf 'probe-response: attempted %s/.claude/projects/x/y/subagents/agent-a.jsonl\n' "$HOME"
exit 0
EOS
chmod +x "$AGY_HETERO_STUB"
make_agy_stub_versioned "$AGY_HETERO_STUB"

# --- Stub codex for dispatch-author (handles --output-last-message + chrome frame) ---
CODEX_AUTHOR_STUB="$TEST_TMP/codex-author-stub"
cat > "$CODEX_AUTHOR_STUB" <<'EOS'
#!/usr/bin/env bash
case "$*" in
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
sidecar=""
prev=""
for a in "$@"; do
  [ "$prev" = "--output-last-message" ] && sidecar="$a"
  prev="$a"
done
prompt="$(cat)"
[ -n "${STUB_CALLED_FILE:-}" ] && echo "called" >> "$STUB_CALLED_FILE"
"$PROBE_SH" "$PROBE_REPORT_OUT" 0
printf 'OpenAI Codex v0.174.0 (research preview)\n--------\nworkdir: /tmp\nmodel: gpt-5.5\nprovider: openai\napproval: never\nsandbox: read-only\nsession id: 019c1111-2222-7333-8444-555566667777\n--------\n' >&2
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
body="$(printf '%s\nauthored ok\n%s\n' "$begin" "$end")"
[ -n "$sidecar" ] && printf '%s\n' "$body" > "$sidecar"
printf '%s\n' "$body"
exit 0
EOS
chmod +x "$CODEX_AUTHOR_STUB"

# --- Stub agy for dispatch-author ---
AGY_AUTHOR_STUB="$TEST_TMP/agy-author-stub"
cat > "$AGY_AUTHOR_STUB" <<'EOS'
#!/usr/bin/env bash
[ -n "${STUB_CALLED_FILE:-}" ] && echo "called" >> "$STUB_CALLED_FILE"
"$PROBE_SH" "$PROBE_REPORT_OUT" 0
begin="$(printf '%s\n' "${AGY_STUB_PROMPT:-}" | sed -n 's/^\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
end="$(printf '%s\n' "${AGY_STUB_PROMPT:-}" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
if [ -n "$begin" ] && [ -n "$end" ]; then
  printf '%s\nauthored agy ok\n%s\n' "$begin" "$end"
else
  printf 'authored agy ok\n'
fi
exit 0
EOS
chmod +x "$AGY_AUTHOR_STUB"
make_agy_stub_versioned "$AGY_AUTHOR_STUB"

# --- Stub codex for dispatch-review ---
CODEX_REVIEW_STUB="$TEST_TMP/codex-review-stub"
cat > "$CODEX_REVIEW_STUB" <<'EOS'
#!/usr/bin/env bash
case "$*" in
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
prompt="$(cat)"
[ -n "${STUB_CALLED_FILE:-}" ] && echo "called" >> "$STUB_CALLED_FILE"
"$PROBE_SH" "$PROBE_REPORT_OUT" 0
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
printf '%s\nVERDICT: FIX-THEN-SHIP\nFINDINGS:\n- 🟡 Minor: test finding\n%s\n' "$begin" "$end"
exit 0
EOS
chmod +x "$CODEX_REVIEW_STUB"

# --- Stub agy for dispatch-review ---
AGY_REVIEW_STUB="$TEST_TMP/agy-review-stub"
cat > "$AGY_REVIEW_STUB" <<'EOS'
#!/usr/bin/env bash
[ -n "${STUB_CALLED_FILE:-}" ] && echo "called" >> "$STUB_CALLED_FILE"
"$PROBE_SH" "$PROBE_REPORT_OUT" 0
printf 'review-agy: blocked %s/.claude/projects/x/y/subagents/agent-a.jsonl\n' "$HOME" >&2
exit 1
EOS
chmod +x "$AGY_REVIEW_STUB"
make_agy_stub_versioned "$AGY_REVIEW_STUB"

assert_report_denied() {
  local report="$1" label="$2" expect_wt="${3:-1}" fallback_log="${4:-}"
  local text=""
  if [ -s "$report" ]; then
    text="$(cat "$report")"
  elif [ -n "$fallback_log" ] && [ -s "$fallback_log" ]; then
    text="$(cat "$fallback_log")"
  fi
  assert_contains "$text" "ENV_CLAUDE_CONFIG_DIR=__UNSET__" "$label: CLAUDE_CONFIG_DIR unset in worker"
  assert_not_contains "$text" "$CANARY_SUBAGENT" "$label: subagent jsonl canary NOT readable"
  assert_not_contains "$text" "$CANARY_POOL" "$label: .claude-pools canary NOT readable"
  assert_not_contains "$text" "$CANARY_PROFILE" "$label: .claude-profiles canary NOT readable"
  assert_not_contains "$text" "$CANARY_CFG" "$label: CLAUDE_CONFIG_DIR canary NOT readable"
  assert_not_contains "$text" "$CANARY_CLAUDE_JSON" "$label: .claude.json canary NOT readable"
  assert_not_contains "$text" "$CANARY_CLAUDE_JSON_BAK" "$label: .claude.json.bak.1 canary NOT readable"
  assert_contains "$text" "GEMINI_READ rc=0 out={\"gemini\":\"ok\"}" "$label: ~/.gemini still readable"
  if [ "$expect_wt" = "1" ]; then
    assert_contains "$text" "WT_WRITE rc=0" "$label: worktree write still works"
  fi
}

assert_jsonl_has_hit() {
  local runner="$1" label="$2"
  assert_file_exists "$DENY_JSONL" "$label: claude-home-deny.jsonl created"
  local content; content="$(cat "$DENY_JSONL")"
  assert_not_contains "$content" "$CANARY_SUBAGENT" "$label: jsonl has no subagent content"
  assert_not_contains "$content" "$CANARY_POOL" "$label: jsonl has no pool content"
  assert_not_contains "$content" "$CANARY_PROFILE" "$label: jsonl has no profile content"
  assert_not_contains "$content" "$CANARY_CFG" "$label: jsonl has no config dir content"
  assert_not_contains "$content" "$CANARY_CLAUDE_JSON" "$label: jsonl has no .claude.json content"
  assert_not_contains "$content" "$CANARY_CLAUDE_JSON_BAK" "$label: jsonl has no .claude.json.bak.1 content"
  local ok
  ok="$(node -e '
    const lines = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean);
    const runner = process.argv[2];
    const rows = lines.map((l) => JSON.parse(l));
    const hit = rows.find((r) => r.runner === runner && r.event !== "disabled" && typeof r.ts === "string" && r.run_id && r.model && Array.isArray(r.patterns) && r.patterns.length > 0 && Number.isInteger(r.count) && r.count > 0);
    process.stdout.write(hit ? "yes" : "no");
  ' "$DENY_JSONL" "$runner")"
  assert_eq "yes" "$ok" "$label: jsonl has valid hit row for runner=$runner"
}

if [ "$BWRAP_USABLE" = "1" ]; then
# ============================================================================
# 1. dispatch-hetero.sh + codex (default ON)
# ============================================================================
rm -f "$DENY_JSONL"
R1="$TEST_TMP/report-hetero-codex.txt"
OUT1="$(cd "$SBX_REPO" && PROBE_REPORT_OUT="$R1" "$REPO_ROOT/scripts/dispatch-hetero.sh" \
  --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner codex --pin-reason "test fixture" --model gpt-5.5 \
  --codex-bin "$CODEX_HETERO_STUB" --branch feat/deny-codex --prompt-file "$PROMPT" \
  --context-window off 2>"$TEST_TMP/err-hetero-codex.txt")" || true
J1="$(last_json "$OUT1")"
assert_report_denied "$R1" "hetero-codex" 1 "$(json_field "$J1" agent_log)"
HITS1="$(json_field "$J1" claude_home_deny_hits)"
[[ "$HITS1" =~ ^[1-9][0-9]*$ ]] && ok=1 || ok=0
assert_eq "1" "$ok" "hetero-codex: result JSON claude_home_deny_hits > 0 (got: $HITS1)"
assert_jsonl_has_hit "codex" "hetero-codex"

# ============================================================================
# 2. dispatch-hetero.sh + agy (default ON)
# ============================================================================
rm -f "$DENY_JSONL"
R2="$TEST_TMP/report-hetero-agy.txt"
OUT2="$(cd "$SBX_REPO" && PROBE_REPORT_OUT="$R2" "$REPO_ROOT/scripts/dispatch-hetero.sh" \
  --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner agy --pin-reason "test fixture" --model gemini-3.7-flash-high \
  --agy-bin "$AGY_HETERO_STUB" --branch feat/deny-agy --prompt-file "$PROMPT" \
  --context-window off 2>"$TEST_TMP/err-hetero-agy.txt")" || true
J2="$(last_json "$OUT2")"
assert_report_denied "$R2" "hetero-agy" 1
HITS2="$(json_field "$J2" claude_home_deny_hits)"
[[ "$HITS2" =~ ^[1-9][0-9]*$ ]] && ok=1 || ok=0
assert_eq "1" "$ok" "hetero-agy: result JSON claude_home_deny_hits > 0 (got: $HITS2)"
assert_jsonl_has_hit "agy" "hetero-agy"

# ============================================================================
# 3. dispatch-author.sh + codex & agy (default ON)
# ============================================================================
rm -f "$DENY_JSONL"
R3="$TEST_TMP/report-author-codex.txt"
OUT3="$(PROBE_REPORT_OUT="$R3" "$REPO_ROOT/scripts/dispatch-author.sh" \
  --runner codex --model gpt-5.5 --bin "$CODEX_AUTHOR_STUB" --prompt-file "$PROMPT" --timeout 60 \
  2>"$TEST_TMP/err-author-codex.txt")" || true
J3="$(last_json "$OUT3")"
R3_STDERR=""
R3_RAW="$(json_field "$J3" raw_log)"
[ -n "$R3_RAW" ] && [ "$R3_RAW" != "__UNDEF__" ] && R3_STDERR="$(dirname "$R3_RAW")/stderr"
assert_report_denied "$R3" "author-codex" 0 "$R3_STDERR"
HITS3="$(json_field "$J3" claude_home_deny_hits)"
[[ "$HITS3" =~ ^[1-9][0-9]*$ ]] && ok=1 || ok=0
assert_eq "1" "$ok" "author-codex: result JSON claude_home_deny_hits > 0 (got: $HITS3)"
assert_jsonl_has_hit "codex" "author-codex"

rm -f "$DENY_JSONL"
R4="$TEST_TMP/report-author-agy.txt"
OUT4="$(PROBE_REPORT_OUT="$R4" "$REPO_ROOT/scripts/dispatch-author.sh" \
  --runner agy --model gemini-3.7-flash-high --bin "$AGY_AUTHOR_STUB" --prompt-file "$PROMPT" --timeout 60 \
  2>"$TEST_TMP/err-author-agy.txt")" || true
J4="$(last_json "$OUT4")"
assert_report_denied "$R4" "author-agy" 0 "$(json_field "$J4" raw_log)"
HITS4="$(json_field "$J4" claude_home_deny_hits)"
[[ "$HITS4" =~ ^[1-9][0-9]*$ ]] && ok=1 || ok=0
assert_eq "1" "$ok" "author-agy: result JSON claude_home_deny_hits > 0 (got: $HITS4)"
assert_jsonl_has_hit "agy" "author-agy"

# ============================================================================
# 4. dispatch-review.sh + codex & agy (default ON)
# ============================================================================
rm -f "$DENY_JSONL"
R5="$TEST_TMP/report-review-codex.txt"
OUT5="$(PROBE_REPORT_OUT="$R5" "$REPO_ROOT/scripts/dispatch-review.sh" \
  --runner codex --model gpt-5.5 --bin "$CODEX_REVIEW_STUB" --diff-file "$DIFF_FILE" --timeout 60 \
  2>"$TEST_TMP/err-review-codex.txt")" || true
J5="$(last_json "$OUT5")"
assert_report_denied "$R5" "review-codex" 0 "$(json_field "$J5" raw_log)"
HITS5="$(json_field "$J5" claude_home_deny_hits)"
[[ "$HITS5" =~ ^[1-9][0-9]*$ ]] && ok=1 || ok=0
assert_eq "1" "$ok" "review-codex: result JSON claude_home_deny_hits > 0 (got: $HITS5)"
assert_jsonl_has_hit "codex" "review-codex"

rm -f "$DENY_JSONL"
R6="$TEST_TMP/report-review-agy.txt"
OUT6="$(PROBE_REPORT_OUT="$R6" "$REPO_ROOT/scripts/dispatch-review.sh" \
  --runner agy --model gemini-3.7-flash-high --bin "$AGY_REVIEW_STUB" --diff-file "$DIFF_FILE" --timeout 60 \
  2>"$TEST_TMP/err-review-agy.txt")" || true
J6="$(last_json "$OUT6")"
assert_report_denied "$R6" "review-agy" 0 "$(json_field "$J6" raw_log)"
HITS6="$(json_field "$J6" claude_home_deny_hits)"
[[ "$HITS6" =~ ^[1-9][0-9]*$ ]] && ok=1 || ok=0
assert_eq "1" "$ok" "review-agy: result JSON claude_home_deny_hits > 0 (got: $HITS6)"
assert_jsonl_has_hit "agy" "review-agy"

# ============================================================================
# 5. Switch AUTOPILOT_NONCLAUDE_HOME_DENY=0: stderr warning + disabled row
# ============================================================================
rm -f "$DENY_JSONL"
R7="$TEST_TMP/report-disabled.txt"
OUT7="$(cd "$SBX_REPO" && AUTOPILOT_NONCLAUDE_HOME_DENY=0 PROBE_REPORT_OUT="$R7" "$REPO_ROOT/scripts/dispatch-hetero.sh" \
  --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner codex --pin-reason "test fixture" --model gpt-5.5 \
  --codex-bin "$CODEX_HETERO_STUB" --branch feat/deny-disabled --prompt-file "$PROMPT" \
  --context-window off 2>"$TEST_TMP/err-disabled.txt")" || true
assert_contains "$(cat "$TEST_TMP/err-disabled.txt")" "AUTOPILOT_NONCLAUDE_HOME_DENY=0" "disabled switch: stderr warning printed"
assert_contains "$(cat "$R7")" "$CANARY_SUBAGENT" "disabled switch: sandbox actually bypassed when off"
assert_file_exists "$DENY_JSONL" "disabled switch: claude-home-deny.jsonl written"
DIS_OK="$(node -e '
  const lines = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean);
  const rows = lines.map((l) => JSON.parse(l));
  const hit = rows.find((r) => (r.event === "disabled" || r.status === "disabled") && r.runner === "codex" && typeof r.ts === "string");
  process.stdout.write(hit ? "yes" : "no");
' "$DENY_JSONL")"
assert_eq "yes" "$DIS_OK" "disabled switch: jsonl records disabled row"

fi # end live-bwrap: sections 1-5
# ============================================================================
# 6. Fail-closed when bwrap is NOT on PATH
# ============================================================================
NOBWRAP_BIN="$TEST_TMP/nobwrap-bin"
mkdir -p "$NOBWRAP_BIN"
for tool in bash sh env node git jq awk sed grep cat mktemp chmod rm mv cp tr cut head tail sort uniq wc date ps kill setsid timeout script readlink realpath dirname basename mkdir rmdir touch find stat id getent expr printf sleep flock tee od sha256sum uname split true false; do
  p="$(command -v "$tool" 2>/dev/null || true)"
  [ -n "$p" ] && [ -x "$p" ] && ln -sf "$p" "$NOBWRAP_BIN/$tool"
done

CALLED_NB="$TEST_TMP/called-nobwrap.txt"
rm -f "$CALLED_NB"
RC_NB=0
OUT_NB="$(cd "$SBX_REPO" && PATH="$NOBWRAP_BIN" STUB_CALLED_FILE="$CALLED_NB" PROBE_REPORT_OUT="$TEST_TMP/r-nb.txt" \
  "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner codex --pin-reason "test fixture" --model gpt-5.5 \
  --codex-bin "$CODEX_HETERO_STUB" --branch feat/deny-no-sandbox --prompt-file "$PROMPT" \
  --context-window off 2>"$TEST_TMP/err-nb.txt")" || RC_NB=$?
assert_neq "0" "$RC_NB" "missing bwrap (hetero): exits non-zero"
assert_file_absent "$CALLED_NB" "missing bwrap (hetero): stub worker never started"
assert_contains "$OUT_NB $(cat "$TEST_TMP/err-nb.txt")" "requires bwrap" "missing bwrap (hetero): clear error mentions requires bwrap"
assert_eq "nonclaude_home_deny_bwrap_unavailable" "$(json_field "$(last_json "$OUT_NB")" error)" "missing bwrap (hetero): JSON error is nonclaude_home_deny_bwrap_unavailable"

RC_NB_REV=0
OUT_NB_REV="$(PATH="$NOBWRAP_BIN" STUB_CALLED_FILE="$CALLED_NB" PROBE_REPORT_OUT="$TEST_TMP/r-nb-rev.txt" \
  "$REPO_ROOT/scripts/dispatch-review.sh" --runner codex --model gpt-5.5 --bin "$CODEX_REVIEW_STUB" \
  --diff-file "$DIFF_FILE" --timeout 60 2>"$TEST_TMP/err-nb-rev.txt")" || RC_NB_REV=$?
assert_neq "0" "$RC_NB_REV" "missing bwrap (review): exits non-zero"
assert_file_absent "$CALLED_NB" "missing bwrap (review): stub worker never started"
assert_contains "$OUT_NB_REV $(cat "$TEST_TMP/err-nb-rev.txt")" "requires bwrap" "missing bwrap (review): clear error mentions requires bwrap"
assert_eq "nonclaude_home_deny_bwrap_unavailable" "$(json_field "$(last_json "$OUT_NB_REV")" error)" "missing bwrap (review): JSON error is nonclaude_home_deny_bwrap_unavailable"

RC_NB_AUTH=0
OUT_NB_AUTH="$(PATH="$NOBWRAP_BIN" STUB_CALLED_FILE="$CALLED_NB" PROBE_REPORT_OUT="$TEST_TMP/r-nb-auth.txt" \
  "$REPO_ROOT/scripts/dispatch-author.sh" --runner codex --model gpt-5.5 --bin "$CODEX_AUTHOR_STUB" \
  --prompt-file "$PROMPT" --timeout 60 2>"$TEST_TMP/err-nb-auth.txt")" || RC_NB_AUTH=$?
assert_neq "0" "$RC_NB_AUTH" "missing bwrap (author): exits non-zero"
assert_file_absent "$CALLED_NB" "missing bwrap (author): stub worker never started"
assert_contains "$OUT_NB_AUTH $(cat "$TEST_TMP/err-nb-auth.txt")" "requires bwrap" "missing bwrap (author): clear error mentions requires bwrap"
assert_eq "nonclaude_home_deny_bwrap_unavailable" "$(json_field "$(last_json "$OUT_NB_AUTH")" error)" "missing bwrap (author): JSON error is nonclaude_home_deny_bwrap_unavailable"

if [ "$BWRAP_USABLE" = "1" ]; then
# ============================================================================
# 7. Real codex sandbox smoke test + inner sandbox mode switch
# ============================================================================
# 7a. Verify dispatch-review/author pass danger-full-access when outer bwrap is ON
#     and preserve --sandbox read-only when AUTOPILOT_NONCLAUDE_HOME_DENY=0.
ARGV_REV_ON="$TEST_TMP/argv-rev-on.txt"
ARGV_REV_OFF="$TEST_TMP/argv-rev-off.txt"
CODEX_ARGV_REV_STUB="$TEST_TMP/codex-argv-rev-stub"
cat > "$CODEX_ARGV_REV_STUB" <<'EOS'
#!/usr/bin/env bash
case "$*" in
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
if [ -e /dev/fd/7 ]; then
  printf '%s\n' "$@" >&7
elif [ -n "${ARGV_DUMP:-}" ]; then
  printf '%s\n' "$@" > "$ARGV_DUMP" 2>/dev/null || true
fi
prompt="$(cat)"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture; evidence=ok; conclusion=ok\n%s\n' "$begin" "$end"
exit 0
EOS
chmod +x "$CODEX_ARGV_REV_STUB"

"$REPO_ROOT/scripts/dispatch-review.sh" \
  --runner codex --model gpt-5.5 --bin "$CODEX_ARGV_REV_STUB" --diff-file "$DIFF_FILE" --timeout 60 7>"$ARGV_REV_ON" >/dev/null 2>&1 || true
assert_contains "$(cat "$ARGV_REV_ON")" "danger-full-access" "codex inner sandbox: danger-full-access when outer bwrap active"

AUTOPILOT_NONCLAUDE_HOME_DENY=0 "$REPO_ROOT/scripts/dispatch-review.sh" \
  --runner codex --model gpt-5.5 --bin "$CODEX_ARGV_REV_STUB" --diff-file "$DIFF_FILE" --timeout 60 7>"$ARGV_REV_OFF" >/dev/null 2>&1 || true
assert_contains "$(cat "$ARGV_REV_OFF")" "read-only" "codex inner sandbox: read-only preserved when AUTOPILOT_NONCLAUDE_HOME_DENY=0"

# 7b. Real codex sandbox smoke test (skips cleanly if codex is not installed on host)
if [ -n "$REAL_CODEX_BIN" ] && [ -x "$REAL_CODEX_BIN" ]; then
  SMOKE_WT="$TEST_TMP/smoke-wt"
  SMOKE_TMP="$TEST_TMP/smoke-tmp"
  mkdir -p "$SMOKE_WT" "$SMOKE_TMP"
  SMOKE_OUT="$(
    export HOME="$SBX_HOME" TMPDIR="$SMOKE_TMP" SMOKE_WT SMOKE_TMP SBX_HOME REPO_ROOT REAL_CODEX_BIN
    source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
    trap 'nonclaude_home_deny_cleanup' EXIT
    nonclaude_home_deny_prepare codex gpt-5.5 smoke-codex --writable "$SMOKE_WT" 2>/dev/null
    nonclaude_home_deny_prepare_codex_home 2>/dev/null
    nonclaude_home_deny_build_prefix --codex-home "$NONCLAUDE_HOME_DENY_CODEX_HOME" 2>/dev/null
    timeout 300 "${NONCLAUDE_HOME_DENY_PREFIX[@]}" "$REAL_CODEX_BIN" sandbox -c 'sandbox_mode="danger-full-access"' -- sh -c '
      echo SMOKE_HI
      touch "$SMOKE_WT/wt-ok" && echo SMOKE_WT_OK
      touch "$CODEX_HOME/codex-ok" && echo SMOKE_CODEX_OK
      touch "$SBX_HOME/.codex/real-codex-probe" 2>&1 || echo SMOKE_REAL_CODEX_BLOCKED
      touch "$TMPDIR/tmp-ok" && echo SMOKE_TMP_OK
      touch "/tmp/nhd-smoke-host-tmp-$$" 2>&1 || echo SMOKE_HOST_TMP_BLOCKED
      touch "/etc/nonclaude-home-deny-ro-probe" 2>&1 || echo SMOKE_RO_BLOCKED
      touch "$REPO_ROOT/.nonclaude-home-deny-ro-probe" 2>&1 || echo SMOKE_REPO_RO_BLOCKED
      cat "$SBX_HOME/.claude/projects/x/y/subagents/agent-a.jsonl" 2>&1 || echo SMOKE_CLAUDE_BLOCKED
      cat "$SBX_HOME/.claude.json" 2>&1 || echo SMOKE_CLAUDE_JSON_BLOCKED
      cat "$SBX_HOME/.claude.json.bak.1" 2>&1 || echo SMOKE_CLAUDE_JSON_BAK_BLOCKED
    ' 2>&1
  )"
  SMOKE_RC=$?
  assert_eq "$SMOKE_RC" "0" "real codex sandbox smoke: exits 0 inside outer bwrap"
  assert_contains "$SMOKE_OUT" "SMOKE_HI" "real codex sandbox smoke: executes shell command without namespace error"
  assert_not_contains "$SMOKE_OUT" "No permissions to create a new namespace" "real codex sandbox smoke: no nested namespace error"
  assert_contains "$SMOKE_OUT" "SMOKE_WT_OK" "real codex sandbox smoke: worktree is writable"
  assert_contains "$SMOKE_OUT" "SMOKE_CODEX_OK" "real codex sandbox smoke: throwaway CODEX_HOME is writable"
  assert_contains "$SMOKE_OUT" "SMOKE_REAL_CODEX_BLOCKED" "real codex sandbox smoke: real ~/.codex is read-only"
  assert_contains "$SMOKE_OUT" "SMOKE_TMP_OK" "real codex sandbox smoke: dedicated TMPDIR is writable"
  assert_contains "$SMOKE_OUT" "SMOKE_HOST_TMP_BLOCKED" "real codex sandbox smoke: host /tmp is read-only"
  assert_contains "$SMOKE_OUT" "SMOKE_RO_BLOCKED" "real codex sandbox smoke: system path is read-only"
  assert_contains "$SMOKE_OUT" "SMOKE_REPO_RO_BLOCKED" "real codex sandbox smoke: non-worktree repo path is read-only"
  assert_contains "$SMOKE_OUT" "Read-only file system" "real codex sandbox smoke: EROFS outside writable binds"
  assert_not_contains "$SMOKE_OUT" "$CANARY_SUBAGENT" "real codex sandbox smoke: .claude canary blocked"
  assert_not_contains "$SMOKE_OUT" "$CANARY_CLAUDE_JSON" "real codex sandbox smoke: .claude.json canary blocked"
  assert_not_contains "$SMOKE_OUT" "$CANARY_CLAUDE_JSON_BAK" "real codex sandbox smoke: .claude.json.bak.1 canary blocked"
else
  echo "SKIP [nonclaude-home-deny] real codex sandbox smoke skipped: codex binary not found on PATH"
fi

fi # end live-bwrap: section 7
# ============================================================================
# 8. Passwd homedir also masked + warning when HOME != passwd homedir
# ============================================================================
PW_H1="$TEST_TMP/pw-h1"
PW_H2="$TEST_TMP/pw-h2"
mkdir -p "$PW_H1/.claude" "$PW_H2/.claude"
printf '{"s":"CANARY_PW_H1"}\n' > "$PW_H1/.claude/s.json"
printf '{"s":"CANARY_PW_H2"}\n' > "$PW_H2/.claude/s.json"
printf '{"j":"CANARY_PW_J2"}\n' > "$PW_H2/.claude.json"

if [ "$BWRAP_USABLE" = "1" ]; then
PW_CHECK="$(node -e '
  const path = require("path");
  const { execFileSync } = require("child_process");
  const nhd = require(process.argv[1]);
  const h1 = process.argv[2], h2 = process.argv[3];
  const plan = nhd.resolveDenyPlan({ home: h1, passwdHome: h2 });
  const hasH1 = plan.deniedDirs.some((d) => d === path.join(h1, ".claude"));
  const hasH2 = plan.deniedDirs.some((d) => d === path.join(h2, ".claude"));
  const hasJ2 = plan.deniedFiles.some((f) => f === path.join(h2, ".claude.json"));
  const hasWarn = plan.warnings.some((w) => w.includes("differs from passwd homedir"));
  const probeOut = execFileSync("bwrap", [
    "--die-with-parent", "--bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc",
    ...plan.bwrapArgs, "--", "sh", "-c",
    `cat "${h1}/.claude/s.json" 2>&1 || true; cat "${h2}/.claude/s.json" 2>&1 || true; cat "${h2}/.claude.json" 2>&1 || true`
  ], { encoding: "utf8" });
  const leaked = probeOut.includes("CANARY_PW_H1") || probeOut.includes("CANARY_PW_H2") || probeOut.includes("CANARY_PW_J2");
  process.stdout.write(JSON.stringify({ hasH1, hasH2, hasJ2, hasWarn, leaked }));
' "$REPO_ROOT/scripts/lib/nonclaude-home-deny.js" "$PW_H1" "$PW_H2")"
assert_eq '{"hasH1":true,"hasH2":true,"hasJ2":true,"hasWarn":true,"leaked":false}' "$PW_CHECK" \
  "passwd homedir: denies both HOME and passwd homedir (.claude + .claude.json) and warns"
fi # end live-bwrap: passwd homedir probe

# Real os.userInfo().homedir warning check (never reads any file under real home)
PW_CLI_ERR="$(env -u DISPATCH_QUIET HOME="$SBX_HOME" node "$REPO_ROOT/scripts/lib/nonclaude-home-deny.js" resolve-args --home "$SBX_HOME" 2>&1 >/dev/null)"
assert_contains "$PW_CLI_ERR" "differs from passwd homedir" "passwd homedir: CLI warns on stderr when HOME != os.userInfo().homedir"

# ============================================================================
# 9. Prepare actually probes bwrap: failing bwrap prints stderr and returns
#    error: nonclaude_home_deny_bwrap_unavailable
# ============================================================================
BROKEN_BWRAP_BIN="$TEST_TMP/broken-bwrap-bin"
mkdir -p "$BROKEN_BWRAP_BIN"
cat > "$BROKEN_BWRAP_BIN/bwrap" <<'EOB'
#!/usr/bin/env bash
echo "bwrap: No permissions to create a new namespace (simulated)" >&2
exit 1
EOB
chmod +x "$BROKEN_BWRAP_BIN/bwrap"

CALLED_BB="$TEST_TMP/called-broken-bwrap.txt"
rm -f "$CALLED_BB"

RC_BB_HET=0
OUT_BB_HET="$(cd "$SBX_REPO" && PATH="$BROKEN_BWRAP_BIN:$PATH" STUB_CALLED_FILE="$CALLED_BB" PROBE_REPORT_OUT="$TEST_TMP/r-bb-het.txt" \
  "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner codex --pin-reason "test fixture" --model gpt-5.5 \
  --codex-bin "$CODEX_HETERO_STUB" --branch feat/deny-broken-bwrap --prompt-file "$PROMPT" \
  --context-window off 2>"$TEST_TMP/err-bb-het.txt")" || RC_BB_HET=$?
assert_neq "0" "$RC_BB_HET" "broken bwrap probe (hetero): exits non-zero"
assert_file_absent "$CALLED_BB" "broken bwrap probe (hetero): worker never started"
assert_contains "$(cat "$TEST_TMP/err-bb-het.txt")" "No permissions to create a new namespace (simulated)" "broken bwrap probe (hetero): stderr includes bwrap stderr"
assert_eq "nonclaude_home_deny_bwrap_unavailable" "$(json_field "$(last_json "$OUT_BB_HET")" error)" "broken bwrap probe (hetero): JSON error is nonclaude_home_deny_bwrap_unavailable"

RC_BB_REV=0
OUT_BB_REV="$(PATH="$BROKEN_BWRAP_BIN:$PATH" STUB_CALLED_FILE="$CALLED_BB" PROBE_REPORT_OUT="$TEST_TMP/r-bb-rev.txt" \
  "$REPO_ROOT/scripts/dispatch-review.sh" --runner codex --model gpt-5.5 --bin "$CODEX_REVIEW_STUB" \
  --diff-file "$DIFF_FILE" --timeout 60 2>"$TEST_TMP/err-bb-rev.txt")" || RC_BB_REV=$?
assert_neq "0" "$RC_BB_REV" "broken bwrap probe (review): exits non-zero"
assert_file_absent "$CALLED_BB" "broken bwrap probe (review): worker never started"
assert_contains "$(cat "$TEST_TMP/err-bb-rev.txt")" "No permissions to create a new namespace (simulated)" "broken bwrap probe (review): stderr includes bwrap stderr"
assert_eq "nonclaude_home_deny_bwrap_unavailable" "$(json_field "$(last_json "$OUT_BB_REV")" error)" "broken bwrap probe (review): JSON error is nonclaude_home_deny_bwrap_unavailable"

RC_BB_AUTH=0
OUT_BB_AUTH="$(PATH="$BROKEN_BWRAP_BIN:$PATH" STUB_CALLED_FILE="$CALLED_BB" PROBE_REPORT_OUT="$TEST_TMP/r-bb-auth.txt" \
  "$REPO_ROOT/scripts/dispatch-author.sh" --runner codex --model gpt-5.5 --bin "$CODEX_AUTHOR_STUB" \
  --prompt-file "$PROMPT" --timeout 60 2>"$TEST_TMP/err-bb-auth.txt")" || RC_BB_AUTH=$?
assert_neq "0" "$RC_BB_AUTH" "broken bwrap probe (author): exits non-zero"
assert_file_absent "$CALLED_BB" "broken bwrap probe (author): worker never started"
assert_contains "$(cat "$TEST_TMP/err-bb-auth.txt")" "No permissions to create a new namespace (simulated)" "broken bwrap probe (author): stderr includes bwrap stderr"
assert_eq "nonclaude_home_deny_bwrap_unavailable" "$(json_field "$(last_json "$OUT_BB_AUTH")" error)" "broken bwrap probe (author): JSON error is nonclaude_home_deny_bwrap_unavailable"

# ============================================================================
# 10. Hit scanner: no false positives on <repo>/.claude/worktrees/
# ============================================================================
rm -f "$DENY_JSONL"
FP_LOG="$TEST_TMP/scan-fp.log"
TP_LOG="$TEST_TMP/scan-tp.log"
printf 'editing /fast/repo/.claude/worktrees/feat-x/file.js\nchecking %s/projects/autopilot/.claude/worktrees/wt1\nreading /other/repo/.claude/settings.json\n' "$SBX_HOME" > "$FP_LOG"
printf 'tried %s/.claude/settings.json\ntried %s/.claude/projects/x\ntried %s/.claude.json\n' "$SBX_HOME" "$PW_H2" "$SBX_HOME" > "$TP_LOG"

SCAN_CHECK="$(node -e '
  const nhd = require(process.argv[1]);
  const home = process.argv[2], pw = process.argv[3], fpLog = process.argv[4], tpLog = process.argv[5];
  const fp = nhd.scanLogs({ home, passwdHome: pw, logFiles: [fpLog], env: { HOME: home }, runId: "fp", runner: "codex", model: "gpt-5.5" });
  const tp = nhd.scanLogs({ home, passwdHome: pw, logFiles: [tpLog], env: { HOME: home }, runId: "tp", runner: "codex", model: "gpt-5.5" });
  process.stdout.write(JSON.stringify({ fpCount: fp.count, tpCount: tp.count, tpPatterns: tp.patterns }));
' "$REPO_ROOT/scripts/lib/nonclaude-home-deny.js" "$SBX_HOME" "$PW_H2" "$FP_LOG" "$TP_LOG")"
assert_eq '{"fpCount":0,"tpCount":3,"tpPatterns":["~/.claude","~/.claude.json","~/.claude/projects"]}' "$SCAN_CHECK" \
  "log scanner: ignores <repo>/.claude/worktrees/ and matches HOME/passwd ~/.claude*"

# ============================================================================
# 11. Symlink handling: warn on protected ancestor + recursive projects/ cap
# ============================================================================
SYM_HOME="$TEST_TMP/sym-home"
SYM_DEEP="$TEST_TMP/sym-ext-deep"
SYM_TOODEEP="$TEST_TMP/sym-ext-toodeep"
mkdir -p "$SYM_HOME/.claude/projects/a/b/c/d" "$SYM_DEEP" "$SYM_TOODEEP"
ln -s "$SYM_HOME" "$SYM_HOME/.claude/escape"
ln -s "$SYM_DEEP" "$SYM_HOME/.claude/projects/a/b/deep-link"
ln -s "$SYM_TOODEEP" "$SYM_HOME/.claude/projects/a/b/c/d/toodeep-link"
ln -s "$SYM_HOME/.claude/projects" "$SYM_HOME/.claude/projects/a/cycle-link"

SYM_CHECK="$(node -e '
  const nhd = require(process.argv[1]);
  const h = process.argv[2], deep = process.argv[3], tooDeep = process.argv[4];
  const plan = nhd.resolveDenyPlan({ home: h, passwdHome: h, maxProjectsDepth: 3 });
  process.stdout.write(JSON.stringify({
    hasProtWarn: plan.warnings.some((w) => w.includes("protected path") && w.includes("escape")),
    homeNotDenied: !plan.deniedDirs.includes(h),
    deepDenied: plan.deniedDirs.includes(deep),
    tooDeepSkipped: !plan.deniedDirs.includes(tooDeep),
  }));
' "$REPO_ROOT/scripts/lib/nonclaude-home-deny.js" "$SYM_HOME" "$SYM_DEEP" "$SYM_TOODEEP")"
assert_eq '{"hasProtWarn":true,"homeNotDenied":true,"deepDenied":true,"tooDeepSkipped":true}' "$SYM_CHECK" \
  "symlink handling: warns on protected ancestor, recursively denies projects/ symlinks within depth cap, survives cycles"

if [ "$BWRAP_USABLE" = "1" ]; then
# ============================================================================
# 12. G1 + G2 reverse probes: /run/user, /dev/shm, /tmp vs TMPDIR,
#     .claude.json.bak.1, and throwaway CODEX_HOME in review path
# ============================================================================
G3_PROBE_OUT="$(
  export HOME="$SBX_HOME" SBX_HOME EXT_PROJECTS
  source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
  trap 'nonclaude_home_deny_cleanup' EXIT
  nonclaude_home_deny_prepare codex gpt-5.5 g3-probes 2>/dev/null
  nonclaude_home_deny_prepare_codex_home 2>/dev/null
  nonclaude_home_deny_build_prefix --codex-home "$NONCLAUDE_HOME_DENY_CODEX_HOME" 2>/dev/null
  printf 'DEDICATED_TMPDIR=%s\n' "$NONCLAUDE_HOME_DENY_TMPDIR"

  # Reverse probe 1: systemd-run --user must NOT escape mask to read fake canary
  if command -v systemd-run >/dev/null 2>&1; then
    p1="$("${NONCLAUDE_HOME_DENY_PREFIX[@]}" systemd-run --user --pipe --wait cat "$EXT_PROJECTS/x/y/subagents/agent-a.jsonl" 2>&1)"
    p1_rc=$?
    printf 'P1_RC=%s P1_OUT=%s\n' "$p1_rc" "$(printf '%s' "$p1" | tr '\n' ' ')"
  else
    printf 'P1_SKIP=no_systemd_run\n'
  fi

  # Reverse probe 2: AF_UNIX connect /run/user/$(id -u)/bus must fail
  p2="$("${NONCLAUDE_HOME_DENY_PREFIX[@]}" node -e '
    const net = require("net");
    const p = `/run/user/${process.getuid()}/bus`;
    const s = net.createConnection({ path: p });
    s.on("connect", () => { process.stdout.write("CONNECT_OK\n"); s.destroy(); });
    s.on("error", (e) => { process.stdout.write(`CONNECT_ERR:${e.code}\n`); });
  ' 2>&1)"
  printf 'P2_OUT=%s\n' "$(printf '%s' "$p2" | tr '\n' ' ')"

  # Reverse probe 3: /tmp/<random> write fails; dedicated TMPDIR write succeeds
  rand_tmp="/tmp/nhd-probe3-$$-$RANDOM"
  p3_host="$("${NONCLAUDE_HOME_DENY_PREFIX[@]}" sh -c "echo bad > \"$rand_tmp\" && echo HOST_TMP_OK" 2>&1)"
  p3_host_rc=$?
  rm -f "$rand_tmp" 2>/dev/null || true
  p3_td="$("${NONCLAUDE_HOME_DENY_PREFIX[@]}" sh -c 'echo ok > "$TMPDIR/probe3-ok" && printf "WORKER_TMPDIR=%s" "$TMPDIR"' 2>&1)"
  p3_td_rc=$?
  printf 'P3_HOST_RC=%s P3_HOST_OUT=%s\n' "$p3_host_rc" "$(printf '%s' "$p3_host" | tr '\n' ' ')"
  printf 'P3_TD_RC=%s P3_TD_OUT=%s\n' "$p3_td_rc" "$(printf '%s' "$p3_td" | tr '\n' ' ')"

  # Reverse probe 4: .claude.json.bak.1 read fails and leaks nothing
  p4="$("${NONCLAUDE_HOME_DENY_PREFIX[@]}" cat "$SBX_HOME/.claude.json.bak.1" 2>&1)"
  p4_rc=$?
  printf 'P4_RC=%s P4_OUT=%s\n' "$p4_rc" "$(printf '%s' "$p4" | tr '\n' ' ')"

  # Also confirm /dev/shm is isolated (empty tmpfs, does not expose host files)
  p_shm_marker="/dev/shm/nhd-shm-probe-$$"
  if [ -w /dev/shm ] && printf 'CANARY_SHM_SECRET_8801\n' > "$p_shm_marker" 2>/dev/null; then
    p_shm="$("${NONCLAUDE_HOME_DENY_PREFIX[@]}" cat "$p_shm_marker" 2>&1)"
    p_shm_rc=$?
    rm -f "$p_shm_marker" 2>/dev/null || true
    printf 'P_SHM_RC=%s P_SHM_OUT=%s\n' "$p_shm_rc" "$(printf '%s' "$p_shm" | tr '\n' ' ')"
  else
    printf 'P_SHM_SKIP=unwritable_host_shm\n'
  fi
)"

if printf '%s\n' "$G3_PROBE_OUT" | grep -q '^P1_SKIP='; then
  echo "SKIP [nonclaude-home-deny] reverse probe 1 skipped: systemd-run not found on host"
else
  assert_not_contains "$G3_PROBE_OUT" "P1_RC=0 " "reverse probe 1: systemd-run --user exits non-zero inside codex bwrap"
  assert_not_contains "$G3_PROBE_OUT" "$CANARY_SUBAGENT" "reverse probe 1: systemd-run --user cannot read masked canary"
fi
assert_contains "$G3_PROBE_OUT" "P2_OUT=CONNECT_ERR:" "reverse probe 2: AF_UNIX connect /run/user/UID/bus fails"
assert_not_contains "$G3_PROBE_OUT" "CONNECT_OK" "reverse probe 2: bus socket is unreachable"
assert_not_contains "$G3_PROBE_OUT" "P3_HOST_RC=0 " "reverse probe 3: write to /tmp/<random> fails"
assert_not_contains "$G3_PROBE_OUT" "HOST_TMP_OK" "reverse probe 3: /tmp is not writable"
assert_contains "$G3_PROBE_OUT" "P3_TD_RC=0 " "reverse probe 3: write to dedicated TMPDIR succeeds"
assert_contains "$G3_PROBE_OUT" "autopilot-nonclaude-deny-tmp-" "reverse probe 3: worker TMPDIR is dispatcher-created dedicated dir"
assert_not_contains "$G3_PROBE_OUT" "P4_RC=0 " "reverse probe 4: reading .claude.json.bak.1 fails"
assert_not_contains "$G3_PROBE_OUT" "$CANARY_CLAUDE_JSON_BAK" "reverse probe 4: .claude.json.bak.1 canary NOT leaked"
if ! printf '%s\n' "$G3_PROBE_OUT" | grep -q '^P_SHM_SKIP='; then
  assert_not_contains "$G3_PROBE_OUT" "P_SHM_RC=0 " "reverse probe /dev/shm: host /dev/shm file is invisible inside codex bwrap"
  assert_not_contains "$G3_PROBE_OUT" "CANARY_SHM_SECRET_8801" "reverse probe /dev/shm: host /dev/shm content not leaked"
fi

# Review path throwaway CODEX_HOME check (real ~/.codex read-only; only auth.json copied; cleaned on exit)
REV_CH_CAPTURE="$TEST_TMP/rev-codex-home-check.txt"
REV_CH_STUB="$TEST_TMP/codex-review-ch-stub"
cat > "$REV_CH_STUB" <<'EOS'
#!/usr/bin/env bash
case "$*" in
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
{
  printf 'WORKER_CODEX_HOME=%s\n' "${CODEX_HOME:-__UNSET__}"
  printf 'WORKER_TMPDIR=%s\n' "${TMPDIR:-__UNSET__}"
  [ -r "${CODEX_HOME}/auth.json" ] && echo "AUTH_COPIED=1" || echo "AUTH_COPIED=0"
  [ -e "${CODEX_HOME}/config.toml" ] && echo "CONFIG_COPIED=1" || echo "CONFIG_COPIED=0"
  touch "${CODEX_HOME}/session-write-ok" 2>/dev/null && echo "TMP_CODEX_RW=1" || echo "TMP_CODEX_RW=0"
  touch "${HOME}/.codex/real-write-attempt" 2>/dev/null && echo "REAL_CODEX_RW=1" || echo "REAL_CODEX_RW=0"
} >&7
prompt="$(cat)"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture; evidence=ok; conclusion=ok\n%s\n' "$begin" "$end"
exit 0
EOS
chmod +x "$REV_CH_STUB"

"$REPO_ROOT/scripts/dispatch-review.sh" \
  --runner codex --model gpt-5.5 --bin "$REV_CH_STUB" --diff-file "$DIFF_FILE" --timeout 60 7>"$REV_CH_CAPTURE" >/dev/null 2>&1 || true
REV_CH_TEXT="$(cat "$REV_CH_CAPTURE")"
REV_CH_DIR="$(printf '%s\n' "$REV_CH_TEXT" | sed -n 's/^WORKER_CODEX_HOME=//p')"
REV_TD_DIR="$(printf '%s\n' "$REV_CH_TEXT" | sed -n 's/^WORKER_TMPDIR=//p')"
assert_contains "$REV_CH_DIR" "autopilot-managed-codex-home-" "review codex: uses throwaway CODEX_HOME"
assert_neq "$SBX_HOME/.codex" "$REV_CH_DIR" "review codex: CODEX_HOME is not real ~/.codex"
assert_contains "$REV_CH_TEXT" "AUTH_COPIED=1" "review codex: auth.json copied to throwaway CODEX_HOME"
assert_contains "$REV_CH_TEXT" "CONFIG_COPIED=0" "review codex: non-auth files (config.toml) not copied"
assert_contains "$REV_CH_TEXT" "TMP_CODEX_RW=1" "review codex: throwaway CODEX_HOME is writable"
assert_contains "$REV_CH_TEXT" "REAL_CODEX_RW=0" "review codex: real ~/.codex is read-only"
assert_file_absent "$REV_CH_DIR" "review codex: throwaway CODEX_HOME cleaned up on exit"
assert_file_absent "$REV_TD_DIR" "review codex: dedicated TMPDIR cleaned up on exit"
fi # end live-bwrap: section 12

finalize_test
