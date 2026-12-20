# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
# Shared suite for backlog bundle hooks-live-state-misc. Append-only per row.
# RED at 95d4a7de9: chrome + complete block and chrome + truncated block FAIL precondition_failed (missing MINIMAX_API_KEY) when endpoints.env is absent under a temp HOME.
set -u

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SELF_DIR/../.." && pwd)"
HOOK="$REPO_ROOT/hooks/context-budget.js"
# The hook reads ~/.autopilot/config.json context_budget; a host with its own tiers (t2 300000)
# turned the 160k T2 cases into T1. Env beats config, so pin the defaults these cases assume.
export AUTOPILOT_CONTEXT_BUDGET_T1=100000 AUTOPILOT_CONTEXT_BUDGET_T2=150000 AUTOPILOT_CONTEXT_BUDGET_STEP=50000
unset AUTOPILOT_CONTEXT_BUDGET_MODE

# Contain every temp file the scripts under test create (dispatch-review logs, the
# autopilot-dispatch-runs manifest dir, ...): they used to land in the real ${TMPDIR}.
SUITE_TMPDIR="$(mktemp -d "${TMPDIR:-/tmp}/autopilot-test-hooks-live-state-misc-XXXXXX")"
# G37: never consult the real account registry (a wired caller reads it); this path does not exist
export AUTOPILOT_ACCOUNTS_DIR="$SUITE_TMPDIR/no-accounts"
export AUTOPILOT_MANAGED_SETTINGS_FILE="$SUITE_TMPDIR/.no-managed-settings.json"  # isolate from a host /etc/claude-code
trap 'rm -rf "$SUITE_TMPDIR"' EXIT
export TMPDIR="$SUITE_TMPDIR"

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); printf 'ok — %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf 'FAIL — %s\n' "$1"; }

# assert_r12_context_budget_no_mo
# Row 12: no live file. Transcript `message.model` is not a window source
# ([1m] is live-file-only). Documented limitation, not a fabricated env/parser.
#
# # RED at cc404356: FAIL — wrapper documents transcript message.model has no [1m] window signal
assert_r12_context_budget_no_mo() {
  if grep -q 'message.model' "$HOOK" && grep -q '\[1m\]' "$HOOK"; then
    ok "wrapper documents transcript message.model has no [1m] window signal"
  else
    bad "wrapper documents transcript message.model has no [1m] window signal"
  fi
  if grep -qE 'CLAUDE_[A-Z0-9_]*WINDOW' "$HOOK"; then
    bad "must not invent a CLAUDE_* window env var"
  else
    ok "no fabricated CLAUDE_* window env var"
  fi

  local TMP SID LIVE TRANSCRIPT PAYLOAD RC ERR
  TMP="$(mktemp -d "/dev/shm/r12-context-budget-no-mo-XXXXXX")"
  SID="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
  LIVE="$TMP/live"
  mkdir -p "$LIVE/context" "$TMP/state"
  TRANSCRIPT="$TMP/transcript.jsonl"
  # Real Claude JSONL shape: message.model has no [1m] even on 1M sessions.
  printf '%s\n' \
    '{"timestamp":"2026-09-21T00:00:00.000Z","message":{"model":"claude-opus-5","usage":{"input_tokens":2,"cache_read_input_tokens":160000,"cache_creation_input_tokens":411,"output_tokens":10}}}' \
    > "$TRANSCRIPT"
  PAYLOAD="{\"transcript_path\":\"$TRANSCRIPT\",\"session_id\":\"$SID\"}"
  export AUTOPILOT_LIVE_DIR="$LIVE"
  export AUTOPILOT_CONTEXT_BUDGET_DIR="$TMP/state"
  export CLAUDE_CODE_SESSION_ID="$SID"
  printf '%s' "$PAYLOAD" | node "$HOOK" 2>"$TMP/err.txt"
  RC=$?
  ERR="$(cat "$TMP/err.txt")"
  rm -rf "$TMP"
  # 160k is past unscaled T2 (150k) and still under 200k, so the ratchet path fires.
  case "$ERR" in
    *"Context budget T2"*)
      ok "no-live-file path still ratchets off observed tokens (T2 at 160k)" ;;
    *)
      bad "expected T2 on no-live-file 160k usage, got rc=$RC stderr=[$ERR]" ;;
  esac
}

assert_r12_context_budget_no_mo

# assert_r59_foreman_model_is_har
# Row 59: level-front-door.md must keep `--tree --role sub-orchestrator` but must
# not frame its model as a fixed `(→ opus)`. TREE_DEFAULTS opus is the table
# default; a project routing-config override wins (same file § Dispatching the
# foreman).
assert_r59_foreman_model_is_har() {
  local DOC="$REPO_ROOT/skills/ceo-agent/references/level-front-door.md"
  local RESOLVE_LINE
  RESOLVE_LINE="$(grep -n 'resolve-dispatch.sh --tree --role sub-orchestrator' "$DOC" | head -1)"
  if [ -z "$RESOLVE_LINE" ]; then
    bad "must keep resolve-dispatch.sh --tree --role sub-orchestrator instruction"
  else
    ok "keeps --tree --role sub-orchestrator instruction (${RESOLVE_LINE%%:*})"
  fi
  if echo "$RESOLVE_LINE" | grep -qE '\(→[[:space:]]*`?opus`?\)'; then
    bad "absolute (→ opus) framing still on resolve-dispatch instruction"
  else
    ok "no absolute (→ opus) framing on resolve-dispatch instruction"
  fi
  if grep -q 'TREE_DEFAULTS' "$DOC" && grep -qiE 'routing-config override' "$DOC"; then
    ok "role-table TREE_DEFAULTS opus + project routing-config override documented"
  else
    bad "must cite TREE_DEFAULTS default and routing-config override"
  fi
}

assert_r59_foreman_model_is_har

# assert_r79_cc_shim_framing_chro
# Row 79: generate_session_title chrome prepends an exact unrecognized_model
# line ahead of an intact wrapped block. Launch-env
# CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT (v2.34.7) does not
# cover this sub-call; claude --help has no session-title disable. Locator
# skips that one line by exact match; truncated blocks stay no_verdict.
assert_r79_cc_shim_framing_chro() {
  local SCRIPT="$REPO_ROOT/scripts/dispatch-review.sh"
  local CHROME='[claude-code:unrecognized_model] {"query_source":"generate_session_title"}'
  if grep -qF "$CHROME" "$SCRIPT"; then
    ok "locator names generate_session_title chrome by exact string"
  else
    bad "locator names generate_session_title chrome by exact string"
  fi
  if grep -q 'claude --help' "$SCRIPT" && grep -q 'generate_session_title' "$SCRIPT"; then
    ok "documents why launch-env cannot disable session-title generation"
  else
    bad "documents why launch-env cannot disable session-title generation"
  fi

  local TMP LIVE STUB DIFF OUT RC ERR LEDGER ROWS NEG_XDG
  TMP="$(mktemp -d "/dev/shm/r79-cc-shim-framing-XXXXXX")"
  # BL-0429: dispatch-usage.js appends to resolveLiveDir(); without AUTOPILOT_LIVE_DIR
  # that is $XDG_RUNTIME_DIR/autopilot (the host ledger). Pin a suite-owned live dir.
  LIVE="$TMP/live"
  mkdir -m 0700 "$LIVE"
  DIFF="$TMP/d.diff"
  printf '+def f(): return x[::1]\n' > "$DIFF"
  STUB="$TMP/stub"
  cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
set +eu
PROMPT="$(cat || true)"
begin="$(printf '%s\n' "$PROMPT" | grep -E '^<<<AUTOPILOT-REVIEW-[0-9a-f]{32}>>>$' | head -n 1)"
end="$(printf '%s\n' "$PROMPT" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -n 1)"
printf '%s\n' '[claude-code:unrecognized_model] {"query_source":"generate_session_title"}'
printf '%s\n' "$begin"
printf '%s\n' "VERDICT: FIX-THEN-SHIP"
printf '%s\n' "FINDINGS: the slice does not reverse"
if [ "${R79_TRUNCATE:-0}" != 1 ]; then
  printf '%s\n' "$end"
fi
exit 0
EOF
  chmod +x "$STUB"

  OUT="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID \
    AUTOPILOT_LIVE_DIR="$LIVE" AUTOPILOT_STATE_DIR="$LIVE" \
    AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
    MINIMAX_API_KEY=test-dummy AUTOPILOT_ENDPOINTS_ENV=/nonexistent \
    "$SCRIPT" --runner cc-shim --model MiniMax-M3 --endpoint minimax \
    --diff-file "$DIFF" --bin "$STUB" 2>/dev/null)"
  RC=$?
  ERR="$(printf '%s' "$OUT" | sed -n 's/.*"error": "\([^"]*\)".*/\1/p')"
  if [ "$RC" -eq 0 ] && grep -q '"status": "reviewed"' <<<"$OUT"; then
    ok "chrome + complete block parses to reviewed (rc=$RC)"
  else
    bad "chrome + complete block expected reviewed, got rc=$RC status-line=[$OUT] reason=[$ERR]"
  fi

  OUT="$(env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID \
    AUTOPILOT_LIVE_DIR="$LIVE" AUTOPILOT_STATE_DIR="$LIVE" \
    AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
    MINIMAX_API_KEY=test-dummy AUTOPILOT_ENDPOINTS_ENV=/nonexistent \
    R79_TRUNCATE=1 "$SCRIPT" --runner cc-shim --model MiniMax-M3 --endpoint minimax \
    --diff-file "$DIFF" --bin "$STUB" 2>/dev/null)"
  RC=$?
  ERR="$(printf '%s' "$OUT" | sed -n 's/.*"error": "\([^"]*\)".*/\1/p')"
  if [ "$RC" -eq 1 ] && grep -q '"status": "no_verdict"' <<<"$OUT"; then
    ok "chrome + truncated block stays no_verdict (rc=$RC reason=[$ERR])"
  else
    bad "chrome + truncated block expected no_verdict, got rc=$RC out=[$OUT]"
  fi

  # Guard (BL-0429): after the two dispatches the usage ledger is under LIVE and
  # carries this suite's MiniMax-M3 / cc-shim / minimax rows (2 running + reviewed + no_verdict).
  LEDGER="$(echo "$LIVE"/dispatch-usage-*.jsonl)"
  if [ -f "$LEDGER" ]; then
    ROWS="$(grep -c '"model":"MiniMax-M3"' "$LEDGER" 2>/dev/null || echo 0)"
    if [ "$ROWS" -ge 4 ] && grep -q '"runner":"cc-shim"' "$LEDGER" && grep -q '"account":"minimax"' "$LEDGER"; then
      ok "usage ledger under suite live dir has this suite's MiniMax-M3 rows (n=$ROWS)"
    else
      bad "usage ledger under suite live dir missing MiniMax-M3/cc-shim/minimax rows (n=$ROWS file=$LEDGER)"
    fi
  else
    bad "usage ledger missing under suite live dir $LIVE"
  fi

  # Negative control: drop the AUTOPILOT_LIVE_DIR redirect; point XDG at a throwaway
  # tmpfs so the host ledger is never touched. The suite LIVE stays empty → the
  # guard above would be red. Then restore is the earlier redirected runs.
  rm -f "$LIVE"/dispatch-usage-*.jsonl
  NEG_XDG="$(mktemp -d "/dev/shm/r79-neg-xdg-XXXXXX")"
  chmod 700 "$NEG_XDG"
  env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u AUTOPILOT_LIVE_DIR -u AUTOPILOT_STATE_DIR \
    XDG_RUNTIME_DIR="$NEG_XDG" XDG_STATE_HOME="$NEG_XDG" \
    AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 \
    MINIMAX_API_KEY=test-dummy AUTOPILOT_ENDPOINTS_ENV=/nonexistent \
    "$SCRIPT" --runner cc-shim --model MiniMax-M3 --endpoint minimax \
    --diff-file "$DIFF" --bin "$STUB" >/dev/null 2>&1 || true
  if ! compgen -G "$LIVE/dispatch-usage-*.jsonl" >/dev/null; then
    ok "negative control: without AUTOPILOT_LIVE_DIR redirect the suite live dir stays empty"
  else
    bad "negative control: suite live dir gained a ledger without redirect"
  fi
  if compgen -G "$NEG_XDG/autopilot/dispatch-usage-*.jsonl" >/dev/null; then
    ok "negative control: rows landed under throwaway XDG (proves guard would be red)"
  else
    bad "negative control: expected ledger under throwaway XDG_RUNTIME_DIR/autopilot"
  fi
  rm -rf "$NEG_XDG" "$TMP"
}

assert_r79_cc_shim_framing_chro

# assert_r132_live_state_base_on_w
# Row 132: resolveLiveDir() must not accept a pre-existing ram-backed base that
# is a symlink. Any group/other bits under a private parent are chmod'd to 0700
# and accepted (including 0777). Non-private-parent leftovers stay rejected.
# Absent dirs are mkdirSync(mode 0o700).
#
# # RED before fix: world-writable and symlink AUTOPILOT_LIVE_DIR overrides were
# accepted as source=override (recorded 2026-09-21 on this worktree).
assert_r132_live_state_base_on_w() {
  local LIB="$REPO_ROOT/scripts/lib/live-state-dir.js"
  local TMP WORLD LINK GOOD GROUP MISSING
  TMP="$(mktemp -d "/dev/shm/r132-live-state-base-XXXXXX")"
  WORLD="$TMP/world"
  LINK="$TMP/link"
  GOOD="$TMP/good"
  GROUP="$TMP/group"
  MISSING="$TMP/created"
  mkdir "$WORLD"
  chmod 0777 "$WORLD"
  ln -s "$WORLD" "$LINK"
  mkdir -m 0700 "$GOOD"
  mkdir -m 0750 "$GROUP"

  local probe
  probe="$(cat <<'EOF'
const { resolveLiveDir } = require(process.argv[1]);
const dir = process.argv[2];
const r = resolveLiveDir({
  env: { AUTOPILOT_LIVE_DIR: dir },
  warn: () => {},
});
process.stdout.write(JSON.stringify({ source: r.source, base: r.base }));
EOF
)"

  run_probe() {
    node -e "$probe" "$LIB" "$1"
  }

  local OUT
  OUT="$(run_probe "$WORLD")"
  MODE="$(stat -c '%a' "$WORLD" 2>/dev/null || echo missing)"
  if grep -q '"source":"override"' <<<"$OUT" && grep -qF "$WORLD" <<<"$OUT" && [ "$MODE" = "700" ]; then
    ok "0o777 under private parent tightened to 0700 and accepted (got $OUT)"
  else
    bad "0o777 candidate expected chmod-accept override mode 700, mode=$MODE out=$OUT"
  fi

  OUT="$(run_probe "$LINK")"
  if grep -q '"source":"override"' <<<"$OUT"; then
    bad "symlink candidate must be rejected, got $OUT"
  else
    ok "symlink candidate rejected (got $OUT)"
  fi

  OUT="$(run_probe "$GROUP")"
  MODE="$(stat -c '%a' "$GROUP" 2>/dev/null || echo missing)"
  if grep -q '"source":"override"' <<<"$OUT" && grep -qF "$GROUP" <<<"$OUT" && [ "$MODE" = "700" ]; then
    ok "0o750 candidate tightened to 0700 and accepted (private parent) (got $OUT)"
  else
    bad "0o750 candidate expected chmod-accept override mode 700, mode=$MODE out=$OUT"
  fi

  OUT="$(run_probe "$GOOD")"
  if grep -q '"source":"override"' <<<"$OUT" && grep -qF "$GOOD" <<<"$OUT"; then
    ok "mode 0700 candidate accepted as override"
  else
    bad "mode 0700 candidate expected override, got $OUT"
  fi

  OUT="$(run_probe "$MISSING")"
  local MODE
  MODE="$(stat -c '%a' "$MISSING" 2>/dev/null || echo missing)"
  if [ -d "$MISSING" ] && [ "$MODE" = "700" ] && grep -q '"source":"override"' <<<"$OUT"; then
    ok "absent candidate created mode 0700 and accepted"
  else
    bad "absent candidate expected mkdir 0700 override, mode=$MODE out=$OUT"
  fi

  rm -rf "$TMP"
}

assert_r132_live_state_base_on_w

# assert_r133_live_state_dir_lefto
# Row 133: fstypeViaFindmnt must scan every findmnt -T FSTYPE row (prefer RAM);
# fstypeViaProcMounts must unescape \040 \011 \012 \134 in one pass.
#
# # RED 2026-09-21 on this worktree: multi-row findmnt with only row 2 tmpfs
# resolved to ssd-fallback (first row only). /proc/mounts \011 mountpoint
# also ssd-fallback (\040-only unescape).
assert_r133_live_state_dir_lefto() {
  local LIB="$REPO_ROOT/scripts/lib/live-state-dir.js"
  local TMP CAND TABDIR NLDIR PROC
  TMP="$(mktemp -d "/dev/shm/r133-live-state-dir-XXXXXX")"
  CAND="$TMP/cand"
  mkdir -m 0700 "$CAND"

  local OUT RC
  OUT="$(node -e '
const { resolveLiveDir } = require(process.argv[1]);
const dir = process.argv[2];
const r = resolveLiveDir({
  env: { AUTOPILOT_LIVE_DIR: dir },
  execFile: () => "ext4\ntmpfs\n",
  warn: () => {},
});
process.stdout.write(JSON.stringify({ source: r.source, base: r.base }));
' "$LIB" "$CAND")"
  if grep -q '"source":"override"' <<<"$OUT" && grep -qF "$CAND" <<<"$OUT"; then
    ok "multi-row findmnt prefers RAM fstype on row 2 (got $OUT)"
  else
    bad "multi-row findmnt expected override, got $OUT"
  fi

  TABDIR="$TMP/foo"$'\t'"bar"
  NLDIR="$TMP/foo"$'\n'"baz"
  mkdir -m 0700 "$TABDIR"
  mkdir -m 0700 "$NLDIR"
  PROC="$TMP/mounts"
  {
    printf 'tmpfs %s tmpfs rw 0 0\n' "${TABDIR//$'\t'/\\011}"
    printf 'tmpfs %s tmpfs rw 0 0\n' "${NLDIR//$'\n'/\\012}"
  } > "$PROC"

  run_proc() {
    node -e '
const { resolveLiveDir } = require(process.argv[1]);
const dir = process.argv[2];
const proc = process.argv[3];
const { execFileSync } = require("child_process");
const env = { ...process.env, PATH: "/nonexistent-bin-dir" };
const r = resolveLiveDir({
  env: { AUTOPILOT_LIVE_DIR: dir },
  execFile: (file, args, opts) => execFileSync(file, args, { ...opts, env }),
  procMountsPath: proc,
  warn: () => {},
});
process.stdout.write(JSON.stringify({ source: r.source, base: r.base }));
' "$LIB" "$1" "$PROC"
  }

  OUT="$(run_proc "$TABDIR")"
  if grep -q '"source":"override"' <<<"$OUT"; then
    ok "proc mounts unescapes \011 tab mountpoint (got $OUT)"
  else
    bad "tab-escaped mountpoint expected override, got $OUT"
  fi

  OUT="$(run_proc "$NLDIR")"
  if grep -q '"source":"override"' <<<"$OUT"; then
    ok "proc mounts unescapes \012 newline mountpoint (got $OUT)"
  else
    bad "newline-escaped mountpoint expected override, got $OUT"
  fi

  rm -rf "$TMP"
}

assert_r133_live_state_dir_lefto

# assert_r139_depth0_delegate_gate
# Row 139: header must cite the P3.1 frozen-plan matcher delta (+Bash vs
# WebFetch|WebSearch|Read|Grep|Glob|Agent|Skill|Task only).
#
# # RED at base: FAIL — P3.1 / 2026-09-05-statusline-live-context-feed absent
assert_r139_depth0_delegate_gate() {
  local GATE="$REPO_ROOT/hooks/depth0-delegate-gate.js"
  if grep -q 'P3.1' "$GATE"; then
    ok "depth0-delegate-gate header cites P3.1"
  else
    bad "depth0-delegate-gate header must cite P3.1"
  fi
  if grep -q '2026-09-05-statusline-live-context-feed' "$GATE"; then
    ok "depth0-delegate-gate header cites 2026-09-05-statusline-live-context-feed"
  else
    bad "depth0-delegate-gate header must cite 2026-09-05-statusline-live-context-feed"
  fi
}

assert_r139_depth0_delegate_gate

# assert_r140_live_state_dir_conte
# Row 140: (a) findmnt notFound with NO '*' default must take /proc/mounts;
# (b) liveUsable lag guard Math.max(older transcript, live total);
# (c) live-path stderr carries (statusline).
#
# # RED (b) locally: collapsing Math.max(usage.tokens, liveTotal) → usage.tokens
# made the 160k / T2 assertion fail (transcript 130k only).
assert_r140_live_state_dir_conte() {
  local LIB="$REPO_ROOT/scripts/lib/live-state-dir.js"
  local TMP CAND PROC OUT
  TMP="$(mktemp -d "/dev/shm/r140-live-state-dir-XXXXXX")"
  CAND="$TMP/cand"
  mkdir -m 0700 "$CAND"
  PROC="$TMP/mounts"
  printf 'rootfs / ext4 rw 0 0\ntmpfs %s tmpfs rw 0 0\n' "$CAND" > "$PROC"

  OUT="$(node -e '
const { resolveLiveDir } = require(process.argv[1]);
const dir = process.argv[2];
const proc = process.argv[3];
const r = resolveLiveDir({
  env: { AUTOPILOT_LIVE_DIR: dir },
  execFile: () => {
    const err = new Error("ENOENT");
    err.code = "ENOENT";
    throw err;
  },
  procMountsPath: proc,
  warn: () => {},
});
process.stdout.write(JSON.stringify({ source: r.source, base: r.base }));
' "$LIB" "$CAND" "$PROC")"
  if grep -q '"source":"ssd-fallback"' <<<"$OUT"; then
    bad "notFound+tmpfs /proc/mounts must not be ssd-fallback, got $OUT"
  elif grep -q '"source":"override"' <<<"$OUT"; then
    ok "notFound without wildcard uses /proc/mounts tmpfs (got $OUT)"
  else
    bad "notFound+tmpfs /proc/mounts expected override, got $OUT"
  fi

  local SID LIVE TRANSCRIPT PAYLOAD RC ERR WRITTEN ROWTS
  SID="bbbbbbbb-cccc-dddd-eeee-ffffffffffff"
  LIVE="$TMP/live"
  mkdir -p "$LIVE/context" "$TMP/state"
  chmod 0700 "$LIVE"
  WRITTEN="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  ROWTS="$(date -u -d '5 seconds ago' +%Y-%m-%dT%H:%M:%S.000Z)"
  cat > "$LIVE/context/$SID.json" <<JSON
{"cc_version":"2.1.263","schema_version":1,"session_id":"$SID",
 "model":{"display_name":"Opus 5","id":"claude-opus-5"},
 "context_window":{"context_window_size":200000,"total_input_tokens":160000,
   "current_usage":{"input_tokens":10000,"cache_read_input_tokens":149000,"cache_creation_input_tokens":1000,"output_tokens":10},
   "used_percentage":80},
 "written_at":"$WRITTEN"}
JSON
  TRANSCRIPT="$TMP/transcript.jsonl"
  printf '%s\n' \
    "{\"timestamp\":\"$ROWTS\",\"message\":{\"usage\":{\"input_tokens\":10000,\"cache_read_input_tokens\":119000,\"cache_creation_input_tokens\":1000,\"output_tokens\":10}}}" \
    > "$TRANSCRIPT"
  PAYLOAD="{\"transcript_path\":\"$TRANSCRIPT\",\"session_id\":\"$SID\"}"
  export AUTOPILOT_LIVE_DIR="$LIVE"
  export AUTOPILOT_CONTEXT_BUDGET_DIR="$TMP/state"
  export CLAUDE_CODE_SESSION_ID="$SID"
  printf '%s' "$PAYLOAD" | node "$HOOK" 2>"$TMP/err.txt"
  RC=$?
  ERR="$(cat "$TMP/err.txt")"
  rm -rf "$TMP"
  unset AUTOPILOT_LIVE_DIR AUTOPILOT_CONTEXT_BUDGET_DIR CLAUDE_CODE_SESSION_ID

  case "$ERR" in
    *"is 160k tokens"*)
      ok "lag guard uses max(130k older transcript, 160k live)" ;;
    *)
      bad "expected decision on 160k not 130k, rc=$RC stderr=[$ERR]" ;;
  esac
  if [ "$RC" -eq 0 ]; then
    ok "lag guard 160k fires T2 as a prompt (exit 0, never a block)"
  else
    bad "expected exit 0 from 160k T2 prompt, got rc=$RC stderr=[$ERR]"
  fi
  case "$ERR" in
    *"(statusline)"*)
      ok "live-path windowSource annotated (statusline)" ;;
    *)
      bad "live-path must include (statusline), got [$ERR]" ;;
  esac
}

assert_r140_live_state_dir_conte

printf '\n%s\n' "hooks-live-state-misc: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
