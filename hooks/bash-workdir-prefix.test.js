#!/usr/bin/env node
'use strict';
require('../scripts/lib/test-tmp').isolateTmp('bwp-');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK_PATH = path.resolve(__dirname, 'bash-workdir-prefix.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bwp-'));
const WORK = path.join(TMP, 'work dir');
const QUOTE = path.join(TMP, "it's here");
const SESS = path.join(TMP, 'sess');
for (const d of [WORK, QUOTE, SESS]) fs.mkdirSync(d);

function run(command, { cwd = SESS, env = {}, config, session = 's-' + Math.random().toString(36).slice(2) } = {}) {
  const cfgFile = path.join(TMP, 'config-' + Math.random().toString(36).slice(2) + '.json');
  if (config) fs.writeFileSync(cfgFile, JSON.stringify(config));
  const r = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command, description: 'd' }, cwd, session_id: session }),
    encoding: 'utf8',
    timeout: 5000,
    env: {
      PATH: process.env.PATH,
      HOME: TMP,
      XDG_RUNTIME_DIR: TMP,
      AUTOPILOT_CONFIG_FILE: config ? cfgFile : path.join(TMP, 'none.json'),
      AUTOPILOT_HOOK_BASH_WORKDIR_PREFIX: '1',
      ...env,
    },
  });
  return { ...r, json: r.stdout ? JSON.parse(r.stdout) : null, session };
}

test('env workdir: rewrites with cd prefix, keeps other tool_input fields', () => {
  const r = run('git status', { env: { AUTOPILOT_BASH_WORKDIR: WORK } });
  assert.equal(r.status, 0);
  const u = r.json.hookSpecificOutput.updatedInput;
  assert.equal(u.command, `cd '${WORK}' && git status`);
  assert.equal(u.description, 'd');
});

test('config map keyed by session cwd realpath', () => {
  const r = run('echo hi', { config: { bash_workdir: { [fs.realpathSync(SESS)]: WORK } } });
  assert.equal(r.json.hookSpecificOutput.updatedInput.command, `cd '${WORK}' && echo hi`);
});

test('first call per session carries the zh-TW context line, second does not', () => {
  const env = { AUTOPILOT_BASH_WORKDIR: WORK };
  const a = run('echo 1', { env, session: 'sess-once' });
  assert.match(a.json.hookSpecificOutput.additionalContext, /不必再手打 cd/);
  const b = run('echo 2', { env, session: 'sess-once' });
  assert.equal(b.json.hookSpecificOutput.additionalContext, undefined);
  assert.ok(b.json.hookSpecificOutput.updatedInput.command.startsWith('cd '));
});

test('workdir with a single quote is quoted safely', () => {
  const r = run('pwd', { env: { AUTOPILOT_BASH_WORKDIR: QUOTE } });
  const cmd = r.json.hookSpecificOutput.updatedInput.command;
  const out = spawnSync('bash', ['-c', cmd], { encoding: 'utf8' });
  assert.equal(out.stdout.trim(), fs.realpathSync(QUOTE));
});

// negative controls: none of these may rewrite
test('NEG: no workdir configured', () => assert.equal(run('ls').stdout, ''));
test('NEG: session cwd already is the workdir', () => {
  assert.equal(run('ls', { cwd: WORK, env: { AUTOPILOT_BASH_WORKDIR: WORK } }).stdout, '');
});
test('NEG: command already begins with cd', () => {
  assert.equal(run('cd /x && ls', { env: { AUTOPILOT_BASH_WORKDIR: WORK } }).stdout, '');
  assert.equal(run('  cd /x; ls', { env: { AUTOPILOT_BASH_WORKDIR: WORK } }).stdout, '');
});
test('NEG: workdir does not exist', () => {
  assert.equal(run('ls', { env: { AUTOPILOT_BASH_WORKDIR: path.join(TMP, 'missing') } }).stdout, '');
});
test('NEG: opt-out env', () => {
  assert.equal(run('ls', { env: { AUTOPILOT_BASH_WORKDIR: WORK, AUTOPILOT_BASH_WORKDIR_PREFIX: '0' } }).stdout, '');
});
test('NEG: empty command', () => assert.equal(run('', { env: { AUTOPILOT_BASH_WORKDIR: WORK } }).stdout, ''));
test('NEG: garbage stdin fails open', () => {
  const r = spawnSync(process.execPath, [HOOK_PATH], { input: 'not json', encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('idempotent: feeding the rewritten command back does not double-prefix', () => {
  const env = { AUTOPILOT_BASH_WORKDIR: WORK };
  const once = run('git log', { env }).json.hookSpecificOutput.updatedInput.command;
  assert.equal(run(once, { env }).stdout, '');
});

test('MUTANT: dropping the already-cd check double-prefixes (control for the NEG test)', () => {
  const src = fs.readFileSync(HOOK_PATH, 'utf8');
  const mutated = src.replace(/if \(startsWithCd\(command\)\) \{[\s\S]*?\n  \}\n/, '');
  assert.notEqual(mutated, src, 'mutation must hit');
  const f = path.join(__dirname, '.bwp-mutant-' + process.pid + '.js');
  fs.writeFileSync(f, mutated);
  try {
    const r = spawnSync(process.execPath, [f], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cd /x && ls' }, cwd: SESS, session_id: 'm' }),
      encoding: 'utf8', timeout: 5000,
      env: { PATH: process.env.PATH, HOME: TMP, XDG_RUNTIME_DIR: TMP, AUTOPILOT_BASH_WORKDIR: WORK, AUTOPILOT_HOOK_BASH_WORKDIR_PREFIX: '1' },
    });
    assert.notEqual(r.stdout, '');
  } finally { fs.rmSync(f, { force: true }); }
});

test('PM: second identical cd-prefix note is omitted and updatedInput stays', () => {
  const xdg = path.join(TMP, 'pm-xdg');
  fs.mkdirSync(xdg, { recursive: true });
  const env = { AUTOPILOT_BASH_WORKDIR: WORK, FLEET_ADDRESS: 'test/courier/pm--claude', XDG_RUNTIME_DIR: xdg };
  const a = run('echo 1', { env, session: 'pm-bwp' });
  assert.match(a.json.hookSpecificOutput.additionalContext, /不必再手打 cd/);
  assert.ok(a.json.hookSpecificOutput.updatedInput.command.startsWith('cd '));
  const b = run('echo 1', { env, session: 'pm-bwp' });
  assert.equal(b.json.hookSpecificOutput.additionalContext, undefined);
  assert.ok(b.json.hookSpecificOutput.updatedInput.command.startsWith('cd '));
});

test('advice: redundant `cd <workdir> &&` is advised, not rewritten, every call', () => {
  for (const cmd of [`cd "${WORK}" && ls`, `cd '${WORK}'; ls`, `cd "${WORK}";ls`]) {
    const r = run(cmd, { env: { AUTOPILOT_BASH_WORKDIR: WORK } });
    assert.equal(r.status, 0);
    assert.equal(r.json.hookSpecificOutput.updatedInput, undefined);
    assert.match(r.json.hookSpecificOutput.additionalContext, /不必再打 cd/);
  }
});
test('NEG: cd to another dir is silent (control for advice)', () => {
  assert.equal(run('cd /x && ls', { env: { AUTOPILOT_BASH_WORKDIR: WORK } }).stdout, '');
});
test('MUTANT: redundantCd always-true would advise on cd /x (control)', () => {
  const real = require('./bash-workdir-prefix.js').redundantCd;
  assert.equal(real('cd /x && ls', WORK), false);
  assert.equal(real(`cd "${WORK}" && ls`, WORK), true);
});
