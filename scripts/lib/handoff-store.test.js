'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const store = require('./handoff-store.js');
const { mkTestTmp } = require('./test-tmp');

function sandbox() {
  const root = mkTestTmp('ho-store-');
  return { root, env: { ...process.env, AUTOPILOT_HANDOFF_ROOT: root }, dir: (s) => path.join(root, s) };
}
const mk = (note) => () => ({ text: `body ${note ? '## 模型段\nn' : 'auto'}\n`, has_model_note: !!note, open_ids: [], summary: 's' });
const put = (sb, extra = {}) => store.commit({ seat: 'pm--claude', trigger: 'manual', env: sb.env, build: mk(false), ...extra });

test('seat names: only [A-Za-z0-9._-]+, no ..', () => {
  for (const bad of ['', 'a/b', '..', 'a..b', 'a b', '../x']) assert.strictEqual(store.validSeat(bad), false, bad);
  assert.strictEqual(store.validSeat('pm--claude'), true);
  assert.strictEqual(store.validSeat('lane.x_1'), true);
});

test('commit writes file, pointers, index; modes 0700/0600; name pattern', () => {
  const sb = sandbox();
  const r = put(sb, { session_id: 'S1' });
  assert.ok(r.ok);
  const d = sb.dir('pm--claude');
  assert.match(r.file, /^000001-\d{8}T\d{6}Z-manual\.md$/);
  assert.strictEqual(fs.readFileSync(path.join(d, 'LATEST'), 'utf8').trim(), r.file);
  assert.strictEqual(fs.existsSync(path.join(d, 'LATEST_WITH_NOTE')), false);
  const row = JSON.parse(fs.readFileSync(path.join(d, 'index.jsonl'), 'utf8'));
  for (const k of ['file', 'ts', 'seq', 'trigger', 'session_id', 'sha16', 'bytes', 'has_model_note', 'open_ids', 'summary']) assert.ok(k in row, k);
  assert.strictEqual(row.sha16, store.sha16(fs.readFileSync(path.join(d, r.file))));
  assert.strictEqual(fs.statSync(d).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(path.join(d, r.file)).mode & 0o777, 0o600);
});

test('expected_prev_seq mismatch is refused; match is accepted', () => {
  const sb = sandbox();
  assert.ok(put(sb, { expected_prev_seq: 0 }).ok);
  const bad = put(sb, { expected_prev_seq: 0 });
  assert.strictEqual(bad.error, 'stale_prev_seq');
  assert.strictEqual(bad.current_seq, 1);
  assert.ok(put(sb, { expected_prev_seq: 1 }).ok);
});

test('event_id is idempotent: the retry returns the original and writes nothing', () => {
  const sb = sandbox();
  const a = put(sb, { event_id: 'E1' });
  const b = put(sb, { event_id: 'E1' });
  assert.strictEqual(b.duplicate, true);
  assert.strictEqual(b.file, a.file);
  assert.strictEqual(store.readIndex(sb.dir('pm--claude')).length, 1);
});

test('over 12KB fails to write and leaves no file', () => {
  const sb = sandbox();
  const r = store.commit({ seat: 's', trigger: 'manual', env: sb.env, build: () => ({ text: 'x'.repeat(store.MAX_BYTES + 1), has_model_note: false }) });
  assert.strictEqual(r.error, 'too_large');
  assert.deepStrictEqual(fs.readdirSync(sb.dir('s')).filter((f) => f.endsWith('.md')), []);
});

test('retention counts separately; LATEST_WITH_NOTE is never rotated (bad way 6)', () => {
  const sb = sandbox();
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const at = (i) => new Date(t0 + i * 1000);
  const first = store.commit({ seat: 's', trigger: 'manual', env: sb.env, now: at(0), build: mk(true) });
  for (let i = 1; i <= 25; i++) store.commit({ seat: 's', trigger: 'precompact', env: sb.env, now: at(i), build: mk(false) });
  const d = sb.dir('s');
  const rows = store.readIndex(d);
  // auto-only files are cut to 10 without evicting the single note file, which stays pointed at
  assert.strictEqual(rows.filter((r) => !r.has_model_note).length, 10);
  assert.ok(rows.some((r) => r.file === first.file));
  assert.strictEqual(store.readPointer(d, 'LATEST_WITH_NOTE'), first.file);
  assert.ok(fs.existsSync(path.join(d, first.file)));
  assert.strictEqual(fs.readdirSync(path.join(d, 'archive', '202601')).length, 15);
});

test('notes: newest 30 or younger than 14 days, the wider one wins', () => {
  const sb = sandbox();
  const day = 24 * 3600 * 1000;
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  for (let i = 0; i < 33; i++) store.commit({ seat: 's', trigger: 'manual', env: sb.env, now: new Date(t0 + i * 1000), build: mk(true) });
  assert.strictEqual(store.readIndex(sb.dir('s')).length, 33); // all within 14 days: nothing rotates
  const last = store.commit({ seat: 's', trigger: 'manual', env: sb.env, now: new Date(t0 + 40 * day), build: mk(true) });
  const rows = store.readIndex(sb.dir('s'));
  assert.strictEqual(rows.length, 30); // 34 notes, the 4 oldest are past both limits
  assert.strictEqual(store.readPointer(sb.dir('s'), 'LATEST_WITH_NOTE'), last.file);
});

test('a file LATEST_WITH_NOTE points at is never rotated, even past every limit (bad way 6)', () => {
  const sb = sandbox();
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const first = store.commit({ seat: 's', trigger: 'manual', env: sb.env, now: new Date(t0), build: mk(false) });
  fs.writeFileSync(path.join(sb.dir('s'), 'LATEST_WITH_NOTE'), `${first.file}\n`); // pointer repaired onto an old file
  for (let i = 1; i <= 15; i++) store.commit({ seat: 's', trigger: 'precompact', env: sb.env, now: new Date(t0 + i * 1000), build: mk(false) });
  assert.ok(fs.existsSync(path.join(sb.dir('s'), first.file)));
  assert.ok(store.readIndex(sb.dir('s')).some((r) => r.file === first.file));
});

function child(sb, id, n, expected) {
  const code = `const s=require(${JSON.stringify(path.join(__dirname, 'handoff-store.js'))});
    const out=[];for(let i=0;i<${n};i++){out.push(s.commit({seat:'s',trigger:'manual',event_id:'${id}'+i,${expected === undefined ? '' : `expected_prev_seq:${expected},`}build:c=>({text:'seq '+c.seq+'\\n',has_model_note:true})}));}
    process.stdout.write(JSON.stringify(out));`;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['-e', code], { env: sb.env });
    let o = '';
    p.stdout.on('data', (b) => { o += b; });
    p.on('close', () => resolve(JSON.parse(o)));
  });
}

test('two processes committing at once keep pointers and index consistent (bad way 7)', async () => {
  const sb = sandbox();
  const [a, b] = await Promise.all([child(sb, 'A', 8), child(sb, 'B', 8)]);
  assert.ok([...a, ...b].every((r) => r.ok), JSON.stringify([...a, ...b].filter((r) => !r.ok)));
  const d = sb.dir('s');
  const rows = store.readIndex(d);
  assert.deepStrictEqual(rows.map((r) => r.seq), Array.from({ length: 16 }, (_, i) => i + 1));
  assert.strictEqual(store.readPointer(d, 'LATEST'), rows[15].file);
  assert.strictEqual(store.readPointer(d, 'LATEST_WITH_NOTE'), rows[15].file);
  for (const r of rows) assert.strictEqual(fs.readFileSync(path.join(d, r.file), 'utf8'), `seq ${r.seq}\n`);
  assert.strictEqual(fs.existsSync(path.join(d, '.lock')), false);
});

test('two processes with the same expected_prev_seq: exactly one wins', async () => {
  const sb = sandbox();
  const [a, b] = await Promise.all([child(sb, 'A', 1, 0), child(sb, 'B', 1, 0)]);
  const all = [...a, ...b];
  assert.strictEqual(all.filter((r) => r.ok).length, 1);
  assert.strictEqual(all.filter((r) => r.error === 'stale_prev_seq').length, 1);
  assert.strictEqual(store.readIndex(sb.dir('s')).length, 1);
});

test('a stale lock (older than 30 s) is taken over', () => {
  const sb = sandbox();
  put(sb);
  const lock = path.join(sb.dir('pm--claude'), '.lock');
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  assert.ok(put(sb).ok);
});
