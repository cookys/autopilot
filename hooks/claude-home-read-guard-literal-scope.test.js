'use strict';
// 單 01MB2472W6PVGZTNSCJP9RABNF：字面變數在每一段只算到那一段為止指派過的值；引號裡的字與單一指令的
// $(...) 不算流程控制。全用假家，不碰真的設定目錄。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'literal-scope-')));
const home = path.join(temp, 'homes', 'seat');
const cwd = path.join(temp, 'project');
const DOT = '.claude';
fs.mkdirSync(path.join(home, DOT), { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
fs.writeFileSync(path.join(home, DOT, 'settings.json'), '{}');
Object.assign(process.env, {
  AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'), CLAUDE_PROJECT_DIR: cwd,
});
delete process.env.CLAUDE_CONFIG_DIR;
const { handle } = require('./claude-home-read-guard.js');
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

const run = (command) => handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
const denied = (command) => assert.equal(run(command)?.hookSpecificOutput?.permissionDecision, 'deny', command);
const allowed = (command) => assert.equal(run(command), null, command);

test('a time stamp or a message in quotes is no control flow', () => {
  for (const mid of ['ts=$(date +%s)', 'echo "(ok)"', "echo '{x}'", 'echo "wait for it"', 'echo "at $(date +%s)"', 'echo "a << b"']) {
    allowed(`d=${DOT}; d=.tmux; ${mid}; cat ~/$d/settings.json`);
    allowed(`p=${DOT}/worktrees/b1; p=\${p/${DOT}/projects}; ${mid}; ls ~/$p`);
    denied(`d=.tmux; d=${DOT}; ${mid}; cat ~/$d/settings.json`);
  }
});

test('control: a substitution changes nothing here, and a real loop still counts every value', () => {
  denied(`d=${DOT}; ts=$(d=.tmux); cat ~/$d/settings.json`);
  denied(`d=${DOT}; ts=$(true; d=.tmux); cat ~/$d/settings.json`);
  denied(`d=.tmux; for i in "a" 'b'; do cat ~/$d/settings.json; d=${DOT}; done`);
});

test('a value given again later does not reach back past a group or an if', () => {
  allowed(`f=.bashrc; sha256sum ~/$f; f=${DOT}/settings.json; echo "ref ($f)"`);
  allowed(`f=.bashrc; sha256sum ~/$f; if true; then f=${DOT}/settings.json; echo "$f"; fi`);
  allowed(`f=.bashrc; sha256sum ~/$f; (f=${DOT}/settings.json; echo "$f")`);
  denied(`f=.bashrc; if true; then f=${DOT}/settings.json; fi; sha256sum ~/$f`);
  denied(`f=.bashrc; if true; then f=${DOT}/settings.json; sha256sum ~/$f; fi`);
});
