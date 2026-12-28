'use strict';
// resumebg1: the background.json sidecar every clear trip writes beside the handoff, and the
// FLEET_RESUME_CACHE that a 查單 read serves as status `cached` when the live read is unavailable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('./lib/handoff-store.js');
const { backgroundJsonItems } = require('../hooks/lib/seat-auto-restart.js');

const PAYLOAD = {
  background_tasks: [
    { id: 'sh1', type: 'shell', status: 'running', description: 'build the world' },
    { id: 'sh2', type: 'bash', status: 'running', description: 'run the suite' },
    { id: 'ag1', type: 'subagent', status: 'running', description: 'review the diff' },
    { id: 'sh3', type: 'shell', status: 'completed', description: 'already done' },
  ],
  session_crons: [{ id: 'cr1', prompt: 'hourly sweep' }],
};
const EXPECTED_ITEMS = [
  { kind: 'shell', id: 'sh1', summary: 'build the world', survives_clear: true },
  { kind: 'shell', id: 'sh2', summary: 'run the suite', survives_clear: true },
  { kind: 'subagent', id: 'ag1', summary: 'review the diff', survives_clear: true },
  { kind: 'cron', id: 'cr1', summary: 'hourly sweep', survives_clear: false },
];

function tmp(envExtra = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'resumebg1-'));
  return { d, env: { ...process.env, ...envExtra, AUTOPILOT_HANDOFF_ROOT: path.join(d, 'root') } };
}

test('backgroundJsonItems: two shells, one subagent, one cron → four items with the right flags', () => {
  assert.deepEqual(backgroundJsonItems(PAYLOAD), EXPECTED_ITEMS);
});

test('backgroundJsonItems: finished rows and unknown types do not enter the list', () => {
  const items = backgroundJsonItems({
    background_tasks: [
      { id: 'sh1', type: 'shell', status: 'running', description: 'x' },
      { id: 'sh3', type: 'shell', status: 'failed', description: 'done' },
      { id: 'mon1', type: 'monitor', status: 'running', description: 'watch' },
      { id: 'bare1', status: 'running' },
    ],
  });
  assert.deepEqual(items, [{ kind: 'shell', id: 'sh1', summary: 'x', survives_clear: true }]);
});

test('backgroundJsonItems: payload without both fields → null (no fake empty list)', () => {
  assert.strictEqual(backgroundJsonItems({}), null);
  assert.strictEqual(backgroundJsonItems(null), null);
  assert.strictEqual(backgroundJsonItems({ session_id: 's' }), null);
});

test('backgroundJsonItems: empty arrays present → a real empty list', () => {
  assert.deepEqual(backgroundJsonItems({ background_tasks: [], session_crons: [] }), []);
  assert.deepEqual(backgroundJsonItems({ session_crons: [] }), []);
});

test('backgroundJsonItems: summary is capped at 200 chars', () => {
  const long = 'y'.repeat(300);
  const items = backgroundJsonItems({ background_tasks: [{ id: 'sh1', type: 'shell', status: 'running', description: long }] });
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].summary.length, 200);
  assert.ok(!items[0].summary.includes('y'.repeat(201)));
});

test('writeBackgroundJson: atomic 0600 file in the seat handoff dir with the schema-1 shape', () => {
  const { d, env } = tmp();
  try {
    const ok = store.writeBackgroundJson('pm--claude', null, { sessionId: 'sid9', items: EXPECTED_ITEMS }, env);
    assert.strictEqual(ok, true);
    const file = path.join(d, 'root', 'pm--claude', 'background.json');
    assert.ok(fs.existsSync(file));
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(v.schema_version, 1);
    assert.strictEqual(v.seat, 'pm--claude');
    assert.strictEqual(v.session_id, 'sid9');
    assert.ok(Date.parse(v.written_at), 'written_at is ISO time');
    assert.deepEqual(v.items, EXPECTED_ITEMS);
    // no stray temp file after the rename
    assert.deepEqual(fs.readdirSync(path.join(d, 'root', 'pm--claude')).filter((n) => n.includes('.tmp.')), []);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('writeBackgroundJson: missing payload fields → "items":null in the file, session_id may be null', () => {
  const { d, env } = tmp();
  try {
    const file = path.join(d, 'root', 'pm--claude', 'background.json');
    assert.strictEqual(store.writeBackgroundJson('pm--claude', null, { sessionId: null, items: backgroundJsonItems({}) }, env), true);
    const raw = fs.readFileSync(file, 'utf8');
    assert.match(raw, /"items":null/);
    assert.strictEqual(JSON.parse(raw).session_id, null);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('writeBackgroundJson: a write failure never throws (the clear must not be held)', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'resumebg1-'));
  try {
    const rootFile = path.join(d, 'root');
    fs.writeFileSync(rootFile, 'a file, not a dir');
    const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: rootFile };
    assert.doesNotThrow(() => {
      assert.strictEqual(store.writeBackgroundJson('pm--claude', null, { sessionId: 's', items: EXPECTED_ITEMS }, env), false);
    });
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('readBackgroundJson: round-trips schema 1 and rejects missing, corrupt, or foreign-schema files', () => {
  const { d, env } = tmp();
  try {
    const dir = path.join(d, 'root', 'pm--claude');
    fs.mkdirSync(dir, { recursive: true });
    assert.strictEqual(store.readBackgroundJson(dir), null);
    const p = path.join(dir, 'background.json');
    fs.writeFileSync(p, '{broken');
    assert.strictEqual(store.readBackgroundJson(dir), null);
    fs.writeFileSync(p, JSON.stringify({ schema_version: 2, seat: 'pm--claude', session_id: null, written_at: new Date().toISOString(), items: null }));
    assert.strictEqual(store.readBackgroundJson(dir), null);
    store.writeBackgroundJson('pm--claude', null, { sessionId: 's', items: EXPECTED_ITEMS }, env);
    const v = store.readBackgroundJson(dir);
    assert.strictEqual(v.schema_version, 1);
    assert.deepEqual(v.items, EXPECTED_ITEMS);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('resume cache: a successful read stores stdout plus its original time; unreadable dirs never throw', () => {
  const { d, env } = tmp();
  try {
    const dir = path.join(d, 'root', 'pm--claude');
    fs.mkdirSync(dir, { recursive: true });
    assert.strictEqual(store.readResumeCache('pm--claude', null, env), null);
    assert.strictEqual(store.writeResumeCache('pm--claude', null, 'IN_FLIGHT (1)\n  01M8Q7AVS0DF2PRNWNXBK7J5H8 working x\n', env), true);
    const c = store.readResumeCache('pm--claude', null, env);
    assert.ok(c && Number.isFinite(c.at));
    assert.ok(Date.parse(c.observed_at), 'observed_at is the original read time');
    assert.match(c.stdout, /01M8Q7AVS0DF2PRNWNXBK7J5H8/);
    assert.strictEqual(fs.statSync(path.join(dir, 'FLEET_RESUME_CACHE.json')).mode & 0o777, 0o600);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'resumebg1-'));
  try {
    const rootFile = path.join(d2, 'root');
    fs.writeFileSync(rootFile, 'a file, not a dir');
    const env2 = { ...process.env, AUTOPILOT_HANDOFF_ROOT: rootFile };
    assert.doesNotThrow(() => {
      assert.strictEqual(store.writeResumeCache('pm--claude', null, 'x', env2), false);
      assert.strictEqual(store.readResumeCache('pm--claude', null, env2), null);
    });
  } finally { fs.rmSync(d2, { recursive: true, force: true }); }
});
