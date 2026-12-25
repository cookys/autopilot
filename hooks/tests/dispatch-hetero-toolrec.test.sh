#!/usr/bin/env bash
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
# toolrec-1224: after a cc-shim/local dispatch, the rail reads the child's disposable transcript
# once more (scripts/lib/tool-call-record.js) and writes one JSONL row per tool call the model
# made, next to the evidence pack (same dir, same prefix, .tool-calls.jsonl). The result JSON
# carries the summary under "tool_calls". Write failure never changes the run status.
# Seam: a stub `claude` on PATH writing a known 4-tool-call transcript into its (isolated)
# CLAUDE_CONFIG_DIR; own temp dirs; no real claude is started. The worker env is allowlisted
# (env -i), so the fake secret is baked into the stub at generation time, and the write-fail
# case uses a second stub selected via --bin instead of a flag variable.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
# TMPDIR hygiene (same block as dispatch-hetero-ccshim-usage.test.sh): on a read-only-/tmp
# host or when the caller cleared TMPDIR, fall back to a writable per-user runtime dir.
if ! { [ -n "${TMPDIR:-}" ] && [ -d "$TMPDIR" ] && [ -w "$TMPDIR" ]; } \
   && ! { [ -z "${TMPDIR:-}" ] && [ -d /tmp ] && [ -w /tmp ]; }; then
  __tt_tmp_base="${XDG_RUNTIME_DIR:-}"
  { [ -n "$__tt_tmp_base" ] && [ -d "$__tt_tmp_base" ] && [ -w "$__tt_tmp_base" ]; } || __tt_tmp_base="/run/user/$(id -u)"
  { [ -d "$__tt_tmp_base" ] && [ -w "$__tt_tmp_base" ]; } || __tt_tmp_base="/dev/shm"
  mkdir -p "$__tt_tmp_base/autopilot-test-tmp" && export TMPDIR="$__tt_tmp_base/autopilot-test-tmp"
  unset __tt_tmp_base
fi
eq() { assert_eq "$2" "$1" "$3"; }  # eq <expected> <actual> <msg>

export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_LIVE_DIR="$(mktemp -d -p /dev/shm autopilot-test-toolrec-XXXXXX)"
trap 'rm -rf "$AUTOPILOT_LIVE_DIR"; cleanup_test_tmp' EXIT
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export DISPATCH_QUIET=1
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t"
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID \
  AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH \
  CLAUDE_CODE_SESSION_ID AUTOPILOT_SESSION_ID AUTOPILOT_PARENT_SESSION_ID \
  AUTOPILOT_FLEET_GATEWAY_ENDPOINTS 2>/dev/null || true
export AUTOPILOT_ENDPOINT_TESTEP_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_TESTEP_TOKEN="t"

# The fake secret, assembled by concatenation so no contiguous key-looking literal lands in this
# file. The redactor's anthropic rule needs 20+ [A-Za-z0-9-] chars after the sk-ant- prefix.
TOOLREC_SECRET='sk-ant-'"api03-"'0123456789''abcdefghij''0123456789''abcdefghij'

GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; $GIT -C "$SBX" init -q; $GIT -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"; echo "say ok" > "$PROMPT"

BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
BLOCKBIN="$TEST_TMP/bin-block"; mkdir -p "$BLOCKBIN"
# stub claude body: writes the 4-tool-call transcript into the worker's isolated
# CLAUDE_CONFIG_DIR (the dir the rail reads back after the child exits), leaves one edit for
# the wrapper commit, prints the harness envelope. Generated per variant; the secret and the
# variant's extra tail are interpolated at generation time (worker env is env -i allowlisted).
# <tail> runs in the stub with the rail's runtime env (run id only exists then).
# tu4's command carries the worker cwd ($PWD = the dispatch worktree at stub-run time); the
# rail must hand --worktree to tool-call-record.js so the row records it relative ("./...").
make_stub() { # <dir> <tail>
  cat > "$1/claude" <<EOS
#!/usr/bin/env bash
sid=""; while [ \$# -gt 0 ]; do [ "\$1" = "--session-id" ] && sid="\$2"; shift; done
cat >/dev/null
cfg="\${CLAUDE_CONFIG_DIR:-\$HOME/.claude}"
mkdir -p "\$cfg/projects/-scratch"
cat > "\$cfg/projects/-scratch/\$sid.jsonl" <<TEOF
{"type":"assistant","message":{"id":"m1","model":"claude-sonnet-5","content":[{"type":"tool_use","id":"tu1","name":"Bash","input":{"command":"echo TOOLREC-PLAIN-CMD"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","is_error":true,"content":"Exit code 2\\nTOOLREC-OUT-MARKER-1"}]}}
{"type":"assistant","message":{"id":"m2","model":"claude-sonnet-5","content":[{"type":"tool_use","id":"tu2","name":"Bash","input":{"command":"deploy --token ${TOOLREC_SECRET}"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu2","is_error":false,"content":"deployed TOOLREC-OUT-MARKER-2"}]}}
{"type":"assistant","message":{"id":"m3","model":"claude-sonnet-5","content":[{"type":"tool_use","id":"tu3","name":"Read","input":{"file_path":"/tmp/toolrec-x.txt"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu3","is_error":false,"content":[{"type":"text","text":"TOOLREC-OUT-MARKER-3-abcdef"},{"type":"image","source":{"a":1}},{"type":"text","text":"gh"}]}]}}
{"type":"assistant","message":{"id":"m4","model":"claude-sonnet-5","content":[{"type":"tool_use","id":"tu4","name":"Bash","input":{"command":"ls \"\$PWD/scripts/x.js\""}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu4","is_error":false,"content":"listed"}]}}
TEOF
echo edited > ccshim-toolrec-edit.txt
$2
printf '%s' "\${CCSHIM_STUB_ENVELOPE:-ok}"
EOS
  chmod +x "$1/claude"
}
make_stub "$BINDIR" ""
# Partial-transcript variant (toolrec6-1224): the last tool_use has NO tool_result —
# the engine was cut off before it returned (killed / timed out mid-run). Two tool
# calls in, only the first has a result.
PARTBIN="$TEST_TMP/bin-partial"; mkdir -p "$PARTBIN"
make_stub_partial() { # <dir>
  cat > "$1/claude" <<EOS
#!/usr/bin/env bash
sid=""; while [ \$# -gt 0 ]; do [ "\$1" = "--session-id" ] && sid="\$2"; shift; done
cat >/dev/null
cfg="\${CLAUDE_CONFIG_DIR:-\$HOME/.claude}"
mkdir -p "\$cfg/projects/-scratch"
cat > "\$cfg/projects/-scratch/\$sid.jsonl" <<TEOF
{"type":"assistant","message":{"id":"m1","model":"claude-sonnet-5","content":[{"type":"tool_use","id":"pu1","name":"Bash","input":{"command":"echo TOOLREC-PART-CMD"}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"pu1","is_error":false,"content":"part one done"}]}}
{"type":"assistant","message":{"id":"m2","model":"claude-sonnet-5","content":[{"type":"tool_use","id":"pu2","name":"Read","input":{"file_path":"/tmp/toolrec-partial.txt"}}]}}
TEOF
echo edited > ccshim-toolrec-edit.txt
printf '%s' "\${CCSHIM_STUB_ENVELOPE:-ok}"
EOS
  chmod +x "$1/claude"
}
make_stub_partial "$PARTBIN"
# The write-fail variant pre-creates a DIRECTORY at the future .tool-calls.jsonl path, so the
# rail's record write fails with EISDIR while everything else runs normally. The path is derived
# from AUTOPILOT_EVIDENCE_NOTES, which shares the evidence pack's prefix and is allowlisted into
# the worker env (WORKER_ENV_ALLOWLIST_BASE). The pre-dispatch manifest is not written on the
# inline cc-shim path any more, so the old manifest-based run-id lookup found nothing and the
# blocking directory was never created.
RUNS2="$TEST_TMP/runs-2"
make_stub "$BLOCKBIN" "[ -n \"\${AUTOPILOT_EVIDENCE_NOTES:-}\" ] && mkdir \"\${AUTOPILOT_EVIDENCE_NOTES%.evidence-notes.md}.tool-calls.jsonl\" 2>/dev/null || true"

EN1='{"type":"result","is_error":false,"result":"ok","usage":{"input_tokens":120,"output_tokens":45,"cache_read_input_tokens":7,"cache_creation_input_tokens":0}}'

# run_case <runs-dir> <bindir> -> sets OUT (the one-line result JSON) + RC.
run_case() {
  local runs="$1" bindir="$2"
  local branch="feat/toolrec-$RANDOM$RANDOM"
  RC=0
  OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
      CCSHIM_STUB_ENVELOPE="$EN1" PATH="$bindir:$PATH" \
      "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
      --prompt-file "$PROMPT" --context-window off --branch "$branch" 2>"$TEST_TMP/stderr")" || RC=$?
}

# result_json (stdin: dispatch stdout) -> the last parsable object line with a "status" key.
result_json() {
  node -e '
const s = require("fs").readFileSync(0, "utf8");
let best = "";
for (const line of s.split("\n")) {
  const t = line.trim();
  if (!t.startsWith("{")) continue;
  try { const o = JSON.parse(t); if (o && typeof o === "object" && !Array.isArray(o) && "status" in o) best = t; } catch {}
}
if (best === "") process.exit(3);
process.stdout.write(best);
'
}

result_field() {
  node -e '
const o = JSON.parse(require("fs").readFileSync(0, "utf8"));
const v = o[process.argv[1]];
process.stdout.write(v === null || v === undefined ? "<null>" : String(v));
' "$1"
}

# ---- case 1: the happy path — 4 tool calls recorded next to the evidence pack ----
RUNS1="$TEST_TMP/runs-1"; mkdir -p "$RUNS1"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS1"
run_case "$RUNS1" "$BINDIR"
assert_eq "$RC" "0" "case1: cc-shim run exits 0 (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
RJ1="$(printf '%s' "$OUT" | result_json)" || RJ1=""
[ -n "$RJ1" ] || fail "case1: no result JSON on stdout"
STATUS1="$(printf '%s' "$RJ1" | result_field status)"
TC_COUNT="$(printf '%s' "$RJ1" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(o.tool_calls&&typeof o.tool_calls==="object"?String(o.tool_calls.count):"<none>")')"
eq "4" "$TC_COUNT" "case1: result JSON tool_calls.count is 4"
TC_PATH="$(printf '%s' "$RJ1" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(o.tool_calls&&o.tool_calls.path?o.tool_calls.path:"<none>")')"
EP1="$(printf '%s' "$RJ1" | result_field evidence_pack)"
assert_file_exists "$TC_PATH" "case1: the tool-calls record file exists"
eq "$RUNS1" "$(dirname "$TC_PATH")" "case1: the record sits in the dispatch runs dir"
if [ "$EP1" != "<null>" ]; then
  eq "$(dirname "$EP1")" "$(dirname "$TC_PATH")" "case1: the record sits next to the evidence pack"
else
  eq "0" "0" "case1: evidence pack not written in this setup; runs-dir co-location asserted"
fi
[ -f "$TC_PATH" ] || fail "case1: record file missing: $TC_PATH"
REC="$(cat "$TC_PATH")"
LINE_N="$(printf '%s\n' "$REC" | grep -c .)"
eq "4" "$LINE_N" "case1: the record has exactly 4 lines"
if printf '%s' "$REC" | grep -q "$TOOLREC_SECRET"; then
  fail "case1: the fake secret leaked into the record"
else
  eq "0" "0" "case1: the fake secret is not in the record"
fi
for marker in TOOLREC-OUT-MARKER-1 TOOLREC-OUT-MARKER-2 TOOLREC-OUT-MARKER-3-abcdef; do
  if printf '%s' "$REC" | grep -q "$marker"; then
    fail "case1: tool output content leaked into the record ($marker)"
  else
    eq "0" "0" "case1: tool output content absent ($marker)"
  fi
done
if printf '%s' "$REC" | grep -q 'TOOLREC-PLAIN-CMD'; then
  eq "0" "0" "case1: the plain command text is recorded"
else
  fail "case1: the plain command text missing from the record"
fi
# Per-row: exact key set, redaction tag, exit codes, output_chars sums, host, isolated.
ROWS_CHECK="$(node -e '
const fs = require("fs");
const os = require("os");
const rows = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const keys = ["tool", "command", "exit_code", "output_chars", "host", "isolated"];
const ok = rows.length === 4
  && rows.every((r) => JSON.stringify(Object.keys(r)) === JSON.stringify(keys))
  && rows[0].tool === "Bash" && rows[0].command === "echo TOOLREC-PLAIN-CMD"
  && rows[0].exit_code === 2 && rows[0].output_chars === "Exit code 2\nTOOLREC-OUT-MARKER-1".length
  && rows[1].tool === "Bash" && rows[1].command.includes("[REDACTED:")
  && rows[1].exit_code === 0 && rows[1].output_chars === "deployed TOOLREC-OUT-MARKER-2".length
  && rows[2].tool === "Read" && rows[2].command === "/tmp/toolrec-x.txt"
  && rows[2].exit_code === 0 && rows[2].output_chars === ("TOOLREC-OUT-MARKER-3-abcdef" + "gh").length
  && rows[3].tool === "Bash" && rows[3].command === "ls \"./scripts/x.js\""
  && rows[3].exit_code === 0 && rows[3].output_chars === "listed".length
  && rows.every((r) => r.host === os.hostname() && r.isolated === false);
process.stdout.write(ok ? "ok" : JSON.stringify(rows));
' "$TC_PATH")"
eq "ok" "$ROWS_CHECK" "case1: rows carry tool/command/exit_code/output_chars/host/isolated with the expected values"

# ---- case 2: the record cannot be written — status unchanged, tool_calls carries the error ----
RUNS2="$TEST_TMP/runs-2"; mkdir -p "$RUNS2"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS2"
run_case "$RUNS2" "$BLOCKBIN"
assert_eq "$RC" "0" "case2: cc-shim run still exits 0 (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
RJ2="$(printf '%s' "$OUT" | result_json)" || RJ2=""
[ -n "$RJ2" ] || fail "case2: no result JSON on stdout"
STATUS2="$(printf '%s' "$RJ2" | result_field status)"
eq "$STATUS1" "$STATUS2" "case2: run status identical when the record write fails (case1: $STATUS1)"
TC_ERR="$(printf '%s' "$RJ2" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(o.tool_calls&&typeof o.tool_calls==="object"&&typeof o.tool_calls.error==="string"?"err":"<none>")')"
eq "err" "$TC_ERR" "case2: tool_calls carries the error object"
eq "0" "$(find "$RUNS2" -name '*.tool-calls.jsonl' -type f | wc -l | tr -d ' ')" "case2: no record file was created"

# ---- case 3: the last tool_use has no tool_result (engine cut off mid-run) —
# the row records null/null, not a fake success. Negative control: with the
# collect() fix in scripts/lib/tool-call-record.js reverted (the
# `|| { isError: false, ... }` fallback back in place), this case goes red on
# the last-row nulls and the first-row 0. ----
RUNS3="$TEST_TMP/runs-3"; mkdir -p "$RUNS3"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS3"
run_case "$RUNS3" "$PARTBIN"
assert_eq "$RC" "0" "case3: cc-shim run exits 0 (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
RJ3="$(printf '%s' "$OUT" | result_json)" || RJ3=""
[ -n "$RJ3" ] || fail "case3: no result JSON on stdout"
TC3_COUNT="$(printf '%s' "$RJ3" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(o.tool_calls&&typeof o.tool_calls==="object"?String(o.tool_calls.count):"<none>")')"
eq "2" "$TC3_COUNT" "case3: result JSON tool_calls.count is 2 (one row per call, result or not)"
TC3_PATH="$(printf '%s' "$RJ3" | node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(o.tool_calls&&o.tool_calls.path?o.tool_calls.path:"<none>")')"
[ -f "$TC3_PATH" ] || fail "case3: record file missing: $TC3_PATH"
PART_ROWS="$(node -e '
const rows = require("fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const keys = ["tool", "command", "exit_code", "output_chars", "host", "isolated"];
const ok = rows.length === 2
  && rows.every((r) => JSON.stringify(Object.keys(r)) === JSON.stringify(keys))
  && rows[0].tool === "Bash" && rows[0].exit_code === 0 && rows[0].output_chars === "part one done".length
  && rows[1].tool === "Read"
  && rows[1].exit_code === null && rows[1].output_chars === null;
process.stdout.write(ok ? "ok" : JSON.stringify(rows));
' "$TC3_PATH")"
eq "ok" "$PART_ROWS" "case3: the result-less last call records exit_code/output_chars null, row count still equals call count"

finalize_test
