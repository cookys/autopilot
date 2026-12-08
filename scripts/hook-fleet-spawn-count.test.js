#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

test('measurement reports both events for both seats with the recorded argv', () => {
  const output = execFileSync(process.execPath, [path.join(__dirname, 'hook-fleet-spawn-count.js'), '--json'], { encoding: 'utf8', timeout: 30000 });
  const rows = output.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => [r.seat, r.event]), ['pm--claude', 'autopilot--claude'].flatMap(seat =>
    ['Stop', 'UserPromptSubmit'].map(event => [seat, event])));
  for (const r of rows) assert.equal(r.spawns, r.argv.length);
  assert.equal(rows[0].spawns, 2, "PM Stop keeps both baseline fleet reads");
  assert.equal(rows[2].spawns, 0, "non-PM Stop calls neither PM gate fleet reader");
});
