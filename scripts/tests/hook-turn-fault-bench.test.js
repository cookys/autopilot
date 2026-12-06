'use strict';
// R8 S4: the harness gate fails on a deliberately slow hook (negative control) and passes without it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const BENCH = path.resolve(__dirname, '..', 'hook-turn-fault-bench.js');
function tree(cmd) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r8-bench-test-'));
  fs.mkdirSync(path.join(d, 'hooks'));
  const g = (c) => [{ matcher: '', hooks: [{ type: 'command', command: c, timeout: 5 }] }];
  fs.writeFileSync(path.join(d, 'hooks', 'hooks.json'), JSON.stringify({ hooks: {
    UserPromptSubmit: g(cmd), PreToolUse: g(':'), PostToolUse: g(':'), Stop: g(':'), SubagentStop: g(':') } }));
  return d;
}
const run = (d, extra) => spawnSync('node', [BENCH, '--tree', d, '--runs', '2', '--tools', '1', '--gate', 'event', '--max-p95-ms', '300', '--max-worst-ms', '2000', ...extra], { encoding: 'utf8' });

test('fast hooks pass the gate (green)', () => {
  const d = tree(':');
  const r = run(d, []);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).gate.result, 'PASS');
  fs.rmSync(d, { recursive: true, force: true });
});

test('a slow hook fails the gate (negative control, red)', () => {
  const d = tree('sleep 0.6');
  const r = run(d, []);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(JSON.parse(r.stdout).gate.result, 'FAIL');
  fs.rmSync(d, { recursive: true, force: true });
});

test('hang mode: a hub call is killed by the hooks.json timeout, local verbs are not', () => {
  const d = tree('fleet tasks --all --json');
  fs.writeFileSync(path.join(d, 'hooks', 'hooks.json'), fs.readFileSync(path.join(d, 'hooks', 'hooks.json'), 'utf8').replace('"timeout":5', '"timeout":1'));
  const r = spawnSync('node', [BENCH, '--tree', d, '--mode', 'hang', '--runs', '1', '--tools', '1'], { encoding: 'utf8' });
  const o = JSON.parse(r.stdout);
  assert.ok(o.per_event.UserPromptSubmit.max_ms >= 1000 && o.per_event.UserPromptSubmit.max_ms < 3000);
  assert.equal(o.worst_hooks[0].killed, 1);
  fs.rmSync(d, { recursive: true, force: true });
});

// Review 01M951ZKCF 🟠: the event gate must judge each event, not the pooled samples. A slow hook on one rare
// event (UserPromptSubmit) must fail the gate even though the many tool events are fast.
test('event gate fails when one event is over the bar even if the pooled p95 is under it', () => {
  const { spawnSync } = require('child_process');
  const path = require('path');
  const fs = require('fs');
  const os = require('os');
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-gate-'));
  fs.mkdirSync(path.join(tree, 'hooks'));
  fs.writeFileSync(path.join(tree, 'hooks', 'hooks.json'), JSON.stringify({ hooks: {
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'sleep 0.5', timeout: 5 }] }],
    PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'true', timeout: 5 }] }],
  } }));
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'hook-turn-fault-bench.js'), '--tree', tree, '--runs', '2', '--gate', 'event', '--max-p95-ms', '300', '--max-worst-ms', '2000'], { encoding: 'utf8', timeout: 120000 });
  const out = JSON.parse(r.stdout);
  assert.ok(out.all_events.p95_ms < 300, `pooled p95 should be diluted under the bar, got ${out.all_events.p95_ms}`);
  assert.strictEqual(out.gate.result, 'FAIL');
  assert.strictEqual(r.status, 1);
  fs.rmSync(tree, { recursive: true, force: true });
});
