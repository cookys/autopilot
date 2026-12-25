#!/usr/bin/env bash
# agy-usage-and-roster.test.sh — Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ (third piece: the review
# roster and the author rail's usage). FAKE agy and FAKE bwrap only; the real CLIs are never called.
#   1. author via agy: the ledger row carries input 100 / output 50 / reasoning_tokens 30, and the
#      authored draft is byte-identical to the same run without usage (base is red: no usage at all)
#   2. an agy run that reports no usage still authors; the result JSON says "usage": null
#   3. resolve-review-loop.sh: a gemini-4-carbon-high reviewer resolves to gemini-4-neon-high and
#      its retreat is another family (base is red: carbon seat, google retreat)
#   4. an explicitly written retreat is kept
#   5. the rename line is stderr-only; stdout stays parseable JSON
#   6. thinking_tokens never overwrites a reasoning_tokens already present, and no total adds it twice
. "$(dirname "$0")/lib.sh"

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export DISPATCH_QUIET=1
export AUTOPILOT_SETTLE_MS=0
export AUTOPILOT_DISPATCH_BOARD_PUBLISH=off
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_DISPATCH_LANE="lane-test"
export AUTOPILOT_FLEET_ADDRESS="testns/test-ctl/lane--claude"
unset AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_FLEET_TASK AUTOPILOT_DISPATCH_USAGE CLAUDE_CODE_SESSION_ID \
  AUTOPILOT_SESSION_ID AUTOPILOT_PARENT_SESSION_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_AGY_POOL_RENAME \
  REVIEW_LOOP_CONFIG_OVERRIDE ENGINE_CAPABILITY_FILE ENGINE_SCORECARD_DIR AUTOPILOT_QUALIFICATION_OVERRIDE \
  AUTOPILOT_TOPOLOGY_FILE 2>/dev/null || true
export AUTOPILOT_TOPOLOGY_FILE="$TEST_TMP/no-topology.json"
export FT_TASK="01MAPY2SXRVQSA1C3FJ4W1CZZQ"

# Fleet stub: the rails must never reach the real courier, and the model pool must fall back to its
# builtin tables (feed unreadable), so the renames below come from the repo, not from a host cache.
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
export AUTOPILOT_FLEET_BIN="$TEST_TMP/fleet-stub"

AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh"
RRL="$REPO_ROOT/scripts/resolve-review-loop.sh"
USAGE_LIB="$REPO_ROOT/scripts/lib/dispatch-usage.js"

jget() { # jget <json-file> <field> -> string / JSON / null
  node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=d[process.argv[2]];process.stdout.write(v===undefined?"undefined":(v===null?"null":(typeof v==="string"?v:JSON.stringify(v))));' "$1" "$2"
}
fresh_state() { export AUTOPILOT_STATE_DIR="$(mktemp -d -p "$TEST_TMP" state-XXXXXX)"; }
last_rows() {
  cat "$AUTOPILOT_STATE_DIR"/dispatch-usage-*.jsonl 2>/dev/null | node -e '
    const last = new Map();
    for (const l of require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean)) { const r = JSON.parse(l); last.set(r.run_id, l); }
    for (const l of last.values()) console.log(l);'
}
nrows() { last_rows | grep -c . || true; }
row_get() { # row_get <n> <js expression over r>
  last_rows | sed -n "${1}p" | node -e 'const r = JSON.parse(require("fs").readFileSync(0, "utf8")); const v = eval(process.argv[1]); process.stdout.write(v === undefined ? "undefined" : v === null ? "null" : (typeof v === "object" ? JSON.stringify(v) : String(v)));' "$2"
}
draft_of() { # draft_of <result-json-file> <out-file>: the authored text the rail kept (raw_log is its path)
  node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const p=typeof d.raw_log==="string"?d.raw_log:"";fs.writeFileSync(process.argv[2], p && fs.existsSync(p) ? fs.readFileSync(p) : "");' "$1" "$2"
}

# ── fake bwrap: this host cannot create a user namespace, so the sandbox flags are dropped and the
# command that follows them is exec'd (the rail already cd'd into its own scratch cwd).
mkdir -p "$TEST_TMP/fakebin"
cat > "$TEST_TMP/fakebin/bwrap" <<'EOS'
#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do
  case "$1" in
    --ro-bind|--bind|--dev-bind|--bind-src|--bind-dst|--symlink) shift 3 ;;
    --dev|--proc|--tmpfs|--chdir) shift 2 ;;
    --unshare-pid|--die-with-parent|--new-session|--clearenv) shift ;;
    --) shift; break ;;
    -*) shift ;;
    *) break ;;
  esac
done
exec "$@"
EOS
chmod +x "$TEST_TMP/fakebin/bwrap"

# ── fake agy: one stream-json result event carrying the author's frame, with or without usage.
BODY="$TEST_TMP/draft-body.txt"
printf 'AGY-AUTHOR-DRAFT v1\n  indented line with trailing spaces   \n中文字元與 tab\t結尾\n> 引用行\n' > "$BODY"
make_fake_agy() { # make_fake_agy <path> <1|0: attach usage>
  cat > "$1" <<EOS
#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('1.5.0\n'); process.exit(0); }
if (args[0] === 'models') { process.stdout.write('gemini-4-neon-high\tGemini 4 Neon (High)\n'); process.exit(0); }
const raw = fs.readFileSync(0, 'utf8');
const line = raw.split('\n').filter((l) => l.trim()).pop() || '';
let prompt = '';
try { prompt = JSON.parse(line).message.content; } catch (e) { process.stderr.write('fake agy: stdin is not a stream-json user line\n'); process.exit(2); }
const lines = String(prompt).split('\n');
const begin = lines.find((l) => /^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>\$/.test(l));
const end = lines.find((l) => /^<<<AUTOPILOT-END-[0-9a-f]{32}>>>\$/.test(l));
if (!begin || !end) { process.stderr.write('fake agy: frame markers missing\n'); process.exit(4); }
const body = fs.readFileSync(${BODY@Q}, 'utf8');
const result = { conversation_id: 'fixture', duration_seconds: 1, num_turns: 1, response: begin + '\n' + body + end + '\n', status: 'SUCCESS' };
if ($2 === 1) result.usage = { cache_read_tokens: 7, input_tokens: 100, output_tokens: 50, thinking_tokens: 30, total_tokens: 157 };
process.stdout.write(JSON.stringify({ event: 'result', result }) + '\n');
EOS
  chmod +x "$1"
}
AGY_USAGE="$TEST_TMP/agy-usage"
AGY_NOUSAGE="$TEST_TMP/agy-nousage"
make_fake_agy "$AGY_USAGE" 1
make_fake_agy "$AGY_NOUSAGE" 0

PROMPT="$TEST_TMP/prompt.txt"
printf 'Write a verification plan for the fixture.\n' > "$PROMPT"
WORK="$TEST_TMP/work"; mkdir -p "$WORK"

author_run() { # author_run <tag> <agy-bin> -> sets RC, writes $TEST_TMP/<tag>.json and .err
  local tag="$1" bin="$2"
  fresh_state
  RC=0
  ( cd "$WORK" && PATH="$TEST_TMP/fakebin:$PATH" DISPATCH_DETACH=0 timeout 120 "$AUTHOR" \
      --runner agy --model gemini-4-neon-high --fleet-task "$FT_TASK" \
      --prompt-file "$PROMPT" --bin "$bin" \
      > "$TEST_TMP/$tag.json" 2> "$TEST_TMP/$tag.err" ) || RC=$?
}

# ── 1. agy author with usage: the ledger row carries input / output / reasoning ────────────────
author_run usage "$AGY_USAGE"
assert_eq "$RC" "0" "author (usage): exits 0 ($(tail -c 300 "$TEST_TMP/usage.err"))"
assert_eq "$(jget "$TEST_TMP/usage.json" status)" "authored" "author (usage): result is authored"
assert_eq "$(nrows)" "1" "author (usage): exactly one finished row"
assert_eq "$FT_TASK" "$(row_get 1 r.fleet_task)" "author (usage): fleet_task on the row"
assert_eq "author" "$(row_get 1 r.role)" "author (usage): role"
assert_eq "agy" "$(row_get 1 r.runner)" "author (usage): runner"
assert_eq "100" "$(row_get 1 r.usage.input_tokens)" "author (usage): input_tokens 100"
assert_eq "50" "$(row_get 1 r.usage.output_tokens)" "author (usage): output_tokens 50"
assert_eq "30" "$(row_get 1 r.usage.reasoning_tokens)" "author (usage): thinking lands in reasoning_tokens 30"
assert_eq "7" "$(row_get 1 r.usage.cache_read_input_tokens)" "author (usage): cache_read on the row"
assert_eq "provider_response" "$(row_get 1 r.usage_source)" "author (usage): usage_source"
USAGE_STATE="$AUTOPILOT_STATE_DIR"
draft_of "$TEST_TMP/usage.json" "$TEST_TMP/usage.draft"
assert_eq "$(cmp -s "$TEST_TMP/usage.draft" "$BODY" && printf same || printf differs)" "same" \
  "author (usage): the draft is exactly the framed body the fake agy wrote"

# ── 2. agy author without usage: still authors, usage null, draft byte-identical ───────────────
author_run nousage "$AGY_NOUSAGE"
assert_eq "$RC" "0" "author (no usage): exits 0 ($(tail -c 300 "$TEST_TMP/nousage.err"))"
assert_eq "$(jget "$TEST_TMP/nousage.json" status)" "authored" "author (no usage): result is authored"
assert_eq "$(jget "$TEST_TMP/nousage.json" usage)" "null" "author (no usage): result JSON usage is null"
assert_eq "$(nrows)" "1" "author (no usage): exactly one finished row"
assert_eq "none" "$(row_get 1 r.usage_source)" "author (no usage): usage_source none"
assert_eq "null" "$(row_get 1 r.usage.input_tokens)" "author (no usage): input_tokens null, never 0"
assert_eq "null" "$(row_get 1 r.usage.reasoning_tokens)" "author (no usage): reasoning_tokens null, never 0"
draft_of "$TEST_TMP/nousage.json" "$TEST_TMP/nousage.draft"
assert_eq "$(cmp -s "$TEST_TMP/usage.draft" "$TEST_TMP/nousage.draft" && printf same || printf differs)" "same" \
  "author: the draft with usage is byte-identical to the draft without usage"

# ── 6. alias precedence + no double count ───────────────────────────────────────────────────────
ALIAS="$(node -e '
const { normalizeUsage } = require(process.argv[1]);
const pick = (u) => normalizeUsage(u).reasoning_tokens;
process.stdout.write(JSON.stringify({
  alias_only: pick({ thinking_tokens: 30 }),
  canonical_first: pick({ reasoning_tokens: 12, thinking_tokens: 30 }),
  alias_first: pick({ thinking_tokens: 30, reasoning_tokens: 12 }),
  canonical_only: pick({ reasoning_tokens: 12 }),
}));
' "$USAGE_LIB")"
assert_eq "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).alias_only))' "$ALIAS")" "30" \
  "thinking_tokens fills an absent reasoning_tokens"
assert_eq "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).canonical_first))' "$ALIAS")" "12" \
  "an existing reasoning_tokens is not overwritten (canonical key first)"
assert_eq "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).alias_first))' "$ALIAS")" "12" \
  "an existing reasoning_tokens is not overwritten (alias key first)"
assert_eq "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).canonical_only))' "$ALIAS")" "12" \
  "a canonical reasoning_tokens is untouched"

# The role report total: input + output + cache columns only. Adding reasoning (30) again would
# make it 187; the thinking is already inside output_tokens.
node "$REPO_ROOT/scripts/dispatch-usage-report.js" --by-role --since 7d --runs-dir "$USAGE_STATE" \
  --out "$TEST_TMP/role-report.json" > /dev/null 2>"$TEST_TMP/role-report.err"
assert_eq "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).totals.tokens));' "$TEST_TMP/role-report.json")" "157" \
  "role report total is 157 (100+50+7): reasoning_tokens is never added a second time"

# ── 3./4./5. resolve-review-loop.sh ─────────────────────────────────────────────────────────────
family_of() {
  local e; e="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  case "$e" in
    *minimax*|*abab*) echo minimax ;;
    *kimi*|*moonshot*) echo moonshot ;;
    *glm*|*zhipu*) echo zhipu ;;
    *grok*|*composer*) echo xai ;;
    *gpt*|*codex*|*o1*|*o3*|*o4*) echo openai ;;
    *claude*|*opus*|*sonnet*|*haiku*) echo anthropic ;;
    *qwen*|*qwq*) echo alibaba ;;
    *deepseek*) echo deepseek ;;
    *gemini*|*flash*|*bison*) echo google ;;
    *) echo unknown ;;
  esac
}
resolve_cfg() { # resolve_cfg <config> <tag> -> sets RRL_RC, RRL_OUT, RRL_ERR
  RRL_RC=0
  REVIEW_LOOP_CONFIG_OVERRIDE="$1" bash "$RRL" > "$TEST_TMP/$2.out" 2> "$TEST_TMP/$2.err" || RRL_RC=$?
  RRL_OUT="$(cat "$TEST_TMP/$2.out")"
  RRL_ERR="$(cat "$TEST_TMP/$2.err")"
}

CARBON_CFG="$TEST_TMP/carbon-reviewer.md"
cat > "$CARBON_CFG" <<'EOF'
- override: reviewer | until 2099-01-01 | agy carbon reviewer
- reviewer_engine: gemini-4-carbon-high
- reviewer_runner: agy
- reviewer_effort: high
- consult_dispatch: off
- discuss_dispatch: off
EOF
resolve_cfg "$CARBON_CFG" carbon
assert_eq "$RRL_RC" "0" "carbon reviewer config resolves (exit 0)"
assert_eq "$(jget "$TEST_TMP/carbon.out" reviewer_engine)" "gemini-4-neon-high" \
  "a written gemini-4-carbon-high reviewer resolves to the live id"
assert_neq "$(jget "$TEST_TMP/carbon.out" reviewer_cloud_fallback_rung)" "null" \
  "the agy seat with no written retreat gets one"
RUNG_ENGINE="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).reviewer_cloud_fallback_rung;process.stdout.write(r && r.engine ? String(r.engine) : "");' "$TEST_TMP/carbon.out")"
assert_neq "$(family_of "$RUNG_ENGINE")" "google" \
  "the retreat is another family, not the renamed seat itself (${RUNG_ENGINE:-none})"
assert_eq "$(node -e 'try { JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write("json"); } catch (e) { process.stdout.write("not-json"); }' "$TEST_TMP/carbon.out")" "json" \
  "stdout is still one JSON document"
assert_eq "$(grep -c '已改用' "$TEST_TMP/carbon.out" || true)" "0" "the rename line never reaches stdout"
assert_eq "$(grep -c 'agy：gemini-4-carbon-high 已改用 gemini-4-neon-high' "$TEST_TMP/carbon.err" || true)" "1" \
  "the rename is announced once, on stderr"

EXPLICIT_CFG="$TEST_TMP/explicit-reviewer.md"
cat > "$EXPLICIT_CFG" <<'EOF'
- override: reviewer | until 2099-01-01 | agy carbon reviewer with a written retreat
- reviewer_engine: gemini-4-carbon-high
- reviewer_runner: agy
- reviewer_effort: high
- reviewer_cloud_fallback_rung: gpt-6.1-sol/high@codex
- consult_dispatch: off
- discuss_dispatch: off
EOF
resolve_cfg "$EXPLICIT_CFG" explicit
assert_eq "$RRL_RC" "0" "explicit retreat config resolves (exit 0)"
assert_eq "$(jget "$TEST_TMP/explicit.out" reviewer_cloud_fallback_rung)" \
  '{"engine":"gpt-6.1-sol","effort":"high","runner":"codex"}' \
  "a written retreat is kept as written"

finalize_test
