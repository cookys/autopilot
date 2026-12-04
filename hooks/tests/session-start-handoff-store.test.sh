#!/usr/bin/env bash
# session-start-handoff-store.test.sh — P3 end to end through hooks/session-start.js: one handoff block for the four sources
# and every seat, no double injection with the compaction checkpoint, and the ~/.autopilot/handoff/<repoHash>.md consume path off.

. "$(dirname "$0")/lib.sh"

HOOK="session-start.js"
ID1=01M8Q7AVS0DF2PRNWNXBK7J5H8
TAG='<seat-handoff '

extract_context() {
  node -e "const fs = require('fs'); const input = fs.readFileSync(0,'utf8'); if (!input.trim()) { process.stdout.write(''); process.exit(0); } const parsed = JSON.parse(input); process.stdout.write(parsed?.hookSpecificOutput?.additionalContext || parsed?.additional_context || '');" <<< "$1"
}
count_tag() { grep -o -F "$TAG" <<< "$1" | wc -l | tr -d ' '; }

REPO="$TEST_TMP/repo"
mkdir -p "$REPO"; (cd "$REPO" && git init -q -b main && git config user.email t@t && git config user.name t && echo x > f && git add f && git commit -qm init)

# fake fleet: resume text, --check json, empty task list
cat > "$TEST_TMP/fleet" <<STUB
#!/bin/sh
case "\$*" in
  *--check*) echo '{"last_operator":"先做讀端"}' ;;
  tasks*) echo '[]' ;;
  *) printf 'RESUME x 角色 pm\nIN_FLIGHT (1)\n  $ID1 working x\nUNLANDED (0)\nNEEDS_REPLY (0)\n' ;;
esac
STUB
chmod +x "$TEST_TMP/fleet"
export FLEET_BIN="$TEST_TMP/fleet"
export AUTOPILOT_HANDOFF_ROOT="$TEST_TMP/handoff-root"
export AUTOPILOT_MODEL_HANDOFF_DIR="$TEST_TMP/legacy-handoff"
mkdir -p "$AUTOPILOT_MODEL_HANDOFF_DIR"

write_store() { # seat role
  node -e "
const { write } = require(process.argv[1]);
const role = process.argv[3];
const r = write({ seat: process.argv[2], role, trigger: 'manual', cwd: process.argv[4], timeoutMs: 5000,
  noteObj: { intent: '接續交接 P3，讀端合一之後做整合測試與換版', traps: ['STORE-TRAP-MARK'], decisions: [], open_questions: [],
    next_steps: role === 'pm' ? [{ kind: 'act', text: '寫整合測試', ref: '$ID1' }] : [{ kind: 'wait', text: '等 PM 的 go', who: 'pm' }] } });
if (r.exit !== 0) { console.error(r.error); process.exit(1); }" "$REPO_ROOT/scripts/handoff-write.js" "$1" "$2" "$REPO"
}
write_store pm--claude pm
write_store autopilot--claude worker

# 1. four sources x pm and worker seat: exactly one block
for entry in "cookys/h/pm--claude" "cookys/h/autopilot--claude"; do
  for source in startup clear compact resume; do
    FLEET_ADDRESS="$entry" run_hook "$HOOK" "{\"cwd\":\"$REPO\",\"source\":\"$source\",\"session_id\":\"sid-$source\"}"
    CTX=$(extract_context "$__RUN_STDOUT")
    assert_eq "$(count_tag "$CTX")" "1" "$entry/$source: exactly one handoff block"
    assert_contains "$CTX" "STORE-TRAP-MARK" "$entry/$source: model section injected"
  done
done

# 2. compact with a checkpoint that already carries the block: still one block (resume block adds none)
CP_NAME=$(node -e "process.stdout.write(require('$REPO_ROOT/hooks/state-checkpoint-lib.js').compactionStateName('sid-cp'))")
mkdir -p "$HOME/.autopilot"
printf '## Model handoff\n<seat-handoff seat="pm--claude" source="compact" kind="store">\nCP-BLOCK-MARK\n</seat-handoff>\n' > "$HOME/.autopilot/$CP_NAME"
FLEET_ADDRESS="cookys/h/pm--claude" run_hook "$HOOK" "{\"cwd\":\"$REPO\",\"source\":\"compact\",\"session_id\":\"sid-cp\"}"
CTX=$(extract_context "$__RUN_STDOUT")
assert_contains "$CTX" "CP-BLOCK-MARK" "checkpoint: its block is injected"
assert_eq "$(count_tag "$CTX")" "1" "checkpoint: one block in total, none from the resume block"

# 3. the repoHash consume path is off in store mode (not read, not deleted), on again with the legacy switch
HASH=$(node -e "const c=require('crypto'),fs=require('fs');console.log(c.createHash('sha1').update(fs.realpathSync(process.argv[1])).digest('hex'))" "$REPO")
HDIR="$HOME/.autopilot/handoff"; mkdir -p "$HDIR"
echo '{"handoff_inject":true}' > "$HOME/.autopilot/config.json"
put_old() {
  printf '%s' 'OLD-REPOHASH-MARK' > "$HDIR/$HASH.md"
  node -e "const fs=require('fs'),c=require('crypto');const b=fs.readFileSync(process.argv[1]);fs.writeFileSync(process.argv[2],JSON.stringify({repo_root:fs.realpathSync(process.argv[3]),written_at:new Date().toISOString(),session_id:'s',body_bytes:b.length,gen:c.createHash('sha1').update(b).digest('hex')}))" "$HDIR/$HASH.md" "$HDIR/$HASH.meta.json" "$REPO"
}
put_old
run_hook "$HOOK" "{\"cwd\":\"$REPO\",\"source\":\"clear\",\"session_id\":\"sid-old\"}"
CTX=$(extract_context "$__RUN_STDOUT")
assert_not_contains "$CTX" "OLD-REPOHASH-MARK" "store mode: the repoHash file is not injected"
assert_file_exists "$HDIR/$HASH.md" "store mode: the repoHash file is not consumed"
AUTOPILOT_HANDOFF_READER=legacy run_hook "$HOOK" "{\"cwd\":\"$REPO\",\"source\":\"clear\",\"session_id\":\"sid-old\"}"
CTX=$(extract_context "$__RUN_STDOUT")
assert_contains "$CTX" "OLD-REPOHASH-MARK" "legacy switch: the repoHash file is injected again"
assert_file_absent "$HDIR/$HASH.md" "legacy switch: and consumed"

finalize_test
