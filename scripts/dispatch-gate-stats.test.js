#!/usr/bin/env node
'use strict';
// Counts blocks, false blocks, and unjudgeable blocks from a sandbox refusals file
// and sandbox manifests. Never reads the real XDG runtime dir.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const script = path.join(__dirname, 'dispatch-gate-stats.js');
const { gateName } = require('./lib/dispatch-gate-names');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-stats-'));
const refusals = path.join(sandbox, 'dispatch-refusals.jsonl');
const runs = path.join(sandbox, 'runs');
fs.mkdirSync(runs, { mode: 0o700 });

// Fixture times are relative to now so the --since 14d window never ages them out.
const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
const task = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
const other = '01HYYYYYYYYYYYYYYYYYYYYYYY';
fs.writeFileSync(refusals, [
  JSON.stringify({ ts: ago(5), script: 'dispatch-hetero', reason: 'cn_model_dispatch_barred', gate: 'cn-gate', fleet_task: task, runner: 'grok', model: 'm' }),
  JSON.stringify({ ts: ago(4), script: 'dispatch-review', reason: 'pace selection refused', gate: 'pace', fleet_task: other, runner: 'codex', model: 'm' }),
  JSON.stringify({ ts: ago(3), script: 'dispatch-hetero', reason: 'something else', gate: 'other', fleet_task: null, runner: 'codex', model: 'm' }),
  JSON.stringify({ ts: ago(3), script: 'dispatch-review', reason: 'branch already exists: feat/x', fleet_task: other, runner: 'codex', model: 'm' }),
  JSON.stringify({ ts: '2020-01-01T00:00:00.000Z', script: 'dispatch-hetero', reason: 'bwrap not found', gate: 'bwrap-missing', fleet_task: task, runner: 'local', model: 'm' }),
].join('\n') + '\n');

fs.writeFileSync(path.join(runs, 'later.manifest.json'), JSON.stringify({
  fleet_task: task, final_status: 'committed', ended_at: ago(1),
}) + '\n');
fs.writeFileSync(path.join(runs, 'earlier.manifest.json'), JSON.stringify({
  fleet_task: other, final_status: 'committed', ended_at: ago(30),
}) + '\n');
fs.writeFileSync(path.join(runs, 'not-committed.manifest.json'), JSON.stringify({
  fleet_task: other, final_status: 'failure', ended_at: ago(1),
}) + '\n');

function run(args) {
  const home = path.join(sandbox, 'home');
  const xdg = path.join(sandbox, 'xdg');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(xdg, { recursive: true });
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: xdg },
  });
}

assert.strictEqual(gateName('cn_model_dispatch_barred glm'), 'cn-gate');
assert.strictEqual(gateName('umbrella_task'), 'umbrella');
assert.strictEqual(gateName('already_merged'), 'already-merged');
assert.strictEqual(gateName('branch already exists: x'), 'branch-exists');
assert.strictEqual(gateName("--model is required for runner 'grok'"), 'model-required');
assert.strictEqual(gateName('codex fast mode is refused'), 'codex-fast');
assert.strictEqual(gateName('pace selection refused'), 'pace');
assert.strictEqual(gateName('supplier-preflight refused'), 'supplier-preflight');
assert.strictEqual(gateName('local_refused'), 'local-refused');
assert.strictEqual(gateName('出站掃描 hit'), 'outbound-scan');
assert.strictEqual(gateName('outbound_secret: token'), 'outbound-scan');
assert.strictEqual(gateName('bwrap not found'), 'bwrap-missing');
assert.strictEqual(gateName('nope'), 'other');

const text = run(['--since', '14d', '--refusals', refusals, '--runs-dir', runs]);
assert.strictEqual(text.status, 0, text.stderr);
assert.match(text.stdout, /cn-gate/);
assert.match(text.stdout, /無法判斷/);
assert.doesNotMatch(text.stdout, /bwrap-missing/);

const json = run(['--since', '4000d', '--refusals', refusals, '--runs-dir', runs, '--json']);
assert.strictEqual(json.status, 0, json.stderr);
assert.strictEqual(json.stdout.trim().split('\n').length, 1);
const report = JSON.parse(json.stdout);
const byGate = Object.fromEntries(report.gates.map((row) => [row.gate, row]));
assert.strictEqual(byGate['cn-gate'].blocks, 1);
assert.strictEqual(byGate['cn-gate'].false_blocks, 1);
assert.strictEqual(byGate.pace.blocks, 1);
assert.strictEqual(byGate.pace.false_blocks, 0);
assert.strictEqual(byGate['bwrap-missing'].blocks, 1);
assert.strictEqual(byGate['bwrap-missing'].false_blocks, 1);
// A row with no gate field is classified from its reason by lib/dispatch-gate-names.js.
assert.strictEqual(byGate['branch-exists'].blocks, 1);
assert.strictEqual(report.unknown, 1);

fs.rmSync(sandbox, { recursive: true, force: true });
console.log('dispatch-gate-stats.test.js: PASS');
