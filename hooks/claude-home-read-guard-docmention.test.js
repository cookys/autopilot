'use strict';
// 01MAW5KDN37R35MB6QM8S6RJ79：子 shell 跑 scripts/affected-suites.js 時，稿裡提到的說明文件不當程式讀。
// 只認已審過的稿子內容指紋；本樹的 affected-suites.js 一改，第一題會紅，審過後把新指紋加進守門。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-home-docmention-'));
const home = path.join(temp, 'homes', 'seat');
fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
const env = { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes') };
Object.assign(process.env, env);
delete process.env.CLAUDE_CONFIG_DIR;
const { handle } = require(process.env.DOCMENTION_GUARD || './claude-home-read-guard.js');
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

// 文件被當 shell 讀時會被判擋的最小內容。
const DOC = `cat ${home}/.claude/settings.json\n`;
const REAL = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'affected-suites.js'), 'utf8');

let n = 0;
function fixture({ script = REAL, doc = DOC, mode = 0o644 } = {}) {
  n += 1;
  const cwd = path.join(temp, `p${n}`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), doc, { mode });
  fs.writeFileSync(path.join(cwd, 'tool.js'), script);
  return (command) => handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
}
const denied = (r, why) => assert.equal(r?.hookSpecificOutput?.permissionDecision, 'deny', why);
const allowed = (r, why) => assert.equal(r, null, why);

test('the reviewed script run in a subshell is allowed despite mentioning a doc', () => {
  const run = fixture();
  for (const command of ['(node tool.js)', '(node tool.js > o.log 2>&1; echo $?)', '(timeout 5 node tool.js)',
    '(node tool.js --base a418291297 --fast --run)']) allowed(run(command), command);
});

test('any other script content stays judged', () => {
  for (const extra of [
    "require('./CLAUDE.md');",
    "cp.execSync('bash CLAUDE.md');",
    "process.chdir('..'); cp.execSync('bash p1/CLAUDE.md');",
    '// one more comment',
    '',
  ]) denied(fixture({ script: `${REAL}${extra}\n` })('(node tool.js)'), extra);
});

test('a doc that the command line itself runs stays judged', () => {
  const run = fixture();
  for (const command of ['(bash CLAUDE.md)', '(source CLAUDE.md)', '(node CLAUDE.md)', '(python3 CLAUDE.md)',
    '(node tool.js; node CLAUDE.md)', '(node tool.js; bash CLAUDE.md)']) denied(run(command), command);
});

test('only the single wrapped node script shape gets the exemption', () => {
  const run = fixture();
  for (const command of ['(node tool.js; echo done)', '(node tool.js && node CLAUDE.md)', '(node tool.js | cat)',
    '(node tool.js > o.sh; echo $?)', '(node tool.js $X)', '(node tool.js CLAUDE.md)', '(node -r ./x tool.js)',
    '(node tool.js)\nnode CLAUDE.md', '(node tool.js); node CLAUDE.md', '{ node tool.js; }']) denied(run(command), command);
});

test('an executable or shebang doc is not treated as prose', () => {
  denied(fixture({ mode: 0o755 })('(node tool.js)'));
  denied(fixture({ doc: `#!/bin/sh\n${DOC}` })('(node tool.js)'));
});

test('a shell-run script gets no doc exemption', () => {
  denied(fixture()('(bash tool.js)'));
});
