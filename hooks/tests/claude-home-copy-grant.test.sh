#!/usr/bin/env bash
# Card-bound read-only `copy` exception: tar -c / find / sha256sum over granted own-home items only. Sandbox HOME only.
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
export CARD_QUESTION_FILE="$tmp/card-question.txt" CARD_BACKGROUND_FILE="$tmp/card-background.txt"
export CARD_SHA=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
c="$HOME/.claude"; dest="$tmp/infra"
mkdir -p "$c/plugins/p" "$c/skills/s" "$c/projects/x" "$c/hooks" "$XDG_RUNTIME_DIR" "$dest" "$tmp/evil"
echo '{}' > "$c/settings.json"; echo rules > "$c/CLAUDE.md"; echo s > "$c/skills/s/SKILL.md"; echo p > "$c/plugins/p/a.js"
echo secret > "$c/.credentials.json"; echo t > "$c/plugins/p/oauth-token.json"; echo h > "$c/hooks/h.js"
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
card=d-825499a3; sha=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
grant="$XDG_RUNTIME_DIR/autopilot/card-exceptions/$card.json"
future=$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)
node -e 'const fs=require("fs"); const dest=process.argv[1]; const items=process.argv.slice(2); const line="AUTOPILOT-CLAUDE-HOME-GRANT "+JSON.stringify({option:"approve",mode:"copy",hours:168,items,dest}); fs.writeFileSync(process.env.CARD_QUESTION_FILE,"Approve the read-only copy.\n"+line+"\n"); fs.writeFileSync(process.env.CARD_BACKGROUND_FILE,"Background without a second grant line.\n");' "$dest" settings.json plugins skills CLAUDE.md
g() { node "$repo/scripts/card-exception-grant.js" "$@"; }
chk() {
  local expected=$1 cmd=$2 output
  output=$(node -e 'process.stdout.write(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:process.argv[1]},cwd:"/tmp/test-project"}))' "$cmd" | node "$guard")
  if [ "$expected" = deny ]; then [[ "$output" == *'"deny"'* ]] || { echo "FAIL: expected deny: $cmd"; exit 1; }
  else [ -z "$output" ] || { echo "FAIL: expected allow: $cmd"; exit 1; }; fi
}
T="tar -czf $dest/home.tgz -C $c"
EX="--exclude=*credential* --exclude=*token*"
# 1. no grant: blocked
chk deny "$T settings.json"
chk deny "sha256sum $c/settings.json"
# grant-time refusals (script is the only writer of a copy grant)
rej() { set +e; g grant --card "$card" --answer a1 --content-sha256 "$sha" --mode copy "$@" 2>/dev/null; local rc=$?; set -e; [ "$rc" = 2 ] && [ ! -e "$grant" ] || { echo "FAIL: grant accepted: $*"; exit 1; }; }
rej --items settings.json --dest "$dest"
rej --expires-at "$future" --dest "$dest"
rej --items settings.json --expires-at "$future"
rej --items .credentials.json --dest "$dest" --expires-at "$future"
rej --items plugins/oauth-token.json --dest "$dest" --expires-at "$future"
rej --items ../x --dest "$dest" --expires-at "$future"
rej --items settings.json --dest "$c/out" --expires-at "$future"
rej --items settings.json --dest "$dest" --expires-at "$(date -u -d '+30 days' +%Y-%m-%dT%H:%M:%SZ)"
g grant --card "$card" --answer a1 --content-sha256 "$sha" --mode copy --items settings.json,plugins,skills,CLAUDE.md --dest "$dest" --expires-at "$future"
# 2. listed items pass
chk allow "$T settings.json CLAUDE.md skills"
chk allow "$T settings.json CLAUDE.md skills plugins $EX"
chk allow "tar -czf $dest/home.tgz --directory=$c --exclude=\"*credential*\" --exclude='*token*' plugins"
chk allow "sha256sum $c/settings.json $c/CLAUDE.md"
chk allow "find $c/skills -type f -name '*.md'"
# 3. item not in list / credentials
chk deny "$T plugins"                                  # oauth-token.json inside is not excluded
chk deny "$T hooks"
chk deny "$T projects"
chk deny "$T .credentials.json"
chk deny "$T settings.json .credentials.json"
chk deny "$T ."
chk deny "$T settings.json ../.credentials.json"
chk deny "$T skills/../.credentials.json"
chk deny "sha256sum $c/.credentials.json"
chk deny "sha256sum $c/plugins/p/oauth-token.json"
chk deny "sha256sum $c/hooks/h.js"
chk deny "find $c -name '*.json'"
chk deny "find $c/projects -type f"
# 4. printing / exfiltration / compound
chk deny "cat $c/settings.json"
chk deny "head -c 20 $c/CLAUDE.md"
chk deny "grep -r a $c/skills"
chk deny "tar -cf - -C $c settings.json"
chk deny "tar -czf /tmp/elsewhere.tgz -C $c settings.json"
chk deny "tar -czf $dest/../elsewhere.tgz -C $c settings.json"
chk deny "tar -czf home.tgz -C $c settings.json"
chk deny "tar -xf $dest/home.tgz -C $c settings.json"
chk deny "tar -cOf $dest/home.tgz -C $c settings.json"
chk deny "tar -czf $dest/home.tgz -h -C $c settings.json"
chk deny "tar -czf $dest/home.tgz --to-command=cat -C $c settings.json"
chk deny "tar -czf $dest/home.tgz --remove-files -C $c settings.json"
chk deny "tar -czf $dest/home.tgz -C $c 'skills*'"
chk deny "$T settings.json | cat"
chk deny "$T settings.json; cat $c/settings.json"
chk deny "$T settings.json && cat $c/CLAUDE.md"
chk deny "$T \$(cat $c/CLAUDE.md)"
chk deny "sha256sum $c/settings.json > $tmp/out"
chk deny "sha256sum $c/settings.json | head"
chk deny "find $c/skills -exec cat {} +"
chk deny "find $c/skills -delete"
chk deny "find $c/skills -fprint $tmp/out"
chk deny "env tar -czf $dest/home.tgz -C $c settings.json"
chk deny "bash -c 'tar -czf $dest/home.tgz -C $c settings.json; cat $c/CLAUDE.md'"
# 5. courier verification failure and expiry kill the grant
FLEET_RC=7 chk deny "$T settings.json"
node -e 'const fs=require("fs");const p=process.argv[1];const g=JSON.parse(fs.readFileSync(p));g.expires_at="2000-01-01T00:00:00.000Z";fs.writeFileSync(p,JSON.stringify(g))' "$grant"
chk deny "$T settings.json"
chk deny "sha256sum $c/settings.json"
# forged grant file without expiry / items is ignored
node -e 'const [c,s,p]=process.argv.slice(1);require("fs").writeFileSync(p,JSON.stringify({card:c,answer:"a",content_sha256:s,mode:"copy",verified_at:new Date().toISOString(),dest:process.argv[4]}))' "$card" "$sha" "$grant" "$dest"
chk deny "$T settings.json"
# Hand-edited scope on a still-verifiable triple: widened items, then a different dest.
g grant --card "$card" --answer a1 --content-sha256 "$sha" --mode copy --items settings.json,plugins,skills,CLAUDE.md --dest "$dest" --expires-at "$future"
node -e 'const fs=require("fs"); const p=process.argv[1]; const g=JSON.parse(fs.readFileSync(p)); g.items.push("hooks"); fs.writeFileSync(p, JSON.stringify(g));' "$grant"
chk deny "$T hooks"
chk deny "$T settings.json"
g grant --card "$card" --answer a1 --content-sha256 "$sha" --mode copy --items settings.json,plugins,skills,CLAUDE.md --dest "$dest" --expires-at "$future"
node -e 'const fs=require("fs"); const p=process.argv[1]; const dest=process.argv[2]; const g=JSON.parse(fs.readFileSync(p)); g.dest=dest; fs.writeFileSync(p, JSON.stringify(g));' "$grant" "$tmp/evil"
chk deny "tar -czf $tmp/evil/home.tgz -C $c settings.json"
# A card destination with a symlink followed by .. must not match a lexical grant.
g grant --card "$card" --answer a1 --content-sha256 "$sha" --mode copy --items settings.json --dest "$dest" --expires-at "$future"
mkdir -p "$tmp/elsewhere/child"
ln -s "$tmp/elsewhere/child" "$tmp/link"
node -e 'const fs=require("fs"); const line="AUTOPILOT-CLAUDE-HOME-GRANT "+JSON.stringify({option:"approve",mode:"copy",hours:168,items:["settings.json"],dest:process.argv[1]}); fs.writeFileSync(process.env.CARD_QUESTION_FILE,line+"\n");' "$tmp/link/../infra"
chk deny "$T settings.json"
echo 'PASS: copy card exception'
