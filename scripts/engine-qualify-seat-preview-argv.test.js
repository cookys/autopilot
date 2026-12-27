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

// The glimmer seat file carries runner: "local", which engine-qualify derives
// --runner-version from by probing the `claude` binary on PATH
// (scripts/lib/runner-binary.js: RUNNER_VERSION_BINARY.local = 'claude',
// resolveBinaryPath searches PATH only for this runner — no HOME fallback).
// On a host without that binary the derivation correctly fails closed with
// exit 2 (`--runner-version could not be derived: missing_binary`), so this
// case cannot pass there; skip it (not a pass) instead of going red, while
// the argv-parsing cases below still run. This mirrors the product's own
// PATH-only lookup; it does not read HOME or any process environment dump.
function claudeOnPath() {
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'claude');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return true;
    } catch { /* keep scanning */ }
  }
  return false;
}

test('seat-preview with glimmer seat file, --role, and --model exits 0', (t) => {
  if (!claudeOnPath()) {
    t.skip('claude binary not on PATH: runner-version derivation for runner local fails closed (missing_binary, exit 2); not a pass');
    return;
  }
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
