'use strict';
// Relocated account-pool root (AUTOPILOT_CLAUDE_POOLS_DIR): per-account config
// dirs there hold the same session, settings and login files as
// ~/.claude-pools, so they are protected exactly like it. Only the seat whose
// CLAUDE_CONFIG_DIR names the account may read its own projects/<hash>
// sessions; other accounts' files stay denied, login files and settings
// included. Fake tree only (isolated HOME); no real pool file is ever touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-home-poolroot-'));
const home = path.join(temp, 'seat');
const proj = path.join(temp, 'proj');
fs.mkdirSync(proj, { recursive: true });
const hash = proj.replace(/[^a-zA-Z0-9]/g, '-');
const poolsRoot = path.join(home, 'configured-pools');
const ownCfg = path.join(poolsRoot, 'acc-own');
const otherCfg = path.join(poolsRoot, 'acc-other');
for (const cfg of [ownCfg, otherCfg]) {
  fs.mkdirSync(path.join(cfg, 'projects', hash), { recursive: true });
  fs.writeFileSync(path.join(cfg, '.credentials.json'), '{"canary":"FAKE-ONLY"}');
  fs.writeFileSync(path.join(cfg, 'settings.json'), '{"x":1}');
  fs.writeFileSync(path.join(cfg, 'projects', hash, 's.jsonl'), '{"type":"assistant"}\n');
}
Object.assign(process.env, {
  AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*',
  HOME: home,
  AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp),
  AUTOPILOT_CLAUDE_POOLS_DIR: poolsRoot,
  CLAUDE_CONFIG_DIR: ownCfg,
  CLAUDE_PROJECT_DIR: proj,
});
const { handle } = require('./claude-home-read-guard.js');
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

const call = (tool_name, tool_input, cwd = proj) =>
  handle({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd });
const read = (file_path, cwd) => call('Read', { file_path }, cwd);
const bash = (command, cwd) => call('Bash', { command }, cwd);
const denied = (r, why) => assert.equal(r?.hookSpecificOutput?.permissionDecision, 'deny', why);
const allowed = (r, why) => assert.equal(r, null, why);

test('relocated pool root: another account session file is denied (Read and Bash)', () => {
  denied(read(path.join(otherCfg, 'projects', hash, 's.jsonl')));
  denied(bash(`cat ${path.join(otherCfg, 'projects', hash, 's.jsonl')}`));
  denied(bash(`cat ${path.join(otherCfg, 'projects', '*', 's.jsonl')}`));
  denied(bash(`cat ${path.join(poolsRoot, '*', 'projects', hash, 's.jsonl')}`));
});

test('relocated pool root: this seat own session file stays readable', () => {
  allowed(read(path.join(ownCfg, 'projects', hash, 's.jsonl')));
  allowed(bash(`cat ${path.join(ownCfg, 'projects', hash, 's.jsonl')}`));
});

test('relocated pool root: login files and settings are denied for both accounts', () => {
  for (const cfg of [ownCfg, otherCfg]) {
    denied(read(path.join(cfg, '.credentials.json')), cfg);
    denied(bash(`cat ${path.join(cfg, '.credentials.json')}`), cfg);
    denied(bash(`cat ${path.join(cfg, 'settings.json')}`), cfg);
  }
});

test('relocated pool root: the measure script may still read a pool session file (usage numbers only)', () => {
  allowed(bash(`node scripts/measure-session-usage.js ${path.join(otherCfg, 'projects', hash, 's.jsonl')}`, REPO));
});
