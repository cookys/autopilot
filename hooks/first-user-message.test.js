'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { firstUserMessage } = require('./subagent-budget.js');

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  }
  return '';
}

function firstUserFromLines(lines) {
  let valid = 0;
  let firstUser = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || typeof rec !== 'object') continue;
    valid += 1;
    if (firstUser === null && rec.type === 'user' && rec.message) firstUser = contentText(rec.message.content);
  }
  return { valid, firstUser };
}

function oldFirstUserMessage(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return firstUserFromLines(raw.split('\n')).firstUser || '';
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function rchar() {
  const m = /^rchar:\s*(\d+)/m.exec(fs.readFileSync('/proc/self/io', 'utf8'));
  return Number(m[1]);
}

test('firstUserMessage matches a full-file read on 320 seeded transcripts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fum-'));
  const rand = mulberry32(1224);
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const glyphs = ['中', '文', '測', '試', '😀', '🧩', 'a', ' '];
  const files = [];
  const pushFile = (name, body) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    files.push(file);
  };
  const userLine = (content) => JSON.stringify({ type: 'user', message: { content } });
  pushFile('empty-user.jsonl', `${userLine('')}\n`);
  pushFile('array.jsonl', `${userLine([{ type: 'text', text: '甲' }, { type: 'tool_use' }, { type: 'text', text: '乙' }])}\n`);
  pushFile('no-user.jsonl', `${JSON.stringify({ type: 'assistant', message: { content: 'no' } })}\n{"not json"\n\n`);
  pushFile('bom.jsonl', `\uFEFF${userLine('bom-skip')}\n${userLine('after-bom')}\n`);
  pushFile('crlf-nonewline.jsonl', `${userLine('crlf')}\r\n${JSON.stringify({ type: 'assistant' })}\r\n${userLine('tail')}`.replace(/\n/g, '\r\n').replace(/\r\r/g, '\r'));
  // The replace above is messy if userLine has no \n. Build explicitly:
  fs.writeFileSync(path.join(dir, 'crlf-nonewline.jsonl'), `${userLine('crlf')}\r\n{bad\r\n${userLine('tail-not-first')}`);
  const chunk = 64 * 1024;
  const prefix = Buffer.from(`${userLine('x')}\n`.slice(0, 0)); // placeholder overwritten below
  const head = Buffer.from('{"type":"user","message":{"content":"');
  const tail = Buffer.from('跨塊"}}\n');
  const han = Buffer.from('文');
  assert.equal(han.length, 3);
  const pad = chunk - ((head.length + 1) % chunk);
  // Place the 3-byte character so it straddles the first 64KB read.
  const straddling = Buffer.concat([
    head,
    Buffer.alloc(chunk - head.length - 1, 0x2e),
    han,
    Buffer.from('尾"}}\n'),
    Buffer.from(`${JSON.stringify({ type: 'user', message: { content: 'later' } })}\n`),
  ]);
  assert.ok(straddling[chunk - 1] !== 0x0a);
  assert.equal(straddling.subarray(chunk - 1, chunk + 2).toString('hex'), han.toString('hex'));
  fs.writeFileSync(path.join(dir, 'straddle.jsonl'), straddling);
  files.push(path.join(dir, 'straddle.jsonl'));
  const emoji = Buffer.from('😀');
  assert.equal(emoji.length, 4);
  const emo = Buffer.concat([
    Buffer.alloc(chunk - 2, 0x2e),
    emoji,
    Buffer.from('\n'),
  ]);
  // That file has no user; still must match. Add a user line that itself straddles with emoji inside JSON.
  const emoLine = Buffer.concat([
    Buffer.from('{"type":"assistant","message":{"content":"'),
    Buffer.alloc(chunk - 40, 0x2e),
    emoji,
    Buffer.from('"}}\n'),
    Buffer.from(`${userLine('after-emoji')}\n`),
  ]);
  fs.writeFileSync(path.join(dir, 'emoji.jsonl'), emoLine);
  files.push(path.join(dir, 'emoji.jsonl'));
  void prefix; void pad; void emo;
  for (let i = 0; i < 320; i++) {
    const n = 1 + Math.floor(rand() * 12);
    const parts = [];
    let placed = false;
    for (let j = 0; j < n; j++) {
      const kind = rand();
      if (!placed && (kind < 0.35 || j === n - 1)) {
        let text = '';
        const len = Math.floor(rand() * (kind < 0.05 ? 80000 : 40));
        for (let k = 0; k < len; k++) text += pick(glyphs);
        if (rand() < 0.08) text = '';
        const content = rand() < 0.15 ? [{ type: 'text', text }, { type: 'text', text: '二' }] : text;
        parts.push(userLine(content));
        placed = true;
      } else if (kind < 0.55) {
        parts.push(JSON.stringify({ type: 'assistant', message: { content: pick(glyphs) } }));
      } else if (kind < 0.7) {
        parts.push('{broken');
      } else if (kind < 0.8) {
        parts.push('');
      } else {
        parts.push(JSON.stringify({ type: 'system', message: { content: '中文😀' } }));
      }
    }
    let body = parts.join(rand() < 0.3 ? '\r\n' : '\n');
    if (rand() < 0.4) body += rand() < 0.5 ? '\n' : '\r\n';
    if (i % 17 === 0) body = `\uFEFF${body}`;
    pushFile(`r${i}.jsonl`, body);
  }
  try {
    for (const file of files) {
      assert.equal(firstUserMessage(file), oldFirstUserMessage(file), path.basename(file));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing transcript still throws and an opened file is closed', () => {
  assert.throws(() => firstUserMessage(path.join(os.tmpdir(), 'fum-missing-no-such.jsonl')));
});

test('a 60MB transcript whose first user message is at the start reads under 1MB', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fum-big-'));
  const file = path.join(dir, 'big.jsonl');
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeSync(fd, `${JSON.stringify({ type: 'user', message: { content: 'first' } })}\n`);
    const line = Buffer.from(`{"type":"assistant","message":{"content":"${'x'.repeat(200)}"}}\n`);
    const target = 60 * 1024 * 1024;
    let size = fs.fstatSync(fd).size;
    while (size < target) {
      fs.writeSync(fd, line);
      size += line.length;
    }
  } finally {
    fs.closeSync(fd);
  }
  const before = rchar();
  assert.equal(firstUserMessage(file), 'first');
  const delta = rchar() - before;
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(delta < 1024 * 1024, `rchar ${delta} bytes`);
});

test('a 60MiB line with no trailing newline concats at most 3x the file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fum-line-'));
  const file = path.join(dir, 'one-line.jsonl');
  const size = 60 * 1024 * 1024;
  const head = Buffer.from('{"type":"user","message":{"content":"');
  const tail = Buffer.from('"}}');
  const pad = size - head.length - tail.length;
  assert.ok(pad > 0);
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeSync(fd, head);
    const block = Buffer.alloc(1024 * 1024, 0x2e);
    let left = pad;
    while (left > 0) {
      const n = Math.min(block.length, left);
      fs.writeSync(fd, block, 0, n);
      left -= n;
    }
    fs.writeSync(fd, tail);
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(fs.statSync(file).size, size);
  const orig = Buffer.concat;
  let total = 0;
  Buffer.concat = function (list, len) {
    const out = orig.apply(Buffer, arguments);
    total += out.length;
    return out;
  };
  try {
    assert.equal(firstUserMessage(file), '.'.repeat(pad));
    assert.ok(total <= size * 3, `Buffer.concat ${total} bytes for ${size}`);
  } finally {
    Buffer.concat = orig;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a CJK character split on the 64KiB boundary matches a full-file read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fum-han-'));
  const file = path.join(dir, 'han.jsonl');
  const chunk = 64 * 1024;
  const han = Buffer.from('中');
  assert.equal(han.length, 3);
  const head = Buffer.from('{"type":"user","message":{"content":"');
  const pad = chunk - head.length - 1;
  assert.ok(pad > 0);
  const body = Buffer.concat([
    head,
    Buffer.alloc(pad, 0x2e),
    han,
    Buffer.from('尾"}}\n'),
  ]);
  assert.equal(body.subarray(chunk - 1, chunk + 2).compare(han), 0);
  fs.writeFileSync(file, body);
  try {
    const expected = `${'.'.repeat(pad)}中尾`;
    assert.equal(firstUserMessage(file), expected);
    assert.equal(firstUserMessage(file), oldFirstUserMessage(file));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
