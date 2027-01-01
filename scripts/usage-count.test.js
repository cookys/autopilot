#!/usr/bin/env node
'use strict';
// usage-count.js: seat x skill and seat x engine counts over N days from local or received ledger files. Tempdirs only.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const CLI = path.join(__dirname, 'usage-count.js');
const mk = () => mkTestTmp('usagecount-');
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const iso = (daysAgo) => new Date(NOW - daysAgo * 86400000).toISOString();
const sec = (daysAgo) => Math.floor((NOW - daysAgo * 86400000) / 1000);
const skillRow = (seat, skill, daysAgo, extra) => Object.assign({ schema: 'skill_usage/1', ts: iso(daysAgo), seat, host: 'h', skill, session_id: 's', task_id: null }, extra || {});
const dispRow = (runId, seat, runner, model, daysAgo, extra) => Object.assign({ schema: 'dispatch_usage/1', run_id: runId, started_at: sec(daysAgo), ended_at: sec(daysAgo) + 5, status: 'committed', seat, host: 'h', requester: { member: null }, runner, model, served_by: { runner, model, account: null } }, extra || {});
const write = (dir, name, rows) => fs.writeFileSync(path.join(dir, name), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
// Every invocation gets a throwaway AUTOPILOT_STATE_DIR unless one is passed, so the real local ledger never leaks into counts (--dir now adds to the local dir instead of replacing it).
const run = (args, env) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: Object.assign({}, process.env, { USAGE_COUNT_NOW: String(NOW), AUTOPILOT_STATE_DIR: mk() }, env || {}) });

test('counts seat x skill and seat x engine inside the window, from two dirs', () => {
  const local = mk(); const remote = mk();
  write(local, 'skill-usage-2026-12.jsonl', [skillRow('ns/c/a', 'dev-flow', 1), skillRow('ns/c/a', 'dev-flow', 2), skillRow('ns/c/b', 'debug', 1)]);
  write(local, 'dispatch-usage-202612.jsonl', [dispRow('r1', 'ns/c/a', 'grok', 'g4', 1), dispRow('r2', 'ns/c/a', 'grok', 'g4', 2)]);
  write(remote, 'host2-bundle.jsonl', [skillRow('ns/d/z', 'dev-flow', 1), dispRow('r3', 'ns/d/z', 'codex', 'c1', 1)]);
  const r = run(['--days', '7', '--dir', local, '--dir', remote, '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepStrictEqual(out.skills, [
    { seat: 'ns/c/a', skill: 'dev-flow', count: 2 }, { seat: 'ns/c/b', skill: 'debug', count: 1 }, { seat: 'ns/d/z', skill: 'dev-flow', count: 1 },
  ]);
  assert.deepStrictEqual(out.dispatches, [
    { seat: 'ns/c/a', engine: 'grok/g4', count: 2 }, { seat: 'ns/d/z', engine: 'codex/c1', count: 1 },
  ]);
});

test('negative: rows outside the N-day window are not counted', () => {
  const dir = mk();
  write(dir, 'skill-usage-2026-12.jsonl', [skillRow('ns/c/a', 'dev-flow', 1), skillRow('ns/c/a', 'dev-flow', 8), skillRow('ns/c/a', 'old', 30)]);
  write(dir, 'dispatch-usage-202612.jsonl', [dispRow('r1', 'ns/c/a', 'grok', 'g4', 1), dispRow('r2', 'ns/c/a', 'grok', 'g4', 9)]);
  const out = JSON.parse(run(['--days', '3', '--dir', dir, '--json']).stdout);
  assert.deepStrictEqual(out.skills, [{ seat: 'ns/c/a', skill: 'dev-flow', count: 1 }]);
  assert.deepStrictEqual(out.dispatches, [{ seat: 'ns/c/a', engine: 'grok/g4', count: 1 }]);
});

test('finished row beats a later running row; blank close fields keep start started_at, model, fallbacks', () => {
  const { collect } = require('./usage-count');
  const plugin = require('../platforms/codex/plugin/scripts/usage-count');
  const start = dispRow('r1', 'ns/c/a', 'grok', 'g4', 1, {
    status: 'running', ended_at: null,
    fallbacks: [{ runner: 'claude-native', model: 'sonnet', reason: 'implementer-route: x' }],
  });
  const close = dispRow('r1', 'ns/c/a', 'claude-native', 'g4', 1, {
    status: 'done', started_at: null, model: null, fallbacks: [],
    served_by: { runner: 'claude-native', model: null },
  });
  const a = mk(); const b = mk();
  write(a, 'dispatch-usage-202612.jsonl', [close]);
  write(b, 'dispatch-usage-202612.jsonl', [start]);
  for (const mod of [collect, plugin.collect]) {
    const laterRunning = mod([a, b], 7, NOW).runs;
    assert.strictEqual(laterRunning.length, 1);
    assert.strictEqual(laterRunning[0].status, 'done');
    assert.strictEqual(laterRunning[0].ended_at, close.ended_at);
    assert.strictEqual(laterRunning[0].started_at, start.started_at);
    assert.strictEqual(laterRunning[0].model, 'g4');
    assert.strictEqual(laterRunning[0].fallbacks.length, 1);
    const closeAfter = mod([b, a], 7, NOW).runs;
    assert.strictEqual(closeAfter[0].status, 'done');
    assert.strictEqual(closeAfter[0].started_at, start.started_at);
    assert.strictEqual(closeAfter[0].model, 'g4');
    assert.strictEqual(closeAfter[0].fallbacks[0].reason, 'implementer-route: x');
  }
});

test('dispatch run counted once: start row and finished row of one run_id, and the same row seen in two dirs', () => {
  const a = mk(); const b = mk();
  const start = dispRow('r1', 'ns/c/a', 'grok', 'g4', 1, { status: 'running', ended_at: null });
  write(a, 'dispatch-usage-202612.jsonl', [start, dispRow('r1', 'ns/c/a', 'grok', 'g4', 1)]);
  write(b, 'copy.jsonl', [dispRow('r1', 'ns/c/a', 'grok', 'g4', 1), skillRow('ns/c/a', 'x', 1)]);
  write(a, 'skill-usage-2026-12.jsonl', [skillRow('ns/c/a', 'x', 1)]);
  const out = JSON.parse(run(['--days', '7', '--dir', a, '--dir', b, '--json']).stdout);
  assert.deepStrictEqual(out.dispatches, [{ seat: 'ns/c/a', engine: 'grok/g4', count: 1 }]);
  assert.deepStrictEqual(out.skills, [{ seat: 'ns/c/a', skill: 'x', count: 1 }]);
});

test('unknown seat falls back to requester member, then the host; garbage lines and other schemas are skipped', () => {
  const dir = mk();
  fs.writeFileSync(path.join(dir, 'skill-usage-2026-12.jsonl'), `not json\n${JSON.stringify(skillRow(null, 's1', 1, { host: 'hx' }))}\n${JSON.stringify({ schema: 'other/1' })}\n`);
  write(dir, 'dispatch-usage-202612.jsonl', [dispRow('r1', null, 'grok', 'g4', 1, { requester: { member: 'ns/c/q' } })]);
  const out = JSON.parse(run(['--days', '7', '--dir', dir, '--json']).stdout);
  assert.deepStrictEqual(out.skills, [{ seat: 'host:hx', skill: 's1', count: 1 }]);
  assert.deepStrictEqual(out.dispatches, [{ seat: 'ns/c/q', engine: 'grok/g4', count: 1 }]);
});

test('default dir is the state dir; plain output has one line per group; bad --days exits 2', () => {
  const dir = mk();
  write(dir, 'skill-usage-2026-12.jsonl', [skillRow('ns/c/a', 'dev-flow', 1)]);
  write(dir, 'dispatch-usage-202612.jsonl', [dispRow('r1', 'ns/c/a', 'grok', 'g4', 1)]);
  const r = run(['--days', '7'], { AUTOPILOT_STATE_DIR: dir });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /skill\tns\/c\/a\tdev-flow\t1\n/);
  assert.match(r.stdout, /dispatch\tns\/c\/a\tgrok\/g4\t1\n/);
  assert.strictEqual(run(['--days', 'x'], { AUTOPILOT_STATE_DIR: dir }).status, 2);
  assert.strictEqual(run([], { AUTOPILOT_STATE_DIR: dir }).status, 2);
});

test('--dir adds to (not replaces) the local state dir; a row present in both dirs counts once', () => {
  const local = mk(); const received = mk();
  const shared = skillRow('ns/c/c', 'sync', 1);
  write(local, 'skill-usage-2026-12.jsonl', [skillRow('ns/c/a', 'dev-flow', 1), shared]);
  write(received, 'host2-bundle.jsonl', [skillRow('ns/d/z', 'debug', 1), shared]);
  const r = run(['--days', '7', '--dir', received, '--json'], { AUTOPILOT_STATE_DIR: local });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout).skills, [
    { seat: 'ns/c/a', skill: 'dev-flow', count: 1 }, { seat: 'ns/c/c', skill: 'sync', count: 1 }, { seat: 'ns/d/z', skill: 'debug', count: 1 },
  ]);
});

test('export writes only in-window rows of both kinds from the state dir; empty window gives an empty file', () => {
  const dir = mk(); const out = path.join(mk(), 'bundle.jsonl');
  write(dir, 'skill-usage-2026-12.jsonl', [skillRow('ns/c/a', 'dev-flow', 1), skillRow('ns/c/a', 'old', 20)]);
  write(dir, 'dispatch-usage-202612.jsonl', [dispRow('r1', 'ns/c/a', 'grok', 'g4', 1), dispRow('r2', 'ns/c/a', 'grok', 'g4', 20)]);
  const r = run(['--export', '7', '--out', out], { AUTOPILOT_STATE_DIR: dir });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = fs.readFileSync(out, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepStrictEqual(rows.map((x) => x.skill || x.run_id).sort(), ['dev-flow', 'r1']);
  const empty = path.join(mk(), 'e.jsonl');
  assert.strictEqual(run(['--export', '7', '--out', empty], { AUTOPILOT_STATE_DIR: mk() }).status, 0);
  assert.strictEqual(fs.readFileSync(empty, 'utf8'), '');
});

test('export keeps only usage fields: no branch, commit, account, OS user or provider session leaves the host', () => {
  const dir = mk(); const out = path.join(mk(), 'bundle.jsonl');
  write(dir, 'skill-usage-2026-12.jsonl', [skillRow('ns/c/a', 'dev-flow', 1, { session_id: 'sess-secret' })]);
  write(dir, 'dispatch-usage-202612.jsonl', [dispRow('r1', 'ns/c/a', 'grok', 'g4', 1, { branch: 'feat/private', commit: 'abc', base: 'def', os_user: 'u', account: 'acct',
    provider_session_id: 'p', served_by: { runner: 'grok', model: 'g4', account: 'acct2' }, upstream: { task_id: 'T1', message_id: 'M1' } })]);
  const r = run(['--export', '7', '--out', out], { AUTOPILOT_STATE_DIR: dir });
  assert.strictEqual(r.status, 0, r.stderr);
  const text = fs.readFileSync(out, 'utf8');
  for (const bad of ['feat/private', 'acct', 'os_user', 'provider_session_id', 'sess-secret', 'M1', '"commit"', '"base"']) assert.ok(!text.includes(bad), bad);
  const rows = text.trim().split('\n').map(JSON.parse);
  const d = rows.find((x) => x.run_id === 'r1');
  assert.deepStrictEqual(d.upstream, { task_id: 'T1' });
  assert.deepStrictEqual(d.served_by, { runner: 'grok', model: 'g4' });
  assert.strictEqual(rows.find((x) => x.skill).seat, 'ns/c/a');
});
