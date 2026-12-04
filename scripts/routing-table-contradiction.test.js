'use strict';

/**
 * Contradiction test: routing-table.json `roles.implementer` (model, mode)
 * must match references/model-routing.md Default Routing Table's implementer row,
 * with a negative-control test verifying drift detection catches mismatches.
 * Run: node --test scripts/routing-table-contradiction.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseDefaultTable, checkDrift } = require('./check-routing-table-drift.js');

const ROOT = path.resolve(__dirname, '..');
const MD_PATH = path.join(ROOT, 'references', 'model-routing.md');
const TABLE_PATH = path.join(__dirname, 'lib', 'routing-table.json');

test('routing-table.json roles.implementer matches references/model-routing.md', () => {
  const table = JSON.parse(fs.readFileSync(TABLE_PATH, 'utf8'));
  const impl = table.roles && table.roles.implementer;
  assert.ok(impl, 'routing-table.json must define roles.implementer');

  const mdRows = parseDefaultTable(fs.readFileSync(MD_PATH, 'utf8'));
  const mdImpl = mdRows.find((r) => r.role === 'implementer');
  assert.ok(mdImpl, 'references/model-routing.md must have an implementer row');

  assert.equal(impl.model, mdImpl.model, 'implementer model must match');
  assert.equal(impl.mode, mdImpl.mode, 'implementer mode must match');
  assert.deepEqual(checkDrift(MD_PATH, TABLE_PATH), [], 'checkDrift should report no errors');
});

test('negative control: mutating roles.implementer.model triggers drift error', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-contradiction-'));
  try {
    const tmpTable = path.join(tmpDir, 'routing-table.json');
    const table = JSON.parse(fs.readFileSync(TABLE_PATH, 'utf8'));
    table.roles.implementer.model = '__mutated_model__';
    fs.writeFileSync(tmpTable, JSON.stringify(table, null, 2));

    const errors = checkDrift(MD_PATH, tmpTable);
    assert.ok(errors.length > 0, 'checkDrift must fail when implementer model diverges');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
