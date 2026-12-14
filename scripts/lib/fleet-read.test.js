'use strict';
// fleet-read.test.js — the shared seat-read contract: a cut (incomplete) envelope is NEVER an
// empty list. The frozen fleet status-envelope contract (fleet repo docs/status-envelope.md) puts
// `complete` at the TOP LEVEL of the `fleet tasks --json --envelope` document, and exit 3/4 means
// "unknown"; fleet-read.js must refuse an incomplete document instead of returning its partial
// rows. Fail-closed: a flat document must carry complete === true — a missing or non-boolean
// complete is NOT a complete list (e.g. {"truncated":true} with no complete field); the legacy
// nested complete === true is a fallback ONLY when the top-level field is absent.
// Sandbox HOME/TMPDIR point at <repo>/.t; the fake fleet is a shell stub.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const LIB = path.join(__dirname, 'fleet-read.js');
const SBX = path.join(REPO, '.t', 'fleet-read-test');
const TMP = path.join(SBX, 'tmp');
fs.mkdirSync(TMP, { recursive: true });

function tempDir() {
  return fs.mkdtempSync(path.join(TMP, 'fr-'));
}

// A fake fleet whose `tasks --assignee` cats the given document and exits with the given code.
function fakeFleet(dir, doc, code, name = 'fake-fleet.sh') {
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!/bin/bash\ncat <<'FLEETDOC'\n${JSON.stringify(doc)}\nFLEETDOC\nexit ${code}\n`, { mode: 0o755 });
  return bin;
}

function readTasks(bin, dir) {
  const r = spawnSync(process.execPath, ['-e', `
    const lib = require(${JSON.stringify(LIB)});
    process.stdout.write(JSON.stringify(lib.readTasks(${JSON.stringify(bin)}, 'tw/courier/member')));
  `], { encoding: 'utf8', timeout: 30000, env: { ...process.env, HOME: dir, TMPDIR: dir } });
  assert.strictEqual(r.status, 0, `lib crashed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

// The live fleet shape: `complete` at the top level, rows under `tasks` (docs/status-envelope.md).
const flatIncomplete = { schema_version: 1, complete: false, truncated: true, rows_loaded: 1, source: 'hub', tasks: [{ task_id: 'X', state: 'running' }] };

// (1) NEGATIVE CONTROL: the fix removed, a flat complete:false read comes back ok:true with the
// cut rows — the assertion on ok:false is what turns red. Kept as a live assertion on the shipped
// lib: if someone reverts the flat-leg check, this test fails.
test('(1) negative control: a flat incomplete envelope (complete:false) is refused, never an empty list', () => {
  const dir = tempDir();
  try {
    const bin = fakeFleet(dir, flatIncomplete, 0);
    const out = readTasks(bin, dir);
    assert.strictEqual(out.ok, false, `flat complete:false must be refused, got ok:true: ${JSON.stringify(out)}`);
    assert.strictEqual(out.code, 3, `refusal must carry exit code 3, got: ${JSON.stringify(out)}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, { timeout: 60000 });

test('(2) flat complete:true is accepted with its rows', () => {
  const dir = tempDir();
  try {
    const doc = { schema_version: 1, complete: true, truncated: false, rows_loaded: 1, source: 'hub', tasks: [{ task_id: 'X', state: 'running' }] };
    const bin = fakeFleet(dir, doc, 0);
    const out = readTasks(bin, dir);
    assert.strictEqual(out.ok, true, `flat complete:true must be accepted: ${JSON.stringify(out)}`);
    assert.strictEqual(out.tasks.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, { timeout: 60000 });

test('(3) legacy nested envelope still accepted; nested complete:false still refused', () => {
  const dir = tempDir();
  try {
    const ok = fakeFleet(dir, { envelope: { complete: true }, tasks: [{ task_id: 'X' }] }, 0, 'ok-fleet.sh');
    const bad = fakeFleet(dir, { envelope: { complete: false }, tasks: [] }, 0, 'bad-fleet.sh');
    assert.strictEqual(readTasks(ok, dir).ok, true, 'nested complete:true must stay accepted');
    assert.strictEqual(readTasks(bad, dir).ok, false, 'nested complete:false must stay refused');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, { timeout: 60000 });

// (4) The review block point: a document that merely LOOKS complete (truncated:true, rows loaded)
// but never asserts complete === true must be refused. A missing or non-boolean complete is not a
// complete list; returning its rows as authoritative hands a reconciler a partial disposition
// table.
test('(4) flat documents missing complete (or non-boolean) are refused — truncated:true is not completeness', () => {
  const dir = tempDir();
  try {
    const cases = [
      { doc: { schema_version: 1, truncated: true, tasks: [{ task_id: 'X' }] }, label: 'no complete field' },
      { doc: { schema_version: 1, complete: 'yes', tasks: [{ task_id: 'X' }] }, label: 'complete not boolean' },
    ];
    for (const { doc, label } of cases) {
      const bin = fakeFleet(dir, doc, 0);
      const out = readTasks(bin, dir);
      assert.strictEqual(out.ok, false, `${label}: must be refused, got ok:true: ${JSON.stringify(out)}`);
      assert.strictEqual(out.code, 3, `${label}: refusal must carry exit code 3, got: ${JSON.stringify(out)}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, { timeout: 60000 });

// (5) The nested fallback only applies when the top-level field is absent: with a present-but-
// not-true top-level complete, a nested envelope.complete:true may NOT rescue the document.
test('(5) present top-level complete:false is refused even when a nested envelope claims complete:true', () => {
  const dir = tempDir();
  try {
    const bin = fakeFleet(dir, { complete: false, envelope: { complete: true }, tasks: [{ task_id: 'X' }] }, 0);
    const out = readTasks(bin, dir);
    assert.strictEqual(out.ok, false, `top-level complete:false with nested complete:true must be refused: ${JSON.stringify(out)}`);
    assert.strictEqual(out.code, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, { timeout: 60000 });