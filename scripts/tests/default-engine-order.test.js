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

test('implementer_order first tier is agyclaude (fleet.model-pool v21), second is agy/helium-low then codex/terra', () => {
  assert.deepEqual(
    table.implementer_order.tiers[0].seats.map((s) => ({ runner: s.runner, model: s.model })),
    [{ runner: 'agy', model: 'claude-opus-5-5-medium' }],
  );
  assert.deepEqual(
    table.implementer_order.tiers[1].seats.map((s) => ({ runner: s.runner, model: s.model })),
    [
      { runner: 'agy', model: 'gemini-helium-low' },
      { runner: 'codex', model: 'gpt-6.1-terra' },
    ],
  );
  const later = table.implementer_order.tiers.slice(2).flatMap((t) => t.seats || []);
  assert.equal(later.some((s) => s.runner === 'agy' || s.runner === 'codex'), false);
});

test('raw table: third tier is grok, minimax, kimi (k3.2-flash first, kimi-for-coding fallback) then glm-5.3 seat, in order, pace priority and role_models match', () => {
  assert.deepEqual(table.implementer_order.tiers[2].seats, [
    { key: 'grok', runner: 'grok', model: 'grok-4.7', effort: 'low' },
    { key: 'minimax', runner: 'cc-shim', model: 'MiniMax-M4', endpoint: 'minimax' },
    { key: 'kimi', runner: 'kimi', model: 'kimi-code/k3.2-flash', effort: 'low' },
    { key: 'kimi', runner: 'kimi', model: 'kimi-code/kimi-for-coding', effort: 'low' },
    { key: 'glm', runner: 'cc-shim', model: 'glm-5.3', endpoint: 'glm' },
  ]);
  assert.deepEqual(table.pace.priority.implementer, ['agyclaude', 'agy', 'codex', 'grok', 'minimax', 'kimi']);
  assert.equal(table.pace.role_models.implementer.agyclaude, 'claude-opus-5-5-medium');
  assert.equal(table.pace.role_models.implementer.grok, 'grok-4.7');
  assert.equal(table.pace.role_models.implementer.kimi, 'kimi-code/k3.2-flash');
  assert.equal(table.pace.role_models.implementer.agy, 'gemini-helium-low');
  assert.equal(table.pace.role_models.implementer.codex, 'gpt-6.1-terra');
  assert.equal(table.pace.role_models.implementer.minimax, 'MiniMax-M4');
});

function resolveWithQuota(agyPct, codexPct, extraEnv = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'default-engine-order-'));
  try {
    const file = path.join(home, 'quota.json');
    const now = Date.now(), reset = now + 86400000;
    fs.writeFileSync(file, JSON.stringify(['agy', 'codex'].map((harness) => ({
      kind: 'harness', harness, pool: harness === 'agy' ? 'gemini' : '', courier: 'host',
      seven_day_pct: harness === 'agy' ? agyPct : codexPct, last_read_ms: now, seen_at_ms: now,
      windows: [{ kind: 'seven_day', used_pct: harness === 'agy' ? agyPct : codexPct, resets_at_ms: reset }],
    }))));
    const p = spawnSync(process.execPath, [path.join(root, 'scripts/lib/implementer-order.js'), 'resolve', '--size', 'S'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, AUTOPILOT_HOME: home, AUTOPILOT_FLEET_QUOTA_JSON_FILE: file,
        AUTOPILOT_LOCAL_FIRST: '0', FLEET_ADDRESS: 'test/host', AUTOPILOT_FLEET_BIN: '/nonexistent',
        AUTOPILOT_IMPLEMENTER_SKIP: 'agyclaude',
        AGY_BIN: process.execPath, CODEX_BIN: process.execPath, GROK_BIN: process.execPath,
        KIMI_BIN: process.execPath, CLAUDE_BIN: process.execPath, ...extraEnv },
    });
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('agy and codex both at 100% falls through to grok', () => {
  const result = resolveWithQuota(100, 100);
  assert.equal(result.runner, 'grok');
  assert.equal(result.model, 'grok-4.7');
});

test('agy and codex at 100% with grok skipped falls through to minimax (code task)', () => {
  const result = resolveWithQuota(100, 100, { AUTOPILOT_IMPLEMENTER_SKIP: 'agyclaude,grok', AUTOPILOT_TASK_KIND: 'code' });
  assert.equal(result.runner, 'cc-shim');
  assert.equal(result.model, 'MiniMax-M4');
});

test('agy and codex at 100% with grok and minimax skipped falls through to kimi (code task)', () => {
  const result = resolveWithQuota(100, 100, { AUTOPILOT_IMPLEMENTER_SKIP: 'agyclaude,grok,minimax', AUTOPILOT_TASK_KIND: 'code' });
  assert.equal(result.runner, 'kimi');
  assert.equal(result.model, 'kimi-code/k3.2-flash');
});

test('most_remaining picks the seat with more quota left', () => {
  assert.equal(resolveWithQuota(80, 20).runner, 'codex');
  assert.equal(resolveWithQuota(20, 80).runner, 'agy');
});

test('local_first puts a local model first for M and S (PM 2026-12-30 divert)', () => {
  assert.equal(table.local_first.size_model_order.M[0], 'qwen-local');
  assert.equal(table.local_first.size_model_order.S[0], 'qwen4-a3b');
  assert.equal(table.local_first.size_model_order.L[0], 'glimmer-1.5');
  assert.equal(table.local_first.size_model_order.XL[0], 'glimmer-1.5');
});

test('pace implementer role_models and tie-break priority name agy then codex', () => {
  assert.equal(table.pace.role_models.implementer.agy, 'gemini-helium-low');
  assert.equal(table.pace.role_models.implementer.codex, 'gpt-6.1-terra');
  assert.deepEqual(table.pace.priority.implementer.slice(0, 3), ['agyclaude', 'agy', 'codex']);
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
        AUTOPILOT_IMPLEMENTER_SKIP: 'agyclaude,agy,codex',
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
