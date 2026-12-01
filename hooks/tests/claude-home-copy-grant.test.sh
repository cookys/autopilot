#!/usr/bin/env bash
# Card-bound read-only `copy` exception: tar -c / find / sha256sum over granted own-home items only. Sandbox HOME only.
set -eu
repo=$(cd "$(dirname "$0")/../.." && pwd)
guard=${GUARD:-$repo/hooks/claude-home-read-guard.js}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" AUTOPILOT_CLAUDE_HOME_ROOTS="$tmp/home" AUTOPILOT_FLEET_BIN="$tmp/fleet" FLEET_RC=0
c="$HOME/.claude"; dest="$tmp/infra"
mkdir -p "$c/plugins/p" "$c/skills/s" "$c/projects/x" "$c/hooks" "$XDG_RUNTIME_DIR" "$dest"
echo '{}' > "$c/settings.json"; echo rules > "$c/CLAUDE.md"; echo s > "$c/skills/s/SKILL.md"; echo p > "$c/plugins/p/a.js"
echo secret > "$c/.credentials.json"; echo t > "$c/plugins/p/oauth-token.json"; echo h > "$c/hooks/h.js"
printf '#!/usr/bin/env bash\nexit "${FLEET_RC:-0}"\n' > "$AUTOPILOT_FLEET_BIN"; chmod +x "$AUTOPILOT_FLEET_BIN"
card=d-825499a3; sha=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
grant="$XDG_RUNTIME_DIR/autopilot/card-exceptions/$card.json"
future=$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)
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
echo 'PASS: copy card exception'
