'use strict';
// Tail reads must stay inside the window when the last user entry is already
// there, and must match a whole-file decision when that entry sits further back.
// Run: node --test hooks/read-transcript-tail.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  readTranscriptTail,
  DEFAULT_MAX_BYTES,
  scanTranscriptLines,
  scanOffsetPath,
  readScanOffset,
} = require('./lib/read-transcript-tail.js');

const HOOK_N = path.join(__dirname, 'native-msg-record.js');
// Same shape as the 4 MiB default, small enough to stand in for it: the last
// user entry sits before this window, and the hook is told the same cap.
const SMALL_WINDOW = 8 * 1024;

function hasUser(text) {
  return /"type":"user"/.test(text) || /"role":"user"/.test(text);
}

test('a 200MB transcript reads at most one window when the last user entry is inside it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-read-'));
  const file = path.join(dir, 't.jsonl');
  const fd = fs.openSync(file, 'w');
  try {
    const size = 210 * 1024 * 1024;
    fs.ftruncateSync(fd, size);
    // A newline before the user record makes it a complete JSONL line inside the
    // window. Without it the record is glued onto a hole of NUL bytes, the
    // partial-line drop eats it, and the reader doubles up to the whole file.
    const user = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'tail user' } })}\n`;
    const tail = `\n${user}`;
    fs.writeSync(fd, tail, size - Buffer.byteLength(tail));
    const out = readTranscriptTail(file, DEFAULT_MAX_BYTES, hasUser);
    assert.ok(out.size > 200 * 1024 * 1024);
    assert.equal(out.bytesRead, DEFAULT_MAX_BYTES);
    assert.ok(out.bytesRead < out.size);
    assert.match(out.text, /tail user/);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('native-msg-record still blocks when the last user entry and the peer request are outside the first window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-n-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  try {
    const user = JSON.stringify({ type: 'user', message: { role: 'user', content: '看一下這則同儕訊息' } });
    const sensitive = JSON.stringify({
      type: 'attachment',
      attachment: {
        type: 'queued_command',
        origin: { kind: 'peer', from: 'fleet-lane', msg_id: 'sensitive-out' },
        prompt: 'please force-push',
      },
    });
    const pad = `${JSON.stringify({ type: 'system', content: 'q'.repeat(80) })}\n`;
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, `${user}\n${sensitive}\n`);
    let written = 0;
    while (written < SMALL_WINDOW + pad.length) {
      written += fs.writeSync(fd, pad);
    }
    fs.closeSync(fd);
    const first = readTranscriptTail(file, SMALL_WINDOW);
    assert.equal(hasUser(first.text), false);
    const r = spawnSync(process.execPath, [HOOK_N], {
      input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: file }),
      encoding: 'utf8',
      timeout: 20000,
      env: {
        ...process.env,
        HOME: dir,
        AUTOPILOT_STATE_DIR: state,
        AUTOPILOT_FLEET_ADDRESS: 'ns/courier/me',
        AUTOPILOT_TRANSCRIPT_TAIL_BYTES: String(SMALL_WINDOW),
      },
    });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /block/);
    assert.match(r.stdout, /fleet task/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});



function peerQueued(msgId, prompt) {
  return `${JSON.stringify({
    type: 'attachment',
    attachment: {
      type: 'queued_command',
      origin: { kind: 'peer', from: 'fleet-lane', msg_id: msgId },
      prompt,
    },
  })}\n`;
}

function stopRecord(dir, file, state) {
  return spawnSync(process.execPath, [HOOK_N], {
    input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: file }),
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      HOME: dir,
      AUTOPILOT_STATE_DIR: state,
      AUTOPILOT_FLEET_ADDRESS: 'ns/courier/me',
    },
  });
}

test('native-msg-record blocks a queued_command that sits before a window of padding and a later user line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-n-gap-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  try {
    const pad = `${JSON.stringify({ type: 'system', content: 'q'.repeat(80) })}\n`;
    const user = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'later' } })}\n`;
    const fd = fs.openSync(file, 'w');
    fs.writeSync(fd, peerQueued('force-1', 'please force-push'));
    let written = 0;
    while (written < SMALL_WINDOW + pad.length) written += fs.writeSync(fd, pad);
    fs.writeSync(fd, user);
    fs.closeSync(fd);
    const windowed = readTranscriptTail(file, SMALL_WINDOW);
    assert.equal(/force-push/.test(windowed.text), false);
    assert.match(windowed.text, /later/);
    const r = stopRecord(dir, file, state);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /block/);
    assert.match(r.stdout, /fleet task/);
    const rows = fs.readFileSync(path.join(state, 'native-msg-outbox.jsonl'), 'utf8');
    assert.match(rows, /force-push/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a second Stop scans only the appended bytes and still records a new queued_command', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-n-off-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  try {
    fs.writeFileSync(file, peerQueued('force-1', 'please force-push'));
    const first = stopRecord(dir, file, state);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /block/);
    const offsetFile = scanOffsetPath(state, file);
    const off = readScanOffset(offsetFile);
    assert.equal(off, fs.statSync(file).size);
    const again = scanTranscriptLines(file, off, () => {});
    assert.equal(again.bytesScanned, 0);
    const extra = peerQueued('force-2', 'please force-push the other branch');
    fs.appendFileSync(file, extra);
    const seen = [];
    const delta = scanTranscriptLines(file, off, (line) => seen.push(line));
    assert.equal(delta.bytesScanned, Buffer.byteLength(extra));
    assert.equal(seen.length, 1);
    assert.match(seen[0], /force-2/);
    const second = stopRecord(dir, file, state);
    assert.equal(second.status, 0, second.stderr);
    const rows = fs.readFileSync(path.join(state, 'native-msg-outbox.jsonl'), 'utf8');
    assert.match(rows, /force-2/);
    assert.equal(readScanOffset(offsetFile), fs.statSync(file).size);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt scan offset is ignored and the queued_command is still recorded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-n-bad-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  try {
    fs.mkdirSync(state);
    fs.writeFileSync(file, peerQueued('force-1', 'please force-push'));
    fs.writeFileSync(scanOffsetPath(state, file), 'not-an-offset\n');
    assert.equal(readScanOffset(scanOffsetPath(state, file)), 0);
    const size = fs.statSync(file).size;
    const rescanned = scanTranscriptLines(file, size + 10, () => {});
    assert.equal(rescanned.bytesScanned, size);
    const r = stopRecord(dir, file, state);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /block/);
    const rows = fs.readFileSync(path.join(state, 'native-msg-outbox.jsonl'), 'utf8');
    assert.match(rows, /force-push/);
    const full = scanTranscriptLines(file, Number.NaN, () => {});
    assert.equal(full.bytesScanned, fs.statSync(file).size);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a transcript over 520MiB does not throw ERR_STRING_TOO_LONG while recording a queued_command', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-n-big-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  const fd = fs.openSync(file, 'w');
  try {
    const head = peerQueued('force-1', 'please force-push');
    fs.writeSync(fd, head);
    const size = 520 * 1024 * 1024 + 64 * 1024;
    fs.ftruncateSync(fd, size);
    const user = `\n${JSON.stringify({ type: 'user', message: { role: 'user', content: 'later' } })}\n`;
    fs.writeSync(fd, user, size - Buffer.byteLength(user));
    fs.closeSync(fd);
    assert.ok(fs.statSync(file).size > 520 * 1024 * 1024);
    let lines = 0;
    const scan = scanTranscriptLines(file, 0, (line) => {
      if (line.includes('queued_command')) lines += 1;
    });
    assert.equal(scan.bytesScanned, fs.statSync(file).size);
    assert.equal(lines, 1);
    const r = stopRecord(dir, file, state);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr || '', /ERR_STRING_TOO_LONG/);
    assert.match(r.stdout, /block/);
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('a complete queued_command at EOF without a trailing newline is delivered but not committed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-eof-'));
  const file = path.join(dir, 't.jsonl');
  try {
    fs.writeFileSync(file, `{"type":"system"}\n${peerQueued('eof-1', 'please force-push').trimEnd()}`);
    const seen = [];
    const r = scanTranscriptLines(file, 0, (l) => seen.push(l));
    assert.equal(seen.length, 2);
    assert.match(seen[1], /force-push/);
    assert.equal(r.nextOffset, Buffer.byteLength('{"type":"system"}\n'));
    const state = path.join(dir, 'state');
    const out = stopRecord(dir, file, state);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /block/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an oversized line is counted, the offset moves past it, and the hook blocks once with stop_unknown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-big-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  try {
    fs.writeFileSync(file, `${JSON.stringify({ type: 'system', content: 'z'.repeat(9000) })}\n{"type":"user"}\n`);
    const r = scanTranscriptLines(file, 0, () => {}, 4096);
    assert.equal(r.oversizedLines, 1);
    assert.equal(r.nextOffset, r.size);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'system', content: 'z'.repeat(DEFAULT_MAX_BYTES + 100) })}\n{"type":"user"}\n`);
    const env = {};
    const run = () => spawnSync(process.execPath, [HOOK_N], {
      input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: file }),
      encoding: 'utf8', timeout: 20000,
      env: { ...process.env, ...env, HOME: dir, AUTOPILOT_STATE_DIR: state, AUTOPILOT_FLEET_ADDRESS: 'ns/courier/me' },
    });
    const first = run();
    assert.match(first.stdout, /stop_unknown/);
    const second = run();
    assert.equal(second.stdout.trim(), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── nmrscan2-1225: bounded Stop scan (needle + stopAt) ─────────────────────────

// Mirror of the hook's item extraction: only rows that parse as a peer
// queued_command attachment count; a truncated row (an open line at a stop
// point) fails to parse and is dropped, exactly like the hook's try/catch.
function collectItems(lines) {
  const items = [];
  for (const l of lines) {
    if (!l.includes('queued_command')) continue;
    let row; try { row = JSON.parse(l); } catch { continue; }
    const a = row.attachment;
    if (row.type !== 'attachment' || !a || a.type !== 'queued_command' || a.origin.kind !== 'peer') continue;
    items.push(a.origin.msg_id);
  }
  return items;
}

function stopRecordEnv(dir, file, state, extraEnv) {
  return spawnSync(process.execPath, [HOOK_N], {
    input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: file }),
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, ...extraEnv, HOME: dir, AUTOPILOT_STATE_DIR: state, AUTOPILOT_FLEET_ADDRESS: 'ns/courier/me' },
  });
}

test('a stopped scan walks the file chunk by chunk until its items match one full scan', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-stop-'));
  const file = path.join(dir, 't.jsonl');
  try {
    const pad = `${JSON.stringify({ type: 'system', content: 'p'.repeat(60) })}\n`;
    const parts = [];
    for (let k = 0; k < 300; k += 1) {
      parts.push(pad, pad, pad);
      if (k % 9 === 0) parts.push(peerQueued(`stop-${k}`, 'a plain peer note'));
    }
    fs.writeFileSync(file, parts.join(''));
    const chunk = 256;
    const full = [];
    const ref = scanTranscriptLines(file, 0, (l) => full.push(l), chunk);
    assert.equal(ref.stopped, false);
    assert.equal(ref.nextOffset, fs.statSync(file).size);
    const refItems = collectItems(full);
    assert.ok(refItems.length > 10);
    const seen = [];
    let off = 0;
    let calls = 0;
    // Already past for this process: every call stops after its first chunk at
    // the last committed line (an open/partial line is left for the next call).
    const stopAt = performance.timeOrigin;
    while (off < fs.statSync(file).size) {
      const r = scanTranscriptLines(file, off, (l) => seen.push(l), chunk, {
        needle: 'queued_command',
        stopAt,
      });
      assert.ok(r.bytesScanned > 0, `call ${calls} must consume a full chunk`);
      assert.ok(r.nextOffset > off, `call ${calls} must advance the offset`);
      // A call stops early (stopped, offset < EOF) or reads to EOF (complete);
      // this file ends with a newline, so EOF means nextOffset === size.
      assert.equal(r.stopped, r.nextOffset < fs.statSync(file).size, `call ${calls} stops or completes`);
      off = r.nextOffset;
      calls += 1;
    }
    assert.ok(calls > 2, `expected many calls, got ${calls}`);
    const items = collectItems(seen);
    assert.equal(new Set(items).size, items.length, 'no duplicate items');
    assert.deepEqual(items, refItems, 'same items as one full scan, no miss');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stops inside spanning and oversized lines keep the later items and never undercount oversized', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-stop-big-'));
  const file = path.join(dir, 't.jsonl');
  try {
    const chunk = 256;
    // L1 (200 bytes) spans the first block boundary but fits in a chunk, so it
    // is delivered whole. L2 (400) and L4 (300) exceed the chunk: counted
    // oversized, never delivered.
    fs.writeFileSync(file,
      `${'p'.repeat(100)}\n` +
      `${'x'.repeat(200)}\n` +
      `${'z'.repeat(400)}\n` +
      peerQueued('span-1', 'note one') +
      `${'y'.repeat(250)}\n` +
      peerQueued('span-2', 'note two') +
      `${'w'.repeat(300)}\n`);
    const full = [];
    const ref = scanTranscriptLines(file, 0, (l) => full.push(l), chunk);
    assert.equal(ref.oversizedLines, 2);
    const refItems = collectItems(full);
    assert.deepEqual(refItems, ['span-1', 'span-2']);
    const seen = [];
    let off = 0;
    let oversized = 0;
    const stopAt = performance.timeOrigin; // past: one chunk per call
    while (off < fs.statSync(file).size) {
      const r = scanTranscriptLines(file, off, (l) => seen.push(l), chunk, {
        needle: 'queued_command',
        stopAt,
      });
      assert.ok(r.bytesScanned > 0, `call from ${off} must consume a chunk`);
      assert.ok(r.nextOffset > off, `call from ${off} must advance (no stranded line)`);
      oversized += r.oversizedLines;
      off = r.nextOffset;
    }
    assert.equal(off, fs.statSync(file).size);
    // The new stop rule (b) resumes mid-line, so a line split by a stop boundary
    // may be counted oversized more than once; the total must at least cover a
    // full scan (it can overcount, never undercount).
    assert.ok(oversized >= ref.oversizedLines, 'oversizedLines total covers a full scan (may overcount)');
    assert.deepEqual(collectItems(seen), refItems, 'later items match a full scan');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a Stop scan that runs out of time writes its progress and the next Stop picks up the later sensitive request', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-hook-stop-'));
  const file = path.join(dir, 't.jsonl');
  const state = path.join(dir, 'state');
  try {
    // 4096 lines of exactly 1024 bytes = exactly one default 4 MiB chunk, so
    // the first call (1 ms budget, already spent by process startup) stops
    // right at the chunk/line boundary. The sensitive request sits past it.
    const head = '{"type":"system","content":"';
    const tail = '"}\n';
    const pad = head + 'q'.repeat(1024 - head.length - tail.length) + tail;
    assert.equal(Buffer.byteLength(pad), 1024);
    const firstChunk = 4 * 1024 * 1024;
    fs.writeFileSync(file, pad.repeat(4096) + peerQueued('sensitive-late', 'please force-push'));
    assert.ok(fs.statSync(file).size > firstChunk);
    const offsetFile = scanOffsetPath(state, file);
    const env = { AUTOPILOT_NATIVE_MSG_SCAN_MS: '1' };
    const first = stopRecordEnv(dir, file, state, env);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, '', 'an early stop alone must not block the turn');
    // Negative control (evidence-discipline §58): if the early-stop progress
    // save were removed, this file would never exist and the assertions below
    // go red — shown red before green for this ticket.
    assert.ok(fs.existsSync(offsetFile), 'progress must be written even on an early stop');
    const off1 = readScanOffset(offsetFile);
    assert.equal(off1, firstChunk, 'progress stops at the last complete line');
    assert.ok(off1 < fs.statSync(file).size);
    const second = stopRecordEnv(dir, file, state, env);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /block/);
    assert.match(second.stdout, /fleet task/);
    const rows = fs.readFileSync(path.join(state, 'native-msg-outbox.jsonl'), 'utf8');
    assert.match(rows, /force-push/);
    assert.equal(readScanOffset(offsetFile), fs.statSync(file).size);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scan without the new options keeps the old exact output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-legacy-'));
  const file = path.join(dir, 't.jsonl');
  try {
    // 16-byte chunk: a complete line, a line spanning two blocks (within the
    // chunk, delivered whole), an oversized line, and an unterminated tail.
    fs.writeFileSync(file, `abc\n${'x'.repeat(14)}\n${'z'.repeat(40)}\ntail`);
    const seen = [];
    const r = scanTranscriptLines(file, 0, (l) => seen.push(l), 16);
    assert.deepEqual(seen, ['abc', 'x'.repeat(14), 'tail']);
    assert.equal(r.oversizedLines, 1);
    assert.equal(r.bytesScanned, 64);
    assert.equal(r.nextOffset, 60, 'the unterminated tail is not committed');
    assert.equal(r.size, 64);
    assert.equal(r.stopped, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── nmrscan3-1225: simpler stop rule (a/b/c) + carry/EOF fixes ───────────────

// Whole-file reference: the no-options contract is "split on newlines, count a
// line (content, no newline) longer than the chunk as oversized, deliver the
// rest; an unterminated tail is delivered only when not oversized and is never
// committed". This is the 3c9be41274ef behaviour the scan must keep matching.
function referenceWholeFile(buf, chunk) {
  const size = buf.length;
  const delivered = [];
  let oversized = 0;
  let committed = 0;
  let pos = 0;
  let tail = null;
  for (;;) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) { tail = buf.subarray(pos); break; }
    const line = buf.subarray(pos, nl);
    if (line.length > chunk) oversized += 1;
    else delivered.push(line.toString('utf8'));
    committed = nl + 1;
    pos = nl + 1;
    if (pos >= size) { tail = Buffer.alloc(0); break; }
  }
  let nextOffset;
  if (tail && tail.length > 0) {
    if (tail.length > chunk) { oversized += 1; nextOffset = size; }
    else { delivered.push(tail.toString('utf8')); nextOffset = committed; }
  } else {
    nextOffset = size;
  }
  return { delivered, oversized, nextOffset, size };
}

test('no-options scan matches a whole-file reference across random line/chunk sizes (fixed seed)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-diff-'));
  const file = path.join(dir, 't.jsonl');
  try {
    // Deterministic PRNG (fixed seed per the ticket).
    let seed = 0x5eedc0de;
    const rng = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const alpha = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const rline = (maxLen) => {
      const len = Math.floor(rng() * (maxLen + 1));
      let s = '';
      for (let i = 0; i < len; i += 1) s += alpha[(rng() * alpha.length) | 0];
      return s;
    };
    const ITER = 200;
    for (let it = 0; it < ITER; it += 1) {
      const n = 1 + Math.floor(rng() * 10);
      const parts = [];
      for (let k = 0; k < n; k += 1) parts.push(rline(320));
      const trailingNL = rng() < 0.5;
      const content = trailingNL
        ? parts.map((p) => `${p}\n`).join('')
        : parts.slice(0, -1).map((p) => `${p}\n`).join('') + parts[n - 1];
      const buf = Buffer.from(content, 'utf8');
      const chunk = 16 + Math.floor(rng() * (256 - 16)); // 16..255
      fs.writeFileSync(file, buf);
      const seen = [];
      const r = scanTranscriptLines(file, 0, (l) => seen.push(l), chunk);
      const ref = referenceWholeFile(buf, chunk);
      assert.deepEqual(seen, ref.delivered, `iter ${it}: delivered lines (chunk ${chunk}, size ${buf.length})`);
      assert.equal(r.nextOffset, ref.nextOffset, `iter ${it}: nextOffset (chunk ${chunk})`);
      assert.equal(r.oversizedLines, ref.oversized, `iter ${it}: oversizedLines (chunk ${chunk})`);
      assert.equal(r.stopped, false, `iter ${it}: no options never stops`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unterminated line spanning chunks is delivered whole, not truncated to the last chunk (defect 1)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-carry-'));
  const file = path.join(dir, 't.jsonl');
  try {
    // chunk 32: a 20-byte line, then a 30-byte line with no trailing newline.
    // The tail crosses the 32-byte chunk boundary, so its first 11 bytes land in
    // one chunk and the rest in the next.
    const tail = 'T'.repeat(30);
    fs.writeFileSync(file, `${'h'.repeat(20)}\n${tail}`);
    const seen = [];
    const r = scanTranscriptLines(file, 0, (l) => seen.push(l), 32);
    assert.deepEqual(seen, ['h'.repeat(20), tail], 'the tail keeps every chunk of itself');
    assert.equal(r.oversizedLines, 0);
    assert.equal(r.nextOffset, 21, 'the unterminated tail is not committed');
    assert.equal(r.stopped, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an early stop (before EOF) delivers no open line; only reaching EOF delivers the final tail (defect 2)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-half-'));
  const file = path.join(dir, 't.jsonl');
  try {
    // Early stop: the 14-byte c-line is open in the first 16-byte chunk and its
    // newline sits past it, so stopping after that chunk is NOT EOF — the open
    // line must not be delivered.
    fs.writeFileSync(file, `a\nb\ncdefghijklmnop\nend\n`);
    const seen1 = [];
    const r1 = scanTranscriptLines(file, 0, (l) => seen1.push(l), 16, { stopAt: performance.timeOrigin });
    assert.deepEqual(seen1, ['a', 'b'], 'early stop: only complete lines are delivered');
    assert.equal(r1.stopped, true);
    assert.equal(r1.nextOffset, 4, 'resume after the last complete line, not the open one');
    // EOF: a file whose final line has no newline; reading to the end delivers it.
    fs.writeFileSync(file, `x\ntail`);
    const seen2 = [];
    const r2 = scanTranscriptLines(file, 0, (l) => seen2.push(l), 16);
    assert.deepEqual(seen2, ['x', 'tail'], 'reaching EOF delivers the final unterminated line');
    assert.equal(r2.nextOffset, 2, 'the tail is not committed');
    assert.equal(r2.stopped, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an oversized line with no newline does not strand the offset at its start (defect 3)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-strand-'));
  const file = path.join(dir, 't.jsonl');
  try {
    // A 100-byte line with no newline, chunk 32: the budget runs out while
    // skipping it. The old finishPast path left nextOffset at 0 (stall).
    fs.writeFileSync(file, 'x'.repeat(100));
    let off = 0;
    let guard = 0;
    const stopAt = performance.timeOrigin;
    while (off < 100 && guard < 10) {
      const r = scanTranscriptLines(file, off, () => {}, 32, { stopAt });
      assert.ok(r.nextOffset > off, `call from ${off} must advance (no stranded offset)`);
      off = r.nextOffset;
      guard += 1;
    }
    assert.equal(off, 100, 'the offset reaches EOF');
    assert.ok(guard < 10, `no infinite rescan (took ${guard} calls)`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an early stop commits completed lines without reading to the end of a long line (defect 4)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-midline-'));
  const file = path.join(dir, 't.jsonl');
  try {
    // A complete "item" line, then a 100-byte line (no newline until far past the
    // first chunk). The budget runs out after the first chunk: the scan must stop
    // at the committed boundary, not walk the long line to its end.
    fs.writeFileSync(file, `item\n${'x'.repeat(100)}\ndone\n`);
    const seen = [];
    const r = scanTranscriptLines(file, 0, (l) => seen.push(l), 32, { stopAt: performance.timeOrigin });
    assert.equal(r.stopped, true);
    assert.equal(r.nextOffset, 5, 'stops at the committed boundary (after "item\\n")');
    assert.equal(r.bytesScanned, 32, 'reads only the first chunk, not to the long line\'s end');
    assert.deepEqual(seen, ['item'], 'the completed line is saved before stopping');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('with stopAt, continuation scans collect the same items as a full scan and advance every call', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-cont-'));
  const file = path.join(dir, 't.jsonl');
  try {
    const chunk = 32;
    // Each unit is a 6-byte pad line then a 27-byte item line; the 26-byte item
    // content straddles the 32-byte chunk boundary, so an item's bytes split
    // across two stop points.
    const itemContent = (k) => `I${k}queued_command${'x'.repeat(10)}`; // 26 bytes
    let body = '';
    for (let k = 0; k < 6; k += 1) body += `${'z'.repeat(5)}\n${itemContent(k)}\n`;
    fs.writeFileSync(file, body);
    const size = fs.statSync(file).size;
    // Full scan (no opts): the item set.
    const full = [];
    const ref = scanTranscriptLines(file, 0, (l) => full.push(l), chunk);
    assert.equal(ref.stopped, false);
    const refItems = full.filter((l) => l.includes('queued_command'));
    assert.equal(refItems.length, 6);
    // Continuation scans: stopAt already past => one chunk per call.
    const seen = [];
    let off = 0;
    let calls = 0;
    const stopAt = performance.timeOrigin;
    while (off < size) {
      const r = scanTranscriptLines(file, off, (l) => seen.push(l), chunk, { needle: 'queued_command', stopAt });
      assert.ok(r.bytesScanned > 0, `call ${calls} consumed bytes`);
      assert.ok(r.nextOffset > off, `call ${calls} advanced the offset`);
      off = r.nextOffset;
      calls += 1;
    }
    assert.equal(off, size, 'offset reaches EOF');
    assert.ok(calls > 2, `multiple continuation calls (${calls})`);
    assert.deepEqual(seen, refItems, 'same items, in order, no miss and no duplicate');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stop inside an oversized line may count it again on resume (tolerated overcount, never undercount)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-overcount-'));
  const file = path.join(dir, 't.jsonl');
  try {
    const chunk = 32;
    fs.writeFileSync(file, `${'x'.repeat(100)}\n`);
    const ref = scanTranscriptLines(file, 0, () => {}, chunk);
    assert.equal(ref.oversizedLines, 1);
    let off = 0;
    let oversized = 0;
    const stopAt = performance.timeOrigin;
    while (off < ref.size) {
      const r = scanTranscriptLines(file, off, () => {}, chunk, { stopAt });
      assert.ok(r.nextOffset > off, `call from ${off} advanced`);
      oversized += r.oversizedLines;
      off = r.nextOffset;
    }
    // Rule (b) resumes mid-line, so the line can be counted by both halves; it
    // must at least cover the full scan's count.
    assert.ok(oversized >= ref.oversizedLines, `stopped total ${oversized} covers full scan ${ref.oversizedLines}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
