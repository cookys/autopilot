'use strict';
// engine-qualify-seat-preview-argv.test.js — seat-preview must keep argv[0]
// when --role is also passed. Fleet-Task 01MAC3914AHBHSPDR3QZWADZG0.
// Run: node --test scripts/engine-qualify-seat-preview-argv.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const QUALIFY = path.join(__dirname, 'engine-qualify.js');
const SEAT = path.join(__dirname, '..', 'references', 'qualification-seats', 'glimmer-1.5', 'implementer.json');

function runQualify(args) {
  return spawnSync(process.execPath, [QUALIFY, ...args], {
    encoding: 'utf8',
    timeout: 30000,
  });
}

test('seat-preview --role implementer --model glimmer-1.5 parses as seat-preview', () => {
  const res = runQualify(['seat-preview', '--role', 'implementer', '--model', 'glimmer-1.5']);
  const err = `${res.stderr || ''}${res.stdout || ''}`;
  assert.doesNotMatch(err, /unknown argument: seat-preview/);
  assert.doesNotMatch(err, /unknown subcommand: implementer/);
  assert.doesNotMatch(err, /unknown argument: --role/);
  assert.equal(res.status, 2, err.slice(0, 400));
  assert.match(res.stderr, /--seat-file is required/);
});

test('seat-preview with glimmer seat file, --role, and --model exits 0', () => {
  const res = runQualify([
    'seat-preview',
    '--seat-file', SEAT,
    '--role', 'implementer',
    '--model', 'glimmer-1.5',
  ]);
  assert.equal(res.status, 0, res.stderr);
  const doc = JSON.parse(res.stdout.trim());
  assert.equal(doc.role, 'implementer');
  assert.equal(doc.argv.model, 'glimmer-1.5');
  assert.equal(doc.argv.engine, 'glimmer-1.5');
});

test('role-flag-first implementer --help still rewrites and exits 0', () => {
  const res = runQualify(['--role', 'implementer', '--help']);
  assert.equal(res.status, 0, res.stderr);
});

test('negative control: rewriteRoleFlagsFirst only hoists when argv[0] is a non-help flag', () => {
  const src = fs.readFileSync(QUALIFY, 'utf8');
  assert.match(
    src,
    /if \(!first\.startsWith\('-'\) \|\| first === '--help' \|\| first === '-h'\)/,
    'live engine-qualify.js must keep the seat-preview argv[0] guard',
  );
});
