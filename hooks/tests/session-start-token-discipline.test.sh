#!/usr/bin/env bash
# BL-0271 (superseded by Fleet-Task 01M9JGGC86QZG68P7YXQS9DZ87): SessionStart no longer injects the
# docs/token-discipline.md pointer at startup — the guide doc is read on demand. What stays pinned: the base
# context keeps the show-tool sentence and the [待決回覆] line, and the owner-question line branches by team
# role — "open a card" (open-decision.js) only for pm/lead; solo/lane ask via request-decision.js.
# No git history and no files inside the repository.
# RED at 5ef3a27367: the pre-fix buildBaseContext injected "Token discipline: ..." after the show-tool sentence
# and gave solo the open-card line; this suite's negative checks below fail against that text (token pointer
# present, solo open-card present).
. "$(dirname "$0")/lib.sh"

SHOW='[待決回覆]: act; cards close. use the show tool.'
PENDING='[待決回覆]'
OPEN_HEAD='open a card: node '
OPEN_DEC_PATH="${REPO_ROOT}/scripts/open-decision.js"
REQ_DEC_PATH="${REPO_ROOT}/scripts/request-decision.js"

run_hook session-start.js
assert_exit_code "$__RUN_EXIT" 0 "session-start exits 0"
printf '%s' "$__RUN_STDOUT" > "$TEST_TMP/current-session-start.json"

# check_base <json-file>
# Exit 0 only when additionalContext carries the show-tool sentence and [待決回覆] line, no token-discipline
# pointer, and (solo role — the run above had no team file) the request-decision line instead of open-decision.
check_base() {
  SHOW="$SHOW" PENDING="$PENDING" OPEN_HEAD="$OPEN_HEAD" OPEN_DEC_PATH="$OPEN_DEC_PATH" REQ_DEC_PATH="$REQ_DEC_PATH" CTX_FILE="$1" node <<'JS'
const fs = require('fs');
const j = JSON.parse(fs.readFileSync(process.env.CTX_FILE, 'utf8'));
const text = (j.hookSpecificOutput && j.hookSpecificOutput.additionalContext) || '';
if (!text.includes(process.env.SHOW) || !text.includes(process.env.PENDING)) {
  console.error('show-tool or pending-reply line missing');
  process.exit(1);
}
if (text.includes('Token discipline:')) {
  console.error('token-discipline pointer must not be injected at startup');
  process.exit(1);
}
if (text.includes('open-decision.js')) {
  console.error('solo context must not name open-decision.js');
  process.exit(1);
}
if (!text.includes('request-decision.js') || !text.includes('(r- + 8 hex)')) {
  console.error('solo context missing the request-decision line');
  process.exit(1);
}
process.exit(0);
JS
}

check_base "$TEST_TMP/current-session-start.json"
assert_exit_code "$?" 0 "solo base: show-tool + pending-reply, no token pointer, request-decision line"

mutate_context() {
  MODE="$1" SRC="$TEST_TMP/current-session-start.json" DEST="$2" node <<'JS'
const fs = require('fs');
const j = JSON.parse(fs.readFileSync(process.env.SRC, 'utf8'));
const lines = String(j.hookSpecificOutput.additionalContext).split('\n');
let next;
if (process.env.MODE === 'drop-show') {
  next = lines.filter((l) => l !== process.env.SHOW_LINE);
} else {
  console.error('unknown mode');
  process.exit(2);
}
j.hookSpecificOutput.additionalContext = next.join('\n');
fs.writeFileSync(process.env.DEST, JSON.stringify(j));
JS
}

# Negative control: a base without the show-tool sentence is rejected.
SHOW_LINE="$SHOW" MODE="drop-show" node - <<'JS'
const fs = require('fs');
const j = JSON.parse(fs.readFileSync(process.env.SRC, 'utf8'));
const lines = String(j.hookSpecificOutput.additionalContext).split('\n');
const next = lines.filter((l) => l !== process.env.SHOW_LINE);
j.hookSpecificOutput.additionalContext = next.join('\n');
fs.writeFileSync(process.env.DEST, JSON.stringify(j));
JS
SHOW_LINE="$SHOW" SRC="$TEST_TMP/current-session-start.json" DEST="$TEST_TMP/show-removed.json" node -e "
const fs = require('fs');
const j = JSON.parse(fs.readFileSync(process.env.SRC, 'utf8'));
const lines = String(j.hookSpecificOutput.additionalContext).split('\n');
j.hookSpecificOutput.additionalContext = lines.filter((l) => l !== process.env.SHOW_LINE).join('\n');
fs.writeFileSync(process.env.DEST, JSON.stringify(j));
"
check_base "$TEST_TMP/show-removed.json"
assert_exit_code "$?" 1 "negative control: missing show-tool sentence is rejected"

# Negative control: re-adding the token-discipline pointer is rejected (the injection stayed cut).
SHOW_LINE="$SHOW" SRC="$TEST_TMP/current-session-start.json" DEST="$TEST_TMP/pointer-added.json" node -e "
const fs = require('fs');
const j = JSON.parse(fs.readFileSync(process.env.SRC, 'utf8'));
const lines = String(j.hookSpecificOutput.additionalContext).split('\n');
const idx = lines.indexOf(process.env.SHOW_LINE);
lines.splice(idx + 1, 0, 'Token discipline: docs/guide/token-discipline.md');
j.hookSpecificOutput.additionalContext = lines.join('\n');
fs.writeFileSync(process.env.DEST, JSON.stringify(j));
"
check_base "$TEST_TMP/pointer-added.json"
assert_exit_code "$?" 1 "negative control: re-added token pointer is rejected"

# Role branch. The run above had no team file, so it stayed solo.
mkdir -p "$HOOK_HOME/.autopilot"
printf '%s\n' '{"role":"lane"}' > "$HOOK_HOME/.autopilot/team.json"
run_hook session-start.js
assert_exit_code "$__RUN_EXIT" 0 "lane session-start exits 0"
assert_not_contains "$__RUN_STDOUT" "open a card" "lane context has no open-card line"
assert_not_contains "$__RUN_STDOUT" "open-decision.js" "lane context does not name open-decision.js"
assert_contains "$__RUN_STDOUT" "request-decision.js" "lane context names request-decision.js"
assert_contains "$__RUN_STDOUT" "(r- + 8 hex)" "lane context names an r- id"
printf '%s\n' '{"role":"lead"}' > "$HOOK_HOME/.autopilot/team.json"
run_hook session-start.js
assert_contains "$__RUN_STDOUT" "open a card" "lead context has the open-card line (pm/lead only)"
printf '%s\n' '{"role":"pm"}' > "$HOOK_HOME/.autopilot/team.json"
run_hook session-start.js
assert_contains "$__RUN_STDOUT" "$OPEN_DEC_PATH" "pm keeps the open-decision.js path"
REPO_ROOT="$REPO_ROOT" node <<'JS'
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const repo = process.env.REPO_ROOT;
const loaded = [
  ['src', require(path.join(repo, 'src/hooks/handlers/session-start.js'))],
  ['codex', require(path.join(repo, 'platforms/codex/plugin/src/hooks/handlers/session-start.js'))],
];
function setRole(role) {
  const dir = path.join(process.env.HOME, '.autopilot');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify({ role }) + '\n');
}
setRole('lane');
for (const [name, mod] of loaded) {
  const text = mod.buildBaseContext(repo);
  assert.ok(!text.includes('open a card'), name + ' non-pm/lead context contains the open-card line');
  assert.ok(!text.includes('open-decision.js'), name + ' non-pm/lead context names open-decision.js');
  assert.ok(text.includes('request-decision.js'), name + ' non-pm/lead context missing request-decision.js');
}
setRole('solo');
for (const [name, mod] of loaded) {
  const text = mod.buildBaseContext(repo);
  assert.ok(!text.includes('open a card'), name + ' solo context contains the open-card line');
  assert.ok(text.includes('request-decision.js'), name + ' solo context missing request-decision.js');
}
setRole('pm');
for (const [name, mod] of loaded) {
  assert.ok(mod.buildBaseContext(repo).includes('open a card'), name + ' PM context lost the open-card line');
}
setRole('lead');
for (const [name, mod] of loaded) {
  assert.ok(mod.buildBaseContext(repo).includes('open a card'), name + ' lead context lost the open-card line');
}
JS
assert_exit_code "$?" 0 "both trees branch by role (open a card: pm/lead only)"
rm -f "$HOOK_HOME/.autopilot/team.json"

finalize_test