'use strict';
require('../../hooks/tests/isolate-self.js');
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

// Hook-slim C1 (plan project/plans/2026-12-08-hook-slim.md section 6): the "5 Bash" turn shape, per-turn counts, slow hub.
function slimTree(cmds) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-bench-test-'));
  fs.mkdirSync(path.join(d, 'hooks'));
  const g = (matcher, c) => [{ matcher, hooks: [{ type: 'command', command: c, timeout: 5 }] }];
  fs.writeFileSync(path.join(d, 'hooks', 'hooks.json'), JSON.stringify({ hooks: {
    UserPromptSubmit: g('', cmds.prompt || ':'), PreToolUse: [...g('Bash', cmds.bash || ':'), ...g('Read', 'fleet inbox --json')],
    PostToolUse: g('.*', ':'), Stop: g('', cmds.stop || ':'), SubagentStop: g('', ':') } }));
  return d;
}
const slim = (d, extra) => spawnSync('node', [BENCH, '--tree', d, '--runs', '2', ...extra], { encoding: 'utf8', timeout: 120000 });

test('--tool Bash --tools 5 runs five Bash calls and counts hook commands and fleet execs per turn', () => {
  const d = slimTree({ bash: 'fleet whoami', stop: 'fleet tasks --all --json' });
  const r = slim(d, ['--tool', 'Bash', '--tools', '5']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.tool, 'Bash');
  // UserPromptSubmit 1 + 5 x (Pre Bash 1 + Post 1) + Stop 1; the Read-only PreToolUse entry never runs.
  assert.equal(o.counts.hook_commands_per_turn, 12);
  assert.equal(o.counts.fleet_execs_per_turn_max, 6);
  assert.equal(o.counts.hub_execs_per_turn_max, 1); // whoami is courier-local
  assert.equal(o.counts.local_execs_per_turn_max, 5);
  assert.deepEqual(o.counts.last_turn.argv, { 'tasks --all --json': 1 });
  const same = slim(d, ['--tools', 'bash:5']);
  assert.equal(JSON.parse(same.stdout).counts.hook_commands_per_turn, 12);
  fs.rmSync(d, { recursive: true, force: true });
});

test('--max-hub-execs 0 is red when a hook calls the hub (negative control) and green when none does', () => {
  const red = slimTree({ stop: 'fleet tasks --all --json' });
  const r = slim(red, ['--tool', 'Bash', '--tools', '2', '--max-hub-execs', '0']);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(JSON.parse(r.stdout).limits[0].result, 'FAIL');
  const green = slimTree({ stop: 'fleet whoami' });
  const g = slim(green, ['--tool', 'Bash', '--tools', '2', '--max-hub-execs', '0', '--max-stop-p50-ms', '2000']);
  assert.equal(g.status, 0, g.stdout);
  assert.deepEqual(JSON.parse(g.stdout).limits.map((l) => l.result), ['PASS', 'PASS']);
  const all = slim(green, ['--tool', 'Bash', '--tools', '2', '--max-fleet-execs', '0']);
  assert.equal(all.status, 1, 'whoami still counts as a fleet exec');
  fs.rmSync(red, { recursive: true, force: true }); fs.rmSync(green, { recursive: true, force: true });
});

test('--mode slow delays hub verbs by --hub-latency-ms; --max-stop-p50-ms turns red on it', () => {
  const d = slimTree({ stop: 'fleet tasks --all --json', bash: 'fleet whoami' });
  const r = slim(d, ['--tool', 'Bash', '--tools', '1', '--mode', 'slow', '--hub-latency-ms', '700', '--max-stop-p50-ms', '300']);
  assert.equal(r.status, 1, r.stdout);
  const o = JSON.parse(r.stdout);
  assert.ok(o.per_event.Stop.p50_ms >= 700, JSON.stringify(o.per_event.Stop));
  assert.ok(o.per_event.PreToolUse.p50_ms < 600, 'local verbs are not delayed');
  fs.rmSync(d, { recursive: true, force: true });
});

test('--seed-seat makes the fake hub answer with three seat tasks', () => {
  const d = slimTree({ stop: 'fleet tasks --all --json | grep -q 01M9BENCHSEED00000000000001 || sleep 1' });
  const r = slim(d, ['--tool', 'Bash', '--tools', '1', '--seed-seat', '--max-stop-p50-ms', '600']);
  assert.equal(r.status, 0, r.stdout);
  const bare = slim(d, ['--tool', 'Bash', '--tools', '1', '--max-stop-p50-ms', '600']);
  assert.equal(bare.status, 1, 'without the seed the grep misses and the hook sleeps');
  fs.rmSync(d, { recursive: true, force: true });
});
