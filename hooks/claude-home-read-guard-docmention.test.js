'use strict';
// 01MAW5KDN37R35MB6QM8S6RJ79：跟讀被子 shell 包住的 node 稿時，稿子只是提到說明文件，不把文件當程式讀。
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
// 取自 scripts/affected-suites.js 讓子 shell 跟讀走到說明文件的幾行。
const PRINT = "    process.stdout.write('whole suite deferred to the pre-merge run (CLAUDE.md Mission graph verification)\\n');";
const HEAD = [
  '#!/usr/bin/env node',
  'const ONE_LINE_REQ = /require\\([ \\t]*([\'"])[^\'"\\n]+\\1[ \\t]*\\)/g;',
  "const msg = `no runner for ${rel} (run.sh runs .sh with bash and .test.js with node --test)\\n`;",
  '// full_reasons and "whole suite deferred to the pre-merge run (CLAUDE.md Mission graph',
];

let n = 0;
function fixture(lines, { doc = DOC, mode = 0o644 } = {}) {
  n += 1;
  const cwd = path.join(temp, `p${n}`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), doc, { mode });
  fs.writeFileSync(path.join(cwd, 'tool.js'), `${[...HEAD, ...lines].join('\n')}\n`);
  return (command) => handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
}
const denied = (r, why) => assert.equal(r?.hookSpecificOutput?.permissionDecision, 'deny', why);
const allowed = (r) => assert.equal(r, null);

const WRAPPED = ['(node tool.js)', '(node tool.js > o.log 2>&1; echo $?)', '(timeout 5 node tool.js)'];

test('a wrapped node script that only mentions a doc in comments and messages is allowed', () => {
  const run = fixture([PRINT]);
  for (const command of WRAPPED) allowed(run(command));
});

test('a doc that the wrapped node script runs stays judged', () => {
  for (const line of [
    "cp.execSync('node CLAUDE.md');",
    "cp.execSync('bash CLAUDE.md');",
    "cp.execSync('source CLAUDE.md');",
    "cp.execSync('python3 CLAUDE.md');",
    "cp.spawnSync('node', ['CLAUDE.md']);",
    'cp.execSync(`python3 -c "exec(open(\'CLAUDE.md\').read())"`);',
    "require('./CLAUDE.md');",
    "const doc = 'CLAUDE.md';",
  ]) {
    const run = fixture([PRINT, line]);
    denied(run('(node tool.js)'));
  }
});

test('another relative path to the same file name stays judged', () => {
  for (const line of [
    "process.chdir('..'); cp.execSync('bash p1/CLAUDE.md');",
    "cp.execSync('bash p1/CLAUDE.md', { cwd: '..' });",
    "const other = 'scripts/CLAUDE.md';",
    "  [`${DIR}/x.test.sh`, 'bash p1/CLAUDE.md'],",
  ]) denied(fixture([PRINT, '// CLAUDE.md', line])('(node tool.js)'), line);
});

test('the table line this script really uses is allowed', () => {
  allowed(fixture([PRINT, "  [`${HOOK_TESTS_DIR}/check-claude-md-inventory.test.sh`, 'every shipped script must be named in scripts/CLAUDE.md'],"])('(node tool.js)'));
});

test('comment or message lines other than the three real ones stay judged', () => {
  for (const lines of [
    ['/*', "// CLAUDE.md */ require('./CLAUDE.md')"],
    ["const s = 'x\\", "// ' + require('./CLAUDE.md')"],
    ['// see CLAUDE.md'],
    ["process.stdout.write('see (CLAUDE.md section)\\n');"],
    [`${PRINT} require('./CLAUDE.md');`],
  ]) denied(fixture([PRINT, ...lines])('(node tool.js)'), lines.join(' | '));
});

test('a doc that the command line itself runs stays judged', () => {
  const run = fixture([PRINT]);
  for (const command of ['(bash CLAUDE.md)', '(source CLAUDE.md)', '(node CLAUDE.md)', '(python3 CLAUDE.md)',
    '(node tool.js; node CLAUDE.md)', '(node tool.js; bash CLAUDE.md)']) denied(run(command), command);
});

test('only the single wrapped node script shape gets the exemption', () => {
  const run = fixture([PRINT]);
  for (const command of ['(node tool.js; echo done)', '(node tool.js && node CLAUDE.md)', '(node tool.js | cat)',
    '(node tool.js > o.sh; echo $?)', '(node tool.js $X)', '(node tool.js CLAUDE.md)', '(node -r ./x tool.js)',
    '(node tool.js)\nnode CLAUDE.md', '(node tool.js); node CLAUDE.md', '{ node tool.js; }']) denied(run(command), command);
});

test('an executable or shebang doc is not treated as prose', () => {
  denied(fixture([PRINT], { mode: 0o755 })('(node tool.js)'));
  denied(fixture([PRINT], { doc: `#!/bin/sh\n${DOC}` })('(node tool.js)'));
});

test('a shell-run script gets no doc exemption', () => {
  denied(fixture([PRINT])('(bash tool.js)'));
});
