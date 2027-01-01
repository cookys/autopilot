'use strict';
require('./test-tmp').isolateTmp('chf-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const h = require('./compaction-handoff.js');

test('fit-fleet-budget-inverted: remaining bytes shrink, later rows stop', () => {
  const line = `01M7TTT0000000000000000000 running ${'W'.repeat(80)}`;
  const rows = Array.from({ length: 8 }, () => line);
  const one = Buffer.byteLength(line);
  const kept = h.selectOpenTaskLines(rows, one * 2 + 1);
  assert.strictEqual(kept.keep.length, 2);
  assert.strictEqual(kept.omitted, 6);
});

test('open-part-trailer-reclassified: "... N more" is not an open-task row', () => {
  const row = '01M7TTT0000000000000000001 running title';
  const lines = [row, '... 4 more', row];
  const first = h.selectOpenTaskLines(lines, 10_000);
  assert.strictEqual(first.keep.length, 2);
  assert.strictEqual(first.omitted, 0);
  const again = h.selectOpenTaskLines([...first.keep, `... ${first.omitted} more`], 10_000);
  assert.strictEqual(again.keep.length, 2);
  assert.strictEqual(again.omitted, 0);
});

test('pm-tracker-ignores-deadline: no time left does not spawn and is not a 10s timeout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-dead-'));
  const flag = path.join(dir, 'called');
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh\ntouch ${flag}\nexit 0\n`, { mode: 0o755 });
  const text = h.followupListAddon(Date.now() - 50, { env: { FLEET_BIN: bin, HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin' } });
  assert.match(text, /讀取失敗：handoff deadline reached/);
  assert.ok(!fs.existsSync(flag));
  const timeoutMs = h.followupTimeoutMs(Date.now() + 2500);
  assert.ok(timeoutMs > 0 && timeoutMs <= 2500);
  assert.notStrictEqual(timeoutMs, 10000);
});

test('followup-listmin-under-reserves: listMin covers the smallest non-empty clipped line', () => {
  const src = fs.readFileSync(path.join(__dirname, 'compaction-handoff.js'), 'utf8');
  assert.match(
    src,
    /const listMin = listFull \? Math\.min\(Buffer\.byteLength\(listFull\), Buffer\.byteLength\('### 未結清單\\n其餘 99 列：node scripts\/followup-list\.js\\n'\)\) : 0;/,
  );
  const oldReserve = Buffer.byteLength('### 未結清單\n其餘 0 張\n');
  const smallest = Buffer.byteLength('### 未結清單\n其餘 1 列：node scripts/followup-list.js\n');
  const reserved = Buffer.byteLength('### 未結清單\n其餘 99 列：node scripts/followup-list.js\n');
  assert.ok(oldReserve < smallest);
  assert.ok(reserved >= smallest);
  assert.ok(oldReserve >= 30 && oldReserve <= 61);
});

test('model-room-reinflation: scaled retry caps the list under the model-note floor', () => {
  const cap = h.followupReservedCap({
    reservedCap: 2760,
    bodyCap: 6900,
    tableReserve: 0,
    modelRoomMin: 1800,
    fixed: 2000,
    floorReserve: 900,
    scaled: true,
  });
  assert.ok(cap < 2760);
  assert.strictEqual(cap, Math.min(2760, 6900 - 1800 - 2000 - 900));
  const full = h.followupReservedCap({
    reservedCap: 2760, bodyCap: 6900, tableReserve: 0, modelRoomMin: 1800, fixed: 2000, floorReserve: 900, scaled: false,
  });
  assert.strictEqual(full, 2760);
});
