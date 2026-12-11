#!/usr/bin/env node
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'compact-reinject-measure.js');
const BASELINE = path.join(__dirname, 'lib', 'compact-reinject-baseline.json');

function runJson() {
  const res = spawnSync(process.execPath, [SCRIPT, '--json', '--fixture', 'realistic'], {
    encoding: 'utf8',
    timeout: 280000,
    cwd: path.resolve(__dirname, '..'),
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

describe('compact-reinject-measure', () => {
  const report = runJson();
  const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));

  it('prints one row per hook plus totals', () => {
    assert.equal(report.source, 'compact');
    assert.equal(report.fixture, 'realistic');
    assert.ok(Array.isArray(report.hooks) && report.hooks.length >= 1);
    for (const row of report.hooks) {
      assert.equal(typeof row.event, 'string');
      assert.equal(typeof row.hook, 'string');
      assert.equal(typeof row.bytes, 'number');
      assert.equal(typeof row.tokens, 'number');
      assert.equal(row.exit_code, 0, `${row.hook} exit ${row.exit_code}`);
      assert.equal(row.timed_out, false, `${row.hook} timed out`);
      assert.ok(row.kind === 'additionalContext' || row.kind === 'stdout');
    }
    for (const hook of ['session-start.js', 'state-checkpoint.js']) {
      const row = report.hooks.find((r) => r.hook === hook);
      assert.ok(row, hook);
      assert.ok(row.bytes > 0, `${hook} bytes ${row && row.bytes}`);
    }
    assert.equal(typeof report.total_bytes, 'number');
    assert.equal(typeof report.total_tokens, 'number');
  });

  it('totals equal the sum of the rows', () => {
    const bytes = report.hooks.reduce((n, row) => n + row.bytes, 0);
    const tokens = report.hooks.reduce((n, row) => n + row.tokens, 0);
    assert.equal(report.total_bytes, bytes);
    assert.equal(report.total_tokens, tokens);
    for (const row of report.hooks) assert.equal(row.tokens, row.bytes / 3.5);
  });

  it('stays under the pre-trim baseline by at least 40%', () => {
    assert.ok(report.total_bytes < baseline.total_bytes);
    assert.ok(report.total_tokens < baseline.total_tokens);
    assert.ok(report.total_bytes <= baseline.total_bytes * 0.6, `${report.total_bytes} vs ${baseline.total_bytes}`);
  });
});
