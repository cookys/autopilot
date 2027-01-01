'use strict';
require('../lib/test-tmp').isolateTmp('io-');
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
      AUTOPILOT_LOCAL_FIRST: '0', FLEET_ADDRESS: 'test/host', AUTOPILOT_FLEET_BIN: '/nonexistent', AGY_BIN: process.execPath, CODEX_BIN: process.execPath,
      GROK_BIN: process.execPath, KIMI_BIN: process.execPath, CLAUDE_BIN: process.execPath };
    const run = (a, c, skip = '') => {
      const now = Date.now(), reset = now + 86400000;
      fs.writeFileSync(file, JSON.stringify(['agy', 'codex'].map((harness, i) => ({ kind: 'harness', harness, pool: harness === 'agy' ? 'gemini' : '', courier: 'host', seven_day_pct: i ? c : a, last_read_ms: now, seen_at_ms: now, windows: [{ kind: 'seven_day', used_pct: i ? c : a, resets_at_ms: reset }] }))));
      const p = spawnSync(process.execPath, [path.join(root, 'scripts/lib/implementer-order.js'), 'resolve', '--size', 'S'], { env: { ...env, AUTOPILOT_IMPLEMENTER_SKIP: skip }, encoding: 'utf8' });
      assert.equal(p.status, 0, `${a}/${c}/${skip}: ${p.stderr}`); return JSON.parse(p.stdout);
    };
    // fleet.model-pool v21: agyclaude is the first cloud implementer tier.
    assert.equal(run(80, 20).model, 'claude-opus-5-5-medium');
    assert.equal(run(80, 20, 'agyclaude').runner, 'codex');
    assert.equal(run(20, 80, 'agyclaude').runner, 'agy');
    assert.equal(run(100, 100, 'agyclaude').runner, 'grok');
    assert.equal(run(20, 20, 'agyclaude,agy,codex,grok,minimax,kimi,glm').model, 'claude-sonnet-5-6');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('local chains begin with the configured endpoint for each size', () => {
  for (const [size, endpoint] of Object.entries({ S: 'qwen4_35b_local', M: 'qwen_local', L: 'llmgw', S_compile: 'qwen_local' })) {
    assert.equal(switchChainForSize(size, table)[0], endpoint);
  }
});

{
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const routing = require('../lib/routing-table');
const { switchChainForSize } = require('../lib/local-impl-slot');
const root = path.resolve(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-quota-skip-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const put = (name, data) => { const file = path.join(tmp, name); fs.writeFileSync(file, data); return file; };
const bin = put('bin', '#!/bin/sh\nexit 0\n');
fs.chmodSync(bin, 0o755);
const config = put('config', '{}');
const routingConfig = put('routing', '');
function resolve(agy, codex, extra = {}) {
  const now = Date.now();
  const rows = [['agy', agy], ['codex', codex]].map(([harness, used_pct]) => ({ kind: 'harness', harness, alias: harness, pool: harness === 'agy' ? 'gemini' : undefined, courier: 'test', seven_day_pct: used_pct, last_read_ms: now, windows: [{ kind: 'seven_day', used_pct, resets_at_ms: now + 86400000 }] }));
  const quota = put('quota', JSON.stringify(rows));
  const env = { ...process.env, HOME: tmp, AUTOPILOT_HOME: tmp, ENGINE_CAPABILITY_DIR: tmp, ENGINE_CAPABILITY_FILE: path.join(tmp, 'capability'), AUTOPILOT_CONFIG_FILE: config, MODEL_ROUTING_CONFIG_OVERRIDE: routingConfig, AUTOPILOT_FLEET_QUOTA_JSON_FILE: quota, AUTOPILOT_FLEET_BIN: path.join(tmp, 'missing'), AUTOPILOT_LOCAL_FIRST: '0', FLEET_ADDRESS: 'test/test', AUTOPILOT_POOL_MECH_ROUTE: '0', AGY_BIN: bin, CODEX_BIN: bin, GROK_BIN: bin, KIMI_BIN: bin, CLAUDE_BIN: bin, ...extra };
  const result = spawnSync('bash', [path.join(root, 'scripts/resolve-dispatch.sh'), '--role', 'implementer'], { cwd: root, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}
test('agyclaude is first; most remaining seat is next when it is skipped', () => {
  assert.equal(resolve(80, 20).model, 'claude-opus-5-5-medium');
  assert.equal(resolve(80, 20, { AUTOPILOT_IMPLEMENTER_SKIP: 'agyclaude' }).runner, 'codex');
  assert.equal(resolve(20, 80, { AUTOPILOT_IMPLEMENTER_SKIP: 'agyclaude' }).runner, 'agy');
  assert.equal(resolve(100, 100, { AUTOPILOT_IMPLEMENTER_SKIP: 'agyclaude' }).runner, 'grok');
});
test('skipping cloud seats reaches claude', () => {
  assert.equal(resolve(20, 80, { AUTOPILOT_IMPLEMENTER_SKIP: 'agyclaude,agy,codex,grok,minimax,kimi,glm' }).model, 'claude-sonnet-5-6');
});
test('switch chain respects size', () => {
  const table = routing.load();
  for (const [size, expected] of Object.entries({ S: 'qwen4_35b_local', M: 'qwen_local', L: 'llmgw', S_compile: 'qwen_local' })) assert.equal(switchChainForSize(size, table)[0], expected);
});

}

test('L and S_compile name their own local engine, not whatever the published list carries', () => {
  const os = require('node:os'); const fs = require('node:fs'); const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'io-local-'));
  const slots = path.join(dir, 'slots.sh');
  fs.writeFileSync(slots, `#!/bin/sh\necho '{"endpoints":[{"id":"glm_local","state":"up","free":3},{"id":"qwen_local","state":"up","free":3}]}'\n`, { mode: 0o755 });
  const root = path.resolve(__dirname, '../..');
  for (const [size, model] of [['L', 'GLM-5.3-Flash'], ['S_compile', 'qwen-local']]) {
    const r = spawnSync('bash', [path.join(root, 'scripts/resolve-dispatch.sh'), '--role', 'implementer', '--size', size], { cwd: root, encoding: 'utf8',
      env: { ...process.env, HOME: dir, AUTOPILOT_HOME: dir, AUTOPILOT_FLEET_BIN: '/nonexistent', AUTOPILOT_LOCAL_SLOTS_CMD: slots, MODEL_ROUTING_CONFIG_OVERRIDE: '/dev/null' } });
    assert.equal(r.status, 0, r.stderr);
    const seat = JSON.parse(r.stdout.trim().split('\n').at(-1));
    assert.equal(seat.runner, 'local');
    assert.equal(seat.model, model);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
