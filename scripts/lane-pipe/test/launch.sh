#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
export LANE_PIPE_CONFIG=$d/config PATH=$d:$PATH
mkdir -p "$d"/{runs/rbt,scripts,briefs}
cat > "$d/config" <<CFG
STATE=$d
AP=$d
REPO=$d
HETERO_CLONE=$d
WORKTREE_ROOT=$d
SEAT=host/test
SESSION=test
ENDPOINT=local
LIVE_SHA=abc123
CFG
echo 'original' > "$d/brief"
echo '{"dispatch_pid":'$$'}' > "$d/runs/T.other.txt"
for cmd in launch2b launch-terra; do
  [[ $(./"$cmd".sh T one "$d/brief") == 'lane_busy T' ]]
done
echo '{"status":"failed"}' >> "$d/runs/T.other.txt"
echo '{"pid":99999999}' > "$d/runs/T.dead.txt"
cat > "$d/fleet" <<'MOCK'
#!/bin/bash
echo "$*" >> "$STATE/fleet.calls"
echo 'example criterion'
MOCK
echo -e '#!/bin/bash\nexit 0' > "$d/git"
cat > "$d/scripts/dispatch-hetero.sh" <<'MOCK'
#!/bin/bash
echo "$*" >> "$STATE/dispatch.calls"
[[ "$1" == --fleet-task && "$2" == "$AUTOPILOT_FLEET_TASK" ]] || exit 2
[[ "$*" != *concurrent* ]] || exit 2
"$BIN/launch2b.sh" "$AUTOPILOT_FLEET_TASK" concurrent "$STATE/brief" | grep -Fx "lane_busy $AUTOPILOT_FLEET_TASK" >> "$STATE/guard" || exit 1
if [[ "$*" == *rb-one* ]]; then echo '{"status":"failure"}'; exit; fi
echo '{"status":"failed"}'
echo '{"status":"no_op"}'
MOCK
chmod +x "$d"/{git,fleet,scripts/*.sh}
cat > "$d/scripts/dispatch-author.sh" <<'MOCK'
#!/bin/bash
echo "$*" >> "$STATE/author.calls"
echo "ITEM 1 | ${RESULT:-NOT-MET missing test}" > "$STATE/raw"
echo "{\"raw_log\":\"$STATE/raw\"}"
MOCK
chmod +x "$d/scripts/dispatch-author.sh"
./launch2b.sh T one "$d/brief"
grep -Fx 'lane_busy T' "$d/guard"
[[ $(wc -l < "$d/dispatch.calls") == 2 ]]
grep -F -- '--runner codex' "$d/author.calls"
grep -F 'abc123' "$d"/runs/rbt/*.prompt
grep -F 'NOT-MET missing test' "$d"/briefs/*.md
grep -F -- '--runner codex' "$d/dispatch.calls" | grep -F 'rb-one'
RESULT='REPO-MET file:1' ./launch-terra.sh U two "$d/brief"
grep -F -- '--runner grok' "$d/author.calls"
[[ $(wc -l < "$d/dispatch.calls") == 3 ]]
if grep -F -- '--status ok' "$d/fleet.calls"; then exit 1; fi
if RESULT='UNKNOWN' ./launch2b.sh V three "$d/brief"; then exit 1; fi
[[ $(wc -l < "$d/dispatch.calls") == 4 ]]

# A replayed log may end with wrapper output. Do not treat the first receipt as final.
printf '%s\n' '{"status":"committed"}' '{"status":"no_op","runner":"local"}' rc=0 > "$d/runs/W.txt"
RESULT='REPO-MET file:2' ./after-run.sh W four "$d/runs/W.txt"
grep -F 'task done-when W show' "$d/fleet.calls"
[[ $(wc -l < "$d/dispatch.calls") == 4 ]]
echo 'queued' > "$d/todo.txt"
./refill.sh
grep -Fx queued "$d/todo.txt"
if ./launch-terra.sh X rb-first "$d/brief"; then exit 1; fi
[[ $(wc -l < "$d/dispatch.calls") == 6 ]]
grep -F 'rb-rb-first' "$d/dispatch.calls"
