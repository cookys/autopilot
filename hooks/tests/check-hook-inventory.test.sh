#!/usr/bin/env bash
# RED at 0a642f8f (new modules cases, before the implementation): 27 passed, 11 failed, e.g.
#   FAIL modules: default print reports mods: 1: 'mods: 1' not found in output
#   FAIL modules: missing module file fails --check: expected '0', got '1'
#   FAIL modules: module outside mods/ fails --check: expected '0', got '1'
#   FAIL hooks.json has no comment keys: expected '15', got '0'
# (codex-plugin-package.test.sh: 2 failed — "codex --check ignores a modules key", "baseline mirror has the modules key stripped")
# check-hook-inventory.js test — green path + COUNT and MEMBERSHIP drift detection.
#
# Sandbox pattern (the script resolves REPO via dirname/.. → the sandbox): copy the
# script + every file it reads (wiring sources + the docs it audits) into a mirror
# tree, then mutate copies for negatives. The headline case is #4: a *disabled* hook
# planted in the Tier-A table while every count still looks right — the exact
# count-blind class this guard exists to catch.
. "$(dirname "$0")/lib.sh"

SBX="$TEST_TMP/repo"
mkdir -p "$SBX/scripts" "$SBX/hooks" "$SBX/.claude-plugin"

cp "$REPO_ROOT/scripts/check-hook-inventory.js" "$SBX/scripts/"
mkdir -p "$SBX/scripts/lib"; cp "$REPO_ROOT/scripts/lib/chain-command.js" "$SBX/scripts/lib/"   # the one chain-command parser
cp "$REPO_ROOT/scripts/lib/repo-layout.js" "$SBX/scripts/lib/"   # the layout registry: where the script finds hooks.json, the manifest and the README
# wiring sources (the derivation inputs)
cp "$REPO_ROOT/hooks/hooks.json"      "$SBX/hooks/hooks.json"
# the real hooks.json registers the composed mods module (P1d, then the viewer mod): the sandbox needs that file so the shipped key resolves
mkdir -p "$SBX/mods/live"; cp "$REPO_ROOT/mods/live/register.ts" "$SBX/mods/live/register.ts"; cp "$REPO_ROOT/mods/register.ts" "$SBX/mods/register.ts"
cp "$REPO_ROOT/hooks/opt-in-manifest.json" "$SBX/hooks/opt-in-manifest.json"  # opt-in tier source (v2.26.2+)
cp "$REPO_ROOT/settings.example.json" "$SBX/settings.example.json"
cp "$REPO_ROOT"/hooks/*.js "$SBX/hooks/" 2>/dev/null   # top-level only; NON_HOOK filter inside the script handles -lib/.test
cp "$REPO_ROOT"/hooks/*.sh "$SBX/hooks/" 2>/dev/null
# the docs it audits
cp "$REPO_ROOT/.claude-plugin/plugin.json"      "$SBX/.claude-plugin/plugin.json"
cp "$REPO_ROOT/.claude-plugin/marketplace.json" "$SBX/.claude-plugin/marketplace.json"
cp "$REPO_ROOT/plugin.json"     "$SBX/plugin.json"
cp "$REPO_ROOT/CLAUDE.md"       "$SBX/CLAUDE.md"
cp "$REPO_ROOT/README.md"       "$SBX/README.md"
cp "$REPO_ROOT/README.zh-TW.md" "$SBX/README.zh-TW.md"
cp "$REPO_ROOT/hooks/README.md" "$SBX/hooks/README.md"

SCRIPT="$SBX/scripts/check-hook-inventory.js"
restore() { cp "$REPO_ROOT/$1" "$SBX/$1"; }

# 1. clean mirror → exit 0 (positive)
OUT="$(node "$SCRIPT" --check 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "clean sandbox --check exit 0"
assert_contains "$OUT" "in sync" "clean sandbox reports in sync"

# 2. --help → exit 0
node "$SCRIPT" --help >/dev/null 2>&1
assert_eq "0" "$?" "--help exit 0"

# 3. default print = regeneration oracle (derived counts + real names)
OUT="$(node "$SCRIPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "default print exit 0"
DEFAULT_ON_N="$(node "$SCRIPT" 2>&1 | sed -nE 's/.*default-on \(([0-9]+)\).*/\1/p' | head -n 1)"
assert_contains "$OUT" "default-on ($DEFAULT_ON_N)" "default print shows the derived default-on count"
DISABLED_N="$(printf '%s\n' "$OUT" | sed -nE 's/.*disabled   \(([0-9]+)\).*/\1/p' | head -n 1)"
assert_contains "$OUT" "disabled   ($DISABLED_N)" "default print shows a derived disabled count (the live tree has no fixed number of unwired hooks)"
assert_eq "$([ -n "$DISABLED_N" ] && echo numeric)" "numeric" "default print disabled count is a number"
assert_contains "$OUT" "audit-log" "default print lists a real wired hook"

# 4. MEMBERSHIP drift (headline class): swap a default-on hook OUT of the Tier-A
#    table for a non-default-on one (branch-protection is opt-in; cost-tracker went
#    default-on in v2.35.15). Counts
#    elsewhere stay correct — only the membership check catches the gap (the
#    displaced default-on hook is now MISSING from Tier-A). As of v2.25.12 the asserted
#    hooks doc is hooks/README.md (README is now a slim onboarding page with no Tier
#    table); failure-escalation lives only inside the Tier-A block, so a global swap
#    cleanly evicts it from that block.
sed -i 's/failure-escalation/branch-protection/g' "$SBX/hooks/README.md"
OUT="$(node "$SCRIPT" --check 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "membership drift exit 1"
assert_contains "$OUT" "failure-escalation" "membership drift names the displaced default-on hook"
assert_contains "$OUT" "Tier-A" "membership drift identifies the Tier-A placement"
restore "hooks/README.md"

# 5. COUNT drift: canonical default-on count wrong in the description
sed -i -E "s/[0-9]+ default-on/$((DEFAULT_ON_N + 1)) default-on/" "$SBX/.claude-plugin/plugin.json"
OUT="$(node "$SCRIPT" --check 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "count drift exit 1"
assert_contains "$OUT" "defaultOn" "count drift names the field"
restore ".claude-plugin/plugin.json"

# 6. TIER-HEADER count drift in hooks/README.md
sed -i -E "s/Default-On \([0-9]+ hooks\)/Default-On ($((DEFAULT_ON_N + 1)) hooks)/" "$SBX/hooks/README.md"
OUT="$(node "$SCRIPT" --check 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "tier-header count drift exit 1"
assert_contains "$OUT" "hooks/README.md" "tier-header drift names the file"
restore "hooks/README.md"

# 7. TIER-B MEMBERSHIP drift (v2.25.12 — symmetric to case 4 for the opt-in tier):
#    rename an opt-in hook in hooks/README.md's Tier-B block. Counts stay correct;
#    only the Tier-B membership check catches the now-missing opt-in name.
sed -i 's/branch-protection/ghost-hook/g' "$SBX/hooks/README.md"
OUT="$(node "$SCRIPT" --check 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "tier-B membership drift exit 1"
assert_contains "$OUT" "branch-protection" "tier-B membership drift names the missing opt-in hook"
assert_contains "$OUT" "Tier-B" "tier-B membership drift identifies the Tier-B placement"
restore "hooks/README.md"

# 8. post-restore clean re-check → exit 0 (restores held)
node "$SCRIPT" --check >/dev/null 2>&1
assert_eq "0" "$?" "post-restore clean --check exit 0"

# ---- P1d D1: top-level `modules` array (mods tier) ----
# Classic tally of the unmodified sandbox, for "classic counts unchanged" comparisons.
CLASSIC_BASE="$(node "$SCRIPT" 2>&1 | grep -v '^  mods')"
add_modules() { # $1 = JSON array literal for the modules key
  node -e 'const fs=require("fs");const p=process.argv[1];const j=JSON.parse(fs.readFileSync(p,"utf8"));j.modules=JSON.parse(process.argv[2]);fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' "$SBX/hooks/hooks.json" "$1"
}

# 9. valid modules entry -> `mods: 1` as its own tier; classic counts unchanged; --check green
mkdir -p "$SBX/mods/live"; : > "$SBX/mods/live/register.ts"
add_modules '["../mods/live/register.ts"]'
OUT="$(node "$SCRIPT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "modules: default print exit 0"
assert_contains "$OUT" "mods: 1" "modules: default print reports mods: 1"
assert_eq "$CLASSIC_BASE" "$(echo "$OUT" | grep -v '^  mods')" "modules: classic hook tally unchanged by modules key"
OUT="$(node "$SCRIPT" --check 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "modules: --check green with a valid module"
assert_contains "$OUT" "mods: 1" "modules: --check summary reports the mods tier"

# 10. missing module file -> --check fails
restore "hooks/hooks.json"; add_modules '["../mods/live/missing.ts"]'
OUT="$(node "$SCRIPT" --check 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "modules: missing module file fails --check"
assert_contains "$OUT" "missing.ts" "modules: failure names the missing module"

# 11. module outside mods/ -> fails
: > "$SBX/hooks/rogue.ts"
restore "hooks/hooks.json"; add_modules '["./rogue.ts"]'
OUT="$(node "$SCRIPT" --check 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "modules: module outside mods/ fails --check"
assert_contains "$OUT" "mods/" "modules: failure explains the mods/ rule"

# 12. wrong extension and non-array are rejected
: > "$SBX/mods/live/register.js"
restore "hooks/hooks.json"; add_modules '["../mods/live/register.js"]'
node "$SCRIPT" --check >/dev/null 2>&1
assert_eq "1" "$?" "modules: non-.ts module fails --check"
restore "hooks/hooks.json"; add_modules '"../mods/live/register.ts"'
node "$SCRIPT" --check >/dev/null 2>&1
assert_eq "1" "$?" "modules: non-array modules fails --check"

# 13. a directory named *.ts is not a regular file
mkdir -p "$SBX/mods/live/dir.ts"
restore "hooks/hooks.json"; add_modules '["../mods/live/dir.ts"]'
node "$SCRIPT" --check >/dev/null 2>&1
assert_eq "1" "$?" "modules: directory entry fails --check"

# 14. no modules key -> mods: 0; classic path identical (the shipped hooks.json carries the key, so strip it)
restore "hooks/hooks.json"; node -e 'const fs=require("fs");const p=process.argv[1];const j=JSON.parse(fs.readFileSync(p,"utf8"));delete j.modules;fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' "$SBX/hooks/hooks.json"
OUT="$(node "$SCRIPT" 2>&1)"
assert_contains "$OUT" "mods: 0" "modules: absent key reports mods: 0"
assert_eq "$CLASSIC_BASE" "$(echo "$OUT" | grep -v '^  mods')" "modules: absent key leaves classic tally identical"

# 15. hooks.json carries no "//" comment keys inside hook entries (CC 2.1.288 logs an ERROR per key)
COMMENT_KEYS="$(node -e 'const j=require(process.argv[1]);let n=0;(function w(o){if(Array.isArray(o))o.forEach(w);else if(o&&typeof o==="object"){if("//" in o)n++;Object.values(o).forEach(w);}})(j);console.log(n)' "$REPO_ROOT/hooks/hooks.json")"
assert_eq "0" "$COMMENT_KEYS" "hooks.json has no comment keys"
node "$REPO_ROOT/scripts/check-hook-inventory.js" --check >/dev/null 2>&1
assert_eq "0" "$?" "real repo --check green"

# 16. mirrors never carry mods/ or the modules key (real sync --check + real mirror trees)
bash "$REPO_ROOT/scripts/sync-codex-plugin-skills.sh" --check >/dev/null 2>&1
assert_eq "0" "$?" "codex sync --check rc 0"
bash "$REPO_ROOT/scripts/sync-opencode-plugin.sh" --check >/dev/null 2>&1
assert_eq "0" "$?" "opencode sync --check rc 0"
MODS_IN_MIRRORS="$(find "$REPO_ROOT/platforms/codex/plugin" "$REPO_ROOT/.opencode/plugin-package" -type d -name mods 2>/dev/null | wc -l)"
assert_eq "0" "$MODS_IN_MIRRORS" "no mods/ directory inside either mirror"
MODULES_IN_BASELINE="$(grep -c '"modules"' "$REPO_ROOT/platforms/codex/plugin/profiles/baselines/claude-hooks.json")"
assert_eq "0" "$MODULES_IN_BASELINE" "codex hook baseline carries no modules key"

# 17. guard-port chain (BL-0241): the chain's argv members count as wired; a chain that drops a member or a member
#     registered twice must turn --check red (negative controls, shown red before the real tree is shown green)
restore "hooks/hooks.json"
grep -q 'post-tool-chain --parallel audit-log' "$SBX/hooks/hooks.json" || { echo "FATAL [$TEST_NAME] chain registration anchor missing" >&2; exit 1; }
OUT="$(node "$SCRIPT" --check 2>&1)"; assert_eq "0" "$?" "chain: shipped registration --check green"
sed -i 's|post-tool-chain --parallel audit-log failure-escalation|post-tool-chain --parallel audit-log|' "$SBX/hooks/hooks.json"
OUT="$(node "$SCRIPT" --check 2>&1)"; assert_eq "1" "$?" "chain: dropping one member (failure-escalation becomes disabled) fails --check"
assert_contains "$OUT" "failure-escalation" "chain: the dropped member is named in the drift report"
restore "hooks/hooks.json"
sed -i 's|post-tool-chain --parallel audit-log failure-escalation|post-tool-chain --parallel audit-log failure-escalation audit-log|' "$SBX/hooks/hooks.json"
OUT="$(node "$SCRIPT" --check 2>&1)"; assert_eq "1" "$?" "chain: a member listed twice fails --check"
assert_contains "$OUT" "registered more than once" "chain: duplicate registration is named"
restore "hooks/hooks.json"
# A folded member keeps its own command only behind the fold switch; without the switch it would run twice.
sed -i 's@ || exit 0; exec node @ || true; exec node @' "$SBX/hooks/hooks.json"
OUT="$(node "$SCRIPT" --check 2>&1)"; assert_eq "1" "$?" "chain: a folded member registered without the switch fails --check"
assert_contains "$OUT" '"context-budget" registered more than once' "chain: the unguarded folded member is named"
restore "hooks/hooks.json"
sed -i 's|post-tool-chain --parallel audit-log|post-tool-chain --parallel audit-log foreman-guard|' "$SBX/hooks/hooks.json"
OUT="$(node "$SCRIPT" --check 2>&1)"; assert_eq "1" "$?" "chain: a stem outside the chain's MEMBERS fails --check"
restore "hooks/hooks.json"
node - "$SBX/hooks/hooks.json" <<'JS'
const fs = require('fs'); const p = process.argv[2]; const j = JSON.parse(fs.readFileSync(p, 'utf8'));
j.hooks.PostToolUse[0].hooks.push({ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/audit-log.js' });
fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n');
JS
OUT="$(node "$SCRIPT" --check 2>&1)"; assert_eq "1" "$?" "chain: member also registered directly fails --check"
restore "hooks/hooks.json"

# 18. chain argv parsing is shell-aware and ordered (class A of the g1 review): a quoted script path still parses; swapped
#     member order, an unparseable chain command and a misspelt member all fail --check, never fall back to a default list

chain_mutate() { restore "hooks/hooks.json"; sed -i "$1" "$SBX/hooks/hooks.json" || exit 1; }
# The chain registration runs through the wrapper (`sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh post-tool-chain
# --parallel ...`); unwrapHookCommand turns it into the node form before parseChainCommand reads it. The member-less
# mutation drops the mode flag and every member from the wrapped command (the parser reports it directly).
chain_mutate 's|fleet-hook-run.sh post-tool-chain --parallel audit-log failure-escalation opt-in-multiplexer secret-output-redact pm-output-cap context-budget lease-progress-emit|fleet-hook-run.sh post-tool-chain|'
OUT="$(node "$SCRIPT" --check 2>&1)"; assert_eq "$?" "1" "chain: a wrapper command naming no members fails --check"
assert_contains "$OUT" "names no members" "chain: the member-less chain is named"
chain_mutate 's|post-tool-chain --parallel audit-log failure-escalation|post-tool-chain --parallel failure-escalation audit-log|'
OUT="$(node "$SCRIPT" --check 2>&1)"; assert_eq "$?" "1" "chain: swapped member order fails --check"
assert_contains "$OUT" "out of MEMBERS order" "chain: the order failure is named"
chain_mutate 's|post-tool-chain --parallel audit-log|post-tool-chain --parallel audit-log \\"failure-escalation|'
OUT="$(node "$SCRIPT" --check 2>&1)"; assert_eq "$?" "1" "chain: an unparseable chain command fails --check"
assert_contains "$OUT" "cannot be parsed" "chain: unparseable is reported, not defaulted"
chain_mutate 's|post-tool-chain --parallel audit-log|post-tool-chain --parallel audit-log log-eror|'
OUT="$(node "$SCRIPT" --check 2>&1)"; assert_eq "$?" "1" "chain: a misspelt member fails --check"
assert_contains "$OUT" 'member "log-eror" is not in the chain' "chain: the misspelt member is named"
restore "hooks/hooks.json"


# Removed PM-seat gates stay off the expanded hook list (task 01MAKR2MQWD241R4T6S3KGD50Q).
LIST="$(node "$SCRIPT")"
while IFS= read -r stem; do
  [ -n "$stem" ] || continue
  assert_not_contains "$LIST" "$stem" "expanded hook list omits $stem"
done < "$REPO_ROOT/hooks/tests/pm-seat-gate-tombstones.txt"

# ---- 19. --against: the two wiring directions (01MAPPK3N64MCG3QXHD20XP34X) ----
# A seat reads hooks.json once at startup, so between a file swap and its reload the tree is
# mixed: NEW wiring on OLD files, and (on a rollback) OLD wiring on NEW files. Neither may name
# a file that is not there. Two small trees, each carrying the script and the libs it reads.
WIRE="$TEST_TMP/wire"
make_tree() { # $1 = tree dir; $2 = hooks.json body; $3.. = extra "relpath" files to create
  local dir="$1" body="$2"; shift 2
  mkdir -p "$dir/scripts/lib" "$dir/hooks/_shared"
  cp "$REPO_ROOT/scripts/check-hook-inventory.js" "$dir/scripts/"
  cp "$REPO_ROOT"/scripts/lib/{chain-command.js,repo-layout.js} "$dir/scripts/lib/"
  printf '%s\n' "$body" > "$dir/hooks/hooks.json"
  local f
  for f in "$@"; do mkdir -p "$dir/$(dirname "$f")"; : > "$dir/$f"; done
}
# The shared command shapes: a --require= preload + the hook, and a fleet-hook-run.sh wrapper
# whose <name> and chain members the variable does not spell out.
WBODY='{
  "hooks": {
    "SessionStart": [ { "matcher": "*", "hooks": [
      { "type": "command", "command": "node --require=${CLAUDE_PLUGIN_ROOT}/hooks/_shared/pre.js ${CLAUDE_PLUGIN_ROOT}/hooks/alpha.js" } ] } ],
    "PreToolUse": [ { "matcher": "*", "hooks": [
      { "type": "command", "command": "sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh post-tool-chain --parallel alpha beta" } ] } ]
  }
}'
WFILES="hooks/alpha.js hooks/beta.js hooks/_shared/pre.js hooks/fleet-hook-run.sh hooks/post-tool-chain.js"
# A = this version, B = the version named by --against. Both identical to start with.
make_tree "$WIRE/a" "$WBODY" $WFILES
make_tree "$WIRE/b" "$WBODY" $WFILES
SCRIPT_A="$WIRE/a/scripts/check-hook-inventory.js"

# 19a. two identical versions → green, and each direction must report a NON-zero file count
#      (a zero count would mean the wiring was never read, which must not pass as a pass).
OUT="$(cd "$WIRE/a" && node "$SCRIPT_A" --against "$WIRE/b" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "wiring: identical versions exit 0"
assert_contains "$OUT" "wiring vs" "wiring: identical versions report the check"
DIR1_N="$(printf '%s\n' "$OUT" | sed -nE 's/.*: ([0-9]+) file\(s\) this version wires.*/\1/p')"
DIR2_N="$(printf '%s\n' "$OUT" | sed -nE 's/.* ([0-9]+) file\(s\) the other version wires/\1/p')"
assert_neq "0" "$DIR1_N" "wiring: direction 1 checked a non-zero number of files"
assert_neq "0" "$DIR2_N" "wiring: direction 2 checked a non-zero number of files"
assert_eq "$DIR1_N" "$DIR2_N" "wiring: identical versions check the same count in both directions"
# 5 = the two literal paths + the wrapper's own script + the chain target the variable never
# spells out + the second chain member. A parser that only read the literal paths would see 3.
assert_eq "$DIR1_N" "5" "wiring: the wrapper's target and its chain members are credited"

# 19b. direction 1: only the NEW version's wiring references one more file → red, and the
#      message names the wiring, the file, and the two-train rule.
: > "$WIRE/a/hooks/gamma.js"
node -e 'const fs=require("fs");const p=process.argv[1];const j=JSON.parse(fs.readFileSync(p,"utf8"));
j.hooks.SessionStart[0].hooks.push({type:"command",command:"node --require=${CLAUDE_PLUGIN_ROOT}/hooks/_shared/pre.js ${CLAUDE_PLUGIN_ROOT}/hooks/gamma.js"});
fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' "$WIRE/a/hooks/hooks.json"
OUT="$(cd "$WIRE/a" && node "$SCRIPT_A" --against "$WIRE/b" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "wiring: direction 1 (new wiring, missing file in the other version) exit 1"
assert_contains "$OUT" "hooks/gamma.js" "wiring: direction 1 names the missing file"
assert_contains "$OUT" "SessionStart" "wiring: direction 1 names the wiring that uses it"
assert_contains "$OUT" "分兩班車：先放檔，下一班才接線" "wiring: direction 1 states the two-train rule"

# 19c. direction 2: the NEW version deleted a file the OLD wiring still uses → red, with the
#      wait-for-reload wording. (A's wiring is back to the clean body, so only direction 2 can
#      catch this: the file is gone from A and nothing in A names it any more.)
printf '%s\n' "$WBODY" > "$WIRE/a/hooks/hooks.json"
node -e 'const fs=require("fs");const p=process.argv[1];const j=JSON.parse(fs.readFileSync(p,"utf8"));
j.hooks.PostToolUse=[{matcher:"*",hooks:[{type:"command",command:"node --require=${CLAUDE_PLUGIN_ROOT}/hooks/_shared/pre.js ${CLAUDE_PLUGIN_ROOT}/hooks/delta.js"}]}];
fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' "$WIRE/b/hooks/hooks.json"
OUT="$(cd "$WIRE/a" && node "$SCRIPT_A" --against "$WIRE/b" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "wiring: direction 2 (old wiring on a file the new version dropped) exit 1"
assert_contains "$OUT" "hooks/delta.js" "wiring: direction 2 names the file the old wiring still uses"
assert_contains "$OUT" "PostToolUse" "wiring: direction 2 names the wiring that still uses it"
assert_contains "$OUT" "線上接線還在用，等全部席重載後的下一班再刪" "wiring: direction 2 states the wait-for-reload rule"
assert_not_contains "$OUT" "direction 1" "wiring: direction 2 failure is not reported as direction 1"

# 19d. the --require= path is a used file too: dropped from the other version → red.
restore_b() { printf '%s\n' "$WBODY" > "$WIRE/b/hooks/hooks.json"; }
restore_b
rm -f "$WIRE/b/hooks/_shared/pre.js"
OUT="$(cd "$WIRE/a" && node "$SCRIPT_A" --against "$WIRE/b" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "wiring: a --require= target missing in the other version exit 1"
assert_contains "$OUT" "hooks/_shared/pre.js" "wiring: the missing --require= target is named"
: > "$WIRE/b/hooks/_shared/pre.js"

# 19e. the other root is unusable → exit 2 with the reason, never a pass.
OUT="$(cd "$WIRE/a" && node "$SCRIPT_A" --against "$WIRE/nope" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "wiring: a missing --against directory exits 2"
assert_contains "$OUT" "no such directory" "wiring: the missing-directory reason is stated"
mkdir -p "$WIRE/empty"
OUT="$(cd "$WIRE/a" && node "$SCRIPT_A" --against "$WIRE/empty" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "wiring: a root without hooks/hooks.json exits 2"
assert_contains "$OUT" "hooks/hooks.json" "wiring: the missing-hooks.json reason is stated"
OUT="$(cd "$WIRE/a" && node "$SCRIPT_A" --against 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "wiring: --against with no path exits 2"

# 19f. --against leaves the no-flag behaviour exactly as it was: --help still lists it, and an
#      unknown arg is still rejected.
node "$SCRIPT_A" --help 2>&1 | grep -q -- '--against' \
  && assert_eq "0" "0" "wiring: --help documents --against" \
  || assert_eq "0" "1" "wiring: --help documents --against"
node "$SCRIPT_A" --bogus >/dev/null 2>&1
assert_eq "2" "$?" "wiring: an unknown arg is still exit 2"

# 19g. the shipped wiring against itself is green. knowledge-start lives inside
#      subagent-start-chain.js, so asking for hooks/knowledge-start.js would stop every train.
OUT="$(node "$REPO_ROOT/scripts/check-hook-inventory.js" --against "$REPO_ROOT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "wiring: this repo against itself exits 0"

# 19h. only the inline member is exempt: another member of the same chain still needs its file.
IBODY='{ "hooks": { "SubagentStart": [ { "matcher": "*", "hooks": [
  { "type": "command", "command": "node ${CLAUDE_PLUGIN_ROOT}/hooks/subagent-start-chain.js alpha knowledge-start" } ] } ] } }'
make_tree "$WIRE/ia" "$IBODY" hooks/subagent-start-chain.js hooks/alpha.js
make_tree "$WIRE/ib" "$IBODY" hooks/subagent-start-chain.js
OUT="$(node "$WIRE/ia/scripts/check-hook-inventory.js" --against "$WIRE/ib" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "wiring: a missing non-inline chain member exits 1"
assert_contains "$OUT" "hooks/alpha.js" "wiring: the missing non-inline member is named"
assert_not_contains "$OUT" "hooks/knowledge-start.js" "wiring: the inline member is not asked for"

finalize_test
