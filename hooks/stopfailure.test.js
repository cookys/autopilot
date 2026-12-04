/**
 * StopFailure (Claude Code) -> attention pending kind limit | api_error.
 * Run: node --test hooks/stopfailure.test.js
 */
'use strict';

const test = require('node:test');
const { afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ATTN = path.join(__dirname, 'awaiting-owner.js');
const SID = 'stopfailure-sess-1';
const dirs = [];
function mk(extra = {}) {
  const live = fs.mkdtempSync(path.join('/dev/shm', 'sfail-live-')); fs.chmodSync(live, 0o700);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sfail-home-'));
  dirs.push(live, home);
  return { live, env: { ...process.env, HOME: home, AUTOPILOT_LIVE_DIR: live, AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', ...extra } };
}
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true }); });
function send(a, payload) {
  const r = spawnSync('node', [ATTN], { input: JSON.stringify({ session_id: SID, cwd: os.tmpdir(), ...payload }), encoding: 'utf8', env: a.env });
  assert.strictEqual(r.status, 0, `exit 0 expected: ${r.stderr}`);
}
const file = (a) => path.join(a.live, 'attention', `${SID}.json`);
const read = (a) => (fs.existsSync(file(a)) ? JSON.parse(fs.readFileSync(file(a), 'utf8')) : null);

test('StopFailure rate_limit (error string or error.type) is kind limit on the main thread', () => {
  for (const extra of [{ error: 'rate_limit' }, { error: { type: 'rate_limit', message: 'slow down' } }, { error_type: 'error: rate_limit exceeded' }]) {
    const a = mk();
    send(a, { hook_event_name: 'StopFailure', ...extra });
    const j = read(a);
    assert.ok(j, JSON.stringify(extra));
    assert.strictEqual(j.kind, 'limit');
    assert.strictEqual(j.pending.length, 1);
    assert.strictEqual(j.pending[0].kind, 'limit');
    assert.strictEqual(j.pending[0].agent_id, null);
    assert.strictEqual(j.pending[0].tool_name, null);
    assert.ok(j.pending[0].since && j.pending[0].updated_at);
    assert.ok(j.pending[0].summary.length > 0 && j.pending[0].summary.length <= 200);
  }
  const a = mk();
  send(a, { hook_event_name: 'StopFailure', error: { type: 'rate_limit', message: 'slow down' } });
  assert.match(read(a).pending[0].summary, /rate_limit/);
  assert.match(read(a).pending[0].summary, /slow down/);
});

test('StopFailure server_error and a missing error are api_error', () => {
  const a = mk();
  send(a, { hook_event_name: 'StopFailure', error: 'server_error', error_details: 'upstream 500' });
  assert.strictEqual(read(a).kind, 'api_error');
  assert.strictEqual(read(a).pending[0].kind, 'api_error');
  assert.match(read(a).pending[0].summary, /server_error/);
  assert.match(read(a).pending[0].summary, /upstream 500/);
  const b = mk();
  send(b, { hook_event_name: 'StopFailure' });
  assert.strictEqual(read(b).kind, 'api_error');
  assert.strictEqual(read(b).pending[0].agent_id, null);
  assert.strictEqual(read(b).pending[0].kind, 'api_error');
});

test('StopFailure replaces main-thread idle and keeps permission/question; top-level prefers those over limit', () => {
  const a = mk();
  send(a, { hook_event_name: 'Notification', notification_type: 'idle_prompt' });
  send(a, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
  send(a, { hook_event_name: 'StopFailure', error: 'rate_limit' });
  const j = read(a);
  assert.ok(!j.pending.some((e) => e.kind === 'idle'));
  assert.ok(j.pending.some((e) => e.kind === 'permission'));
  assert.ok(j.pending.some((e) => e.kind === 'limit'));
  assert.strictEqual(j.kind, 'permission');
  const b = mk();
  send(b, { hook_event_name: 'StopFailure', error: 'rate_limit' });
  send(b, { hook_event_name: 'Notification', notification_type: 'idle_prompt' });
  assert.strictEqual(read(b).kind, 'limit', 'idle does not replace a failure entry');
  assert.ok(!read(b).pending.some((e) => e.kind === 'idle'));
});

test('Stop, idle_prompt and PermissionRequest alone never write limit or api_error', () => {
  const a = mk();
  send(a, { hook_event_name: 'Stop', error: 'rate_limit' });
  send(a, { hook_event_name: 'Notification', notification_type: 'idle_prompt' });
  assert.strictEqual(read(a).kind, 'idle');
  assert.ok(!read(a).pending.some((e) => e.kind === 'limit' || e.kind === 'api_error'));
  send(a, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
  const j = read(a);
  assert.ok(j.pending.every((e) => e.kind === 'permission' || e.kind === 'question' || e.kind === 'idle'));
  assert.ok(!['limit', 'api_error'].includes(j.kind));
  const b = mk();
  send(b, { hook_event_name: 'Stop' });
  assert.strictEqual(read(b), null);
});

test('UserPromptSubmit and SessionEnd clear the failure entry; a plain Stop still clears main-thread entries', () => {
  const a = mk();
  send(a, { hook_event_name: 'StopFailure', error: 'server_error' });
  send(a, { hook_event_name: 'PermissionRequest', agent_id: 'ag1', tool_name: 'Bash', tool_input: { command: 'x' } });
  send(a, { hook_event_name: 'UserPromptSubmit' });
  const j = read(a);
  assert.ok(j);
  assert.ok(!j.pending.some((e) => e.kind === 'limit' || e.kind === 'api_error'));
  assert.strictEqual(j.pending[0].agent_id, 'ag1');
  const b = mk();
  send(b, { hook_event_name: 'StopFailure', error: 'rate_limit' });
  send(b, { hook_event_name: 'SessionEnd' });
  assert.strictEqual(read(b), null);
  const c = mk();
  send(c, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
  send(c, { hook_event_name: 'Stop' });
  assert.strictEqual(read(c), null, 'Stop still ends a main-thread permission');
});

test('hooks.json registers StopFailure on awaiting-owner.js the same way as Stop', () => {
  const h = JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8')).hooks;
  const cmd = (ev) => JSON.stringify(h[ev] || []);
  assert.ok(cmd('Stop').includes('hooks/awaiting-owner.js'));
  assert.ok(cmd('StopFailure').includes('hooks/awaiting-owner.js'));
  const stopAo = h.Stop.find((b) => JSON.stringify(b).includes('awaiting-owner.js'));
  const failAo = h.StopFailure.find((b) => JSON.stringify(b).includes('awaiting-owner.js'));
  assert.strictEqual(failAo.hooks[0].command, stopAo.hooks[0].command);
  assert.strictEqual(failAo.matcher, stopAo.matcher);
});
