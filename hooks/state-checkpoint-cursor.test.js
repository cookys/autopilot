'use strict';
/**
 * The compaction cursor: a transcript read in instalments must give what one full read gives, and the second read must
 * only touch the new bytes. Synthetic transcripts only. Run: node --test hooks/state-checkpoint-cursor.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const lib = require('./state-checkpoint-lib.js');
const { prefixAnchor } = require('./cost-tracker-lib.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-cursor-'));
process.on('exit', () => { fs.rmSync(TMP, { recursive: true, force: true }); });
let seq = 0;
const fresh = () => path.join(TMP, `t${++seq}.jsonl`);

const row = (type, content, extra) => JSON.stringify({ type, timestamp: `T${++seq}`, message: { role: type, content }, ...extra });
const channel = (id, text) => `<channel source="fleet" from="ns/c/m@u" message_id="${id}" kind="chat">\n${text}\n</channel>`;
const result = (size) => row('user', [{ type: 'tool_result', tool_use_id: 'x', content: '輸出"\\ \u001b'.repeat(size) }]);
const answer = (name, input) => row('assistant', [{ type: 'tool_use', name: `mcp__fleet__${name}`, input }]);

function sample() {
  return [
    row('user', '開始 🚀'),
    row('system', 'x'), '{"type":"user","message":{"content":"broken', '',
    row('user', `${channel('01A', '第一則 é')}\n${channel('01B', '第二則')}`),
    row('assistant', [{ type: 'thinking', thinking: '' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }]),
    result(200),
    row('assistant', [{ type: 'tool_use', name: 'odd] name', input: {} }]),
    answer('reply', { message_id: '01A' }),
    // one turn written as two lines
    row('assistant', [{ type: 'text', text: '同一輪的前半' }], { requestId: 'r1' }),
    row('assistant', [{ type: 'tool_use', name: 'Read', input: {} }], { requestId: 'r1' }),
    row('user', channel('01C', '第三則')), row('user', channel('01B', '第二則重送')),
    result(3000),
    row('user', [{ type: 'text', text: '\u3000' }]), row('user', []), JSON.stringify({ type: 'user' }),
    answer('send', { reply_to: '01C' }),
    row('assistant', [{ type: 'text', text: '尾' }, { type: 'image' }]),
  ].join('\n') + '\n';
}

function counted() {
  const io = { bytes: 0, openSync: fs.openSync, closeSync: fs.closeSync, fstatSync: fs.fstatSync,
    readSync: (...a) => { const n = fs.readSync(...a); io.bytes += n; return n; } };
  return io;
}
const read = (file, cursor, opts = {}) => lib.readTranscript({ fs, file, tailN: 4, anchorOf: prefixAnchor, cursor, ...opts });
const saved = (c) => JSON.parse(JSON.stringify(c));
const resumes = (file, cursor, opts) => {
  const io = counted();
  const out = read(file, cursor, { fs: io, ...opts });
  return { ...out, bytes: io.bytes };
};

test('instalments cut anywhere equal one full read', () => {
  const bytes = Buffer.from(sample());
  const wide = bytes.indexOf(Buffer.from('🚀'));
  const cuts = [[wide + 2], [wide + 2, wide + 3, wide + 4], [bytes.indexOf(10) + 1], [bytes.length - 1]];
  for (let i = 1; i < bytes.length; i += 389) cuts.push([i, Math.min(i + 101, bytes.length)]);
  // every line on its own, which also splits the two-line turn
  const lines = [];
  for (let p = bytes.indexOf(10); p >= 0; p = bytes.indexOf(10, p + 1)) lines.push(p + 1);
  cuts.push(lines);
  for (const cut of cuts) {
    const file = fresh();
    let cursor = null;
    for (const end of [...cut, bytes.length]) {
      fs.writeFileSync(file, bytes.subarray(0, end));
      const step = read(file, cursor);
      assert.deepStrictEqual(step.parsed, read(file, null).parsed, `cut ${cut} at ${end}`);
      cursor = step.cursor && saved(step.cursor);
    }
  }
});

test('a full read equals the line-by-line reference', () => {
  const text = sample();
  const want = { totalRecords: 0, filteredOut: 0, errors: 0, totalTurns: 0 };
  const turns = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    want.totalRecords++;
    let rec; try { rec = JSON.parse(line); } catch { want.errors++; continue; }
    if (rec.type !== 'user' && rec.type !== 'assistant') { want.filteredOut++; continue; }
    const turn = lib.extractTurn(rec);
    if (!turn) continue;
    want.totalTurns++;
    if (lib.dropToolNoise([turn]).length) turns.push(turn);
  }
  const file = fresh();
  fs.writeFileSync(file, text);
  const { inbound, oversizeSkipped, ...got } = read(file, null).parsed;
  assert.deepStrictEqual(got, { turns: turns.slice(-4), ...want });
  assert.equal(oversizeSkipped, 0);
  assert.deepStrictEqual(inbound.map((m) => [m.message_id, m.first_line]), [['01B', '第二則重送']]);
});

test('an unfinished oversize line is counted once', () => {
  const file = fresh();
  fs.writeFileSync(file, `${row('user', 'a')}\n${'x'.repeat(lib.MAX_LINE_BYTES + 5)}`);
  const one = read(file, null);
  assert.equal(one.parsed.oversizeSkipped, 1);
  fs.appendFileSync(file, `yy\n${row('user', 'b')}\n`);
  assert.deepStrictEqual(read(file, saved(one.cursor)).parsed, read(file, null).parsed);
});

test('the second read touches only the new bytes, the anchor and the kept lines', () => {
  const file = fresh();
  fs.writeFileSync(file, sample().repeat(3) + `${result(20000)}\n`.repeat(4));
  const cursor = saved(read(file, null).cursor);
  const size = fs.statSync(file).size;
  const added = `${row('user', '新的')}\n`;
  fs.appendFileSync(file, added);
  const kept = [...cursor.turns, ...cursor.pending].reduce((n, loc) => n + loc[1], 0);
  const second = resumes(file, cursor);
  const limit = Buffer.byteLength(added) + 4 * 4096 + kept;
  assert.ok(second.bytes <= limit, `${second.bytes} > ${limit}`);
  assert.ok(limit < size / 10, 'the sample is large enough for the limit to mean something');
  // counter-example: without the cursor the same call reads everything
  assert.ok(resumes(file, null).bytes > limit);
});

test('a cursor that does not match falls back to the full read', () => {
  const base = sample();
  const start = () => { const file = fresh(); fs.writeFileSync(file, base); return { file, cursor: saved(read(file, null).cursor) }; };
  const cases = {
    shorter: ({ file }) => fs.writeFileSync(file, base.slice(0, 300)),
    'other inode': ({ file }) => { fs.writeFileSync(`${file}.n`, base.replace('開始', '結束') + base); fs.renameSync(`${file}.n`, file); },
    // only the inode tells this one apart: both ends of the file are unchanged
    'other inode, changed in the middle': ({ file }) => {
      const answered = '"input":{"message_id":"01A"}';
      const next = base.replace(answered, '"input":{"message_id":"01X"}');
      const at = Buffer.from(base).indexOf(answered);
      assert.ok(at > 4096 && Buffer.byteLength(base) - at > 8192, `the change at ${at} is outside both anchors`);
      fs.writeFileSync(`${file}.n`, next); fs.renameSync(`${file}.n`, file);
    },
    'same size, changed prefix': ({ file }) => fs.writeFileSync(file, base.replace('"type":"system"', '"type":"user"  ')),
    'old version': ({ cursor }) => { cursor.v = 'autopilot.compaction-cursor/0'; cursor.totalRecords += 5; },
    'other tail length': ({ cursor }) => { cursor.tailN = 3; cursor.totalRecords += 5; },
    'bad count': ({ cursor }) => { cursor.totalTurns = '9'; },
    'bad turn location': ({ cursor }) => { cursor.turns[0][0] += 3; cursor.totalRecords += 5; },
    'bad message index': ({ cursor }) => { cursor.pending[0][2] = 9; cursor.totalRecords += 5; },
    'location past the offset': ({ cursor }) => { cursor.turns[0][1] = cursor.offset; cursor.totalRecords += 5; },
    'not a cursor': (s) => { s.cursor = [1, 2]; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const s = start();
    change(s);
    // resealed: each check must catch its own case, not lean on the checksum
    if (!Array.isArray(s.cursor)) s.cursor = lib.sealCursor(s.cursor);
    assert.deepStrictEqual(read(s.file, s.cursor).parsed, read(s.file, null).parsed, name);
  }
});

test('a cursor that is valid JSON but altered fails its checksum', () => {
  const file = fresh();
  fs.writeFileSync(file, sample());
  const cursor = saved(read(file, null).cursor);
  const full = read(file, null).parsed;
  assert.equal(full.inbound.length, 1);
  for (const change of [{ pending: [] }, { turns: [] }, { totalRecords: cursor.totalRecords + 1 }, { sum: undefined }]) {
    assert.deepStrictEqual(read(file, { ...cursor, ...change }).parsed, full, JSON.stringify(change));
  }
  // counter-example: with a matching checksum the emptied list would lose the message
  assert.equal(read(file, lib.sealCursor({ ...cursor, pending: [] })).parsed.inbound.length, 0);
});

test('counter-examples: no anchor check, or an ignored offset, gives a wrong result', () => {
  const file = fresh();
  const base = sample();
  fs.writeFileSync(file, base);
  const blind = () => 'same';
  const cursor = saved(read(file, null, { anchorOf: blind }).cursor);
  fs.writeFileSync(file, base.replace('"type":"system"', '"type":"user"  '));
  assert.notDeepStrictEqual(read(file, cursor, { anchorOf: blind }).parsed, read(file, null).parsed);
  fs.writeFileSync(file, base);
  const reread = { ...fs, readSync: (fd, buf, off, len, pos) => fs.readSync(fd, buf, off, len, len === 1024 * 1024 ? pos - cursor.offset : pos) };
  assert.notDeepStrictEqual(read(file, cursor, { anchorOf: blind, fs: reread }).parsed, read(file, null).parsed);
});

// ---- the hook itself ----
function home() {
  const dir = path.join(TMP, `home${++seq}`);
  fs.mkdirSync(path.join(dir, 'live'), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: TMP, XDG_STATE_HOME: path.join(dir, 'state'), XDG_CONFIG_HOME: path.join(dir, 'config'),
    XDG_CACHE_HOME: path.join(dir, 'cache'), AUTOPILOT_LIVE_DIR: path.join(dir, 'live'), FLEET_BIN: '/bin/false', AUTOPILOT_FLEET_BIN: '/bin/false', FLEET_MEMBER: 'test-seat' };
  const file = path.join(dir, 't.jsonl');
  const args = [path.join(__dirname, 'state-checkpoint.js')];
  const input = JSON.stringify({ hook_event_name: 'PreCompact', session_id: 'sid', transcript_path: file, cwd: dir });
  const state = (name) => path.join(dir, '.autopilot', name);
  const cursorFile = state('compaction-cursor-sid.json');
  return { dir, env, file, args, input, state, cursorFile, tail: () => {
    const text = fs.readFileSync(state('compaction-state-sid.md'), 'utf8');
    return text.slice(text.indexOf('## Transcript Tail'));
  }, run: () => assert.equal(spawnSync(process.execPath, args, { env, input, cwd: dir }).status, 0) };
}

test('hook: private cursor without conversation text, damaged cursor recovered, old cursors removed', () => {
  const h = home();
  fs.writeFileSync(h.file, sample());
  fs.mkdirSync(h.state(''), { recursive: true });
  const old = h.state('compaction-cursor-gone.json');
  fs.writeFileSync(old, '{}');
  fs.utimesSync(old, 1, 1);
  h.run();
  const first = h.tail();
  assert.match(first, /Turns captured: 4/);
  assert.equal(fs.statSync(h.cursorFile).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(old));
  const raw = fs.readFileSync(h.cursorFile, 'utf8');
  for (const text of ['開始', '第二則', '尾', '01B']) assert.ok(!raw.includes(text), text);
  h.run();
  assert.equal(h.tail(), first);
  fs.writeFileSync(h.cursorFile, '{broken');
  h.run();
  assert.equal(h.tail(), first);
  assert.equal(JSON.parse(fs.readFileSync(h.cursorFile, 'utf8')).v, lib.CURSOR_VERSION);
});

test('hook: two runs of one session at the same time leave a usable cursor', async () => {
  const h = home();
  fs.writeFileSync(h.file, sample());
  h.run();
  fs.appendFileSync(h.file, sample());
  await Promise.all([0, 1].map(() => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, h.args, { env: h.env, cwd: h.dir, stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', reject);
    child.on('close', (code) => { try { assert.equal(code, 0); resolve(); } catch (e) { reject(e); } });
    child.stdin.end(h.input);
  })));
  assert.deepStrictEqual(read(h.file, JSON.parse(fs.readFileSync(h.cursorFile, 'utf8'))).parsed, read(h.file, null).parsed);
  assert.deepStrictEqual(fs.readdirSync(h.state('')).filter((n) => n.includes('.tmp-')), []);
  fs.appendFileSync(h.file, sample());
  h.run();
  const after = h.tail();
  fs.unlinkSync(h.cursorFile);
  h.run();
  assert.equal(h.tail(), after);
});
