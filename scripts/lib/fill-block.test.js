'use strict';
require('./test-tmp').isolateTmp('fb-');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseFillBlock, latestFromTranscript, ceilingOf } = require('./fill-block.js');

const A = '01M8YECCBY1D3TY3K26JRCZN6H';
const B = '01M8Y8GKCFXJHMBFXR7V7QAZR3';
const OK = `wake\n[fill] seat=autopilot--claude startable=2 pool_reading=ok five_hour_pct=40\nfill: ${A} first title\nfill: ${B} second\n\ntail`;

test('parses header and fill lines in order', () => {
  const r = parseFillBlock(OK);
  assert.equal(r.seat, 'autopilot--claude');
  assert.equal(r.startable, 2);
  assert.equal(r.five_hour_pct, 40);
  assert.deepEqual(r.tasks.map((t) => t.task_id), [A, B]);
  assert.equal(r.tasks[0].title, 'first title');
  assert.equal(ceilingOf(r), 2);
});

test('no block -> null, no ceiling', () => {
  assert.equal(parseFillBlock('just a wake brief'), null);
  assert.equal(ceilingOf(null), null);
});

test('braked=pool_85 -> no tasks, no ceiling', () => {
  const r = parseFillBlock(`[fill] seat=x startable=5 braked=pool_85\nfill: ${A} ignored`);
  assert.equal(r.braked, true);
  assert.deepEqual(r.tasks, []);
  assert.equal(ceilingOf(r), null);
});

test('pool_reading=missing and five_hour_pct=- still parse', () => {
  const r = parseFillBlock(`[fill] seat=x startable=1 pool_reading=missing five_hour_pct=-\nfill: ${A} t`);
  assert.equal(r.pool_reading, 'missing');
  assert.equal(r.five_hour_pct, null);
  assert.equal(ceilingOf(r), 1);
});

test('malformed lines ignored, malformed header -> null', () => {
  const r = parseFillBlock(`[fill] seat=x startable=3\nfill: SHORT bad\nfill: ${A}\nfill: ${A} dup\nfill: ${B} ok`);
  assert.deepEqual(r.tasks.map((t) => t.task_id), [A, B]);
  assert.equal(parseFillBlock('[fill] seat=x startable=many\nfill: ' + A), null);
  assert.equal(parseFillBlock('[fill] startable=1\nfill: ' + A), null);
});

test('transcript: fresh block found, stale or absent -> null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fillblk-'));
  const f = path.join(dir, 't.jsonl');
  const now = Date.parse('2026-12-04T10:00:00Z');
  const row = (ts, text) => JSON.stringify({ timestamp: ts, message: { content: [{ type: 'text', text }] } });
  fs.writeFileSync(f, `${row('2026-12-04T09:50:00Z', OK)}\n${row('2026-12-04T09:55:00Z', 'other')}\n`);
  assert.equal(latestFromTranscript(f, { now }).tasks.length, 2);
  assert.equal(latestFromTranscript(f, { now: now + 3600e3 }), null);
  fs.writeFileSync(f, `${row('2026-12-04T09:55:00Z', 'other')}\n`);
  assert.equal(latestFromTranscript(f, { now }), null);
  assert.equal(latestFromTranscript(path.join(dir, 'missing'), { now }), null);
});

test('CLI claim hands out each listed id once, oldest first, then fails', () => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fillclaim-'));
  const f = path.join(dir, 'brief.txt');
  fs.writeFileSync(f, OK);
  const run = () => spawnSync(process.execPath, [path.join(__dirname, 'fill-block.js'), 'claim', f], { encoding: 'utf8' });
  assert.equal(run().stdout.trim(), A);
  assert.equal(run().stdout.trim(), B);
  assert.equal(run().status, 1);
  fs.writeFileSync(f, 'no block here');
  assert.equal(run().status, 1);
});
