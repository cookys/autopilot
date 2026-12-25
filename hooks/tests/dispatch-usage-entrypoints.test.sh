#!/usr/bin/env bash
# dispatch_usage/1 through the four REAL entry scripts (dispatch-hetero / -review / -author / -plan-review),
# each driven with a fake engine and a per-case temp state dir, so the task id and the tokens land on the
# same ledger row through the entry's own propagation — not hand-set env around the writer. A sibling unit
# suite (scripts/lib/dispatch-usage.test.js fakeDispatch) bypasses the entries; this one does not. No-usage
# cases go through the real ledger-write path too. Reads/writes stay inside the sandbox HOME + /dev/shm state
# dirs; the host ledger is never touched. Suite target: well under 120s.
. "$(dirname "$0")/lib.sh"

SHM_TMP="$(mktemp -d -p /dev/shm usage-entry-XXXXXX)"
cleanup_usage_entry_tmp() {
  local rc=$?
  [ "$BASHPID" = "$__TEST_TOP_BASHPID" ] || return 0
  kill "${BROKER_PID:-}" 2>/dev/null || true
  cleanup_test_tmp
  if [ -n "${SHM_TMP:-}" ]; then
    chmod -R u+w "$SHM_TMP" 2>/dev/null || true
    rm -rf "$SHM_TMP"
  fi
  return "$rc"
}
trap cleanup_usage_entry_tmp EXIT

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export DISPATCH_QUIET=1
export TMPDIR="$(mktemp -d -p "$SHM_TMP" tmp-XXXXXX)"
export AUTOPILOT_DISPATCH_RUNS_DIR="$(mktemp -d -p "$SHM_TMP" runs-XXXXXX)"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="FAKE-entry-token-must-not-leak"
# Fleet stub: the rails must never reach the real courier, and stage-event / child-event
# callers use $FLEET_BIN (not PATH). task progress exits 0 (stage-event then keeps going);
# whoami fails so the ledger records courier null, exactly like the ledger suite.
cat > "$TEST_TMP/fleet-stub" <<'EOS'
#!/usr/bin/env bash
case "$1" in
  task) exit 0 ;;
  child) exit 0 ;;
  whoami) exit 1 ;;
  *) exit 1 ;;
esac
EOS
chmod +x "$TEST_TMP/fleet-stub"
export FLEET_BIN="$TEST_TMP/fleet-stub"
export AUTOPILOT_DISPATCH_LANE="lane-test"
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_FLEET_ADDRESS="testns/test-ctl/lane--claude"
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_DISPATCH_BOARD_PUBLISH=off
unset AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_FLEET_TASK AUTOPILOT_DISPATCH_USAGE CLAUDE_CODE_SESSION_ID AUTOPILOT_SESSION_ID AUTOPILOT_PARENT_SESSION_ID AUTOPILOT_PARENT_RUN_ID 2>/dev/null || true
export FT_TASK="01MAEPGP85TKCD7WFZ6F7AC359"

eq() { assert_eq "$2" "$1" "$3"; }
# One temp state dir per case; the ledger reader below takes the LAST row per run_id.
fresh_state() { export AUTOPILOT_STATE_DIR="$(mktemp -d -p "$SHM_TMP" state-XXXXXX)"; }
last_rows() { cat "$AUTOPILOT_STATE_DIR"/dispatch-usage-*.jsonl 2>/dev/null | node -e '
  const last = new Map();
  for (const l of require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean)) { const r = JSON.parse(l); last.set(r.run_id, l); }
  for (const l of last.values()) console.log(l);' ; }
nrows() { last_rows | grep -c . || true; }
# row_get <n> <js expression over r> -> value as a string ("null" for explicit null, "undefined" for a missing field)
row_get() {
  last_rows | sed -n "${1}p" | node -e 'const r = JSON.parse(require("fs").readFileSync(0, "utf8")); const v = eval(process.argv[1]); process.stdout.write(v === undefined ? "undefined" : v === null ? "null" : (typeof v === "object" ? JSON.stringify(v) : String(v)));' "$2"
}
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"

# ---------------------------------------------------------------- hetero (cc-shim fake claude)
# Token-bearing row only through the cc-shim envelope; task id only via --fleet-task.
fresh_state
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; $GIT -C "$SBX" init -q; $GIT -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"; echo "say ok" > "$PROMPT"
BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
cat > "$BINDIR/claude" <<'EOS'
#!/usr/bin/env bash
cat >/dev/null
echo edited > ledger-edit.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok","usage":{"input_tokens":120,"output_tokens":45,"cache_read_input_tokens":7,"cache_creation_input_tokens":3}}'
EOS
chmod +x "$BINDIR/claude"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT PATH="$BINDIR:$PATH" \
  "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --model MiniMax-M3 \
  --fleet-task "$FT_TASK" --prompt-file "$PROMPT" --context-window off --branch "feat/entry-$RANDOM$RANDOM" 2>"$TEST_TMP/hetero.err")" || RC=$?
eq "0" "$RC" "hetero entry: exits 0 ($(tail -c 200 "$TEST_TMP/hetero.err"))"
eq "1" "$(nrows)" "hetero entry: exactly one finished row"
eq "$FT_TASK" "$(row_get 1 r.fleet_task)" "hetero entry: fleet_task on the token row"
eq "$FT_TASK" "$(row_get 1 r.upstream.task_id)" "hetero entry: upstream task mirrors fleet_task"
eq "120" "$(row_get 1 r.usage.input_tokens)" "hetero entry: input_tokens on the task row"
eq "45" "$(row_get 1 r.usage.output_tokens)" "hetero entry: output_tokens on the task row"
eq "provider_response" "$(row_get 1 r.usage_source)" "hetero entry: usage_source"
eq "implementer" "$(row_get 1 r.role)" "hetero entry: role"
eq "cc-shim" "$(row_get 1 r.runner)" "hetero entry: runner"

# ---------------------------------------------------------------- review (agy envelope, fake bwrap shim)
# agy is the only review runner that reports tokens. Unprivileged namespaces are unavailable in the
# sandbox, so a fake bwrap maps each --bind source onto a symlink at its destination inside the scratch
# HOME (writes then land in $AGY_CWD, where the post-run audit reads them) and execs the real command.
fresh_state
mkdir -p "$TEST_TMP/fakebin"
cat > "$TEST_TMP/fakebin/bwrap" <<'EOS'
#!/usr/bin/env bash
# Fake bwrap for hosts without unprivileged namespaces: parse the bind table, replace each
# destination mount point with a symlink to its source (writes land in $AGY_CWD scratch, where the
# post-run audit reads them), then exec the real command with stdin passed through.
declare -A binds=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --ro-bind|--bind|--dev-bind|--bind-src|--bind-dst|--symlink) binds["$2"]="$3"; shift 3 ;;
    --dev|--proc|--tmpfs|--chdir) shift 2 ;;
    --unshare-pid|--die-with-parent|--new-session) shift ;;
    --) shift; break ;;
    -*) shift ;;
    *) break ;;
  esac
done
mkdir -p "$HOME/.gemini/antigravity-cli"
for src in "${!binds[@]}"; do
  dst="${binds[$src]}"
  [ "$src" = "$dst" ] && continue
  if [ -d "$src" ]; then
    mkdir -p "$dst"
    if [ ! -L "$dst" ]; then
      rmdir -- "$dst" 2>/dev/null || true
      ln -s "$src" "$dst"
    fi
  fi
done
exec "$@"
EOS
chmod +x "$TEST_TMP/fakebin/bwrap"
export AGY_STUB_MODELS="$(printf '%s\t%s\n' "gemini-3.6-flash-high" "Gemini 3.6 Flash (High)" "gemini-3.6-flash-medium" "Gemini 3.6 Flash (Medium)" "gemini-3.6-flash-low" "Gemini 3.6 Flash (Low)")"
cat > "$TEST_TMP/agy-impl" <<'EOS'
#!/usr/bin/env bash
prompt=""
i=1
while [ "$i" -le "$#" ]; do
  arg="${!i}"
  if [ "$arg" = "-p" ]; then ni=$((i+1)); na="${!ni}"; if [ -n "$na" ] && [ -f "$na" ]; then prompt="$(cat "$na")"; else prompt="$na"; fi; break; fi
  i=$((i+1))
done
[ -z "$prompt" ] && prompt="$(cat)"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
if [ -z "$begin" ] || [ -z "$end" ]; then exit 0; fi
response="$(printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture diff and acceptance contract; evidence=changed assignment is present in captured diff; conclusion=specified assignment change has no blocking failure\n%s\n' "$begin" "$end")"
agy_app="$HOME/.gemini/antigravity-cli"
agent=""; prev=""; for a in "$@"; do [ "$prev" = --agent ] && agent="$a"; prev="$a"; done
if [ -z "$agent" ] || ! grep -qx 'tools: \[\]' "$agy_app/agents/$agent/agent.md" 2>/dev/null; then
  echo "agy stub: review not run under a tool-less agent (agent=$agent)" >&2; exit 3
fi
mkdir -p "$agy_app/log" "$agy_app/brain/conv-1/.system_generated/logs"
echo "I0924 cli_setting_manager.go:92] CLI settings initialized" > "$agy_app/log/cli-stub.log"
{
  echo '{"step_index":0,"type":"USER_INPUT","content":"prompt"}'
  echo '{"step_index":2,"type":"PLANNER_RESPONSE","content":"answer"}'
} > "$agy_app/brain/conv-1/.system_generated/logs/transcript.jsonl"
RESPONSE="$response" node -e "process.stdout.write(JSON.stringify({conversation_id:'fixture',duration_seconds:1,num_turns:1,response:process.env.RESPONSE,status:'SUCCESS',usage:{cache_read_tokens:7,input_tokens:101,output_tokens:23,thinking_tokens:11,total_tokens:142}}))"
EOS
chmod +x "$TEST_TMP/agy-impl"
AGY="$TEST_TMP/agy"
cat > "$AGY" <<EOS
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then printf '1.1.10\n'; exit 0; fi
if [ "\${1:-}" = "models" ]; then printf '%s\n' "\$AGY_STUB_MODELS"; exit 0; fi
exec node "$REPO_ROOT/hooks/tests/lib/agy-stdin-adapter.js" "$TEST_TMP/agy-impl" "\$@"
EOS
chmod +x "$AGY"
cat > "$TEST_TMP/fixture.diff" <<'EOF'
diff --git a/x.js b/x.js
--- a/x.js
+++ b/x.js
@@ -1 +1 @@
-const a = 1
+const a = 2
EOF
RC=0
PATH="$TEST_TMP/fakebin:$PATH" timeout 90 "$REPO_ROOT/scripts/dispatch-review.sh" --runner agy --model gemini-3.6-flash-high \
  --fleet-task "$FT_TASK" --diff-file "$TEST_TMP/fixture.diff" --bin "$AGY" > "$TEST_TMP/review-out.json" 2> "$TEST_TMP/review.err" || RC=$?
eq "0" "$RC" "review entry: exits 0 ($(tail -c 200 "$TEST_TMP/review.err"))"
eq "1" "$(nrows)" "review entry: exactly one finished row"
eq "$FT_TASK" "$(row_get 1 r.fleet_task)" "review entry: fleet_task on the token row"
eq "$FT_TASK" "$(row_get 1 r.upstream.task_id)" "review entry: upstream task mirrors fleet_task"
eq "101" "$(row_get 1 r.usage.input_tokens)" "review entry: input_tokens on the task row"
eq "23" "$(row_get 1 r.usage.output_tokens)" "review entry: output_tokens on the task row"
eq "7" "$(row_get 1 r.usage.cache_read_input_tokens)" "review entry: cache_read on the task row"
eq "provider_response" "$(row_get 1 r.usage_source)" "review entry: usage_source"
eq "reviewer" "$(row_get 1 r.role)" "review entry: role"
eq "agy" "$(row_get 1 r.runner)" "review entry: runner"

# ---------------------------------------------------------------- author + plan-review (fake kimi broker)
# Both token paths go through the broker: author copies d.usage from the broker response, plan-review
# delegates to dispatch-author.sh with role plan-review. The fake broker answers with a framed log and a
# usage object; markers are lifted from the wrapped request prompt.
fresh_state
SHORT="$(mktemp -d -p "$SHM_TMP" sock-XXXXXX)"
export AUTOPILOT_KIMI_BROKER_SOCK="$SHORT/b.sock" AUTOPILOT_KIMI_BROKER_WORK_ROOT="$SHORT/work"
mkdir -p "$AUTOPILOT_KIMI_BROKER_WORK_ROOT"
cat > "$TEST_TMP/broker.js" <<'EOS'
#!/usr/bin/env node
// BROKER_INNER is read from a file, not the environment: the broker is one long-lived process,
// but the author case and the plan-review case need different inner payloads.
const net = require('net');
const fs = require('fs');
const sock = process.env.AUTOPILOT_KIMI_BROKER_SOCK;
try { fs.unlinkSync(sock); } catch {}
net.createServer((conn) => {
  let buf = '';
  conn.on('data', (chunk) => {
    buf += chunk;
    if (!buf.includes('\n')) return;
    const req = JSON.parse(buf.split('\n')[0]);
    const lines = req.prompt.split('\n');
    const b = lines.find((l) => /^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$/.test(l));
    const e = lines.find((l) => /^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$/.test(l));
    let inner = 'ok';
    try { inner = fs.readFileSync(process.env.BROKER_INNER_FILE, 'utf8').trim(); } catch {}
    const log = b && e ? `${b}\n${inner}\n${e}` : inner;
    conn.end(JSON.stringify({ ok: true, verdict: 'done', reason: 'fixture', rc: 0, diff: '', log, redactions: 1, run_id: 'broker-' + Date.now(), usage: { input_tokens: 311, output_tokens: 97, cache_read_tokens: 13 } }) + '\n');
  });
}).listen(sock, () => {});
EOS
# Export the inner-file path BEFORE starting the broker: the broker reads it from its own
# process env at connection time, so a later export in this shell never reaches it.
export BROKER_INNER_FILE="$TEST_TMP/broker-inner.txt"; printf '%s' 'ok' > "$BROKER_INNER_FILE"
node "$TEST_TMP/broker.js" & BROKER_PID=$!
for _ in $(seq 1 50); do [ -S "$AUTOPILOT_KIMI_BROKER_SOCK" ] && break; sleep 0.1; done
[ -S "$AUTOPILOT_KIMI_BROKER_SOCK" ] || fail "kimi fake broker did not listen"

APROMPT="$TEST_TMP/aprompt.txt"; printf '%s' "Write a verification plan." > "$APROMPT"
RC=0
AOUT="$(DISPATCH_DETACH=0 timeout 90 "$REPO_ROOT/scripts/dispatch-author.sh" --runner kimi --model kimi-code/kimi-for-coding --fleet-task "$FT_TASK" --prompt-file "$APROMPT" 2>"$TEST_TMP/author.err")" || RC=$?
eq "0" "$RC" "author entry: exits 0 ($(tail -c 200 "$TEST_TMP/author.err"))"
assert_contains "$AOUT" '"status": "authored"' "author entry: result authored"
eq "1" "$(nrows)" "author entry: exactly one finished row"
eq "$FT_TASK" "$(row_get 1 r.fleet_task)" "author entry: fleet_task on the token row"
eq "311" "$(row_get 1 r.usage.input_tokens)" "author entry: input_tokens on the task row"
eq "97" "$(row_get 1 r.usage.output_tokens)" "author entry: output_tokens on the task row"
eq "13" "$(row_get 1 r.usage.cache_read_input_tokens)" "author entry: cache_read on the task row"
eq "provider_response" "$(row_get 1 r.usage_source)" "author entry: usage_source"
eq "author" "$(row_get 1 r.role)" "author entry: role"
eq "kimi" "$(row_get 1 r.runner)" "author entry: runner"

# plan-review: single kimi seat through the real dispatch-author.sh child (no response-sequence seam).
# Manifest/seat shape mirrors hooks/tests/dispatch-plan-review.test.sh (schema_version 1, artifact_type,
# effort/endpoint/role/fallbacks required); CLI flags --repo-root/--plan-file/--rubric-file/--manifest-file.
# The plan repo needs a HEAD: plan-review seals the plan via git provenance before dispatching.
fresh_state
PLAN_REPO="$TEST_TMP/plan-repo"; mkdir -p "$PLAN_REPO"
git -C "$PLAN_REPO" init -q
printf '%s\n' '# Plan' 'Build the next vertical slice.' > "$PLAN_REPO/plan.md"
printf '%s\n' '# Rubric' '- R1: next-slice readiness' > "$PLAN_REPO/rubric.md"
$GIT -C "$PLAN_REPO" add plan.md rubric.md; $GIT -C "$PLAN_REPO" commit -q -m "plan fixture"
cat > "$TEST_TMP/pr-manifest.json" <<'EOF'
{
  "schema_version": 1,
  "artifact_type": "plan_review_manifest",
  "logical_plan_id": "entrypoints-kimi-plan",
  "minimum_distinct_families": 1,
  "max_attempts_per_seat": 2,
  "seats": [
    { "id": "kimi-1", "runner": "kimi", "model": "kimi-code/kimi-for-coding", "effort": "high",
      "endpoint": "default", "role": "architecture", "family": "moonshot",
      "readiness_status": "ready", "qualification_status": "qualified", "required": true,
      "excluded_families": [], "fallbacks": [] }
  ]
}
EOF
printf '%s' '{"verdict":"READY","findings":[]}' > "$BROKER_INNER_FILE"
# No --timeout: the payload-scaled default (601s for effort high) is the real seat's
# value, and the broker clamps its own timeout_s into 60..3600 regardless.
# The author child inherits the whole shell env, including the broker socket and the
# broker-inner file — dispatchSeat only overrides DISPATCH_* / AUTOPILOT_DISPATCH_ROLE.
RC=0
timeout 90 node "$REPO_ROOT/scripts/dispatch-plan-review.js" --repo-root "$PLAN_REPO" \
  --plan-file "$PLAN_REPO/plan.md" --rubric-file "$PLAN_REPO/rubric.md" --ticket "$FT_TASK" \
  --fleet-task "$FT_TASK" --session-id "entrypoints-1" --generation 1 --manifest-file "$TEST_TMP/pr-manifest.json" \
  --state-dir "$TEST_TMP/pr-state" \
  > "$TEST_TMP/pr-out.json" 2> "$TEST_TMP/pr.err" || RC=$?
eq "0" "$RC" "plan-review entry: exits 0 ($(tail -c 200 "$TEST_TMP/pr.err"))"
assert_contains "$(cat "$TEST_TMP/pr-out.json")" '"READY"' "plan-review entry: verdict READY"
eq "1" "$(nrows)" "plan-review entry: exactly one finished row"
eq "$FT_TASK" "$(row_get 1 r.fleet_task)" "plan-review entry: fleet_task forwarded to the author child"
eq "311" "$(row_get 1 r.usage.input_tokens)" "plan-review entry: input_tokens on the task row"
eq "97" "$(row_get 1 r.usage.output_tokens)" "plan-review entry: output_tokens on the task row"
eq "plan-review" "$(row_get 1 r.role)" "plan-review entry: role"
eq "kimi" "$(row_get 1 r.runner)" "plan-review entry: runner"
kill $BROKER_PID 2>/dev/null || true; BROKER_PID=""

# ---------------------------------------------------------------- no-usage paths (real ledger-write path)
# (a) review codex fake: the rail emits an explicit "usage": null in its result JSON.
fresh_state
cat > "$TEST_TMP/review-codex-stub.sh" <<'EOS'
#!/usr/bin/env bash
# Same shape as the ledger suite's review stub (dispatch-usage-ledger.test.sh): the codex
# transport wants the framed verdict on stdout, and a missing frame is no_verdict (rc 1).
prompt=""
i=1
while [ "$i" -le "$#" ]; do
  arg="${!i}"
  if [ "$arg" = "--prompt-file" ] || [ "$arg" = "-p" ]; then ni=$((i+1)); na="${!ni}"; if [ -n "$na" ] && [ -f "$na" ]; then prompt="$(cat "$na")"; else prompt="$na"; fi; break; fi
  i=$((i+1))
done
[ -z "$prompt" ] && prompt="$(cat)"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
if [ -z "$begin" ] || [ -z "$end" ]; then exit 0; fi
printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture diff and acceptance contract; evidence=changed assignment is present in captured diff; conclusion=specified assignment change has no blocking failure\n%s\n' "$begin" "$end"
EOS
chmod +x "$TEST_TMP/review-codex-stub.sh"
RC=0
timeout 90 "$REPO_ROOT/scripts/dispatch-review.sh" --runner codex --model gpt-test --fleet-task "$FT_TASK" \
  --diff-file "$TEST_TMP/fixture.diff" --bin "$TEST_TMP/review-codex-stub.sh" > "$TEST_TMP/review-none-out.json" 2> "$TEST_TMP/review-none.err" || RC=$?
eq "0" "$RC" "review no-usage: exits 0 ($(tail -c 200 "$TEST_TMP/review-none.err"))"
eq "1" "$(nrows)" "review no-usage: one row written"
eq "$FT_TASK" "$(row_get 1 r.fleet_task)" "review no-usage: task id present"
eq "none" "$(row_get 1 r.usage_source)" "review no-usage: usage_source none"
eq "null" "$(row_get 1 r.usage.input_tokens)" "review no-usage: input_tokens null, not 0"
eq "null" "$(row_get 1 r.usage.output_tokens)" "review no-usage: output_tokens null, not 0"
eq "null" "$(row_get 1 r.usage.cache_read_input_tokens)" "review no-usage: cache_read null"

# (b) author codex fake: the rail's result JSON has no usage field at all.
fresh_state
# dispatch-author keeps a session-mode lock file: the ledger suite re-points this at a fresh dir
# before its author cases (session_isolation), otherwise a stale lock from an earlier case refuses.
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session_isolation"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export AUTOPILOT_TEST_LIB="$REPO_ROOT/hooks/tests/lib.sh"
FAKE_RUNNER="$TEST_TMP/fake-runner"
cat <<EOF > "$FAKE_RUNNER"
#!/usr/bin/env bash
$(declare -f read_fake_runner_prompt extract_autopilot_frame_markers print_autopilot_frame_markers)
echo "OpenAI Codex v0.test.0" >&2
echo "--------" >&2
echo "session id: 00000000-0000-4000-8000-000000000000" >&2
echo "--------" >&2
sidecar=""
args=("\$@")
i=0
while [ "\$i" -lt "\${#args[@]}" ]; do
  if [ "\${args[\$i]}" = "--output-last-message" ]; then i=\$((i + 1)); [ "\$i" -lt "\${#args[@]}" ] && sidecar="\${args[\$i]}"; fi
  i=\$((i + 1))
done
msg="Success from stub runner"
if MARKERS="\$(print_autopilot_frame_markers AUTOPILOT-AUTHOR "\$@")"; then
  BEGIN="\$(printf '%s\\n' "\$MARKERS" | sed -n '1p')"; END="\$(printf '%s\\n' "\$MARKERS" | sed -n '2p')"
  framed=\$(printf '%s\\n%s\\n%s\\n' "\$BEGIN" "\$msg" "\$END")
  [ -n "\$sidecar" ] && printf '%s' "\$framed" > "\$sidecar"
  printf '%s' "\$framed"
else
  [ -n "\$sidecar" ] && printf '%s\\n' "\$msg" > "\$sidecar"
  printf '%s\\n' "\$msg"
fi
exit 0
EOF
chmod +x "$FAKE_RUNNER"
RC=0
AOUT="$(timeout 90 "$REPO_ROOT/scripts/dispatch-author.sh" --runner codex --model gpt-5.5 --fleet-task "$FT_TASK" --prompt-file "$APROMPT" --bin "$FAKE_RUNNER" 2>"$TEST_TMP/author-none.err")" || RC=$?
eq "0" "$RC" "author no-usage: exits 0 ($(tail -c 200 "$TEST_TMP/author-none.err"))"
assert_contains "$AOUT" '"status": "authored"' "author no-usage: result authored"
eq "1" "$(nrows)" "author no-usage: one row written"
eq "$FT_TASK" "$(row_get 1 r.fleet_task)" "author no-usage: task id present"
eq "none" "$(row_get 1 r.usage_source)" "author no-usage: usage_source none"
eq "null" "$(row_get 1 r.usage.input_tokens)" "author no-usage: input_tokens null, not 0"
eq "null" "$(row_get 1 r.usage.output_tokens)" "author no-usage: output_tokens null, not 0"
eq "null" "$(row_get 1 r.usage.cache_creation_input_tokens)" "author no-usage: cache_creation null"

assert_not_contains "$(last_rows)" "FAKE-entry-token-must-not-leak" "no token in the ledger"
finalize_test
