'use strict';
// Fleet-Task 01M8Z0DYY49F0DDHG6TQA7W326: the cursor and opencode(-go) brokers are stopped; no resolver may select them.
// Run: node --test scripts/tests/retired-cursor-opencode.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const RETIRED = /cursor|opencode/i;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-co-'));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
// Hermetic env: a reachable-by-config glm local slot (fixed fake URL/token) so
// resolve-dispatch reaches its pick instead of failing closed on endpoint_not_ready,
// and a live dir under the temp home so no real state is read.
const env = {
  ...process.env,
  HOME: home,
  AUTOPILOT_LIVE_DIR: path.join(home, 'live'),
  AUTOPILOT_ENDPOINT_GLM_URL: 'https://glm.example.invalid/v1',
  AUTOPILOT_ENDPOINT_GLM_TOKEN: 'test-glm-token',
  AUTOPILOT_FLEET_READ_CACHE: '0',
};

// Negative control input: both retired pools look fresh, far behind pace and nearly unused, so the old table picked them.
const pace = path.join(home, 'pace.json');
const row = (pool) => ({ pool, class: 'other', status: 'ALERT_behind', stale: false, used_pct: 1, expected_pct: 60, hours_to_reset: 10, window_h: 120 });
fs.writeFileSync(pace, JSON.stringify({ schema: 'capacity.pace/1', generated_at: new Date().toISOString(),
  rows: [row('cursor'), row('opencode'), { ...row('agy'), status: 'WARN_ahead', used_pct: 80, expected_pct: 30, hours_to_reset: 84 }] }));

for (const file of ['scripts/lib/routing-table.json', 'platforms/codex/plugin/scripts/lib/routing-table.json']) {
  test(`${file}: cursor is no selectable seat; opencode only as the CN-gated deepseek-flash seat`, () => {
    const t = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    // 01MASSMV6GZ231ZP3GB69SF3RZ: _disabled is empty — paid subscriptions, readings and
    // hit-limit messages gate instead of a static list; cursor is simply not a seat.
    assert.deepEqual(t.pace._disabled, []);
    assert.deepEqual(Object.keys(t.pace.pools).filter((k) => RETIRED.test(k) && k !== 'deepseek-flash'), []);
    for (const [roleName, roleKeys] of Object.entries({ implementer: t.pace.implementer, reviewer: t.pace.reviewer, author: t.pace.author })) {
      assert.ok(roleKeys.every((k) => !RETIRED.test(k)), `${roleName} list names a retired engine: ${roleKeys}`);
    }
    assert.ok(t.pace.paid_subscriptions.cursor === undefined, 'no cursor paid subscription');
    // opencode survives only as the deepseek-flash seat: CN-gated pool under the
    // opencode-go subscription cap, never a general role pick. (Lane route2b adds
    // cloud_cn: true — the game-repo bar reads that flag — and the glm-go sibling
    // under the same cap.)
    assert.deepEqual(t.pace.pools['deepseek-flash'], { key: 'deepseek-flash', runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', family: 'deepseek', cloud_cn: true, cn_gate: true });
    assert.equal(t.pace.implementer.includes('deepseek-flash'), true);
  });
}

for (const role of ['implementer', 'reviewer', 'author']) {
  test(`pace-select ${role} never picks cursor/opencode even when they look best`, () => {
    const r = spawnSync('node', [path.join(ROOT, 'scripts/pace-select.js'), '--role', role, '--pace', pace, '--json'], { env, encoding: 'utf8', timeout: 60000 });
    const out = JSON.parse(r.stdout);
    assert.doesNotMatch(`${out.engine} ${out.runner} ${out.model} ${out.pool}`, RETIRED);
    for (const c of out.candidates || []) assert.doesNotMatch(`${c.engine} ${c.pool}`, RETIRED);
  });
}

for (const role of ['planner', 'reviewer', 'debugger', 'implementer', 'deep-reasoner', 'fast-worker', 'hands', 'test-runner', 'researcher', 'think-tank-role', 'ar-analyst']) {
  test(`resolve-dispatch ${role} never resolves to cursor/opencode`, () => {
    const r = spawnSync(path.join(ROOT, 'scripts/resolve-dispatch.sh'), ['--role', role], { env, encoding: 'utf8', timeout: 60000, cwd: ROOT });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, RETIRED);
  });
}
