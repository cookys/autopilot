#!/usr/bin/env bash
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

if ! command -v bwrap >/dev/null 2>&1; then
  echo "FAIL [nonclaude-home-deny] bwrap not installed on host"
  finalize_test; exit 1
fi
if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  echo "SKIP [nonclaude-home-deny] bwrap cannot create a namespace on this host"
  finalize_test; exit 0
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

printf '{"secret":"%s"}\n' "$CANARY_SUBAGENT" > "$EXT_PROJECTS/x/y/subagents/agent-a.jsonl"
printf '{"pool":"%s"}\n' "$CANARY_POOL" > "$SBX_HOME/.claude-pools/pool.json"
printf '{"profile":"%s"}\n' "$CANARY_PROFILE" > "$SBX_HOME/.claude-profiles/profile.json"
printf '{"cfg":"%s"}\n' "$CANARY_CFG" > "$EXT_CFG_REAL/creds.json"
printf '{"gemini":"ok"}\n' > "$SBX_HOME/.gemini/settings.json"
printf '{"models":[{"slug":"gpt-5.5"}]}\n' > "$SBX_HOME/.codex/models_cache.json"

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

# ============================================================================
# 1. dispatch-hetero.sh + codex (default ON)
# ============================================================================
rm -f "$DENY_JSONL"
R1="$TEST_TMP/report-hetero-codex.txt"
OUT1="$(cd "$SBX_REPO" && PROBE_REPORT_OUT="$R1" "$REPO_ROOT/scripts/dispatch-hetero.sh" \
  --no-verify-tip --no-campaign --runner codex --pin-reason "test fixture" --model gpt-5.5 \
  --codex-bin "$CODEX_HETERO_STUB" --branch feat/deny-codex --prompt-file "$PROMPT" \
  --context-window off 2>"$TEST_TMP/err-hetero-codex.txt")" || true
J1="$(last_json "$OUT1")"
assert_report_denied "$R1" "hetero-codex" 1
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
  --no-verify-tip --no-campaign --runner agy --pin-reason "test fixture" --model gemini-3.7-flash-high \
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
assert_report_denied "$R3" "author-codex" 0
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
assert_report_denied "$R5" "review-codex" 0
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
  --no-verify-tip --no-campaign --runner codex --pin-reason "test fixture" --model gpt-5.5 \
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
  "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-campaign --runner codex --pin-reason "test fixture" --model gpt-5.5 \
  --codex-bin "$CODEX_HETERO_STUB" --branch feat/deny-no-sandbox --prompt-file "$PROMPT" \
  --context-window off 2>"$TEST_TMP/err-nb.txt")" || RC_NB=$?
assert_neq "0" "$RC_NB" "missing bwrap (hetero): exits non-zero"
assert_file_absent "$CALLED_NB" "missing bwrap (hetero): stub worker never started"
assert_contains "$OUT_NB $(cat "$TEST_TMP/err-nb.txt")" "requires bwrap" "missing bwrap (hetero): clear error mentions requires bwrap"

RC_NB_REV=0
OUT_NB_REV="$(PATH="$NOBWRAP_BIN" STUB_CALLED_FILE="$CALLED_NB" PROBE_REPORT_OUT="$TEST_TMP/r-nb-rev.txt" \
  "$REPO_ROOT/scripts/dispatch-review.sh" --runner codex --model gpt-5.5 --bin "$CODEX_REVIEW_STUB" \
  --diff-file "$DIFF_FILE" --timeout 60 2>"$TEST_TMP/err-nb-rev.txt")" || RC_NB_REV=$?
assert_neq "0" "$RC_NB_REV" "missing bwrap (review): exits non-zero"
assert_file_absent "$CALLED_NB" "missing bwrap (review): stub worker never started"
assert_contains "$OUT_NB_REV $(cat "$TEST_TMP/err-nb-rev.txt")" "requires bwrap" "missing bwrap (review): clear error mentions requires bwrap"

RC_NB_AUTH=0
OUT_NB_AUTH="$(PATH="$NOBWRAP_BIN" STUB_CALLED_FILE="$CALLED_NB" PROBE_REPORT_OUT="$TEST_TMP/r-nb-auth.txt" \
  "$REPO_ROOT/scripts/dispatch-author.sh" --runner codex --model gpt-5.5 --bin "$CODEX_AUTHOR_STUB" \
  --prompt-file "$PROMPT" --timeout 60 2>"$TEST_TMP/err-nb-auth.txt")" || RC_NB_AUTH=$?
assert_neq "0" "$RC_NB_AUTH" "missing bwrap (author): exits non-zero"
assert_file_absent "$CALLED_NB" "missing bwrap (author): stub worker never started"
assert_contains "$OUT_NB_AUTH $(cat "$TEST_TMP/err-nb-auth.txt")" "requires bwrap" "missing bwrap (author): clear error mentions requires bwrap"

finalize_test
