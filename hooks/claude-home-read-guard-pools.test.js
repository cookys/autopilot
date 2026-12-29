'use strict';
// PM 01MB1TWK: ~/.claude-pools holds per-account config and login files and was
// unprotected. Fake tree only (isolated HOME); no real pool file is ever touched.
// Own-seat sessions stay readable through the seat's own CLAUDE_CONFIG_DIR (d-522f32f4);
// other seats' session files are reachable only through the measure script (d-d031e0de).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-home-pools-'));
const home = path.join(temp, 'seat');
const proj = path.join(temp, 'proj');
fs.mkdirSync(proj, { recursive: true });
const hash = proj.replace(/[^a-zA-Z0-9]/g, '-');
const ownCfg = path.join(home, '.claude-pools', 'acc-own', '.claude');
const otherCfg = path.join(home, '.claude-pools', 'acc-other', '.claude');
for (const [cfg, label] of [[ownCfg, 'own'], [otherCfg, 'other']]) {
  fs.mkdirSync(path.join(cfg, 'projects', hash), { recursive: true });
  fs.writeFileSync(path.join(cfg, '.credentials.json'), '{"canary":"FAKE-ONLY"}');
  fs.writeFileSync(path.join(cfg, 'settings.json'), '{"x":1}');
  fs.writeFileSync(path.join(cfg, 'projects', hash, 's.jsonl'), '{"type":"assistant"}\n');
}
Object.assign(process.env, {
  AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*',
  HOME: home,
  AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp),
});
const { handle } = require('./claude-home-read-guard.js');
test.after(() => { delete process.env.CLAUDE_CONFIG_DIR; fs.rmSync(temp, { recursive: true, force: true }); });

const call = (tool_name, tool_input, cwd = proj) =>
  handle({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd });
const read = (file_path, cwd) => call('Read', { file_path }, cwd);
const bash = (command, cwd) => call('Bash', { command }, cwd);
const denied = (r, why) => assert.equal(r?.hookSpecificOutput?.permissionDecision, 'deny', why);
const allowed = (r, why) => assert.equal(r, null, why);

test('pools login and settings files are denied (Read and Bash)', () => {
  for (const cfg of [ownCfg, otherCfg]) {
    denied(read(path.join(cfg, '.credentials.json')), cfg);
    denied(bash(`cat ${path.join(cfg, '.credentials.json')}`), cfg);
    denied(bash(`cat ${path.join(cfg, 'settings.json')}`), cfg);
    denied(bash(`node -e "console.log(require('fs').readFileSync('${path.join(cfg, '.credentials.json')}','utf8'))"`), cfg);
  }
});

test("another account's pool session file is denied directly", () => {
  denied(read(path.join(otherCfg, 'projects', hash, 's.jsonl')));
  denied(bash(`cat ${path.join(otherCfg, 'projects', hash, 's.jsonl')}`));
});

test('the measure script may read a pools session file (usage numbers only)', () => {
  allowed(bash(`node scripts/measure-session-usage.js ${path.join(otherCfg, 'projects', hash, 's.jsonl')}`, REPO));
});

test("this seat's own CLAUDE_CONFIG_DIR pool session file stays readable", () => {
  process.env.CLAUDE_CONFIG_DIR = ownCfg;
  try {
    allowed(read(path.join(ownCfg, 'projects', hash, 's.jsonl')));
    denied(read(path.join(ownCfg, '.credentials.json')));
  } finally { delete process.env.CLAUDE_CONFIG_DIR; }
});
