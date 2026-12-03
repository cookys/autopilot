#!/usr/bin/env bash
# checkpoint-pm-table — the PM seat's compaction checkpoint carries the "## 接續表" five keys and the model handoff
# note as reserved sections: SessionStart's injection limit cuts optional sections (git, dispatches, marker) first.
. "$(dirname "$0")/lib.sh"
unset AUTOPILOT_SESSION_ID AUTOPILOT_FLEET_ADDRESS
export AUTOPILOT_HANDOFF_READER=legacy   # the table section exists only on the session-file reader
export AUTOPILOT_LIVE_DIR="$TEST_TMP/live"; mkdir -p "$AUTOPILOT_LIVE_DIR"; chmod 0700 "$AUTOPILOT_LIVE_DIR"
HD="$TEST_TMP/handoff"; mkdir -p "$HD"
REPO="$TEST_TMP/repo"; mkdir -p "$REPO"
( cd "$REPO" && git init -q -b main && git config user.email t@t && git config user.name t && echo a > a.txt && git add a.txt && git commit -q -m c1 )
LIB="$REPO_ROOT/scripts/lib/compaction-handoff.js"
TABLE='## 接續表
```yaml
operator_thread: T1
artifacts: A1
pending_rulings: 無
subagent_outputs: S1
card_notes:
  executor: E1
```'
# note: table sits after 9000 bytes of padding, so the capped note section alone cannot carry it
{ printf '## 目標\nG\n\n## 現況\n'; head -c 9000 /dev/zero | tr '\0' 'x'; printf '\n\n%s\n\n## 未完成事項\nnone\n' "$TABLE"; } > "$HD/pm0001.md"
printf '## 目標\nG\n\n## 現況\nno table here\n' > "$HD/pm0002.md"
build() { # sid
  node -e '
const h=require(process.argv[1]);
process.stdout.write(h.buildHandoff({sessionId:process.argv[2],cwd:process.argv[3],dirs:{handoff:process.argv[4],dispatchRuns:process.argv[5]},machineState:"## M\n",tail:null}));' \
    "${LIB_OVERRIDE:-$LIB}" "$1" "$REPO" "$HD" "$TEST_TMP/empty-runs"
}
five() { local o="$1" k n=0; for k in operator_thread artifacts pending_rulings subagent_outputs card_notes executor; do printf '%s' "$o" | grep -q "$k" && n=$((n+1)); done; echo "$n"; }

OUT=$(AUTOPILOT_FLEET_ADDRESS=ns/courier/pm--claude build pm0001)
assert_contains "$OUT" "## 接續表 (reserved, never cut" "table section present, reserved, even when the note is cut"
assert_eq "$(five "$(printf '%s' "$OUT" | sed -n '/## 接續表/,/^## Model/p')")" 6 "all five keys (+executor) carried"
assert_contains "$OUT" "operator_thread: T1" "values come from the note"
assert_contains "$OUT" "## Model Handoff Note (reserved, never cut" "model note is reserved"

OUT=$(AUTOPILOT_FLEET_ADDRESS=ns/courier/pm--claude build pm0002)
assert_contains "$OUT" "接續表 (reserved, never cut" "PM seat without a table in the note still gets the section"
assert_contains "$OUT" "未填" "placeholder says the note has no table"
OUT=$(AUTOPILOT_FLEET_ADDRESS=ns/courier/lane--claude build pm0002)
assert_not_contains "$OUT" "## 接續表" "non-PM seat without a table gets no section"

# injection: optional sections go first, reserved ones stay
OUT=$(AUTOPILOT_FLEET_ADDRESS=ns/courier/pm--claude build pm0001)
VERDICT=$(printf '%s' "$OUT" | node -e '
let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
const { composeSessionStartContext } = require(process.argv[1]);
const body="# Autopilot Compaction Checkpoint\n## Project and Git State\n"+"G".repeat(6000)+"\n\n## Dispatches\n"+"D".repeat(6000)+"\n\n"+d.replace(/^# .*\n/,"");
const ctx=composeSessionStartContext({compactionRecovery:{head:"<autopilot-restored-state>\n",body,tail:"\n</autopilot-restored-state>"},limit:10000,keep:9999,cwd:process.argv[2]});
console.log(ctx.length<=10000?"len-ok":"len-"+ctx.length, ctx.includes("operator_thread: T1")?"table-kept":"table-cut", ctx.includes("## Model Handoff Note")?"note-kept":"note-cut", (ctx.includes("D".repeat(6000))&&ctx.includes("G".repeat(6000)))?"opt-full":"opt-cut")})' "$REPO_ROOT/src/hooks/handlers/session-start.js" "$REPO")
assert_eq "$VERDICT" "len-ok table-kept note-kept opt-cut" "injection keeps table and note, cuts the optional git/dispatch sections"

# negative control: drop the reserved mark from the note title -> the note is no longer protected
MUTF="$REPO_ROOT/scripts/lib/.mut-pm-table.js"; trap 'rm -f "$MUTF"' EXIT
sed_mutant "$LIB" "$MUTF" "s/Model Handoff Note (reserved, never cut)/Model Handoff Note/"
MUT=$(AUTOPILOT_FLEET_ADDRESS=ns/courier/pm--claude LIB_OVERRIDE="$MUTF" build pm0001)
assert_not_contains "$MUT" "Model Handoff Note (reserved" "negative control: mutant loses the reserved mark (test above goes red)"
finalize_test
