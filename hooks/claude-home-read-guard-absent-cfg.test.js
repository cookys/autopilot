'use strict';
// 01MB2472W6PVGZTNSCJP9RABNF：家目錄底下沒有預設設定目錄時，不可能比中它的樣式不該擋；可能比中的照擋。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'absent-guard-')));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));
const DOT = '.claude';
const cwd = path.join(temp, 'project');
fs.mkdirSync(cwd);
const { handle } = require('./claude-home-read-guard');

function seat(name, prepare) {
  const root = path.join(temp, name);
  const home = path.join(root, 'seat');
  fs.mkdirSync(path.join(home, '.tmux'), { recursive: true });
  fs.writeFileSync(path.join(home, '.tmux.conf'), 'x');
  prepare(home);
  return (command) => {
    Object.assign(process.env, { HOME: home, AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', AUTOPILOT_CLAUDE_HOME_ROOTS: root, CLAUDE_PROJECT_DIR: cwd });
    delete process.env.CLAUDE_CONFIG_DIR;
    return Boolean(handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }));
  };
}
const homes = {
  absent: seat('absent', () => {}),
  dangling: seat('dangling', (h) => fs.symlinkSync(path.join(h, 'gone'), path.join(h, DOT))),
  present: seat('present', (h) => fs.mkdirSync(path.join(h, DOT))),
};
const allow = [
  "grep -rn 'fg=' ~/.tmux* ~/.config/tmux 2>/dev/null | head",
  'rg -n x ~/.tmux.conf ~/.tmux* | head',
  'cd /tmp; date; grep -rn x ~/.tmux* | head',
];
const deny = [
  'grep -rn x ~/.c*',
  'grep -rn x ~/.*',
  'grep -rn x ~/.{tmux,claude}*',
  `grep -rn x ~/.tmux* ~/${DOT}/settings.json`,
  'grep -rn x ~',
  'grep -rn x ~/../se*',
];
for (const [name, denied] of Object.entries(homes)) {
  test(`${name}: a glob that cannot name the config dir is allowed`, () => {
    for (const c of allow) assert.equal(denied(c), false, c);
  });
  test(`${name}: a glob that can name it stays denied`, () => {
    for (const c of deny) assert.equal(denied(c), true, c);
  });
}
test('a matching link into the config dir stays denied', () => {
  const denied = seat('trap', (h) => {
    fs.mkdirSync(path.join(h, DOT));
    fs.symlinkSync(path.join(h, DOT), path.join(h, '.tmux-trap'));
  });
  assert.equal(denied('grep -rn x ~/.tmux*'), true);
});
