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
const env = { ...process.env, HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live') };

// Negative control input: both retired pools look fresh, far behind pace and nearly unused, so the old table picked them.
const pace = path.join(home, 'pace.json');
const row = (pool) => ({ pool, class: 'other', status: 'ALERT_behind', stale: false, used_pct: 1, expected_pct: 60, hours_to_reset: 10, window_h: 120 });
fs.writeFileSync(pace, JSON.stringify({ schema: 'capacity.pace/1', generated_at: new Date().toISOString(),
  rows: [row('cursor'), row('opencode'), { ...row('agy'), status: 'WARN_ahead', used_pct: 80, expected_pct: 30, hours_to_reset: 84 }] }));

function walk(v, p, out) {
  if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}[${i}]`, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (p === '$.pace' && (k === '_why' || k === '_disabled')) continue; // prose and the retirement mechanism itself
      if (RETIRED.test(k)) out.push(`${p}.${k}`);
      walk(x, `${p}.${k}`, out);
    }
  } else if (typeof v === 'string' && RETIRED.test(v)) out.push(`${p}=${v}`);
}

for (const file of ['scripts/lib/routing-table.json', 'platforms/codex/plugin/scripts/lib/routing-table.json']) {
  test(`${file} has no selectable cursor/opencode registration`, () => {
    const t = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    const hits = [];
    walk(t, '$', hits);
    assert.deepEqual(hits, []);
    assert.ok(t.pace._disabled.includes('cursor') && t.pace._disabled.includes('opencode'));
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
