'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const root = path.resolve(__dirname, '../..');
const { switchChainForSize } = require('../lib/local-impl-slot');
const table = require('../lib/routing-table').load();

test('cloud selection respects quota and skip order', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fbchain-'));
  try {
    const file = path.join(home, 'quota.json');
    const env = { ...process.env, HOME: home, AUTOPILOT_HOME: home, AUTOPILOT_FLEET_QUOTA_JSON_FILE: file,
      AUTOPILOT_LOCAL_FIRST: '0', FLEET_ADDRESS: 'test/host', AGY_BIN: process.execPath, CODEX_BIN: process.execPath,
      GROK_BIN: process.execPath, KIMI_BIN: process.execPath, CLAUDE_BIN: process.execPath };
    const run = (a, c, skip = '') => {
      const now = Date.now(), reset = now + 86400000;
      fs.writeFileSync(file, JSON.stringify(['agy', 'codex'].map((harness, i) => ({ kind: 'harness', harness, pool: harness === 'agy' ? 'gemini' : '', courier: 'host', seven_day_pct: i ? c : a, last_read_ms: now, seen_at_ms: now, windows: [{ kind: 'seven_day', used_pct: i ? c : a, resets_at_ms: reset }] }))));
      const p = spawnSync(process.execPath, [path.join(root, 'scripts/lib/implementer-order.js'), 'resolve', '--size', 'S'], { env: { ...env, AUTOPILOT_IMPLEMENTER_SKIP: skip }, encoding: 'utf8' });
      assert.equal(p.status, 0, p.stderr); return JSON.parse(p.stdout);
    };
    assert.equal(run(80, 20).runner, 'codex');
    assert.equal(run(20, 80).runner, 'agy');
    assert.equal(run(100, 100).runner, 'grok');
    assert.equal(run(20, 20, 'agy,codex,grok,minimax,kimi').model, 'claude-sonnet-5-6');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('local chains begin with the configured endpoint for each size', () => {
  for (const [size, endpoint] of Object.entries({ S: 'qwen4_35b_local', M: 'llmgw', L: 'glm_local', S_compile: 'qwen_local' })) {
    assert.equal(switchChainForSize(size, table)[0], endpoint);
  }
});
