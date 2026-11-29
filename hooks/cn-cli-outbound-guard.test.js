'use strict';
// PM ruling 01M8JPXD5Y: a Bash command that starts a cloud Chinese-provider CLI must not carry host facts to it.
require('../scripts/lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'cn-cli-outbound-guard.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-cli-guard-'));
const home = path.join(dir, 'home');
fs.mkdirSync(home);
// Fake host facts, assembled at run time so this file itself holds no address, key path or serial.
const IP = ['10', '20', '30', '40'].join('.');
const KEY = ['', 'home', 'seat', '.ssh', 'id_ed25519'].join('/');
const SERIAL = 'Serial Number: ' + 'ABC' + '1234567';
const CLEAN = 'Review this plan: split the module in two and add a retry with backoff.';

function run(command, extra = {}) {
  const r = spawnSync('node', [HOOK], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: dir }),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, ...extra },
  });
  return { status: r.status, stderr: r.stderr };
}
const blocked = (r) => { assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /BLOCKED/); };
const allowed = (r) => assert.equal(r.status, 0, r.stderr);

test('positive: a clean draft to kimi passes', () => allowed(run(`kimi -p "${CLEAN}"`)));

test('negative: an internal address to kimi is blocked and not echoed', () => {
  const r = run(`kimi -p "ssh to ${IP} and check the disk"`);
  blocked(r);
  assert.match(r.stderr, /internal_address/);
  assert.ok(!r.stderr.includes(IP), 'the refusal must not echo the match');
});

test('negative: a key path to kimi is blocked', () => {
  const r = run(`kimi -p "the key is at ${KEY}"`);
  blocked(r);
  assert.match(r.stderr, /key_path/);
});

test('negative: a host serial number to kimi is blocked', () => {
  const r = run(`kimi -p "host facts: ${SERIAL}"`);
  blocked(r);
  assert.match(r.stderr, /host_serial/);
});

test('negative: a host short name from the host list is blocked; without the list it only warns', () => {
  const list = path.join(dir, 'hosts.json');
  fs.writeFileSync(list, JSON.stringify({ strong: ['zz-testhost-01'], contextual: [] }));
  const r = run('kimi -p "check disk on zz-testhost-01"', { AUTOPILOT_LEAK_GUARD_HOSTS: list });
  blocked(r);
  assert.match(r.stderr, /host_name/);
  assert.ok(!r.stderr.includes('zz-testhost-01'), 'the refusal must not echo the host');
  allowed(run('kimi -p "check disk on zz-testhost-01"', { AUTOPILOT_LEAK_GUARD_HOSTS: path.join(dir, 'missing.json') }));
  allowed(run('grok -p "check disk on zz-testhost-01"', { AUTOPILOT_LEAK_GUARD_HOSTS: list }));
});

test('control: the same dirty drafts to codex or grok pass', () => {
  for (const cli of ['codex', 'grok', 'claude']) {
    allowed(run(`${cli} -p "ssh to ${IP}; key ${KEY}; ${SERIAL}"`));
  }
});

test('the content can arrive by file, redirect, heredoc, pipe or a shell -c wrapper', () => {
  const plan = path.join(dir, 'plan.md');
  fs.writeFileSync(plan, `plan\nhost ${IP}\n`);
  blocked(run('kimi -p < plan.md'));
  blocked(run('cat plan.md | kimi -p'));
  blocked(run('kimi --prompt-file plan.md'));
  blocked(run(`kimi -p <<'EOF'\nuse ${KEY}\nEOF`));
  blocked(run(`bash -c 'kimi -p "${SERIAL}"'`));
  blocked(run(`timeout 60 env X=1 kimi -p "host ${IP}"`));
  fs.writeFileSync(plan, `${CLEAN}\n`);
  allowed(run('kimi -p < plan.md'));
});

test('other barred families are covered, and a word that merely mentions kimi is not a CLI', () => {
  blocked(run(`qwen -p "host ${IP}"`));
  blocked(run(`qodercli -p "host ${IP}"`));
  allowed(run(`echo "kimi is at ${IP}"`));
  allowed(run(`grep kimi notes-${IP}.txt`));
});

test('the test-only switch turns the guard off', () => {
  allowed(run(`kimi -p "host ${IP}"`, { AUTOPILOT_TEST_CN_GATE_OFF: '1' }));
});

test('non-Bash tools, empty input and garbage input pass silently', () => {
  const r = spawnSync('node', [HOOK], { input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/x' } }), encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(spawnSync('node', [HOOK], { input: '', encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('node', [HOOK], { input: '{nope', encoding: 'utf8' }).status, 0);
});
