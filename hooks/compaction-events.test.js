'use strict';
// Compaction timing record: PreCompact writes a `start`, SessionStart(compact) the paired `end`.
// Records carry only fixed fields — never transcript content.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('../scripts/lib/test-tmp');

const ROOT = path.resolve(__dirname, '..');
const PRE = path.join(__dirname, 'state-checkpoint.js');
const START = path.join(__dirname, 'session-start.js');
const COST = path.join(ROOT, 'scripts', 'compaction-cost.js');
const SECRET = 'SECRET-COMPACTION-EVENTS-98765';
const FAKE_TABLE = { implementer_engines: {
  localbox: { key: 'localbox', model: 'lb-model', aliases: ['lb-model'], local: true, endpoint: 'lb' },
  cloudbox: { key: 'cloudbox', model: 'cb-model', local: false },
} };

function box({ model = 'lb-model' } = {}) {
  const d = mkTestTmp('compact-events-');
  const home = path.join(d, 'home'); fs.mkdirSync(home);
  const budget = path.join(d, 'budget'); fs.mkdirSync(budget);
  const sid = 'sess-events';
  const tp = path.join(home, 'transcript.jsonl');
  const rows = [
    { type: 'user', message: { content: `do the thing ${SECRET}` } },
    { type: 'assistant', message: { model, content: 'ok', usage: { input_tokens: 10, cache_read_input_tokens: 150000, cache_creation_input_tokens: 7000, output_tokens: 5 } } },
  ];
  fs.writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const stub = path.join(d, 'fleet'); fs.writeFileSync(stub, '#!/bin/sh\necho ""\n', { mode: 0o755 });
  const rtFile = path.join(d, 'routing-table.json');
  fs.writeFileSync(rtFile, JSON.stringify(FAKE_TABLE));
  const env = { ...process.env, HOME: home, TMPDIR: '/tmp', AUTOPILOT_CONTEXT_BUDGET_DIR: budget,
    AUTOPILOT_HANDOFF_ROOT: path.join(d, 'root'), FLEET_BIN: stub, AUTOPILOT_FLEET_BIN: stub,
    FLEET_SEAT: 'lane--claude', AUTOPILOT_LIVE_DIR: path.join(d, 'live'), AUTOPILOT_ROUTING_TABLE_PATH: rtFile,
    AUTOPILOT_PRICES_FETCH: '0', AUTOPILOT_UPDATE_CHECK: '0', CLAUDE_PLUGIN_ROOT: ROOT };
  delete env.FLEET_ADDRESS; delete env.AUTOPILOT_FLEET_ADDRESS; delete env.AUTOPILOT_PRECOMPACT_STDOUT;
  const eventsPath = path.join(home, '.autopilot', 'compaction-events.jsonl');
  const runPre = (extra = {}) => spawnSync(process.execPath, [PRE], { env, cwd: d, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreCompact', session_id: sid, transcript_path: tp, cwd: d, ...extra }) });
  const runStart = (extra = {}) => spawnSync(process.execPath, [START], { env, cwd: d, encoding: 'utf8', input: JSON.stringify({ source: 'compact', session_id: sid, transcript_path: tp, cwd: d, ...extra }) });
  const events = () => { try { return fs.readFileSync(eventsPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { d, home, tp, sid, eventsPath, runPre, runStart, events };
}

function writeBoundary(boxObj, { postTokens } = {}) {
  const meta = postTokens === undefined ? {} : { postTokens };
  const line = JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: new Date().toISOString(), compactMetadata: meta });
  fs.appendFileSync(boxObj.tp, line + '\n');
}

test('auto local: start trigger=auto cap_attached=true, end pairs with same id and post_tokens', () => {
  const b = box({ model: 'lb-model' });
  const r = b.runPre({ trigger: 'auto' });
  assert.equal(r.status, 0, r.stderr);
  const starts = b.events().filter((e) => e.event === 'start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].trigger, 'auto');
  assert.equal(starts[0].cap_attached, true);
  writeBoundary(b, { postTokens: 42000 });
  const s = b.runStart();
  assert.equal(s.status, 0, s.stderr);
  const ends = b.events().filter((e) => e.event === 'end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0].id, starts[0].id);
  assert.equal(ends[0].post_context_tokens, 42000);
});

test('manual: trigger=manual cap_attached=false, end pairs up', () => {
  const b = box({ model: 'lb-model' });
  assert.equal(b.runPre({ trigger: 'manual' }).status, 0);
  const start = b.events().find((e) => e.event === 'start');
  assert.equal(start.trigger, 'manual');
  assert.equal(start.cap_attached, false);
  writeBoundary(b, { postTokens: 11000 });
  assert.equal(b.runStart().status, 0);
  const end = b.events().find((e) => e.event === 'end');
  assert.equal(end.id, start.id);
  assert.equal(end.post_context_tokens, 11000);
});

test('auto cloud: cap_attached=false; boundary without postTokens gives null tokens', () => {
  const b = box({ model: 'cb-model' });
  assert.equal(b.runPre({ trigger: 'auto' }).status, 0);
  const start = b.events().find((e) => e.event === 'start');
  assert.equal(start.trigger, 'auto');
  assert.equal(start.cap_attached, false);
  writeBoundary(b, {});
  assert.equal(b.runStart().status, 0);
  const end = b.events().find((e) => e.event === 'end');
  assert.equal(end.id, start.id);
  assert.equal(end.post_context_tokens, null);
});

test('no matching start: end id and post_context_tokens are null', () => {
  const b = box();
  writeBoundary(b, { postTokens: 9999 });
  assert.equal(b.runStart().status, 0);
  const end = b.events().find((e) => e.event === 'end');
  assert.ok(end);
  assert.equal(end.id, null);
  assert.equal(end.unpaired, true);
  assert.equal(end.post_context_tokens, 9999);
});

test('write failure (events path is a directory): both hooks exit 0, PreCompact stdout unchanged', () => {
  const b = box({ model: 'lb-model' });
  fs.mkdirSync(path.join(b.home, '.autopilot', 'compaction-events.jsonl'), { recursive: true });
  const r1 = b.runPre({ trigger: 'auto' });
  assert.equal(r1.status, 0, r1.stderr);
  assert.ok(r1.stdout.includes('3000 words'), r1.stdout);
  assert.match(r1.stderr, /\[compaction-events\] write failed: /);
  fs.rmdirSync(b.eventsPath);
  const r2 = b.runPre({ trigger: 'auto' });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r1.stdout, r2.stdout);
  // session-start with the directory in place
  fs.rmSync(b.eventsPath, { force: true });
  fs.mkdirSync(b.eventsPath, { recursive: true });
  const s = b.runStart();
  assert.equal(s.status, 0, s.stderr);
});

test('record file contains no transcript message text', () => {
  const b = box({ model: 'lb-model' });
  b.runPre({ trigger: 'auto' });
  writeBoundary(b, { postTokens: 1234 });
  b.runStart();
  const raw = fs.readFileSync(b.eventsPath, 'utf8');
  assert.ok(!raw.includes(SECRET), raw);
});

test('compaction-cost --events --json computes minutes', () => {
  const d = mkTestTmp('compact-events-cost-');
  const file = path.join(d, 'compaction-events.jsonl');
  const t0 = Date.parse('2027-01-01T00:00:00.000Z');
  const rows = [
    { event: 'start', id: 'sess-x:123', ts: new Date(t0).toISOString(), session_id: 'sess-x', seat: 'lane--claude', cap_attached: true, trigger: 'auto' },
    { event: 'end', id: 'sess-x:123', ts: new Date(t0 + 90 * 1000).toISOString(), session_id: 'sess-x', post_context_tokens: 5000 },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const r = spawnSync(process.execPath, [COST, '--events', file, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].minutes, 1.5);
  assert.equal(parsed[0].post_context_tokens, 5000);
  assert.equal(parsed[0].cap_attached, true);
});

test('subagent PreCompact writes no start; no data prints [] under --json', () => {
  const b = box();
  assert.equal(b.runPre({ trigger: 'auto', agent_id: 'sub-1' }).status, 0);
  assert.equal(b.events().length, 0);
  const r = spawnSync(process.execPath, [COST, '--events', b.eventsPath, '--json'], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(r.stdout), []);
});

// Numbers observed in real compact_boundary records (Claude Code 2.1.358).
function boundaryLine(b, meta, ts = new Date().toISOString()) {
  fs.appendFileSync(b.tp, JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: ts, compactMetadata: { trigger: 'auto', cumulativeDroppedTokens: 285674, ...meta } }) + '\n');
}

for (const durationMs of [27, 886904]) {
  test(`unpaired end keeps the boundary record values, marked as such (durationMs ${durationMs})`, () => {
    const b = box();
    boundaryLine(b, { preTokens: 318566, postTokens: 32892, durationMs });
    assert.equal(b.runStart().status, 0);
    const end = b.events()[0];
    assert.equal(end.unpaired, true);
    assert.equal(end.post_context_tokens, 32892);
    assert.equal(end.boundary_pre_tokens, 318566);
    assert.equal(end.boundary_duration_ms, durationMs);
    const json = spawnSync(process.execPath, [COST, '--events', b.eventsPath, '--json'], { encoding: 'utf8' });
    const row = JSON.parse(json.stdout)[0];
    assert.equal(row.unpaired, true);
    assert.equal(row.minutes, null, 'hook-measured minutes need a pair');
    assert.equal(row.boundary_pre_tokens, 318566);
    assert.equal(row.boundary_duration_ms, durationMs);
    const text = spawnSync(process.execPath, [COST, '--events', b.eventsPath], { encoding: 'utf8' });
    const [head, line] = text.stdout.trim().split('\n').map((l) => l.split('\t'));
    assert.equal(line[head.indexOf('unpaired')], 'true');
    assert.equal(line[head.indexOf('boundary_pre_tokens')], '318566');
    assert.equal(line[head.indexOf('boundary_duration_ms')], String(durationMs));
    assert.equal(line[head.indexOf('minutes')], '-');
  });
}

test('unpaired end ignores a boundary left over from an earlier compaction', () => {
  const b = box();
  boundaryLine(b, { preTokens: 318566, postTokens: 32892, durationMs: 27 }, new Date(Date.now() - 3600 * 1000).toISOString());
  assert.equal(b.runStart().status, 0);
  const end = b.events()[0];
  assert.equal(end.unpaired, true);
  assert.equal(end.post_context_tokens, null);
  assert.equal(end.boundary_pre_tokens, null);
  assert.equal(end.boundary_duration_ms, null);
});

test('paired rows are not marked unpaired; a start with no end is', () => {
  const b = box();
  assert.equal(b.runPre({ trigger: 'auto' }).status, 0);
  const rows = () => JSON.parse(spawnSync(process.execPath, [COST, '--events', b.eventsPath, '--json'], { encoding: 'utf8' }).stdout);
  assert.equal(rows()[0].unpaired, true);
  boundaryLine(b, { preTokens: 318566, postTokens: 32892, durationMs: 27 });
  assert.equal(b.runStart().status, 0);
  assert.equal(rows()[0].unpaired, false);
  assert.equal(rows()[0].post_context_tokens, 32892);
  assert.ok(!('unpaired' in b.events()[1]));
});
