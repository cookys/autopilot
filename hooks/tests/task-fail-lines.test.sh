#!/usr/bin/env bash
# Failure lines: counted n, duplicate run, uncounted, unreadable history, jsonl fallback, write switch, task-attempts.
. "$(dirname "$0")/lib.sh"
unset GIT_ALLOW_PROTOCOL AUTOPILOT_PARENT_SESSION_ID AUTOPILOT_TASK_FAIL_WRITE
export GIT_CONFIG_COUNT=0

STAGE="$REPO_ROOT/scripts/lib/stage-event.js"
ATTEMPTS="$REPO_ROOT/scripts/task-attempts.js"
MODE="$TEST_TMP/mode"
STATE="$TEST_TMP/fleet-state"
BIN="$TEST_TMP/bin"
mkdir -p "$MODE" "$STATE" "$BIN"
export AUTOPILOT_SESSION_MODE_DIR="$MODE"
unset AUTOPILOT_SESSION_ID XDG_RUNTIME_DIR
export FLEET_BIN="$BIN/fleet"
export FLEET_LOG="$TEST_TMP/fleet.log"
export FLEET_STATE="$STATE"
: > "$FLEET_LOG"

cat > "$BIN/fleet" << 'EOF'
#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const state = process.env.FLEET_STATE;
const log = process.env.FLEET_LOG;
fs.appendFileSync(log, args.map((a) => a.replace(/\n/g, ' ')).join('\n') + '\n---\n');
function taskPath(id) { return path.join(state, id + '.json'); }
if (args[0] === 'task' && args[1] === 'show') {
  const p = taskPath(args[2]);
  if (!fs.existsSync(p)) { process.stderr.write('missing\n'); process.exit(1); }
  if (process.env.SHOW_RC && process.env.SHOW_RC !== '0') process.exit(Number(process.env.SHOW_RC));
  process.stdout.write(fs.readFileSync(p));
  process.exit(0);
}
if (args[0] === 'task' && args[1] === 'comment') {
  const rc = process.env.COMMENT_RC || '0';
  if (rc !== '0') { process.stderr.write('comment failed\n'); process.exit(Number(rc)); }
  const p = taskPath(args[2]);
  if (!fs.existsSync(p)) { process.stderr.write('missing\n'); process.exit(1); }
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!Array.isArray(j.comments)) j.comments = [];
  j.comments.push({ text: args.slice(3).join(' ') });
  fs.writeFileSync(p, JSON.stringify(j));
  process.exit(0);
}
if (args[0] === 'tasks') {
  process.stdout.write(fs.readFileSync(path.join(state, 'tasks.json'), 'utf8'));
  process.exit(0);
}
process.exit(0);
EOF
chmod +x "$BIN/fleet"

put_task() {
  node -e 'const fs=require("fs"); fs.writeFileSync(process.argv[1], process.argv[2]);' "$STATE/$1.json" "$2"
}

# Recent ULID (first 10 chars = now) so --since 24h keeps the row.
ulid_now() {
  node -e '
    const c = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let t = Date.now();
    let s = "";
    for (let i = 0; i < 10; i++) { s = c[t % 32] + s; t = Math.floor(t / 32); }
    process.stdout.write(s + "0000000000000000");
  '
}

run_fail() {
  node "$STAGE" fail "$@"
}

HEAD_ID="$(ulid_now)"
CHILD_ID="$(ulid_now)"
# Distinct suffix so the two ids differ even in the same millisecond.
HEAD_ID="${HEAD_ID:0:25}A"
CHILD_ID="${CHILD_ID:0:25}B"

put_task "$HEAD_ID" "$(node -e 'process.stdout.write(JSON.stringify({task_id:process.argv[1], title:"head", comments:[], superseded_by:process.argv[2]}))' "$HEAD_ID" "$CHILD_ID")"
put_task "$CHILD_ID" "$(node -e 'process.stdout.write(JSON.stringify({task_id:process.argv[1], title:"child", comments:[], supersedes:process.argv[2]}))' "$CHILD_ID" "$HEAD_ID")"
node -e 'const fs=require("fs"); fs.writeFileSync(process.argv[1], JSON.stringify([{task_id:process.argv[2], title:"child"},{task_id:process.argv[3], title:"head"}]));' \
  "$STATE/tasks.json" "$CHILD_ID" "$HEAD_ID"

# counted n starts at 1, then 2 on a new event
OUT1="$(run_fail --task "$CHILD_ID" --phase 實作 --kind build-red --engine grok --event run-a --counted)"
assert_contains "$OUT1" '"ok":true' "first counted fail is ok"
assert_contains "$OUT1" '[fail:實作/1]' "first counted line is n=1"
assert_contains "$(cat "$FLEET_LOG")" "task
comment
$CHILD_ID" "comment verb is used"
assert_not_contains "$(cat "$FLEET_LOG")" "task
progress" "progress verb is not used"
assert_not_contains "$(cat "$FLEET_LOG")" "task
update" "update verb is not used"

OUT2="$(run_fail --task "$CHILD_ID" --phase 實作 --kind build-red --engine grok --event run-b --counted --detail "suite red")"
assert_contains "$OUT2" '[fail:實作/2]' "second event is n=2"
assert_contains "$OUT2" 'suite red' "detail is on the line"

# same run + kind is not written again
BEFORE="$(grep -c '^comment$' "$FLEET_LOG" || true)"
OUT3="$(run_fail --task "$CHILD_ID" --phase 實作 --kind build-red --engine grok --event run-a --counted)"
assert_contains "$OUT3" '"skipped":"duplicate"' "resend of the same run is a duplicate"
AFTER="$(grep -c '^comment$' "$FLEET_LOG" || true)"
assert_eq "$AFTER" "$BEFORE" "duplicate writes no second comment"

# uncounted
OUT4="$(run_fail --task "$CHILD_ID" --phase 合併 --kind land-skip --engine grok --event merge-1 --uncounted)"
assert_contains "$OUT4" '[fail:合併/-]' "uncounted line uses -"

# history missing the comments field -> counted uses ?
BARE_ID="${HEAD_ID:0:25}C"
put_task "$BARE_ID" "$(node -e 'process.stdout.write(JSON.stringify({task_id:process.argv[1], title:"bare"}))' "$BARE_ID")"
OUT5="$(run_fail --task "$BARE_ID" --phase 實作 --kind build-red --engine grok --event run-q --counted)"
assert_contains "$OUT5" '[fail:實作/?]' "missing comments field writes ?"

# show failure -> ?
SHOW_ID="${HEAD_ID:0:25}D"
export SHOW_RC=1
OUT6="$(run_fail --task "$SHOW_ID" --phase 合併 --kind land-red --engine opus --event run-s --counted)"
assert_contains "$OUT6" '[fail:合併/?]' "show failure writes ?"
unset SHOW_RC

# comment failure lands in task-failures.jsonl and still returns the line
export COMMENT_RC=1
JSONL_ID="${HEAD_ID:0:25}E"
put_task "$JSONL_ID" "$(node -e 'process.stdout.write(JSON.stringify({task_id:process.argv[1], title:"jsonl", comments:[]}))' "$JSONL_ID")"
OUT7="$(run_fail --task "$JSONL_ID" --phase 實作 --kind build-red --engine grok --event run-j --counted 2>"$TEST_TMP/jsonl.err")"
assert_contains "$OUT7" '[fail:實作/1]' "comment failure still returns the line"
assert_file_exists "$MODE/task-failures.jsonl"
assert_contains "$(cat "$MODE/task-failures.jsonl")" "$JSONL_ID" "jsonl names the task"
assert_contains "$(cat "$MODE/task-failures.jsonl")" 'run-j' "jsonl keeps the line"
unset COMMENT_RC

# write switch
export AUTOPILOT_TASK_FAIL_WRITE=0
SW_ID="${HEAD_ID:0:25}F"
put_task "$SW_ID" "$(node -e 'process.stdout.write(JSON.stringify({task_id:process.argv[1], title:"off", comments:[]}))' "$SW_ID")"
BEFORE="$(grep -c '^comment$' "$FLEET_LOG" || true)"
OUT8="$(run_fail --task "$SW_ID" --phase 實作 --kind build-red --engine grok --event run-off --counted)"
assert_contains "$OUT8" '"skipped":"disabled"' "write switch skips"
AFTER="$(grep -c '^comment$' "$FLEET_LOG" || true)"
assert_eq "$AFTER" "$BEFORE" "write switch issues no comment"
unset AUTOPILOT_TASK_FAIL_WRITE
node -e 'const fs=require("fs"); const p=process.argv[1]; const j=JSON.parse(fs.readFileSync(p,"utf8")); j.comments=[]; fs.writeFileSync(p, JSON.stringify(j));' "$STATE/$SW_ID.json" 2>/dev/null || true
assert_not_contains "$(node -e 'const fs=require("fs"); process.stdout.write(fs.readFileSync(process.argv[1],"utf8"));' "$STATE/$SW_ID.json")" "run-off" "disabled call did not leave a comment"

# task-attempts: counted, uncounted, ? resolved by a later numbered line, unresolved ?, unreadable chain
RES_ID="${HEAD_ID:0:25}G"
put_task "$RES_ID" "$(node -e '
const id = process.argv[1];
const comments = [
  { text: "[fail:實作/?] build-red engine=grok run=run-later" },
  { text: "[fail:實作/1] build-red engine=grok run=run-later" },
  { text: "[fail:實作/?] build-red engine=grok run=run-open" },
  { text: "[fail:合併/-] land-skip engine=grok run=merge-z" }
];
process.stdout.write(JSON.stringify({ task_id: id, title: "mix", comments }));
' "$RES_ID")"
node -e 'const fs=require("fs"); const p=process.argv[1]; const rows=JSON.parse(fs.readFileSync(p,"utf8")); rows.push({task_id:process.argv[2], title:"mix"}); fs.writeFileSync(p, JSON.stringify(rows));' \
  "$STATE/tasks.json" "$RES_ID"

REP="$(node "$ATTEMPTS" --since 24h --task "$RES_ID" --json)"
assert_contains "$REP" '"counted":1' "numbered lines dedupe to one counted attempt"
assert_contains "$REP" '"uncounted":1' "uncounted dash line is counted"
assert_contains "$REP" '"unknown":true' "unresolved ? marks the phase unknown"

# a chain whose show fails is unknown, not zero
export SHOW_RC=1
REP2="$(node "$ATTEMPTS" --since 24h --task "$SHOW_ID" --json)"
assert_contains "$REP2" '"unknown":true' "unreadable history is unknown"
assert_not_contains "$REP2" '"counted":0' "unreadable history is not reported as zero"
unset SHOW_RC

# chain head is the report key when the child holds the lines
REP3="$(node "$ATTEMPTS" --since 24h --json)"
assert_contains "$REP3" "$HEAD_ID" "chain reports the head id"
node -e '
const fs = require("fs");
const rep = JSON.parse(process.argv[1]);
const ids = (rep.tasks || []).map((t) => t.task);
if (!ids.includes(process.argv[2])) { console.error("missing head"); process.exit(1); }
if (ids.includes(process.argv[3])) { console.error("child listed separately"); process.exit(1); }
' "$REP3" "$HEAD_ID" "$CHILD_ID"
assert_exit_code "$?" "0" "attempts group the chain under the head"

# emitStage still writes a progress update, not a comment-only path
node -e 'require(process.argv[1]).emitStage({taskId:process.argv[2], stage:"merged", sha:"abc123", detail:"abc123"})' "$STAGE" "$CHILD_ID" >/dev/null
assert_contains "$(cat "$FLEET_LOG")" "task
update
$CHILD_ID" "emitStage still uses task update"

finalize_test
