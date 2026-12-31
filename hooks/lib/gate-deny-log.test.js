'use strict';
require('../../scripts/lib/test-tmp').isolateTmp('gdl-');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const gm = require('./gate-mode.js');
const { resetGateModeCache } = gm;
const saved = {};
function setEnv(k, v) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
function restore() { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gate-deny-log-')); }

test('recordDeny seat comes from seatFromEnv, not only FLEET_ADDRESS', () => {
  const d = tmp();
  setEnv('AUTOPILOT_GATE_DENY_LOG', path.join(d, 'gate-deny.jsonl'));
  setEnv('AUTOPILOT_FLEET_ADDRESS', 'ns/host/my-seat@courier');
  setEnv('FLEET_ADDRESS', 'ns/host/other');
  delete process.env.FLEET_SEAT;
  resetGateModeCache();
  gm.recordDeny('some-gate', { rule: 'r1', hit: 'x' });
  const row = JSON.parse(fs.readFileSync(path.join(d, 'gate-deny.jsonl'), 'utf8').trim());
  assert.equal(row.seat, 'my-seat');
  restore();
});

test('recordDenyCommand writes redacted, masked row with 0700 dir and 0600 file', () => {
  const d = tmp();
  setEnv('AUTOPILOT_GATE_DENY_LOG', path.join(d, 'gate-deny.jsonl'));
  setEnv('FLEET_SEAT', 'seat-x');
  delete process.env.AUTOPILOT_FLEET_ADDRESS; delete process.env.FLEET_ADDRESS;
  resetGateModeCache();
  const fakeKey = 'sk-' + 'FAKEKEY'.repeat(4); // assembled, never a real credential
  const file = gm.recordDenyCommand('claude-home-read-guard', { rule: 'bashDecision', tool: 'Bash', command: `cat ~/.claude/x # ${fakeKey}`, cwd: '/work' });
  assert.ok(file && fs.existsSync(file));
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.equal(row.schema, 'gate_deny_command/1');
  assert.equal(row.seat, 'seat-x');
  assert.equal(row.gate, 'claude-home-read-guard');
  assert.equal(row.tool, 'Bash');
  assert.equal(row.cwd, '/work');
  assert.ok(!row.command.includes(fakeKey), 'secret must be masked');
  assert.match(row.command, /REDACTED/);
  assert.equal(row.truncated, undefined);
  restore();
});

test('recordDenyCommand truncates over 8192 after masking', () => {
  const d = tmp();
  setEnv('AUTOPILOT_GATE_DENY_LOG', path.join(d, 'gate-deny.jsonl'));
  const file = gm.recordDenyCommand('g', { rule: 'r', tool: 'Bash', command: 'a'.repeat(9000), cwd: '' });
  const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.equal(row.command.length, 8192);
  assert.equal(row.truncated, true);
  restore();
});

test('recordDenyCommand prunes only dated files older than 14 days', () => {
  const d = tmp();
  setEnv('AUTOPILOT_GATE_DENY_LOG', path.join(d, 'gate-deny.jsonl'));
  const dir = path.join(d, 'gate-deny-commands');
  fs.mkdirSync(dir, { recursive: true });
  const old = new Date(Date.now() - 15 * 86400000).toISOString().slice(0, 10);
  const recent = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  fs.writeFileSync(path.join(dir, `${old}.jsonl`), '');
  fs.writeFileSync(path.join(dir, `${recent}.jsonl`), '');
  fs.writeFileSync(path.join(dir, 'notes.txt'), '');
  fs.writeFileSync(path.join(dir, '2020-1-1.jsonl'), '');
  gm.recordDenyCommand('g', { rule: 'r', tool: 'Bash', command: 'ls', cwd: '' });
  assert.equal(fs.existsSync(path.join(dir, `${old}.jsonl`)), false);
  assert.equal(fs.existsSync(path.join(dir, `${recent}.jsonl`)), true);
  assert.equal(fs.existsSync(path.join(dir, 'notes.txt')), true);
  assert.equal(fs.existsSync(path.join(dir, '2020-1-1.jsonl')), true);
  restore();
});

test('recordDenyCommand off writes nothing; write failure is swallowed', () => {
  const d = tmp();
  setEnv('AUTOPILOT_GATE_DENY_LOG', path.join(d, 'gate-deny.jsonl'));
  setEnv('AUTOPILOT_GATE_MODE_OFF_GATE', 'off');
  assert.equal(gm.recordDenyCommand('off-gate', { rule: 'r', tool: 'Bash', command: 'ls', cwd: '' }), null);
  assert.equal(fs.existsSync(path.join(d, 'gate-deny-commands')), false);
  delete process.env.AUTOPILOT_GATE_MODE_OFF_GATE;
  // deny log path whose parent is a regular file: mkdir fails, must not throw
  const blocker = path.join(d, 'blocker'); fs.writeFileSync(blocker, '');
  setEnv('AUTOPILOT_GATE_DENY_LOG', path.join(blocker, 'gate-deny.jsonl'));
  assert.equal(gm.recordDenyCommand('g', { rule: 'r', tool: 'Bash', command: 'ls', cwd: '' }), null);
  restore();
});

test('recordDenyCommand drops the row when redaction throws', () => {
  const d = tmp();
  setEnv('AUTOPILOT_GATE_DENY_LOG', path.join(d, 'gate-deny.jsonl'));
  const sp = require('../_shared/secret-patterns.js');
  const orig = sp.redactOutput;
  sp.redactOutput = () => { throw new Error('boom'); };
  try { assert.equal(gm.recordDenyCommand('g', { rule: 'r', tool: 'Bash', command: 'ls', cwd: '' }), null); }
  finally { sp.redactOutput = orig; }
  assert.equal(fs.existsSync(path.join(d, 'gate-deny-commands')), false);
  restore();
});
