#!/usr/bin/env bash
# d-194fa034: card-verified read-only exception for own-home hooks/settings/plugin hooks.
set -eu
repo=$(cd "$(dirname "$0")/../.." && pwd)
tmp="${TMPDIR:-/tmp}/autopilot-tests-$(id -u)"
mkdir -p "$tmp" 2>/dev/null && chmod 700 "$tmp" 2>/dev/null || true
tmp=$(mktemp -d "$tmp/run-XXXXXX") || tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS='*'
export HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" AUTOPILOT_CLAUDE_HOME_ROOTS="$tmp/home" AUTOPILOT_FLEET_BIN="$tmp/fleet" FLEET_RC=0
export FLEET_OPTION=approve FLEET_ANSWER=a1 FLEET_REVISION=1
export FLEET_ANSWERED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
export CARD_QUESTION_FILE="$tmp/card-question.txt" CARD_BACKGROUND_FILE="$tmp/card-background.txt"
export CARD_SHA=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
mkdir -p "$HOME/.claude/hooks" "$HOME/.claude/plugins/p/hooks" "$XDG_RUNTIME_DIR"
cat > "$AUTOPILOT_FLEET_BIN" <<'SH'
#!/usr/bin/env bash
# Stub courier. Card text is whatever the test wrote into CARD_QUESTION_FILE / CARD_BACKGROUND_FILE.
set -eu
if [ "${1:-}" = decision ] && [ "${2:-}" = verify ]; then
  [ "${FLEET_RC:-0}" = 0 ]
  exec node -e 'const a=process.argv.slice(1); process.stdout.write(JSON.stringify({outcome:"verified",card_id:a[0],answer_id:a[1],via:"local",option:process.env.FLEET_OPTION||"approve",free_text:process.env.FLEET_FREE_TEXT?process.env.FLEET_FREE_TEXT:null,card_revision:Number(process.env.FLEET_REVISION||1),answered_at:process.env.FLEET_ANSWERED_AT,operator:null}))' "$3" "$4"
fi
if [ "${1:-}" = decision ] && [ "${2:-}" = show ]; then
  [ "${SHOW_RC:-0}" = 0 ]
  exec node -e 'const fs=require("fs"); const id=process.argv[1]; const rev=Number(process.env.FLEET_REVISION||1); const at=process.env.FLEET_ANSWERED_AT; process.stdout.write(JSON.stringify({card:{card_id:id,question:fs.readFileSync(process.env.CARD_QUESTION_FILE,"utf8"),background:fs.readFileSync(process.env.CARD_BACKGROUND_FILE,"utf8"),options:[{label:process.env.FLEET_OPTION||"approve"}],card_revision:rev,card_sha256:process.env.CARD_SHA||""},state:"answered",answer:{card_id:id,answer_id:process.env.FLEET_ANSWER,option:process.env.FLEET_OPTION||"approve",card_revision:rev,answered_at:at}}))' "$3"
fi
exit "${FLEET_RC:-0}"
SH
chmod +x "$AUTOPILOT_FLEET_BIN"
card=d-194fa034
sha=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
node -e 'const fs=require("fs"); const line="AUTOPILOT-CLAUDE-HOME-GRANT "+JSON.stringify({option:"approve",mode:"hooks-read",hours:168}); fs.writeFileSync(process.env.CARD_QUESTION_FILE,"Approve a read-only view of hook wiring.\n"+line+"\n"); fs.writeFileSync(process.env.CARD_BACKGROUND_FILE,"Background without a second grant line.\n");'
c="$HOME/.claude"
grant="$XDG_RUNTIME_DIR/autopilot/card-exceptions/$card.json"
future=$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)
check() {
  local expected=$1 tool=$2 target=$3 output
  output=$(node -e 'process.stdout.write(JSON.stringify({hook_event_name:"PreToolUse",tool_name:process.argv[1],tool_input:{file_path:process.argv[2]},cwd:"/tmp/test-project"}))' "$tool" "$target" | node "$repo/hooks/claude-home-read-guard.js")
  if [ "$expected" = deny ]; then [[ "$output" == *'"deny"'* ]] || { echo "FAIL: expected deny: $tool $target"; exit 1; }
  else [ -z "$output" ] || { echo "FAIL: expected allow: $tool $target"; exit 1; }; fi
}
# 1. no grant: blocked
check deny Read "$c/settings.json"
check deny Read "$c/hooks/x.js"
# a grant without a future expiry is refused at grant time
set +e
node "$repo/scripts/card-exception-grant.js" grant --card "$card" --answer a1 --content-sha256 "$sha" --mode hooks-read
rc=$?
set -e
[ "$rc" = 2 ] && [ ! -e "$grant" ] || { echo 'FAIL: grant without expiry accepted'; exit 1; }
# 2. verified grant: reads in scope pass
node "$repo/scripts/card-exception-grant.js" grant --card "$card" --answer a1 --content-sha256 "$sha" --mode hooks-read --expires-at "$future"
check allow Read "$c/settings.json"
check allow Read "$c/settings.local.json"
check allow Read "$c/hooks/x.js"
check allow Read "$c/plugins/p/hooks/h.js"
# out of scope stays blocked
check deny Read "$c/.credentials.json"
check deny Read "$c/plugins/p/other.txt"
check deny Read "$c/projects/x/s.jsonl"
# 3. writes stay blocked even with the grant
check deny Write "$c/settings.json"
check deny Write "$c/hooks/x.js"
check deny Edit "$c/plugins/p/hooks/h.js"
# in-place editors and exec-capable finders never ride the read exception (review finding)
checkbash() {
  local expected=$1 cmd=$2 output
  output=$(node -e 'process.stdout.write(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:process.argv[1]},cwd:"/tmp/test-project"}))' "$cmd" | node "$repo/hooks/claude-home-read-guard.js")
  if [ "$expected" = deny ]; then [[ "$output" == *'"deny"'* ]] || { echo "FAIL: expected deny: $cmd"; exit 1; }
  else [ -z "$output" ] || { echo "FAIL: expected allow: $cmd"; exit 1; }; fi
}
checkbash allow "cat $c/settings.json"
checkbash allow "grep -n hooks $c/settings.json"
checkbash deny "sed -i s/a/b/ $c/settings.json"
checkbash deny "perl -pi -e s/a/b/ $c/hooks/x.js"
checkbash deny "python3 -c 1 $c/hooks/x.js"
checkbash deny "tree -o $c/hooks/out $c/hooks"
checkbash deny "rg --pre 'sed -i s/a/b/' foo $c/hooks"
checkbash deny "file -C -m $c/hooks/magic"
checkbash deny "cat x > $c/hooks/x.js"
checkbash deny "cat $c/.credentials.json"
# expired grant is dead
node -e 'const fs=require("fs");const p=process.argv[1];const g=JSON.parse(fs.readFileSync(p));g.expires_at="2000-01-01T00:00:00.000Z";fs.writeFileSync(p,JSON.stringify(g))' "$grant"
check deny Read "$c/settings.json"
# failed courier verification kills a fresh, forged grant
export FLEET_RC=7
node -e 'const [c,s,p]=process.argv.slice(1);require("fs").writeFileSync(p,JSON.stringify({card:c,answer:"a",content_sha256:s,mode:"hooks-read",verified_at:new Date().toISOString(),expires_at:new Date(Date.now()+3600e3).toISOString()}))' "$card" "$sha" "$grant"
check deny Read "$c/settings.json"
echo 'PASS: hooks-read card exception'
