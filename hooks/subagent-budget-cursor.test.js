'use strict';

// The parse cache of hooks/subagent-budget.js reads only what a transcript gained since the last call. Every result
// here is compared with `wholeRead`, an independent parse of the whole file. The mutant cases at the end remove one
// check each and must break that equality.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-cursor-'));
process.env.HOME = path.join(ROOT, 'home');
process.env.XDG_STATE_HOME = path.join(ROOT, 'state');
process.env.AUTOPILOT_LIVE_DIR = path.join(ROOT, 'live');
process.env.AUTOPILOT_STATE_DIR = path.join(ROOT, 'state', 'autopilot');
process.env.AUTOPILOT_HOOK_LOG = 'off';
for (const d of ['home', 'state', 'live']) fs.mkdirSync(path.join(ROOT, d), { recursive: true, mode: 0o700 });
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const HOOK = path.join(__dirname, 'subagent-budget.js');
const real = require('./subagent-budget.js');
const { parseAssistantTurns, costOf } = require('./cost-tracker-lib.js');
const { findTaskId } = require('../scripts/lib/fleet-task-ref.js');

const TICKET = '01M9V94HT5PSXH5PH9X1P428SF';
const FIELDS = ['size', 'briefLane', 'descLane', 'parent', 'depth', 'reviewer', 'ticket', 'n', 't', 'startMs', 'briefHash', 'produced'];
const ANCHOR_BYTES = 4 * 4096; // prefix and suffix, checked before the read and taken again after it

function wholeRead(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const recs = [];
  for (const line of raw.split('\n')) {
    try { const r = JSON.parse(line); if (r && typeof r === 'object') recs.push(r); } catch { /* not a record */ }
  }
  const user = recs.find((r) => r.type === 'user' && r.message);
  const head = user ? real.contentText(user.message.content) : '';
  const stamps = recs.map((r) => Date.parse(r.timestamp)).filter(Number.isFinite);
  const turns = parseAssistantTurns(raw);
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')); } catch { /* none */ }
  return {
    size: fs.statSync(file).size,
    briefLane: real.laneFromBrief(head),
    descLane: real.laneFromDescription(meta.description),
    parent: meta.parentAgentId || null,
    depth: meta.spawnDepth || null,
    reviewer: real.isReviewer(head),
    ticket: findTaskId(head),
    n: turns.length,
    t: turns.flatMap((x) => [x.ts === undefined ? null : x.ts, costOf(x)]),
    startMs: stamps.length ? Math.min(...stamps) : null,
    briefHash: crypto.createHash('sha256').update(head.trim()).digest('hex').slice(0, 16),
    produced: recs.some((r) => r.type === 'assistant' && Array.isArray(r.message.content)
      && r.message.content.some((p) => p.type === 'tool_use' && (p.name === 'Write' || /^git commit/.test((p.input && p.input.command) || '')))),
  };
}
const pick = (e) => Object.fromEntries(FIELDS.map((k) => [k, e[k]]));

let seq = 0;
function session() {
  const id = `s${++seq}`;
  const dir = path.join(ROOT, 'proj', id, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  return {
    file: path.join(dir, 'agent-a.jsonl'),
    cache: path.join(ROOT, 'live', 'subagent-budget', 'cache', `${id}.json`),
    payload: { session_id: id, transcript_path: path.join(ROOT, 'proj', `${id}.jsonl`) },
  };
}
function same(s, hook = real, label = '') {
  assert.deepEqual(pick(hook.collect(s.payload)['agent-a.jsonl']), wholeRead(s.file), label);
}
function reads(fn) {
  const { readSync, readFileSync } = fs;
  let bytes = 0;
  const whole = [];
  fs.readSync = (...a) => { const n = readSync(...a); bytes += n; return n; };
  fs.readFileSync = (f, ...a) => { whole.push(String(f)); return readFileSync(f, ...a); };
  try { fn(); } finally { fs.readSync = readSync; fs.readFileSync = readFileSync; }
  assert.deepEqual(whole.filter((f) => f.endsWith('agent-a.jsonl')), [], 'the transcript is never read with readFileSync');
  return bytes;
}

const at = (sec) => new Date(1790000000000 + sec * 1000).toISOString();
const J = (o) => `${JSON.stringify(o)}\n`;
const user = (text, sec) => J({ type: 'user', timestamp: at(sec), message: { role: 'user', content: text } });
function turn(id, sec, out, content = [{ type: 'text', text: '繼續處理' }], model = 'claude-opus-5-5') {
  return J({
    type: 'assistant', timestamp: sec === null ? undefined : at(sec), requestId: id ? `r-${id}` : undefined,
    message: { id: id || undefined, model, content, usage: { input_tokens: 1000, output_tokens: out, cache_read_input_tokens: 5000, cache_creation_input_tokens: 70 } },
  });
}
const bash = (command) => [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command } }];
const BRIEF = `Engine: opus | Role: hands | Lane: 甲\nLane: cursor-1\nFleet-Task: ${TICKET}\n把資料整理好`;
const HEAD = user(BRIEF, 50);
const LINES = [
  HEAD,
  turn('m1', 60, 10),
  turn('m1', 61, 900, bash('ls')), // same response, more output
  J({ type: 'user', timestamp: at(62), message: { content: [{ type: 'tool_result', content: '輸出'.repeat(300) }] } }),
  turn(null, 63, 20), // no message id: always its own turn
  'not json\n',
  '\n',
  turn('m2', 40, 30), // earlier than everything before it
  turn('m2', 65, 35, bash('git commit -m x')),
  turn('m3', null, 5, undefined, 'claude-haiku-4-5'),
];

test('appending in pieces gives the whole-read result at every step', () => {
  const all = Buffer.from(LINES.join(''));
  const cuts = new Set();
  let pos = 0;
  for (const line of LINES) {
    const len = Buffer.byteLength(line);
    // Behind the line, before its newline, in its middle, and on each byte around the middle (inside a CJK character).
    for (const c of [pos + len, pos + len - 1, pos + (len >> 1), pos + (len >> 1) + 1, pos + (len >> 1) + 2]) cuts.add(c);
    pos += len;
  }
  const s = session();
  fs.writeFileSync(s.file.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ description: 'Desc Lane', parentAgentId: 'p', spawnDepth: 2 }));
  let from = 0;
  for (const cut of [...cuts].filter((c) => c > Buffer.byteLength(HEAD)).sort((a, b) => a - b)) {
    fs.appendFileSync(s.file, all.subarray(from, cut));
    from = cut;
    same(s, real, `cut at ${cut}`);
  }
  assert.equal(from, all.length);
  const last = real.collect(s.payload)['agent-a.jsonl'];
  assert.deepEqual([last.n, last.produced, last.briefLane, last.ticket, last.startMs], [4, true, 'cursor-1', TICKET, 1790000040000]);
});

test('a transcript with only an unfinished first line still fails open, then recovers', () => {
  const s = session();
  fs.writeFileSync(s.file, HEAD.slice(0, 80));
  assert.throws(() => real.collect(s.payload), /corrupt transcript/);
  fs.writeFileSync(s.file, HEAD);
  same(s);
});

test('the brief may arrive after the first records', () => {
  const s = session();
  fs.writeFileSync(s.file, turn('m0', 1, 5));
  same(s);
  fs.appendFileSync(s.file, HEAD + turn('m1', 60, 10));
  same(s);
  fs.appendFileSync(s.file, user('Lane: later\n第二則', 70));
  same(s);
});

test('a complete last line without a newline is counted once, and re-read when text joins it', () => {
  const s = session();
  fs.writeFileSync(s.file, HEAD + turn(null, 60, 10).trimEnd());
  same(s);
  fs.appendFileSync(s.file, '\n');
  same(s);
  fs.appendFileSync(s.file, turn(null, 61, 11).trimEnd());
  same(s);
  fs.appendFileSync(s.file, `${turn(null, 62, 12)}${turn('m9', 63, 13)}`); // glued: that line is no longer JSON
  same(s);
});

test('CR line ends and CR inside a line follow the whole read', () => {
  const s = session();
  fs.writeFileSync(s.file, (HEAD + turn('m1', 60, 10)).replaceAll('\n', '\r\n'));
  same(s);
  fs.appendFileSync(s.file, `${turn('m2', 61, 11).trimEnd()}\r{"half`);
  same(s);
  fs.appendFileSync(s.file, `":1}\r\n${turn('m1', 62, 99)}`);
  same(s);
});

test('a repeated response older than the kept turns falls back to a whole read', () => {
  const s = session();
  fs.writeFileSync(s.file, HEAD + Array.from({ length: 30 }, (_, i) => turn(`k${i}`, 60 + i, 10)).join(''));
  same(s);
  fs.appendFileSync(s.file, turn('k29', 95, 700));
  same(s);
  fs.appendFileSync(s.file, turn('k2', 96, 800));
  same(s);
});

// Each entry changes the file (or the cache) in a way the cursor must notice.
const PAD = Array.from({ length: 60 }, (_, i) => turn(`p${i}`, 60 + i, 10)).join('');
const BASE = HEAD + PAD;
const OTHER = user(BRIEF.replace('cursor-1', 'cursor-2'), 50) + PAD;
const editEntry = (s, fn) => {
  const doc = JSON.parse(fs.readFileSync(s.cache, 'utf8'));
  fn(doc.files['agent-a.jsonl'], doc);
  fs.writeFileSync(s.cache, JSON.stringify(doc));
};
const grow = (s) => fs.appendFileSync(s.file, turn('new', 400, 44));
const CHANGES = {
  shorter: (s) => fs.writeFileSync(s.file, HEAD + turn('z', 70, 3)),
  'new inode, longer': (s) => { fs.writeFileSync(`${s.file}.new`, OTHER + turn('z', 70, 3)); fs.renameSync(`${s.file}.new`, s.file); },
  'same size, prefix changed': (s) => { fs.writeFileSync(s.file, OTHER); fs.utimesSync(s.file, 1, 1); },
  'same inode, longer, prefix changed': (s) => fs.writeFileSync(s.file, OTHER + turn('z', 70, 3)),
  'cache not JSON': (s) => { fs.writeFileSync(s.cache, '{"schema":'); grow(s); },
  'cursor missing': (s) => { editEntry(s, (e) => { delete e.cur; }); grow(s); },
  'cursor offset not a number': (s) => { editEntry(s, (e) => { e.cur.offset = 'x'; }); grow(s); },
  'cursor offset past the end': (s) => { editEntry(s, (e) => { e.cur.offset = 1e9; }); grow(s); },
  'cursor offset moved': (s) => { editEntry(s, (e) => { e.cur.offset -= 7; }); grow(s); },
  'keys cut': (s) => { editEntry(s, (e) => { e.cur.keys = e.cur.keys.slice(8); }); grow(s); },
  'turn list cut': (s) => { editEntry(s, (e) => { e.t.pop(); }); grow(s); },
  'older schema': (s) => { editEntry(s, (e, d) => { d.schema = 'autopilot.subagent-budget-cache/5'; e.n = 1; e.t = [0, 9]; }); grow(s); },
};
function changed(name, hook = real) {
  const s = session();
  fs.writeFileSync(s.file, BASE);
  same(s, hook);
  CHANGES[name](s);
  same(s, hook, name);
}
for (const name of Object.keys(CHANGES)) test(`whole read again: ${name}`, () => changed(name));

test('work: an unchanged file is not opened, a grown one costs what it gained', () => {
  const s = session();
  fs.writeFileSync(s.file, HEAD + J({ type: 'user', message: { content: 'x'.repeat(300000) } }) + PAD);
  assert.ok(reads(() => real.collect(s.payload)) >= fs.statSync(s.file).size, 'first call reads all of it');
  assert.equal(reads(() => real.collect(s.payload)), 0, 'unchanged');
  for (const i of [1, 2, 3]) {
    const add = turn(`w${i}`, 500 + i, 10);
    fs.appendFileSync(s.file, add);
    const bytes = reads(() => real.collect(s.payload));
    assert.ok(bytes <= Buffer.byteLength(add) + ANCHOR_BYTES, `read ${bytes} bytes for ${add.length} new ones`);
    same(s);
  }
});

test('the cache is private and holds no conversation text', () => {
  const s = session();
  fs.writeFileSync(s.file, BASE);
  real.collect(s.payload);
  assert.equal(fs.statSync(s.cache).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(s.cache, 'utf8'), /把資料整理好|繼續處理/);
});

test('a cache that cannot be written only costs a whole read', () => {
  const s = session();
  fs.mkdirSync(s.cache, { recursive: true });
  fs.writeFileSync(s.file, BASE);
  same(s);
  grow(s);
  same(s);
});

test('two processes on one cache agree with the whole read', async () => {
  const s = session();
  fs.writeFileSync(s.file, BASE);
  const run = () => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['-e',
      `process.stdout.write(JSON.stringify(require(${JSON.stringify(HOOK)}).collect(${JSON.stringify(s.payload)})['agent-a.jsonl']))`]);
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', reject);
    p.on('close', () => { try { resolve(pick(JSON.parse(out))); } catch (e) { reject(e); } });
  });
  for (let i = 0; i < 3; i++) {
    fs.appendFileSync(s.file, turn(null, 600 + i, 10) + turn('p59', 610 + i, 100 * i));
    const want = wholeRead(s.file);
    for (const got of await Promise.all([run(), run()])) assert.deepEqual(got, want);
    same(s);
  }
});

function mutant(from, to) {
  const src = fs.readFileSync(HOOK, 'utf8');
  assert.equal(src.split(from).length, 2, `mutation target must exist once: ${from}`);
  const m = new Module(HOOK, module);
  m.filename = HOOK;
  m.paths = module.paths;
  m._compile(src.replace(from, () => to), HOOK);
  return m.exports;
}
// Damage that keeps the shape: an unchanged and a grown transcript must both be read whole again.
const DAMAGE = {
  'cursor missing': (e) => { delete e.cur; e.n += 1; },
  'one key altered, same length': (e) => { e.cur.keys = `${e.cur.keys.slice(0, -8)}AAAAAAAA`; },
  'one cost altered': (e) => { e.t[1] = 9; },
};
function damaged(name, grown, hook = real) {
  const s = session();
  fs.writeFileSync(s.file, BASE);
  same(s, hook);
  editEntry(s, DAMAGE[name]);
  if (grown) fs.appendFileSync(s.file, turn('p59', 130, 500)); // repeats the last response: its key must still be known
  else assert.ok(reads(() => hook.collect(s.payload)) >= fs.statSync(s.file).size, `${name}: read whole`);
  same(s, hook, name);
}
for (const name of Object.keys(DAMAGE)) {
  test(`damaged entry, unchanged file: ${name}`, () => damaged(name, false));
  test(`damaged entry, grown file: ${name}`, () => damaged(name, true));
}
function rewrittenWithOldMtime(hook = real) {
  const s = session();
  fs.writeFileSync(s.file, BASE);
  fs.utimesSync(s.file, 1790000000, 1790000000);
  same(s, hook);
  const before = fs.statSync(s.file);
  fs.writeFileSync(s.file, OTHER);
  do fs.utimesSync(s.file, 1790000000, 1790000000); while (fs.statSync(s.file).ctimeMs === before.ctimeMs); // clock tick
  const after = fs.statSync(s.file);
  assert.deepEqual([after.size, after.mtimeMs, after.ino], [before.size, before.mtimeMs, before.ino]);
  same(s, hook);
}
test('whole read again: same size, mtime put back', () => rewrittenWithOldMtime());
test('negative control: dropping the ctime check is caught', () => {
  const hook = mutant(' && hit.ctimeMs === st.ctimeMs', '');
  assert.throws(() => rewrittenWithOldMtime(hook), assert.AssertionError);
});
test('negative control: dropping the checksum is caught', () => {
  const hook = mutant('entry.sum === entrySum(entry)', 'true');
  assert.throws(() => damaged('cursor missing', false, hook), assert.AssertionError);
  assert.throws(() => damaged('one key altered, same length', false, hook), assert.AssertionError);
  assert.throws(() => damaged('one key altered, same length', true, hook), assert.AssertionError);
});
test('negative control: ignoring the offset is caught', () => {
  const hook = mutant('prev ? prev.cur.offset : 0, st.size', '0, st.size');
  const s = session();
  fs.writeFileSync(s.file, HEAD + turn(null, 60, 10));
  same(s, hook);
  fs.appendFileSync(s.file, turn('m1', 61, 10));
  assert.throws(() => same(s, hook), assert.AssertionError);
});
test('negative control: dropping the prefix check is caught', () => {
  const hook = mutant('if (prefixAnchor(fd, prev.cur.offset) !== prev.cur.anchor) return null;', '');
  assert.throws(() => changed('same inode, longer, prefix changed', hook), assert.AssertionError);
});
test('negative control: dropping the inode check is caught when the prefix is the same', () => {
  const swap = (hook) => {
    const s = session();
    fs.writeFileSync(s.file, BASE + PAD.replaceAll('"p', '"q') + PAD.replaceAll('"p', '"u'));
    same(s, hook);
    // Same first and last 4096 bytes and same length before the offset; one count in the middle differs.
    const raw = fs.readFileSync(s.file, 'utf8');
    const mid = raw.indexOf('"output_tokens":10', raw.length >> 1);
    fs.writeFileSync(`${s.file}.new`, `${raw.slice(0, mid)}"output_tokens":99${raw.slice(mid + 18)}${turn('z', 900, 1)}`);
    fs.renameSync(`${s.file}.new`, s.file);
    same(s, hook);
  };
  swap(real);
  const hook = mutant('prev.cur.ino !== st.ino || st.size', 'st.size');
  assert.throws(() => swap(hook), assert.AssertionError);
});
