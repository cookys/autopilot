'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
// Raw JSON, not routing-table.load(): load() derives pace.priority.implementer and
// pace.role_models.implementer from implementer_order.tiers, which would mask a
// stale pace section in this file.
const table = JSON.parse(fs.readFileSync(path.join(root, 'scripts/lib/routing-table.json'), 'utf8'));

test('implementer_order first tier is exactly agy/helium-low then codex/terra, with no later duplicate', () => {
  assert.deepEqual(
    table.implementer_order.tiers[0].seats.map((s) => ({ runner: s.runner, model: s.model })),
    [
      { runner: 'agy', model: 'gemini-helium-low' },
      { runner: 'codex', model: 'gpt-6.1-terra' },
    ],
  );
  const later = table.implementer_order.tiers.slice(1).flatMap((t) => t.seats || []);
  assert.equal(later.some((s) => s.runner === 'agy' || s.runner === 'codex'), false);
});

test('local_first puts a local model first for M and S', () => {
  assert.equal(table.local_first.size_model_order.M[0], 'glimmer-1.5');
  assert.equal(table.local_first.size_model_order.S[0], 'qwen4-a3b');
});

test('pace implementer role_models and tie-break priority name agy then codex', () => {
  assert.equal(table.pace.role_models.implementer.agy, 'gemini-helium-low');
  assert.equal(table.pace.role_models.implementer.codex, 'gpt-6.1-terra');
  assert.deepEqual(table.pace.priority.implementer.slice(0, 2), ['agy', 'codex']);
});

test('pace implementer role_models no longer carries the old deepseek / glm-go order', () => {
  assert.equal('deepseek-flash' in table.pace.role_models.implementer, false);
  assert.equal('glm-go' in table.pace.role_models.implementer, false);
  for (const model of Object.values(table.pace.role_models.implementer)) {
    assert.doesNotMatch(model, /deepseek|opencode-go/);
  }
});

test('AUTOPILOT_IMPLEMENTER_SKIP=agy,codex still falls through to the next tier', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'default-engine-order-'));
  try {
    const file = path.join(home, 'quota.json');
    const now = Date.now(), reset = now + 86400000;
    fs.writeFileSync(file, JSON.stringify(['agy', 'codex'].map((harness) => ({
      kind: 'harness', harness, pool: harness === 'agy' ? 'gemini' : '', courier: 'host',
      seven_day_pct: 20, last_read_ms: now, seen_at_ms: now,
      windows: [{ kind: 'seven_day', used_pct: 20, resets_at_ms: reset }],
    }))));
    const p = spawnSync(process.execPath, [path.join(root, 'scripts/lib/implementer-order.js'), 'resolve', '--size', 'S'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, AUTOPILOT_HOME: home, AUTOPILOT_FLEET_QUOTA_JSON_FILE: file,
        AUTOPILOT_LOCAL_FIRST: '0', FLEET_ADDRESS: 'test/host', AUTOPILOT_FLEET_BIN: '/nonexistent',
        AUTOPILOT_IMPLEMENTER_SKIP: 'agy,codex',
        AGY_BIN: process.execPath, CODEX_BIN: process.execPath, GROK_BIN: process.execPath,
        KIMI_BIN: process.execPath, CLAUDE_BIN: process.execPath },
    });
    assert.equal(p.status, 0, p.stderr);
    const result = JSON.parse(p.stdout);
    assert.notEqual(result.runner, 'agy');
    assert.notEqual(result.runner, 'codex');
    assert.ok(['grok', 'minimax'].includes(result.runner), `expected grok or minimax, got ${result.runner}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
