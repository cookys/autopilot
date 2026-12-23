#!/usr/bin/env bash
# Card-bound `edit` exception: read AND write of exactly the listed absolute files, 24 h at most. Sandbox HOME only.
set -eu
repo=$(cd "$(dirname "$0")/../.." && pwd)
guard=${GUARD:-$repo/hooks/claude-home-read-guard.js}
tmp="${TMPDIR:-/tmp}/autopilot-tests-$(id -u)"
mkdir -p "$tmp" 2>/dev/null && chmod 700 "$tmp" 2>/dev/null || true
tmp=$(mktemp -d "$tmp/run-XXXXXX") || tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS='*'
export HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" AUTOPILOT_CLAUDE_HOME_ROOTS="$tmp/home" AUTOPILOT_FLEET_BIN="$tmp/fleet" FLEET_RC=0
export FLEET_OPTION=approve FLEET_ANSWER=a1 FLEET_REVISION=1
export FLEET_ANSWERED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
export CARD_QUESTION_FILE="$tmp/card-question.txt" CARD_BACKGROUND_FILE="$tmp/card-background.txt" CARD_SHA=dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd
c="$HOME/.claude"
mkdir -p "$c" "$XDG_RUNTIME_DIR" "$tmp/copyout"
echo rules > "$c/CLAUDE.md"; echo '{}' > "$c/settings.json"; echo secret > "$c/.credentials.json"; echo n > "$c/other.md"
cat > "$AUTOPILOT_FLEET_BIN" <<'SH'
#!/usr/bin/env bash
# Stub courier. Card text is whatever the test wrote into CARD_QUESTION_FILE / CARD_BACKGROUND_FILE.
set -eu
if [ "${1:-}" = decision ] && [ "${2:-}" = verify ]; then
  [ "${FLEET_RC:-0}" = 0 ]
  exec node -e 'const a=process.argv.slice(1); const o={outcome:"verified",card_id:a[0],answer_id:a[1],via:"local",option:process.env.FLEET_OPTION||"approve",card_revision:Number(process.env.FLEET_REVISION||1),answered_at:process.env.FLEET_ANSWERED_AT,operator:null}; if(process.env.OMIT_FREE_TEXT!=="1") o.free_text=process.env.FLEET_FREE_TEXT?process.env.FLEET_FREE_TEXT:null; process.stdout.write(JSON.stringify(o))' "$3" "$4"
fi
if [ "${1:-}" = decision ] && [ "${2:-}" = show ]; then
  [ "${SHOW_RC:-0}" = 0 ]
  exec node -e 'const fs=require("fs"); const id=process.argv[1]; const rev=Number(process.env.FLEET_REVISION||1); const at=process.env.FLEET_ANSWERED_AT; const q=fs.readFileSync(process.env.CARD_QUESTION_FILE,"utf8"); const b=fs.readFileSync(process.env.CARD_BACKGROUND_FILE,"utf8"); const omitQ=process.env.OMIT_QUESTION==="1"; const card={card_id:id,background:omitQ?q:b,options:[{label:process.env.FLEET_OPTION||"approve"}],card_revision:rev,card_sha256:process.env.CARD_SHA||""}; if(!omitQ) card.question=q; if(process.env.BG_NONSTRING==="1") card.background=[b]; const shape=process.env.SHOW_SHAPE||""; let body; if (shape==="hub") body={answer_content_sha256:process.env.FLEET_SHOW_SHA||process.env.CARD_SHA,basis:"in_session",card,origin_courier:"other",published_age_ms:1,source:"hub",state:"answered"}; else if (shape==="neither") body={basis:"in_session",card,origin_courier:"other",published_age_ms:1,source:"hub",state:"answered"}; else body={card,state:"answered",answer:{card_id:id,answer_id:process.env.FLEET_ANSWER,option:process.env.FLEET_OPTION||"approve",card_revision:rev,answered_at:at}}; process.stdout.write(JSON.stringify(body))' "$3"
fi
exit "${FLEET_RC:-0}"
SH
chmod +x "$AUTOPILOT_FLEET_BIN"
card=d-f31a1a33; sha=dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd
grant="$XDG_RUNTIME_DIR/autopilot/card-exceptions/$card.json"
future=$(date -u -d '+23 hours' +%Y-%m-%dT%H:%M:%SZ)
card_edit() {
  node -e 'const fs=require("fs"); const hours=Number(process.argv[1]); const files=process.argv.slice(2); const line="AUTOPILOT-CLAUDE-HOME-GRANT "+JSON.stringify({option:"approve",mode:"edit",hours,files}); fs.writeFileSync(process.env.CARD_QUESTION_FILE,"Approve the scoped Claude home grant.\n"+line+"\n"); fs.writeFileSync(process.env.CARD_BACKGROUND_FILE,"Background without a second grant line.\n");' "$1" "${@:2}"
}
card_edit 24 "$c/CLAUDE.md" "$c/settings.json"
g() { node "$repo/scripts/card-exception-grant.js" "$@"; }
chk() {
  local expected=$1 cmd=$2 output
  output=$(node -e 'process.stdout.write(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:process.argv[1]},cwd:"/tmp/test-project"}))' "$cmd" | node "$guard")
  if [ "$expected" = deny ]; then [[ "$output" == *'"deny"'* ]] || { echo "FAIL: expected deny: $cmd"; exit 1; }
  else [ -z "$output" ] || { echo "FAIL: expected allow: $cmd"; exit 1; }; fi
}
# 1. no grant: read and write blocked
chk deny "cat $c/CLAUDE.md"
chk deny "sed -i s/a/b/ $c/CLAUDE.md"
# grant-time refusals
rej() { set +e; g grant --card "$card" --answer a1 --content-sha256 "$sha" --mode edit "$@" 2>/dev/null; local rc=$?; set -e; [ "$rc" = 2 ] && [ ! -e "$grant" ] || { echo "FAIL: grant accepted: $*"; exit 1; }; }
rej --files "$c/CLAUDE.md"
rej --files CLAUDE.md --expires-at "$future"
rej --files "$c/.credentials.json" --expires-at "$future"
rej --files "$c/*.md" --expires-at "$future"
rej --files "$c/../x" --expires-at "$future"
rej --files "$c/CLAUDE.md" --expires-at "$(date -u -d '+25 hours' +%Y-%m-%dT%H:%M:%SZ)"
g grant --card "$card" --answer a1 --content-sha256 "$sha" --mode edit --files "$c/CLAUDE.md,$c/settings.json" --expires-at "$future"
# 2. listed files: read and write pass
chk allow "cat $c/CLAUDE.md"
chk allow "sed -i s/a/b/ $c/CLAUDE.md"
chk allow "echo x >> $c/CLAUDE.md"
chk allow "cat $c/settings.json"
chk allow "cp $tmp/new $c/CLAUDE.md"
# 3. everything else stays blocked
chk deny "cat $c/other.md"
chk deny "sed -i s/a/b/ $c/other.md"
chk deny "cat $c/.credentials.json"
chk deny "echo x > $c/hooks.json"
chk deny "ls -R $HOME"
# 4. courier refusal revokes it
FLEET_RC=1 chk deny "cat $c/CLAUDE.md"
# 5. expired / over-long grant files do not authorize
node -e 'const f=process.argv[1];const g=JSON.parse(require("fs").readFileSync(f));g.expires_at=new Date(Date.now()-1000).toISOString();require("fs").writeFileSync(f,JSON.stringify(g))' "$grant"
chk deny "cat $c/CLAUDE.md"
node -e 'const f=process.argv[1];const g=JSON.parse(require("fs").readFileSync(f));g.expires_at=new Date(Date.now()+864e5*3).toISOString();require("fs").writeFileSync(f,JSON.stringify(g))' "$grant"
chk deny "cat $c/CLAUDE.md"
# 6. revoke
g grant --card "$card" --answer a1 --content-sha256 "$sha" --mode edit --files "$c/CLAUDE.md" --expires-at "$future"
chk allow "cat $c/CLAUDE.md"
g revoke --card "$card"
chk deny "cat $c/CLAUDE.md"
# 7. A verifiable (card, answer, sha) triple does not authorize a hand-edited grant file.
fresh() { g grant --card "$card" --answer a1 --content-sha256 "$sha" --mode edit --files "$c/CLAUDE.md,$c/settings.json" --expires-at "$future"; card_edit 24 "$c/CLAUDE.md" "$c/settings.json"; }
fresh
node -e 'const fs=require("fs"); const p=process.argv[1]; const extra=process.argv[2]; const g=JSON.parse(fs.readFileSync(p)); g.files.push(extra); fs.writeFileSync(p, JSON.stringify(g));' "$grant" "$c/other.md"
chk deny "cat $c/other.md"
chk deny "cat $c/CLAUDE.md"
fresh
node -e 'const fs=require("fs"); const p=process.argv[1]; const dest=process.argv[2]; const g=JSON.parse(fs.readFileSync(p)); g.mode="copy"; g.items=["settings.json"]; g.dest=dest; fs.writeFileSync(p, JSON.stringify(g));' "$grant" "$tmp/copyout"
chk deny "tar -czf $tmp/copyout/a.tgz -C $c settings.json"
fresh
node -e 'const fs=require("fs"); const p=process.argv[1]; const g=JSON.parse(fs.readFileSync(p)); g.mode="usage"; fs.writeFileSync(p, JSON.stringify(g));' "$grant"
chk deny "cat $c/projects/otherseat/x.jsonl"
fresh
card_edit 1 "$c/CLAUDE.md" "$c/settings.json"
node -e 'const fs=require("fs"); const p=process.argv[1]; const g=JSON.parse(fs.readFileSync(p)); g.expires_at=new Date(Date.now()+23*3600*1000).toISOString(); fs.writeFileSync(p, JSON.stringify(g));' "$grant"
chk deny "cat $c/CLAUDE.md"
fresh
printf 'Approve edit of the rules file.\n' > "$CARD_QUESTION_FILE"
printf 'No grant declaration in this card.\n' > "$CARD_BACKGROUND_FILE"
chk deny "cat $c/CLAUDE.md"
fresh
node -e 'const fs=require("fs"); const line="AUTOPILOT-CLAUDE-HOME-GRANT "+JSON.stringify({option:"approve",mode:"edit",hours:24,files:process.argv.slice(1)}); fs.writeFileSync(process.env.CARD_QUESTION_FILE,"Approve.\n"+line+"\n"); fs.writeFileSync(process.env.CARD_BACKGROUND_FILE,line+"\n");' "$c/CLAUDE.md" "$c/settings.json"
chk deny "cat $c/CLAUDE.md"
fresh
FLEET_OPTION=reject chk deny "cat $c/CLAUDE.md"
fresh
FLEET_FREE_TEXT=operator-note chk deny "cat $c/CLAUDE.md"
fresh
SHOW_RC=1 chk deny "cat $c/CLAUDE.md"
# 8. hub-mirrored show has no answer object; the content sha binds the grant
fresh
mkdir -p "$tmp/elsewhere/child"
ln -s "$tmp/elsewhere/child" "$c/link"
g grant --card "$card" --answer a1 --content-sha256 "$sha" --mode edit --files "$c/settings.json" --expires-at "$future"
card_edit 24 "$c/link/../settings.json"
chk deny "cat $c/settings.json"
# Restore the valid declaration for the remaining cases.
fresh
SHOW_SHAPE=hub chk allow "cat $c/CLAUDE.md"
fresh
SHOW_SHAPE=hub FLEET_SHOW_SHA=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee chk deny "cat $c/CLAUDE.md"
fresh
SHOW_SHAPE=neither chk deny "cat $c/CLAUDE.md"
# 9. missing courier fields fail closed: no free_text key, and no string question (declaration only in background)
fresh
OMIT_FREE_TEXT=1 chk deny "cat $c/CLAUDE.md"
fresh
OMIT_QUESTION=1 chk deny "cat $c/CLAUDE.md"
# a present but non-string background could hide a second declaration line
fresh
BG_NONSTRING=1 chk deny "cat $c/CLAUDE.md"
echo 'PASS: claude-home edit grant'
