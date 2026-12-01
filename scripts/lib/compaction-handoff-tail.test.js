'use strict';
// The model note is append-only: the injected section must carry the NEWEST sections and the LAST 接續表.
// These tests exercise the legacy session-file read path (AUTOPILOT_HANDOFF_READER=legacy, the escape hatch);
// the store reader's tail behaviour is covered by the budget tests in handoff-read.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('./compaction-handoff.js');

// The store reader is the default and resolves its seat from the env; without a seat it refuses to read
// the legacy file. Pin the legacy reader for the whole file: every fixture below is a legacy session file.
process.env.AUTOPILOT_HANDOFF_READER = 'legacy';

function note(sections) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-tail-'));
  fs.writeFileSync(path.join(dir, 's1.md'), sections);
  const old = (Date.now() - 600000) / 1000;
  fs.utimesSync(path.join(dir, 's1.md'), old, old);
  return dir;
}
function appendOnly(n) {
  let t = '# 交接標題\n';
  for (let i = 1; i <= n; i++) {
    t += `## 第${i}輪\nMARK_${i} ${'填充內容 x'.repeat(60)}\n\n## 接續表\n\`\`\`yaml\noperator_thread: TABLE_${i}\n\`\`\`\n\n`;
  }
  return t;
}

test('a 50 KB append-only note injects the newest section, drops the oldest and says so', () => {
  const body = appendOnly(60);
  assert.ok(Buffer.byteLength(body) > 50000);
  const dir = note(body);
  try {
    const out = h.modelNoteSection({ sessionId: 's1', now: Date.now(), dirs: { handoff: dir } });
    assert.ok(out.includes('MARK_60'), 'newest section present');
    assert.ok(!out.includes('MARK_1 '), 'oldest section absent');
    assert.ok(out.includes('舊段略'), 'skipped-sections marker present');
    assert.ok(out.includes('# 交接標題'), 'title line kept');
    assert.ok(Buffer.byteLength(out) <= 4000, `section within SECTION_CAPS.model, got ${Buffer.byteLength(out)}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a note over the 256 KB read window still shows the tail, with the file title', () => {
  const dir = note(appendOnly(400));
  try {
    const out = h.modelNoteSection({ sessionId: 's1', now: Date.now(), dirs: { handoff: dir } });
    assert.ok(out.includes('MARK_400'));
    assert.ok(!out.includes('MARK_1 '));
    assert.ok(out.includes('# 交接標題'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a note with no ## section at all keeps its tail bytes', () => {
  const dir = note(`${'N'.repeat(20000)}TAIL_END`);
  try {
    const out = h.modelNoteSection({ sessionId: 's1', now: Date.now(), dirs: { handoff: dir } });
    assert.ok(out.includes('TAIL_END'));
    assert.ok(Buffer.byteLength(out) <= 4000);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('several 接續表 blocks: the PM table section takes the last one', () => {
  const sink = { text: '' };
  const dir = note(appendOnly(5));
  try {
    h.modelNoteSection({ sessionId: 's1', now: Date.now(), dirs: { handoff: dir }, sink });
    const sec = h.handoffTableSection ? h.handoffTableSection(sink.text, true) : null;
    assert.ok(sec, 'handoffTableSection exported');
    assert.ok(sec.includes('TABLE_5'));
    assert.ok(!sec.includes('TABLE_1\n') && !sec.includes('TABLE_1 '));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
