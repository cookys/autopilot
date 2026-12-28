/**
 * subagent-start-chain tests: the folded SubagentStart chain behaves like the three
 * former separate registrations, and one member throwing does not stop the others.
 * Run: node --test hooks/subagent-start-chain.test.js
 */
'use strict';

const test = require('node:test');
const { afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const HOOKS = path.join(ROOT, 'hooks');
const dirs = [];
function mk() {
  const live = fs.mkdtempSync(path.join('/dev/shm', 'sstart-chain-live-')); fs.chmodSync(live, 0o700);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sstart-chain-home-'));
  dirs.push(live, home);
  return { live, env: { ...process.env, HOME: home, AUTOPILOT_LIVE_DIR: live, AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', AUTOPILOT_WRITE_OUTBOX: '0' } };
}
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true }); });
const payload = (over = {}) => ({ session_id: 'chain-session-1', transcript_path: '/x/t.jsonl', cwd: os.tmpdir(), hook_event_name: 'SubagentStart', agent_id: 'agent-c1', agent_type: 'general-purpose', ...over });
const runScript = (script, env) => spawnSync('node', [script], { input: JSON.stringify(payload()), encoding: 'utf8', env });

test('chain produces the same stdout and side effects as the three hooks run separately', () => {
  const a = mk();
  const alone = ['awaiting-owner.js', 'subagent-refill.js', 'lease-progress-emit.js']
    .map((h) => runScript(path.join(HOOKS, h), a.env));
  for (const r of alone) assert.strictEqual(r.status, 0, r.stderr);
  const stampAlone = fs.readFileSync(path.join(a.live, 'agents', 'chain-session-1', 'agent-c1.json'), 'utf8');
  assert.ok(fs.existsSync(path.join(a.live, 'subagent-refill', 'chain-session-1', 'agent-start', 'agent-c1')));

  const b = mk();
  const chained = runScript(path.join(HOOKS, 'subagent-start-chain.js'), b.env);
  assert.strictEqual(chained.status, 0, chained.stderr);
  assert.strictEqual(chained.stdout, alone.map((r) => r.stdout).join(''));
  const stampChained = JSON.parse(fs.readFileSync(path.join(b.live, 'agents', 'chain-session-1', 'agent-c1.json'), 'utf8'));
  assert.strictEqual(stampChained.agent_id, 'agent-c1');
  assert.strictEqual(stampChained.agent_type, 'general-purpose');
  assert.strictEqual('ended_at' in stampChained, false);
  assert.ok(fs.existsSync(path.join(b.live, 'subagent-refill', 'chain-session-1', 'agent-start', 'agent-c1')));
  assert.ok(stampAlone.length > 0);
});

test('a member over its own cap is killed and dropped; the members after it still run', () => {
  const { runSubagentStart, MEMBERS } = require('./subagent-start-chain.js');
  assert.deepStrictEqual(MEMBERS.map((m) => [m.stem, m.capMs]),
    [['awaiting-owner', 60000], ['subagent-refill', 5000], ['lease-progress-emit', 10000]]);
  const { spawnSync } = require('child_process');
  // awaiting-owner: write a partial line, then hang past its (shortened) cap. The other two
  // must still produce their output, in registration order, and the chain exits 0.
  const fake = (body) => spawnSync(process.execPath, ['-e', body], {
    input: '', encoding: 'buffer', stdio: ['pipe', 'pipe', 'pipe'],
  });
  const spawnSyncFake = (file, args, opts) => {
    if (file !== process.execPath) return fake('process.exit(1)');
    if (args[0] && args[0].endsWith('awaiting-owner.js')) {
      const r = fake("process.stdout.write('PARTIAL\\n');");
      r.error = { code: 'ETIMEDOUT', message: 'timeout' };
      return r;
    }
    if (args[0] && args[0].endsWith('subagent-refill.js')) return fake("process.stdout.write('SECOND\\n');");
    return fake("process.stdout.write('THIRD\\n');");
  };
  const { code, out, err } = runSubagentStart(JSON.stringify(payload()), undefined, undefined,
    { spawnSync: spawnSyncFake, caps: { 'awaiting-owner': 200, 'subagent-refill': 5000, 'lease-progress-emit': 10000 } });
  assert.strictEqual(code, 0);
  assert.strictEqual(out.toString(), 'PARTIAL\nSECOND\nTHIRD\n');
  assert.match(err.toString(), /awaiting-owner timed out after 200ms/);
});

test('one member throwing does not stop the others, and additionalContext merges in registration order', () => {
  const { runSubagentStart } = require('./subagent-start-chain.js');
  const ctx = (text) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: text } }));
  const load = (stem) => {
    if (stem === 'subagent-refill') return { runHook() { throw new Error('boom'); } };
    if (stem === 'awaiting-owner') return { runHook() { ctx('first'); return 0; } };
    return { runHook() { ctx('third'); return 0; } };
  };
  const { code, out } = runSubagentStart(JSON.stringify(payload()), load);
  assert.strictEqual(code, 0);
  assert.strictEqual(JSON.parse(out.toString()).hookSpecificOutput.additionalContext, 'first\nthird');
});
