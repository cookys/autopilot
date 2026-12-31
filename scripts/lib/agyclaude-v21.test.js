'use strict';
// fleet.model-pool v21 (PM 01MB3YQY6MSCJ3RXNM0CGKT7V8): agyclaude (agy /
// claude-opus-5-5-medium) is the first cloud implementer. The routing table
// must select it before the most_remaining agy/codex tier, and --engine must
// name it explicitly (cap 2 per alias pool).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agyclaude-v21-'));
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const env = {
  ...process.env,
  HOME,
  AUTOPILOT_HOME: HOME,
  AUTOPILOT_FLEET_BIN: '/nonexistent',
  AUTOPILOT_LOCAL_FIRST: '0',
  AGY_BIN: process.execPath,
  CODEX_BIN: process.execPath,
  GROK_BIN: process.execPath,
  KIMI_BIN: process.execPath,
  CLAUDE_BIN: process.execPath,
};

test('agyclaude is the first implementer_order tier', () => {
  const table = require('./routing-table').load();
  assert.deepEqual(table.implementer_order.tiers[0].seats, [
    { key: 'agyclaude', runner: 'agy', model: 'claude-opus-5-5-medium', effort: 'medium' },
  ]);
});

test('explicit --engine agyclaude resolves with cap 2', () => {
  const r = spawnSync('bash', [path.join(ROOT, 'scripts/resolve-dispatch.sh'), '--role', 'implementer', '--engine', 'agyclaude'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const seat = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(seat.runner, 'agy');
  assert.equal(seat.model, 'claude-opus-5-5-medium');
  assert.equal(seat.family, 'anthropic');
  assert.equal(seat.max_running, 2);
});

test('auto cloud selection picks agyclaude before most_remaining', () => {
  const r = spawnSync('bash', [path.join(ROOT, 'scripts/resolve-dispatch.sh'), '--role', 'implementer', '--size', 'S'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const seat = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(seat.runner, 'agy');
  assert.equal(seat.model, 'claude-opus-5-5-medium');
  assert.equal(seat.source, 'implementer-order');
});
