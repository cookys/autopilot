#!/usr/bin/env node
'use strict';
// Deleted hook fleet-quota-wait-guard must not remain in either gates-registry.
// Negative control: putting the residue row back is detected by the same id check.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const REGISTRIES = [
  path.join(ROOT, 'hooks', 'gates-registry.tsv'),
  path.join(ROOT, 'platforms', 'codex', 'plugin', 'hooks', 'gates-registry.tsv'),
];
const RESIDUE_ID = 'fleet-quota-wait-guard';
const RESIDUE_ROW = `${RESIDUE_ID}\tautopilot\t\t2026-12-19\t2027-01-02\t1\t0\tautopilot\thook\thooks/fleet-quota-wait-guard.js`;

function hasResidue(file) {
  return fs.readFileSync(file, 'utf8').includes(RESIDUE_ID);
}

test('both gates-registry copies omit deleted fleet-quota-wait-guard', () => {
  for (const file of REGISTRIES) {
    assert.equal(hasResidue(file), false, file);
  }
});

test('negative control: restoring the residue row is detected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gates-residue-'));
  try {
    const poisoned = path.join(dir, 'gates-registry.tsv');
    fs.writeFileSync(poisoned, `${fs.readFileSync(REGISTRIES[0], 'utf8').trimEnd()}\n${RESIDUE_ROW}\n`);
    assert.equal(hasResidue(poisoned), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
