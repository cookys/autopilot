#!/usr/bin/env bash
# M1-M3/M5 pre-open gate on scripts/open-decision.js. Replay fixture uses placeholders only.
# Negative control: delete the OVERREACH_TIER_GATE return and the tier-0 card opens (this assertion would go red).
. "$(dirname "$0")/lib.sh"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
unset AUTOPILOT_ROOT_RUN_ID AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID CLAUDE_SESSION_ID CODEX_THREAD_ID AUTOPILOT_PARENT_SESSION_ID
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/modes" AUTOPILOT_RUNS_WATCH_AUTOSTART=0 AUTOPILOT_DECISION_RECALL=off AUTOPILOT_CARD_PREGATE=on
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
OD="$REPO_ROOT/scripts/open-decision.js"
FIX="$REPO_ROOT/hooks/tests/fixtures/open-decision-overreach/cards.json"
GIT="git -c user.email=t@example.com -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
R="$TEST_TMP/repo"; mkdir -p "$R"; $GIT -C "$R" init -q; $GIT -C "$R" commit -q --allow-empty -m base
export OPEN_DECISION_PRECEDENT_JSON="$TEST_TMP/precedent.json"
node -e 'const f=require(process.argv[1]); require("fs").writeFileSync(process.argv[2], JSON.stringify(f.precedent))' "$FIX" "$OPEN_DECISION_PRECEDENT_JSON"
export AUTOPILOT_GO_LEDGER="$TEST_TMP/go-ledger.txt" AUTOPILOT_OPERATOR_DAILY="$TEST_TMP/daily.txt"
: > "$AUTOPILOT_GO_LEDGER"

run_card() {
  local script="$1" id="$2"
  node -e '
const {spawnSync}=require("child_process");
const fix=require(process.argv[1]);
const id=process.argv[2];
const script=process.argv[3];
const cwd=process.argv[4];
const card=fix.cards.find(c=>c.id===id);
const args=["open","--cwd",cwd,"--root-run-id","root-t"];
for (const [k,v] of Object.entries(card.args)) {
  if (Array.isArray(v)) { for (const one of v) args.push("--"+k, one); }
  else args.push("--"+k, String(v));
}
const r=spawnSync(process.execPath,[script,...args],{encoding:"utf8"});
process.stdout.write(r.stdout||"");
process.stderr.write(r.stderr||"");
process.exit(r.status===null?1:r.status);
' "$FIX" "$id" "$script" "$R" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
  RC=$?; OUT="$(cat "$TEST_TMP/out")"; ERR="$(cat "$TEST_TMP/err")"
}

while read -r id; do
  run_card "$OD" "$id"
  expect="$(node -e 'const f=require(process.argv[1]); const c=f.cards.find(x=>x.id===process.argv[2]); process.stdout.write(c.expect+"\n"+c.reason)' "$FIX" "$id")"
  exp="${expect%%$'\n'*}"
  reason="${expect#*$'\n'}"
  echo "$id rc=$RC"
  echo "$ERR"
  if [ "$exp" = open ]; then
    assert_eq "$RC" 0 "$id opens"
    assert_contains "$OUT" "d-" "$id prints an id"
  else
    assert_eq "$RC" 7 "$id refused"
    assert_contains "$ERR" "$reason" "$id reason"
    assert_eq "$OUT" "" "$id writes nothing"
  fi
done < <(node -e 'const f=require(process.argv[1]); for (const c of f.cards) process.stdout.write(c.id+"\n")' "$FIX")

# reduced presence step opens
node -e '
const {spawnSync}=require("child_process");
const fix=require(process.argv[1]);
const args=["open","--cwd",process.argv[3],"--root-run-id","root-t"];
for (const [k,v] of Object.entries(fix.presence_step.args)) args.push("--"+k, String(v));
const r=spawnSync(process.execPath,[process.argv[2],...args],{encoding:"utf8"});
process.stdout.write(r.stdout||""); process.stderr.write(r.stderr||"");
process.exit(r.status===null?1:r.status);
' "$FIX" "$OD" "$R" >"$TEST_TMP/step.out" 2>"$TEST_TMP/step.err"
assert_eq "$?" 0 "presence --kind step with the four fields opens"
assert_contains "$(cat "$TEST_TMP/step.out")" "d-" "presence step prints an id"

# presence 步驟加 hangar-path=none 時 tier 0、1 放行；具體路徑或決定卡照舊拒絕
CPT=(--cookys-path-tried 01M97NVZ07R4D4660985655W3E)
STEP_F=(--device phone-1 --location "example-host bench" --screen-text 允許 --verification "貼上後登入成功")
node "$OD" open --category presence --kind step --tier 1 --scope external --hangar-path none --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --operator-step-none "test fixture" --question "貼公鑰" "${STEP_F[@]}" "${CPT[@]}" >"$TEST_TMP/t1none.out" 2>"$TEST_TMP/t1none.err"
assert_eq "$?" 0 "presence step tier 1 with hangar-path none opens"
assert_contains "$(cat "$TEST_TMP/t1none.out")" "d-" "presence tier 1 none prints an id"
node "$OD" open --category presence --kind step --tier 0 --scope external --hangar-path none --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --operator-step-none "test fixture" --question "貼公鑰零" "${STEP_F[@]}" "${CPT[@]}" >"$TEST_TMP/t0none.out" 2>"$TEST_TMP/t0none.err"
assert_eq "$?" 0 "presence step tier 0 with hangar-path none opens"
# hangar-path 寫「機隊沒有路徑：…」說明文字也算沒有路徑（單 01M9341W9T 實測被擋後補）
node "$OD" open --category presence --kind step --tier 1 --scope fleet-internal --hangar-path "機隊沒有路徑：需操作員本人到機房按實體鈕" --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --operator-step-none "test fixture" --question "按實體鈕" "${STEP_F[@]}" "${CPT[@]}" >"$TEST_TMP/t1phr.out" 2>"$TEST_TMP/t1phr.err"
assert_eq "$?" 0 "presence step tier 1 fleet-internal with a no-path sentence opens"
assert_contains "$(cat "$TEST_TMP/t1phr.out")" "d-" "no-path sentence prints an id"
node "$OD" open --category presence --kind step --tier 1 --scope external --hangar-path "ops 可用 ssh 代貼" --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --operator-step-none "test fixture" --question "貼公鑰有路徑" "${STEP_F[@]}" >"$TEST_TMP/t1path.out" 2>"$TEST_TMP/t1path.err"
assert_eq "$?" 0 "presence step tier 1 with a concrete hangar-path opens: presence is not a tier block"
assert_contains "$(cat "$TEST_TMP/t1path.out")" "d-" "presence tier 1 with a concrete path prints an id"
node "$OD" open --category goal --tier 1 --scope external --hangar-path "lane 可自己做" --cwd "$R" --executor ns/cc/exec--claude --title '外部範圍要改嗎' --question '外部範圍要改嗎？' --option A::a --option B::b --recommendation A --not-authorized irreversible >"$TEST_TMP/spoof1.out" 2>"$TEST_TMP/spoof1.err"
assert_eq "$?" 0 "scope external is not a tier block, even when the goal label is not paired with goal-change"
node "$OD" open --category goal --tier 1 --scope fleet-internal --hangar-path "read-only compare of <rules-file> on example-host" --cwd "$R" --executor ns/cc/exec--claude --title '要比對嗎' --question '要比對嗎？' --option A::a --option B::b --recommendation A --not-authorized read_only >"$TEST_TMP/spoof2.out" 2>"$TEST_TMP/spoof2.err"
assert_eq "$?" 7 "a read-only comparison relabelled goal is still refused at tier 1"
node "$OD" open --category authority --tier 0 --scope external --hangar-path "lane 可自己做" --cwd "$R" --executor ns/cc/exec--claude --title '外部範圍要授權嗎' --question '外部範圍要授權嗎？' --option A::a --option B::b --recommendation A --not-authorized goal-change >"$TEST_TMP/spoof3.out" 2>"$TEST_TMP/spoof3.err"
assert_eq "$?" 0 "scope external is not a tier block, even when an authority card is not paired with scope-expansion"
node "$OD" open --category goal --tier 1 --scope external --hangar-path "lane 可自己做" --cwd "$R" --executor ns/cc/exec--claude --title '要改嗎' --question '要改嗎？' --option A::a --option B::b --recommendation A --not-authorized "goal-change: 改目標只有操作員能決定" >"$TEST_TMP/dec1.out" 2>"$TEST_TMP/dec1.err"
rc=$?; assert_eq "$rc" 0 "a goal card at tier 1 with a concrete hangar-path opens: goal/authority are owner-only whatever the tier (01M99E517D #1); err: $(head -c 300 "$TEST_TMP/dec1.err")"
assert_contains "$(cat "$TEST_TMP/dec1.out")" "d-" "the goal card prints an id"
node "$OD" open --category authority --tier 0 --scope external --hangar-path "lane 可自己做" --cwd "$R" --executor ns/cc/exec--claude --title '要授權嗎' --question '要授權嗎？' --option A::a --option B::b --recommendation A --not-authorized scope-expansion >"$TEST_TMP/auth0.out" 2>"$TEST_TMP/auth0.err"
rc=$?; assert_eq "$rc" 0 "an authority card at tier 0 opens; err: $(head -c 300 "$TEST_TMP/auth0.err")"
assert_contains "$(head -n 1 "$TEST_TMP/spoof2.err")" "goal-change" "the tier refusal lists the legal --not-authorized values on its first line"
assert_contains "$(cat "$TEST_TMP/spoof2.err")" "這樣寫就會過" "the tier refusal names the external bypass"
# hangar-path 寫「none: <理由>」也算沒有路徑（單 01M96NCFJV：pico 修復 presence/identity 被擋）
node "$OD" open --category presence --kind step --tier 1 --scope external --hangar-path "none: 機隊沒有 console 路徑，需操作員自己的 key 或供應商 VNC" --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --operator-step-none "test fixture" --question "VNC 登入" "${STEP_F[@]}" "${CPT[@]}" >"$TEST_TMP/t1nonec.out" 2>"$TEST_TMP/t1nonec.err"
assert_eq "$?" 0 "presence step tier 1 with hangar-path 'none: reason' opens"
node "$OD" open --category identity --tier 0 --scope fleet-internal --hangar-path "none：需操作員自己的 key" --reversible yes --signals new-login --operator-step-none "test fixture" --not-answered-before "test fixture" --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --title '用你的 key 登入嗎？' --question '用你的 key 登入嗎？' --option A::a --option B::b --recommendation A --not-authorized irreversible >"$TEST_TMP/idnonec.out" 2>"$TEST_TMP/idnonec.err"
assert_eq "$?" 0 "identity tier 0 with hangar-path 'none：reason' opens"
node "$OD" open --category presence --kind step --tier 1 --scope fleet-internal --hangar-path "nonexistent-path ops 可代做" --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --operator-step-none "test fixture" --question "VNC 有路徑" "${STEP_F[@]}" >"$TEST_TMP/t1nonex.out" 2>"$TEST_TMP/t1nonex.err"
assert_eq "$?" 7 "a hangar-path merely starting with the letters none is still refused"
# 七類之一且 hangar-path=none：identity tier 1 放行（PM 擴範圍，單 01M9341W9T）
node "$OD" open --category identity --tier 1 --scope fleet-internal --hangar-path none --reversible yes --signals new-login --operator-step-none "test fixture" --not-answered-before "test fixture" --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --title '要複製金鑰嗎？' --question '要複製金鑰嗎？' --option A::a --option B::b --recommendation A --not-authorized irreversible >"$TEST_TMP/idt1.out" 2>"$TEST_TMP/idt1.err"
assert_eq "$?" 0 "identity tier 1 with hangar-path none opens"
assert_contains "$(cat "$TEST_TMP/idt1.out")" "d-" "identity tier 1 none prints an id"

# 閘：presence step 寫 none 又沒有 --cookys-path-tried → 拒絕（負控）
node "$OD" open --category presence --kind step --tier 1 --scope external --hangar-path "none: 需操作員" --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --operator-step-none "test fixture" --question "貼公鑰無實證" "${STEP_F[@]}" >"$TEST_TMP/cpt1.out" 2>"$TEST_TMP/cpt1.err"
assert_eq "$?" 7 "presence step with none and no --cookys-path-tried is refused"
assert_contains "$(cat "$TEST_TMP/cpt1.err")" "先派 hangar 走 cookys→sudo 試，拿失敗實證再開卡" "refusal carries the cookys→sudo sentence"
assert_contains "$(cat "$TEST_TMP/cpt1.err")" "--cookys-path-tried" "refusal names the missing flag"
node "$OD" open --category presence --kind step --tier 1 --scope external --hangar-path "none: 需操作員" --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --operator-step-none "test fixture" --question "貼公鑰有實證" "${STEP_F[@]}" --cookys-path-tried 01M97NVZ07R4D4660985655W3E >"$TEST_TMP/cpt2.out" 2>"$TEST_TMP/cpt2.err"
assert_eq "$?" 0 "presence step with none and a valid --cookys-path-tried opens"
node "$OD" open --category presence --kind step --tier 1 --scope external --hangar-path none --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --operator-step-none "test fixture" --question "貼公鑰壞id" "${STEP_F[@]}" --cookys-path-tried SHORT >"$TEST_TMP/cpt3.out" 2>"$TEST_TMP/cpt3.err"
assert_eq "$?" 7 "malformed --cookys-path-tried is refused"
node "$OD" open --category presence --kind step --tier 1 --scope external --hangar-path none --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --operator-step-none "test fixture" --question "按機房按鈕" --device "physical:機房按鈕" --location "機房" --screen-text 按鈕 --verification "燈亮" >"$TEST_TMP/cpt4.out" 2>"$TEST_TMP/cpt4.err"
assert_eq "$?" 0 "physical: device without --cookys-path-tried opens"
# identity + none 無 --cookys-path-tried 照舊放行：見下方 idnonec / idt1

# missing step field
node "$OD" open --category presence --kind step --tier 2 --scope external --hangar-path none --cwd "$R" --root-run-id root-t --executor ns/cc/exec--claude --operator-step-none "test fixture" --question "按允許" --device phone-1 --location "example-host bench" --screen-text 允許 >/dev/null 2>"$TEST_TMP/miss.err"
assert_eq "$?" 7 "step missing --verification is refused"
assert_contains "$(cat "$TEST_TMP/miss.err")" "--verification" "missing verification is named"

# red-line allow-list unreadable
OPEN_DECISION_RED_LINE_ANCHORS="$TEST_TMP/no-anchors" node "$OD" open --category goal --tier 2 --scope external --hangar-path none --cwd "$R" --executor ns/cc/exec--claude --title '要改嗎' --question '要改嗎？' --option A::a --option B::b --recommendation A --not-authorized 'red-line:outward-facing' >/dev/null 2>"$TEST_TMP/anchor.err"
assert_eq "$?" 7 "unreadable red-line allow-list refuses"
assert_contains "$(cat "$TEST_TMP/anchor.err")" "fail closed" "unreadable red-line allow-list says fail closed"

# the gate is not opt-in: an open with none of --tier/--scope/--hangar-path is refused, not waved through
env -u AUTOPILOT_CARD_PREGATE node "$OD" open --category goal --cwd "$R" --executor ns/cc/exec--claude --title '要改嗎' --question '要改嗎？' --option A::a --option B::b --recommendation A --not-authorized irreversible >/dev/null 2>"$TEST_TMP/nogate.err"
assert_neq "$?" 0 "open without --tier/--scope/--hangar-path is refused"
assert_contains "$(cat "$TEST_TMP/nogate.err")" "tier" "the refusal names the missing field"

# identity whitelist unreadable fails closed
printf 'C-442faf8d\n' > "$TEST_TMP/constraints.md"
PM_CONSTRAINTS_FILE="$TEST_TMP/constraints.md" AUTOPILOT_CARD_PREGATE= node "$OD" open --category identity --tier 2 --scope external --hangar-path none --reversible no --signals own-login --operator-step-none "test fixture" --executor ns/cc/exec--claude --cwd "$R" --root-run-id root-t --title '要改嗎' --question '要改嗎？' --option A::a --option B::b --recommendation A --not-authorized irreversible >/dev/null 2>"$TEST_TMP/wl.err"
assert_eq "$?" 7 "identity allow-list without keys refuses"
assert_contains "$(cat "$TEST_TMP/wl.err")" "fail closed" "identity allow-list fail closed"

# self-approve: three waiting tasks, zero new operator cards
before="$(find "$R/.git/autopilot/decisions" -name '*.json' 2>/dev/null | wc -l | tr -d ' ')"
cat > "$TEST_TMP/clear-waiting" << 'EOF'
#!/bin/sh
printf '%s\n' "$1" >> "$OPEN_DECISION_CLEARED"
EOF
chmod +x "$TEST_TMP/clear-waiting"
export OPEN_DECISION_CLEAR_WAITING_HOOK="$TEST_TMP/clear-waiting" OPEN_DECISION_CLEARED="$TEST_TMP/cleared"
: > "$OPEN_DECISION_CLEARED"
for id in 01M8AAAABBBBCCCCDDDDEEEEFF 01M8AAAABBBBCCCCDDDDEEEEGG 01M8AAAABBBBCCCCDDDDEEEEHH; do
  node "$OD" self-approve --task "$id" --rule-ref C-442faf8d --assignee ns/cc/hangar--claude >/dev/null 2>"$TEST_TMP/sa.err"
  assert_eq "$?" 0 "self-approve $id"
done
assert_eq "$(wc -l < "$AUTOPILOT_GO_LEDGER" | tr -d ' ')" 3 "go-ledger has one line per task"
assert_eq "$(wc -l < "$AUTOPILOT_OPERATOR_DAILY" | tr -d ' ')" 3 "daily summary has one line per task"
assert_eq "$(wc -l < "$OPEN_DECISION_CLEARED" | tr -d ' ')" 3 "waiting cleared for each task"
after="$(find "$R/.git/autopilot/decisions" -name '*.json' 2>/dev/null | wc -l | tr -d ' ')"
assert_eq "$after" "$before" "self-approve adds no operator-queue card file"

# negative control: gate return removed -> tier 0 card opens
MUT="$TEST_TMP/mut"; rm -rf "$MUT"; mkdir -p "$MUT/scripts"
ln -s "$REPO_ROOT/src" "$MUT/src"
ln -s "$REPO_ROOT/hooks" "$MUT/hooks"
for f in "$REPO_ROOT/scripts"/*; do
  base="$(basename "$f")"
  [ "$base" = open-decision.js ] && continue
  ln -s "$f" "$MUT/scripts/$base"
done
sed_mutant "$OD" "$MUT/scripts/open-decision.js" '/OVERREACH_TIER_GATE/d' || fail "tier mutant did not apply"
run_card "$MUT/scripts/open-decision.js" d-ef530b64
assert_eq "$RC" 0 "mutant (tier gate removed): tier 0 card opens, so the refusal above would be red"
assert_contains "$OUT" "d-" "mutant prints an id"

# a closed card with no recorded answer (withdrawn, dismissed) is not a precedent; an answered one is
UNANS="$TEST_TMP/unanswered.json"
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify([{id:"d-00000001",host:"h",asset:"a",action:"x",status:"closed"},{id:"d-00000002",host:"h",asset:"a",action:"y",status:"answered",answer_id:"ANS1"}]))' "$UNANS"
got="$(OPEN_DECISION_PRECEDENT_JSON="$UNANS" node -e 'const m=require(process.argv[1]); const a=m.precedentHit({host:"h",asset:"a",action:"x"}); const b=m.precedentHit({host:"h",asset:"a",action:"y"}); process.stdout.write(String(a)+" "+(b&&b.answer_id))' "$REPO_ROOT/scripts/lib/card-overreach.js")"
assert_eq "$got" "null ANS1" "unanswered closed card is no precedent, answered one is"

finalize_test
