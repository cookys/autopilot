#!/usr/bin/env bash
# drift-md: one command line `fleet-drift --md-only` and one file, the real config dir's CLAUDE.md.
set -eu
repo=$(cd "$(dirname "$0")/../.." && pwd)
guard=${GUARD:-$repo/hooks/claude-home-read-guard.js}
tmp="${TMPDIR:-/tmp}/autopilot-tests-$(id -u)"
mkdir -p "$tmp" 2>/dev/null && chmod 700 "$tmp" 2>/dev/null || true
tmp=$(mktemp -d "$tmp/run-XXXXXX") || tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS='*'
export HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" AUTOPILOT_CLAUDE_HOME_ROOTS="$tmp/home" AUTOPILOT_FLEET_BIN="$tmp/fleet" FLEET_RC=0
export FLEET_OPTION=approve FLEET_ANSWER=01M8ZGM755EG9KAGHZNWX1751M FLEET_REVISION=1
export FLEET_ANSWERED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
export CARD_QUESTION_FILE="$tmp/card-question.txt" CARD_BACKGROUND_FILE="$tmp/card-background.txt"
export CARD_SHA=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee
export AUTOPILOT_HOOK_LOG="$tmp/hook-log.jsonl"
mkdir -p "$HOME/.claude" "$XDG_RUNTIME_DIR"
echo rules > "$HOME/.claude/CLAUDE.md"
echo bak > "$HOME/.claude/CLAUDE.md.bak"
echo other > "$HOME/.claude/settings.json"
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
card=d-ce3b6e93
answer=01M8ZGM755EG9KAGHZNWX1751M
sha=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee
node -e 'const fs=require("fs"); const line="AUTOPILOT-CLAUDE-HOME-GRANT "+JSON.stringify({option:"approve",mode:"drift-md",hours:168}); fs.writeFileSync(process.env.CARD_QUESTION_FILE,"Approve drift-md.\n"+line+"\n"); fs.writeFileSync(process.env.CARD_BACKGROUND_FILE,"Background without a second grant line.\n");'
c="$HOME/.claude"
grant="$XDG_RUNTIME_DIR/autopilot/card-exceptions/$card.json"
future=$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)
check() {
  local expected=$1 tool=$2 target=$3 output
  output=$(node -e 'process.stdout.write(JSON.stringify({hook_event_name:"PreToolUse",tool_name:process.argv[1],tool_input:{file_path:process.argv[2]},cwd:"/tmp/test-project"}))' "$tool" "$target" | node "$guard")
  if [ "$expected" = deny ]; then [[ "$output" == *'"deny"'* ]] || { echo "FAIL: expected deny: $tool $target"; exit 1; }
  else [ -z "$output" ] || { echo "FAIL: expected allow: $tool $target"; exit 1; }; fi
}
checkbash() {
  local expected=$1 cmd=$2 output
  output=$(node -e 'process.stdout.write(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:process.argv[1]},cwd:"/tmp/test-project"}))' "$cmd" | node "$guard")
  if [ "$expected" = deny ]; then [[ "$output" == *'"deny"'* ]] || { echo "FAIL: expected deny: $cmd"; exit 1; }
  else [ -z "$output" ] || { echo "FAIL: expected allow: $cmd"; exit 1; }; fi
}
# 1. no grant: the file and the command are blocked (negative control, red)
check deny Read "$c/CLAUDE.md"
checkbash deny "fleet-drift --md-only"
# a mere mention of the name is not an invocation: ordinary inspection stays allowed
checkbash allow "echo fleet-drift"
checkbash allow "rg fleet-drift hooks"
# a grant without a future expiry is refused at grant time
set +e
node "$repo/scripts/card-exception-grant.js" grant --card "$card" --answer "$answer" --content-sha256 "$sha" --mode drift-md
rc=$?
set -e
[ "$rc" = 2 ] && [ ! -e "$grant" ] || { echo 'FAIL: grant without expiry accepted'; exit 1; }
# 2. verified grant: the exact command and the one file pass (green)
node "$repo/scripts/card-exception-grant.js" grant --card "$card" --answer "$answer" --content-sha256 "$sha" --mode drift-md --expires-at "$future"
checkbash allow "fleet-drift --md-only"
checkbash allow "  fleet-drift --md-only  "
check allow Read "$c/CLAUDE.md"
# the log records the ids from the grant record
grep -q 'd-ce3b6e93' "$AUTOPILOT_HOOK_LOG" || { echo 'FAIL: log missing card id'; exit 1; }
grep -q '01M8ZGM755EG9KAGHZNWX1751M' "$AUTOPILOT_HOOK_LOG" || { echo 'FAIL: log missing answer id'; exit 1; }
# 3. reverse probes
check deny Read "$c/settings.json"
check deny Read "$c/CLAUDE.md.bak"
check deny Read "$c/hooks/x.js"
check deny Read "$c"
checkbash deny "cat $c/CLAUDE.md"
checkbash deny "ls $c"
checkbash deny "fleet-drift --md-only extra"
checkbash deny "fleet-drift --md-only; id"
checkbash deny "fleet-drift"
checkbash deny "echo ok; fleet-drift"
checkbash deny "fleet-drift; id"
checkbash deny '"fleet-drift" --md-only'
checkbash deny "command fleet-drift --md-only"
checkbash deny "X=1 fleet-drift --md-only"
checkbash deny "sudo -u x fleet-drift --md-only"
checkbash deny 'fl"eet"-drift --md-only'
checkbash deny "exec -a custom fleet-drift --md-only"
checkbash deny ">$tmp/o fleet-drift --md-only"
checkbash deny "if fleet-drift --md-only; then :; fi"
checkbash deny "env --chdir /tmp fleet-drift --md-only"
checkbash deny "env -S 'fleet-drift --md-only'"
checkbash deny 'echo "$(fleet-drift --md-only)"'
checkbash deny "echo ok # c; fleet-drift --md-only"
checkbash deny "fleet-drift --md-only && id"
checkbash deny "fleet-drift --md-only | id"
checkbash deny "fleet-drift --md-only > $tmp/out"
checkbash deny 'fleet-drift --md-only $(id)'
checkbash deny 'fleet-drift --md-only `id`'
check deny Write "$c/CLAUDE.md"
# expired grant is dead
node -e 'const fs=require("fs");const p=process.argv[1];const g=JSON.parse(fs.readFileSync(p));g.expires_at="2000-01-01T00:00:00.000Z";fs.writeFileSync(p,JSON.stringify(g))' "$grant"
check deny Read "$c/CLAUDE.md"
checkbash deny "fleet-drift --md-only"
# unbound: courier refuses a forged grant
export FLEET_RC=7
node -e 'const [c,a,s,p]=process.argv.slice(1);require("fs").writeFileSync(p,JSON.stringify({card:c,answer:a,content_sha256:s,mode:"drift-md",verified_at:new Date().toISOString(),expires_at:new Date(Date.now()+3600e3).toISOString()}))' "$card" "$answer" "$sha" "$grant"
check deny Read "$c/CLAUDE.md"
checkbash deny "fleet-drift --md-only"
# card text that does not declare drift-md does not bind
export FLEET_RC=0
node "$repo/scripts/card-exception-grant.js" grant --card "$card" --answer "$answer" --content-sha256 "$sha" --mode drift-md --expires-at "$future"
printf 'Approve something else.\n' > "$CARD_QUESTION_FILE"
printf 'No grant declaration in this card.\n' > "$CARD_BACKGROUND_FILE"
check deny Read "$c/CLAUDE.md"
checkbash deny "fleet-drift --md-only"
echo 'PASS: drift-md card exception'
