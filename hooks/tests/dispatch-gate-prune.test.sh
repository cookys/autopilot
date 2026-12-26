# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Previously refused inputs now continue: an image prompt, an over-budget context
# window, and a campaign digest mismatch inside the strict projection.
# suite-timeout-secs: 300
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"

export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

# Image magic in the prompt used to be a vision-guard refusal.
printf '\x89PNG\r\n\x1a\nrest\n' > "$PROMPT"
STUB="$TEST_TMP/agy-vision"
cat > "$STUB" <<EOF
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: vision"
"$AGY_FIXTURE_HELPER" "vision fixture"
exit 0
EOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --branch feat/vision-note --prompt-file "$PROMPT" --agy-bin "$STUB" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "image prompt is not vision-refused (rc $EXIT)"
assert_not_contains "$OUT" "vision-guard" "image prompt does not mention vision-guard"
assert_not_contains "$OUT" "vision_refused" "image prompt is not vision_refused"
git -C "$SBX" branch -D feat/vision-note >/dev/null 2>&1 || true

# Over-budget context window used to die_precondition. A 10-token observation makes a short prompt over budget.
CAP="$TEST_TMP/cap.jsonl"
printf '%s\n' '{"model":"gate-prune-model","observed_at":"2099-01-01T00:00:00Z","capability":{"context_window":{"total_tokens":10}}}' > "$CAP"
export AUTOPILOT_CAPABILITY_STATE="$CAP"
printf '%s\n' 'this prompt is larger than ten tokens of budget' > "$PROMPT"
STUB2="$TEST_TMP/agy-budget"
cat > "$STUB2" <<EOF
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: budget"
"$AGY_FIXTURE_HELPER" "budget fixture"
exit 0
EOF
chmod +x "$STUB2"
make_agy_stub_versioned "$STUB2"
OUT="$(cd "$SBX" && "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner agy --pin-reason "test fixture" --model gate-prune-model --context-window block --branch feat/budget-note --prompt-file "$PROMPT" --agy-bin "$STUB2" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "over-budget context window does not abort (rc $EXIT)"
assert_contains "$OUT" "context budget exceeded:" "over-budget context window still reports the budget line"
assert_not_contains "$OUT" "precondition_failed" "over-budget context window is not a precondition failure"
git -C "$SBX" branch -D feat/budget-note >/dev/null 2>&1 || true
unset AUTOPILOT_CAPABILITY_STATE

# Default bwrap placement is inside the repo. A stub bwrap satisfies preflight; the
# rail must move the worktree outside and keep going instead of dying nested.
BWRAP_BIN="$TEST_TMP/bin"
mkdir -p "$BWRAP_BIN"
cat > "$BWRAP_BIN/bwrap" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$BWRAP_BIN/bwrap"
NEST_PROMPT="$TEST_TMP/nest-prompt.txt"
printf 'say ok\n' > "$NEST_PROMPT"
mkdir -p "$TEST_TMP/nest-tmp" "$SBX/inside-parent"
OUT="$(cd "$SBX" && PATH="$BWRAP_BIN:$PATH" TMPDIR="$TEST_TMP/nest-tmp" \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner cc-shim --pin-reason "test fixture" \
  --endpoint qwen_local --model mini --sandbox bwrap --worktree-parent "$SBX/inside-parent" \
  --branch feat/nest-move --prompt-file "$NEST_PROMPT" 2>&1)"; EXIT=$?
assert_contains "$OUT" "NOTE — worktree moved outside repo working tree:" "nested bwrap worktree is moved, not refused (rc $EXIT)"
assert_not_contains "$OUT" "sits inside the working tree" "nested bwrap worktree is not refused after the move"

# The projection TypeError used to reject a drifted campaign digest. Run that embedded
# program with a mismatched sha; the NOTE goes to fd 3 and execution continues.
PROJ_CONTRACT="$TEST_TMP/proj-campaign.json"
PROJ_UNIT="$TEST_TMP/proj-unit.json"
printf '%s\n' '{"schema_version":1,"ticket":"gate-prune"}' > "$PROJ_CONTRACT"
printf '%s\n' '{}' > "$PROJ_UNIT"
PROJ_JS="$TEST_TMP/proj.js"
python3 - "$REPO_ROOT/scripts/dispatch-hetero.sh" "$PROJ_JS" <<'PY'
import pathlib, sys
src = pathlib.Path(sys.argv[1]).read_text()
start = src.index("'use strict';\nconst crypto = require('crypto');\nconst fs = require('fs');\nconst [")
end = src.index("\nNODE\n", start)
if start < 0 or end < 0:
    raise SystemExit(2)
pathlib.Path(sys.argv[2]).write_text(src[start:end])
PY
PROJ_SHA="$(node -e 'const c=require("crypto"),f=require("fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$PROJ_CONTRACT")"
WRONG_SHA="$(printf 'ab%.0s' {1..32})"
PROJ_ERR="$TEST_TMP/proj.err"
set +e
PROJ_OUT="$(node "$PROJ_JS" "$REPO_ROOT/src/engine/campaign-dispatch-projection.js" \
  "$PROJ_CONTRACT" "$PROJ_UNIT" "$WRONG_SHA" \
  "campaign-v1-$(printf 'cd%.0s' {1..32})" "feat/x" "$PROJ_SHA" "agy" "gate-prune-model" "implement" "root" \
  3>"$PROJ_ERR" 2>"$TEST_TMP/proj.stderr")"
PROJ_RC=$?
set -uo pipefail
assert_contains "$(cat "$PROJ_ERR")" "NOTE — campaign contract digest changed before projection" "projection drift prints a NOTE"
assert_not_contains "$(cat "$TEST_TMP/proj.stderr")" "campaign contract digest changed before projection" "projection drift is not thrown"

finalize_test
