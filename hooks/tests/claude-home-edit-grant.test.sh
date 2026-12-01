#!/usr/bin/env bash
# Card-bound `edit` exception: read AND write of exactly the listed absolute files, 24 h at most. Sandbox HOME only.
set -eu
repo=$(cd "$(dirname "$0")/../.." && pwd)
guard=${GUARD:-$repo/hooks/claude-home-read-guard.js}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" AUTOPILOT_CLAUDE_HOME_ROOTS="$tmp/home" AUTOPILOT_FLEET_BIN="$tmp/fleet" FLEET_RC=0
c="$HOME/.claude"
mkdir -p "$c" "$XDG_RUNTIME_DIR"
echo rules > "$c/CLAUDE.md"; echo '{}' > "$c/settings.json"; echo secret > "$c/.credentials.json"; echo n > "$c/other.md"
printf '#!/usr/bin/env bash\nexit "${FLEET_RC:-0}"\n' > "$AUTOPILOT_FLEET_BIN"; chmod +x "$AUTOPILOT_FLEET_BIN"
card=d-f31a1a33; sha=dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd
grant="$XDG_RUNTIME_DIR/autopilot/card-exceptions/$card.json"
future=$(date -u -d '+23 hours' +%Y-%m-%dT%H:%M:%SZ)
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
echo 'PASS: claude-home edit grant'
