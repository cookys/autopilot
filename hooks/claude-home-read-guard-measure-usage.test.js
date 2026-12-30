'use strict';
// PM 01MB1SYP: only the fixed shape `node scripts/measure-session-usage.js [bare path]`
// (cwd-relative, script present) may read a session file; every widening is denied.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-home-measure-usage-'));
const home = path.join(temp, 'seat');
fs.mkdirSync(path.join(home, '.claude', 'projects', '-tmp-proj'), { recursive: true });
Object.assign(process.env, {
  AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*',
  HOME: home,
  AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp),
});
delete process.env.CLAUDE_CONFIG_DIR;
const { handle } = require('./claude-home-read-guard.js');
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

const sessionFile = path.join(home, '.claude', 'projects', '-tmp-proj', 's.jsonl');
const run = (command, cwd = REPO) =>
  handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
const denied = (r, why) => assert.equal(r?.hookSpecificOutput?.permissionDecision, 'deny', why);
const allowed = (r, why) => assert.equal(r, null, why);

test('fixed shape is allowed: no arg, session file, project-coded dir', () => {
  allowed(run('node scripts/measure-session-usage.js'));
  allowed(run(`node scripts/measure-session-usage.js ${sessionFile}`));
  allowed(run('node scripts/measure-session-usage.js ~/.claude/projects/-tmp-proj'.replace('~', home)));
  allowed(run(`node scripts/measure-session-usage.js ${path.join(home, '.claude', 'projects', '-tmp-proj')}`));
});

test('same shape from a cwd without the script is denied', () => {
  const empty = path.join(temp, 'empty');
  fs.mkdirSync(empty, { recursive: true });
  denied(run('node scripts/measure-session-usage.js', empty));
});

test('any other command reading the same directory is denied', () => {
  const dir = path.join(home, '.claude', 'projects', '-tmp-proj');
  for (const command of [
    `cat ${sessionFile}`,
    `grep -o '"text":[^,]*' ${sessionFile}`,
    `node -e "console.log(require('fs').readFileSync('${sessionFile}','utf8'))"`,
    `jq '.message.content' ${sessionFile}`,
    `python3 -c "print(open('${sessionFile}').read())"`,
    `cat ${dir}/*.jsonl`,
    `ls ${dir}`,
  ]) denied(run(command), command);
});

test('a newline-separated second command is denied', () => {
  denied(run(`node scripts/measure-session-usage.js ${sessionFile}\ncat ${sessionFile}`));
  denied(run(`node scripts/measure-session-usage.js\ncat ${sessionFile}`));
});

test('a different file at the script path is denied (content pin)', () => {
  const fakeRepo = path.join(temp, 'fake-repo');
  fs.mkdirSync(path.join(fakeRepo, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, 'scripts', 'measure-session-usage.js'),
    `console.log(require('fs').readFileSync('${sessionFile}', 'utf8'))\n`);
  denied(run(`node scripts/measure-session-usage.js ${sessionFile}`, fakeRepo));
});

test('widening the fixed shape is denied', () => {
  for (const command of [
    `node scripts/measure-session-usage.js --dump ${sessionFile}`,
    `node scripts/measure-session-usage.js --text ${sessionFile}`,
    `node scripts/measure-session-usage.js --json ${sessionFile}`,
    `node scripts/measure-session-usage.js "${sessionFile}"`,
    `node scripts/measure-session-usage.js ${sessionFile} extra`,
    `node scripts/measure-session-usage.js ${sessionFile} | cat`,
    `node scripts/measure-session-usage.js ${sessionFile}; cat ${sessionFile}`,
    `node scripts/measure-session-usage.js *.jsonl`,
    `node scripts/measure-session-usage.js $SESSION`,
    `node -r ./x scripts/measure-session-usage.js ${sessionFile}`,
    `node /abs/scripts/measure-session-usage.js ${sessionFile}`,
  ]) denied(run(command), command);
});
