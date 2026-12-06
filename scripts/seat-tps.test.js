'use strict';
// seat-tps.js: dispatch overlap math, null/partial rules, stale mod file, put handling, --print. Sandbox dirs only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const T = require('./seat-tps.js');

const NOW = 1_800_000_000;
const ME = ['seat--claude'];
const row = (o) => ({ schema: 'dispatch_usage/1', run_id: 'r' + Math.random(), requester: { member: 'seat--claude' }, started_at: NOW - 10, ended_at: NOW - 5, wall_secs: 5, usage: { output_tokens: 500 }, status: 'ok', ...o });

test('dispatch: a run fully inside the window counts all its tokens / 60', () => {
  const r = T.dispatchRate([row({ started_at: NOW - 20, ended_at: NOW - 10, wall_secs: 10, usage: { output_tokens: 600 } })], ME, NOW);
  assert.strictEqual(r.dispatch, 10);
  assert.strictEqual(r.dispatch_uncounted, 0);
});
test('dispatch: a run partly inside counts only the overlapping seconds at its own rate', () => {
  // 100 s run, 1000 tokens (10/s), ended 40 s ago: 20 s of it are inside the window -> 200 / 60
  const r = T.dispatchRate([row({ started_at: NOW - 140, ended_at: NOW - 40, wall_secs: 100, usage: { output_tokens: 1000 } })], ME, NOW);
  assert.ok(Math.abs(r.dispatch - 200 / 60) < 1e-9);
});
test('dispatch: a run wholly outside the window, and nothing at all, give 0', () => {
  assert.strictEqual(T.dispatchRate([row({ started_at: NOW - 300, ended_at: NOW - 200, wall_secs: 100 })], ME, NOW).dispatch, 0);
  assert.strictEqual(T.dispatchRate([], ME, NOW).dispatch, 0);
});
test('dispatch: a row with a session id is matched on it, so two seats sharing a member name in different namespaces do not mix; no session id falls back to member', () => {
  const mine = row({ requester: { member: 'seat--claude', session_id: 'sid-mine' }, started_at: NOW - 20, ended_at: NOW - 10, wall_secs: 10, usage: { output_tokens: 600 } });
  const theirs = row({ requester: { member: 'seat--claude', session_id: 'sid-theirs' }, started_at: NOW - 20, ended_at: NOW - 10, wall_secs: 10, usage: { output_tokens: 6000 } });
  assert.strictEqual(T.dispatchRate([mine, theirs], ME, NOW, 60, 'sid-mine').dispatch, 10);
  assert.strictEqual(T.dispatchRate([mine, theirs], ME, NOW, 60, 'sid-theirs').dispatch, 100);
  assert.strictEqual(T.dispatchRate([mine, theirs], ME, NOW, 60, null).dispatch, 0);
  const legacy = row({ started_at: NOW - 20, ended_at: NOW - 10, wall_secs: 10, usage: { output_tokens: 600 } });
  assert.strictEqual(T.dispatchRate([legacy], ME, NOW, 60, 'sid-mine').dispatch, 10);
});
test('dispatch: other seats are not counted', () => {
  assert.strictEqual(T.dispatchRate([row({ requester: { member: 'other--claude' } })], ME, NOW).dispatch, 0);
});
test('dispatch: a running run is uncounted and never estimated; with no counted run the rate is null', () => {
  const run = row({ ended_at: null, usage: null, wall_secs: null, started_at: NOW - 30, status: 'running' });
  const only = T.dispatchRate([run], ME, NOW);
  assert.deepStrictEqual([only.dispatch, only.dispatch_uncounted], [null, 1]);
  const mixed = T.dispatchRate([run, row({ started_at: NOW - 20, ended_at: NOW - 10, wall_secs: 10, usage: { output_tokens: 600 } })], ME, NOW);
  assert.deepStrictEqual([mixed.dispatch, mixed.dispatch_uncounted], [10, 1]);
});
test('dispatch: the end row replaces the start row of the same run (last row wins)', () => {
  const start = row({ run_id: 'x', ended_at: null, usage: null, status: 'running' });
  const end = row({ run_id: 'x', started_at: NOW - 20, ended_at: NOW - 10, wall_secs: 10, usage: { output_tokens: 600 } });
  const r = T.dispatchRate([start, end], ME, NOW);
  assert.deepStrictEqual([r.dispatch, r.dispatch_uncounted], [10, 0]);
});
test('dispatch: a running row older than 2 h is a dead run and is ignored', () => {
  const r = T.dispatchRate([row({ ended_at: null, usage: null, started_at: NOW - 3 * 3600 })], ME, NOW);
  assert.deepStrictEqual([r.dispatch, r.dispatch_uncounted], [0, 0]);
});
test('null and partial rules: total sums the non-null parts, partial is 1 if any is null', () => {
  assert.deepStrictEqual(T.build({ main: 3, sub: 2 }, { dispatch: null, dispatch_uncounted: 1 }), { main: 3, sub: 2, dispatch: null, dispatch_uncounted: 1, total: 5, partial: 1 });
  assert.deepStrictEqual(T.build({ main: 3, sub: 0 }, { dispatch: 4, dispatch_uncounted: 0 }), { main: 3, sub: 0, dispatch: 4, dispatch_uncounted: 0, total: 7, partial: 0 });
});
test('mod file: fresh gives main and sub, older than 30 s or malformed gives null', () => {
  assert.deepStrictEqual(T.modRates({ at_ms: NOW * 1000 - 10_000, main: 5, sub: 1 }, NOW * 1000), { main: 5, sub: 1 });
  assert.deepStrictEqual(T.modRates({ at_ms: NOW * 1000 - 31_000, main: 5, sub: 1 }, NOW * 1000), { main: null, sub: null });
  assert.deepStrictEqual(T.modRates(null, NOW * 1000), { main: null, sub: null });
});
test('put: throttled is dropped without retry; unknown command is skipped quietly once', () => {
  const v = T.build({ main: 1, sub: 0 }, { dispatch: 0, dispatch_uncounted: 0 });
  let calls = 0;
  const mk = (status, stderr) => () => { calls += 1; return { status, stdout: '', stderr }; };
  assert.strictEqual(T.put(v, { run: mk(1, 'error: throttled') }), 'throttled');
  assert.strictEqual(calls, 1);
  assert.strictEqual(T.put(v, { run: mk(0, '') }), 'ok');
  assert.strictEqual(T.put(v, { run: mk(2, "unknown command 'metrics'") }), 'unknown');
  assert.strictEqual(T.put(v, { run: mk(0, '') }), 'skipped');
  assert.strictEqual(calls, 3);
  assert.deepStrictEqual(T.putArgs({ main: null, sub: 0, dispatch: 1.5, dispatch_uncounted: 2, total: 1.5, partial: 1 }).slice(0, 9),
    ['metrics', 'put', 'seat.tps', 'main=null', 'sub=0', 'dispatch=1.5', 'dispatch_uncounted=2', 'total=1.5', 'partial=1']);
});
test('--print: reads the mod file and the ledger of a sandbox and prints the JSON, no fleet call', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-tps-'));
  const now = Math.floor(Date.now() / 1000);
  const ym = new Date(now * 1000).toISOString().slice(0, 7).replace('-', '');
  const f = path.join(dir, 'mod.json');
  fs.writeFileSync(f, JSON.stringify({ at_ms: now * 1000, main: 40, sub: 5 }));
  const mk = (id, extra) => JSON.stringify({ schema: 'dispatch_usage/1', run_id: id, requester: { member: 'seat--claude' }, started_at: now - 30, ...extra });
  fs.writeFileSync(path.join(dir, `dispatch-usage-${ym}.jsonl`), [mk('a', { ended_at: null, usage: null }), mk('b', { ended_at: now - 10, wall_secs: 20, usage: { output_tokens: 1200 } })].join('\n') + '\n');
  const env = { PATH: '/nonexistent', HOME: dir, AUTOPILOT_LIVE_DIR: dir, AUTOPILOT_REQUESTER_MEMBER: 'seat--claude' };
  const run = () => spawnSync(process.execPath, [path.join(__dirname, 'seat-tps.js'), '--file', f, '--print', '--now', String(now)], { env, encoding: 'utf8' });
  const r = run();
  assert.strictEqual(r.status, 0);
  assert.deepStrictEqual(JSON.parse(r.stdout), { main: 40, sub: 5, dispatch: 20, dispatch_uncounted: 1, total: 65, partial: 0 });
  fs.writeFileSync(f, JSON.stringify({ at_ms: now * 1000 - 40_000, main: 40, sub: 5 }));
  assert.deepStrictEqual(JSON.parse(run().stdout), { main: null, sub: null, dispatch: 20, dispatch_uncounted: 1, total: 20, partial: 1 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ledgerFiles: the previous month is read before the current one right after a month rollover', () => {
  const nowS = Date.UTC(2026, 11, 1, 1, 0, 0) / 1000; // 2026-12-01 01:00 UTC, inside the 2 h running window of November
  const names = T.ledgerFiles('/l', nowS).map((f) => f.split('/').pop());
  assert.deepStrictEqual(names, ['dispatch-usage-202611.jsonl', 'dispatch-usage-202612.jsonl']);
});
