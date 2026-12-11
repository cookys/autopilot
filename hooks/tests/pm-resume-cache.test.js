'use strict';
// Fleet-Task 01M87CNSBKR1Q1N190A0P9F0BM: a slow or dead fleet at SessionStart must not leave the first turn without
// in-flight work; the last good `fleet pm resume` output is injected, marked with its age.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildResumeBlock, readMarker } = require('../lib/pm-resume.js');

const ID = '01M8BSC21M4SEMM5H47JRZSPXD';
const ok = { status: 0, stderr: '', stdout: ['RESUME member', `IN_FLIGHT ${ID} x  y`].join('\n') };
const timedOut = { error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), signal: 'SIGTERM', status: null };

function env() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-resume-cache-'));
  return { dir, env: { ...process.env, AUTOPILOT_HANDOFF_READER: 'legacy', XDG_RUNTIME_DIR: dir, FLEET_ADDRESS: 'cookys/<host>/autopilot--claude' } };
}
const run = (e, r) => buildResumeBlock({ source: 'compact', session_id: 'sid-1' }, { env: e, runner: () => r });

// f549c55375 (fix/trunc-review4): a failed live read is unknown and the cache is never printed, so a closed task
// cannot be re-dispatched from stale text.
test('timeout after a good run: live read is unknown; the cached text is not printed', () => {
  const { dir, env: e } = env();
  try {
    assert.ok(run(e, ok).includes(ID));
    const out = run(e, timedOut);
    assert.match(out, /狀態未知/);
    assert.ok(!out.includes('分鐘前'), out);
    assert.ok(!out.includes(ID), out);
    assert.ok(!out.includes('<fleet-pm-resume'), out);
    assert.strictEqual(readMarker('sid-1', e).ok, false);
    assert.strictEqual(readMarker('sid-1', e).unknown, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('timeout with no cache: explicit unknown, marker not ok (negative control)', () => {
  const { dir, env: e } = env();
  try {
    const out = run(e, timedOut);
    assert.match(out, /狀態未知/);
    assert.ok(!out.includes(ID), out);
    assert.strictEqual(readMarker('sid-1', e).ok, false);
    assert.strictEqual(readMarker('sid-1', e).unknown, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a 40 minute cache is not injected; the block says the state is unknown', () => {
  const { dir, env: e } = env();
  try {
    run(e, ok);
    const f = path.join(dir, 'autopilot', 'pm-resume');
    const cacheFile = fs.readdirSync(f).find((n) => n.startsWith('cache-'));
    const p = path.join(f, cacheFile);
    const old = JSON.parse(fs.readFileSync(p, 'utf8'));
    old.at -= 40 * 60000;
    fs.writeFileSync(p, JSON.stringify(old));
    const out = run(e, { status: 1, stderr: 'hub truncated\n', stdout: '' });
    assert.match(out, /狀態未知/);
    assert.match(out, /hub truncated/);
    assert.ok(!out.includes(ID), out);
    assert.strictEqual(readMarker('sid-1', e).ok, false);
    assert.strictEqual(readMarker('sid-1', e).unknown, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a cache replay does not refresh the cache timestamp', () => {
  const { dir, env: e } = env();
  try {
    run(e, ok);
    const f = path.join(dir, 'autopilot', 'pm-resume');
    const cacheFile = fs.readdirSync(f).find((n) => n.startsWith('cache-'));
    const p = path.join(f, cacheFile);
    const old = JSON.parse(fs.readFileSync(p, 'utf8'));
    old.at -= 30 * 60000; fs.writeFileSync(p, JSON.stringify(old));
    const out = run(e, timedOut);
    assert.match(out, /狀態未知/);
    assert.ok(!out.includes(ID), out);
    assert.strictEqual(JSON.parse(fs.readFileSync(p, 'utf8')).at, old.at);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
