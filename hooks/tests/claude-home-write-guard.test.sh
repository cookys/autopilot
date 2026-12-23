#!/usr/bin/env bash
# claude-home-read-guard also guards WRITES: sed -i, tee, redirections, cp/mv/..., interpreter bodies,
# stdin script bodies and script files. Uses a FAKE HOME; never touches the real ~/.claude.
set -eu
repo=$(cd "$(dirname "$0")/../.." && pwd)
tmp="${TMPDIR:-/tmp}/autopilot-tests-$(id -u)"
mkdir -p "$tmp" 2>/dev/null && chmod 700 "$tmp" 2>/dev/null || true
tmp=$(mktemp -d "$tmp/run-XXXXXX") || tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS='*'
export HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" AUTOPILOT_CLAUDE_HOME_ROOTS="$tmp/home" AUTOPILOT_FLEET_BIN="$tmp/fleet"
unset AUTOPILOT_CLAUDE_HOME_EXCEPTION CLAUDE_PROJECT_DIR
export AUTOPILOT_ACCOUNTS_DIR="$tmp/accounts"
own="$HOME/.claude/projects/-tmp-test-project"
mkdir -p "$own/memory" "$XDG_RUNTIME_DIR" "$tmp/work"
: > "$own/s.jsonl"
S="$own/s.jsonl"            # own-project session file: readable by exception, NOT writable
M="$own/memory/note.md"     # own memory: writable by exception
O="$tmp/work/outside.txt"   # outside ~/.claude
checkbash() {
  local expected=$1 cmd=$2 output
  output=$(node -e 'process.stdout.write(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:process.argv[1]},cwd:"/tmp/test-project"}))' "$cmd" | node "$repo/hooks/claude-home-read-guard.js")
  if [ "$expected" = deny ]; then [[ "$output" == *'"deny"'* ]] || { echo "FAIL: expected deny: $cmd"; exit 1; }
  else [ -z "$output" ] || { echo "FAIL: expected allow: $cmd"; exit 1; }; fi
}
# --- reverse cases: one per writing form ---
checkbash deny "sed -i s/a/b/ $S"
checkbash deny "sed --in-place s/a/b/ $S"
checkbash deny "sed -i.bak s/a/b/ $S"
checkbash deny "echo x | tee $S"
checkbash deny "echo x | tee -a $S"
checkbash deny "echo x > $S"
checkbash deny "echo x >> $S"
checkbash deny "echo x >| $S"
checkbash deny "echo x &> $S"
checkbash deny "echo x >$S"
checkbash deny "cp $O $S"
checkbash deny "mv $O $S"
checkbash deny "rsync $O $S"
checkbash deny "install $O $S"
checkbash deny "ln -sf $O $S"
checkbash deny "truncate -s 0 $S"
checkbash deny "dd if=$O of=$S"
checkbash deny "perl -pi -e s/a/b/ $S"
checkbash deny "python3 -c \"open('$S','w').write('x')\""
checkbash deny "node -e \"require('fs').writeFileSync('$S','x')\""
checkbash deny "python3 -c \"open('~/.claude/settings.json','w').write('x')\""
checkbash deny "bash -c 'echo x > $S' > $O.log; echo hi | tee $HOME/.claude/settings.json"
checkbash deny "bash <<EOF
echo x > $S
EOF"
checkbash deny "python3 - <<EOF
open('$S','w').write('x')
EOF"
checkbash deny "echo \"echo x > $S\" | bash"
checkbash deny "echo \"echo x > $S\" | sh -s"
checkbash deny "ssh host bash -s <<EOF
echo x > $HOME/.claude/settings.json
EOF"
checkbash deny "cat script.sh | ssh host bash -s; echo 'sed -i s/a/b/ $HOME/.claude/settings.json' | ssh host bash -s"
checkbash deny "ssh host 'echo x > $HOME/.claude/settings.json'"
# script FILE whose content writes into the real ~/.claude
printf 'echo x > %s\n' "$S" > "$tmp/work/w.sh"; chmod +x "$tmp/work/w.sh"
printf 'import os\nopen("%s","w").write("x")\n' "$S" > "$tmp/work/w.py"
printf 'require("fs").writeFileSync("%s","x")\n' "$S" > "$tmp/work/w.js"
checkbash deny "bash $tmp/work/w.sh"
checkbash deny "sh $tmp/work/w.sh"
checkbash deny "$tmp/work/w.sh"
checkbash deny "source $tmp/work/w.sh"
checkbash deny "python3 $tmp/work/w.py"
checkbash deny "node $tmp/work/w.js"
# --- positive controls ---
checkbash allow "echo x > $O"
checkbash allow "sed -i s/a/b/ $O"
checkbash allow "echo x | tee $O"
checkbash allow "cp $O $O.2"
checkbash allow "dd if=$O of=$O.2"
checkbash allow "python3 -c \"open('$O','w').write('x')\""
checkbash allow "echo \"echo x > $O\" | bash"
checkbash allow "ssh host 'echo x > /tmp/x'"
checkbash allow "cat $S"                              # read exception still works
checkbash allow "grep -n a $S"
checkbash allow "echo x > $M"                         # memory/ write exception still works
checkbash allow "sed -i s/a/b/ $M"
checkbash allow "cp $O $M"
checkbash allow "echo x | tee $M"
checkbash allow "echo 'see $HOME/.claude/settings.json for details'"   # quoted mention, no redirection
checkbash allow "printf '%s\\n' \"edit $HOME/.claude/settings.json by hand\""
printf 'echo hi > %s\n' "$O" > "$tmp/work/ok.sh"
checkbash allow "bash $tmp/work/ok.sh"
# shell script FILE that only NAMES the config dir (read-only mask / comment) while writing elsewhere: it runs (hetero rail shape)
printf '# the config dir is masked read-only\nARGV+=(--ro-bind /dev/null "$HOME/.claude")\necho hi > %s\n' "$O" > "$tmp/work/mask.sh"
checkbash allow "bash $tmp/work/mask.sh"
checkbash allow "AUTOPILOT_FLEET_TASK=x timeout 3300 bash $tmp/work/mask.sh --runner agy"
# a shell script that really writes into it stays denied; so does an interpreter script naming it with a write
printf 'echo hi > %s\nsed -i s/a/b/ "$HOME/.claude/settings.json"\n' "$O" > "$tmp/work/real.sh"
checkbash deny "bash $tmp/work/real.sh"
printf 'import os\nopen(os.path.expanduser("~/.claude/settings.json"), "w").write("x")\n' > "$tmp/work/n.py"
checkbash deny "python3 $tmp/work/n.py"
# comments (with an apostrophe that used to open a quote across lines) are not commands
printf "# it's masked: \$HOME/.claude and \$HOME/.claude.json stay read-only\ncat /dev/null\n# don't touch \$HOME/.claude\necho hi > %s # trailing it's \$HOME/.claude\n" "$O" > "$tmp/work/cm.sh"
checkbash allow "bash $tmp/work/cm.sh"
printf "# it's a comment\necho x > %s\n" "$S" > "$tmp/work/cm2.sh"
checkbash deny "bash $tmp/work/cm2.sh"                # a real write after a comment is still caught
checkbash deny "echo x > $S # comment does not hide it"
# a trailing `-` after a script path is that script's own argument, not a stdin script body (hetero rail: node lib/x.js append --from-result -)
printf 'echo x > %s\nprintf "%%s" "$j" | node "$D/lib/u.js" append --from-result - --role r\n' "$O" > "$tmp/work/dash.sh"
printf 'echo "keep $HOME/.claude read-only"\n' >> "$tmp/work/dash.sh"
checkbash allow "bash $tmp/work/dash.sh"
checkbash deny "echo 'echo x > $S' | node -"          # a real stdin script body is still judged
# inside a script file only the here-doc body is the stdin script; text elsewhere in the file does not count
printf 'echo "keep $HOME/.claude read-only"\necho x > %s\nnode - a <<'"'"'NODE'"'"'\nconsole.log(process.argv)\nNODE\n' "$O" > "$tmp/work/hd.sh"
checkbash allow "bash $tmp/work/hd.sh"
printf 'echo hi\nnode - <<'"'"'NODE'"'"'\nrequire("fs").writeFileSync("%s","x")\nNODE\n' "$S" > "$tmp/work/hd2.sh"
checkbash deny "bash $tmp/work/hd2.sh"                # the here-doc body itself writes: still denied
checkbash allow "bash $tmp/work/missing.sh"           # unreadable script is not blocked by this rule
checkbash allow "python3 $tmp/work/missing.py"
# an interpreter script is not shell source: `rg = json.loads(...)` is an assignment, not an rg read of `/` (llm-playground reseal.py, 01M8T8C3B2)
printf '%s\n' "import json, pathlib" "CELL = pathlib.Path('/data/bench/cell')" "rg = json.loads((CELL / 'evidence' / 'ready-gate.json').read_text())" "print(rg)" > "$tmp/work/reseal.py"
checkbash allow "python3 -B $tmp/work/reseal.py 2>&1 | tail -80"
checkbash allow "cd $tmp/work && /usr/bin/env python3 -B reseal.py"
printf '#!/bin/sh\ncat $HOME/.claude/settings.json\n' > "$tmp/work/real2.sh"
checkbash deny "bash $tmp/work/real2.sh"               # a shell script that really reads it is still denied
# Non-recursive read (cat/head of one regular file) through an intermediate directory symlink.
# The symlink is a path component, not the leaf. After realpath the target is inside ~/.claude, so deny.
# The same shape aimed at an ordinary sandbox directory is allowed.
mkdir -p "$tmp/via" "$tmp/normal/plain"
printf 'secret\n' > "$HOME/.claude/settings.json"
printf 'note\n' > "$tmp/normal/plain/notes.txt"
ln -s "$HOME/.claude" "$tmp/via/into-claude"
ln -s "$tmp/normal/plain" "$tmp/via/into-plain"
checkbash deny "cat $tmp/via/into-claude/settings.json"
checkbash deny "head $tmp/via/into-claude/settings.json"
checkbash allow "cat $tmp/via/into-plain/notes.txt"
checkbash allow "head -n 1 $tmp/via/into-plain/notes.txt"
echo 'PASS: claude-home write guard'
