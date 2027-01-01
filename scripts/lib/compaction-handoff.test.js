'use strict';
// compaction-handoff: modelNoteSection 的 store 模式行為（P5 前修復，PM 01M8QFYGTR）。
// (1) store 模式下 seat 解析失敗不再靜默落回舊制手寫檔——那是 compaction 雙注入的來源。
require('./test-tmp').isolateTmp('ch-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { modelNoteSection, inboundSection } = require('./compaction-handoff.js');

// The seat resolver (hooks/lib/pm-resume.js resolveSeatResult) consults the env seat names
// FLEET_SEAT / FLEET_MEMBER before `fleet whoami --session`. A test process inherits whatever the executor
// carried (dispatch children of a seat session get FLEET_SEAT), which would let the "unresolved" cases
// resolve through the env instead of the whoami stub. Every env-scrubbing helper below therefore also
// clears the seat-name env so "解析不到" really resolves to nothing.
const SEAT_ENV_KEYS = ['FLEET_SEAT', 'FLEET_MEMBER'];

function withSeatEnv(d, binBody, fn) {
  const bin = path.join(d, 'fleet');
  fs.writeFileSync(bin, binBody, { mode: 0o755 });
  const keys = ['AUTOPILOT_FLEET_ADDRESS', 'FLEET_ADDRESS', 'AUTOPILOT_HANDOFF_ROOT', 'HOME', 'AUTOPILOT_FLEET_BIN', 'FLEET_BIN', 'CLAUDE_CODE_SESSION_ID', 'AUTOPILOT_HANDOFF_READER', ...SEAT_ENV_KEYS];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  delete process.env.AUTOPILOT_FLEET_ADDRESS;
  delete process.env.FLEET_ADDRESS;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.AUTOPILOT_HANDOFF_READER;
  for (const k of SEAT_ENV_KEYS) delete process.env[k];
  process.env.HOME = d;
  process.env.AUTOPILOT_FLEET_BIN = bin;
  process.env.FLEET_BIN = bin;
  try { return fn(); } finally {
    for (const k of keys) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
      else delete process.env[k];
    }
  }
}

test('modelNoteSection: store 模式 + seat 解析失敗 -> unavailable，不再讀舊制手寫檔', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-compact-'));
  const legacyDir = path.join(d, 'handoff');
  fs.mkdirSync(legacyDir);
  const legacyFile = path.join(legacyDir, 'deadbeef-0000-0000-0000-000000000000.md');
  fs.writeFileSync(legacyFile, '# handoff\nLEGACY-CONTENT-MARKER\n');
  withSeatEnv(d, '#!/bin/sh\nexit 1\n', () => {
    const out = modelNoteSection({ sessionId: 'deadbeef-0000-0000-0000-000000000000', dirs: { handoff: legacyDir } });
    assert.match(out, /^unavailable: fleet seat unresolved \(/);
    assert.ok(!/^unavailable: fleet seat unresolved$/.test(out), '必須寫明原因，不得只有 unresolved');
    assert.ok(out.trim().length > 0, '不得靜默空白');
    assert.ok(!out.includes('set AUTOPILOT_FLEET_ADDRESS'), '舊的未解析提示不得出現');
    assert.ok(!out.includes('LEGACY-CONTENT-MARKER'), '舊制檔內容不得出現');
  });
});

test('modelNoteSection: store 模式 + FLEET_SEAT 環境席位（whoami 壞掉）走環境來源讀交接，不報 unavailable', () => {
  // 修正輪新增例：設 FLEET_SEAT 時 resolveSeatResult 走環境來源（在 whoami 之前），交接要照樣讀到。
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-compact-envseat-'));
  const sid = 'sess-envseat';
  const seat = 'pm--claude';
  const root = path.join(d, 'handoff-root');
  const dir = path.join(root, seat);
  fs.mkdirSync(dir, { recursive: true });
  const file = '000001-20261219T000000Z-precompact.md';
  fs.writeFileSync(path.join(dir, file), [
    '---', 'schema_version: 1', `seat: ${seat}`, 'role: pm', `session_id: ${sid}`, 'seq: 1',
    'ts: 2026-12-19T00:00:00Z', 'trigger: precompact', 'model_note: present', 'hub_truncated: false', '---', '',
    '## 機械段', '### fleet_resume (status: ok)', '{"status":"ok","sections":{}}', '',
    '## 模型段', 'ENV-SEAT-MARKER', '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'index.jsonl'), `${JSON.stringify({ file, ts: '2026-12-19T00:00:00Z', seq: 1, trigger: 'precompact', has_model_note: true, open_ids: [], summary: 's1' })}\n`);
  fs.writeFileSync(path.join(dir, 'LATEST'), `${file}\n`);
  fs.writeFileSync(path.join(dir, 'LATEST_WITH_NOTE'), `${file}\n`);
  const legacyDir = path.join(d, 'legacy');
  fs.mkdirSync(legacyDir);
  fs.writeFileSync(path.join(legacyDir, `${sid}.md`), 'LEGACY-CONTENT-MARKER\n');
  // The whoami stub always fails (session_unknown exit 2, the ctl symptom): the seat must come from FLEET_SEAT.
  const stub = '#!/bin/sh\nif [ "$1" = "whoami" ]; then echo "session_unknown: $3" >&2; exit 2; fi\nexit 1\n';
  withSeatEnv(d, stub, () => {
    process.env.AUTOPILOT_HANDOFF_ROOT = root;
    process.env.FLEET_SEAT = seat;
    const out = modelNoteSection({ sessionId: sid, now: Date.parse('2026-12-19T01:00:00Z'), dirs: { handoff: legacyDir }, deadlineAt: Date.now() + 5000 });
    assert.ok(out.includes('ENV-SEAT-MARKER'), out);
    assert.ok(out.includes('<seat-handoff '), out);
    assert.ok(!out.includes('unavailable'), out);
    assert.ok(!out.includes('LEGACY-CONTENT-MARKER'), out);
  });
});

test('modelNoteSection: 無位址環境變數時，whoami --session 解到的席位交接要出現', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-compact-sess-'));
  const sid = 'sess-hand-1';
  const seat = 'lane--claude';
  const root = path.join(d, 'handoff-root');
  const dir = path.join(root, seat);
  fs.mkdirSync(dir, { recursive: true });
  const file = '000001-20261203T000000Z-manual.md';
  fs.writeFileSync(path.join(dir, file), [
    '---', 'schema_version: 1', `seat: ${seat}`, 'role: member', `session_id: ${sid}`, 'seq: 1',
    'ts: 2026-12-03T00:00:00Z', 'trigger: manual', 'model_note: present', 'hub_truncated: false', '---', '',
    '## 機械段', '### fleet_resume (status: ok)', '{"status":"ok","sections":{}}', '',
    '## 模型段', 'SEAT-NOTE-MARKER', '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'index.jsonl'), `${JSON.stringify({ file, ts: '2026-12-03T00:00:00Z', seq: 1, trigger: 'manual', has_model_note: true, open_ids: [], summary: 's1' })}\n`);
  fs.writeFileSync(path.join(dir, 'LATEST'), `${file}\n`);
  fs.writeFileSync(path.join(dir, 'LATEST_WITH_NOTE'), `${file}\n`);
  const legacyDir = path.join(d, 'legacy');
  fs.mkdirSync(legacyDir);
  fs.writeFileSync(path.join(legacyDir, `${sid}.md`), 'LEGACY-CONTENT-MARKER\n');
  const stub = `#!/bin/sh
if [ "$1" = "whoami" ] && [ "$2" = "--session" ] && [ "$3" = "${sid}" ]; then
  printf '%s\\n' 'ns/courier/${seat}'
  exit 0
fi
if [ "$1" = "whoami" ]; then
  printf '%s\\n' 'address: ns/host/fleet-cli'
  exit 0
fi
exit 1
`;
  withSeatEnv(d, stub, () => {
    process.env.AUTOPILOT_HANDOFF_ROOT = root;
    const out = modelNoteSection({ sessionId: sid, now: Date.parse('2026-12-03T01:00:00Z'), dirs: { handoff: legacyDir }, deadlineAt: Date.now() + 5000 });
    assert.ok(out.includes('SEAT-NOTE-MARKER'), out);
    assert.ok(out.includes('<seat-handoff '), out);
    assert.ok(!out.includes('LEGACY-CONTENT-MARKER'));
    assert.ok(!out.includes('set AUTOPILOT_FLEET_ADDRESS'));
  });
});

test('modelNoteSection: AUTOPILOT_FLEET_BIN 壞掉時仍用 seat-handoff 的 ~/.local/bin/fleet，印最新交接', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-compact-localbin-'));
  const sid = 'sess-localbin';
  const seat = 'lane--claude';
  const root = path.join(d, 'handoff-root');
  const dir = path.join(root, seat);
  fs.mkdirSync(path.join(d, '.local', 'bin'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const file = '000002-20261204T000000Z-precompact.md';
  fs.writeFileSync(path.join(dir, file), [
    '---', 'schema_version: 1', `seat: ${seat}`, 'role: member', `session_id: ${sid}`, 'seq: 2',
    'ts: 2026-12-04T00:00:00Z', 'trigger: precompact', 'model_note: present', 'hub_truncated: false', '---', '',
    '## 機械段', '### fleet_resume (status: ok)', '{"status":"ok","sections":{}}', '',
    '## 模型段', 'LATEST-INFLIGHT-MARKER', '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'index.jsonl'), `${JSON.stringify({ file, ts: '2026-12-04T00:00:00Z', seq: 2, trigger: 'precompact', has_model_note: true, open_ids: [], summary: 'inflight' })}\n`);
  fs.writeFileSync(path.join(dir, 'LATEST'), `${file}\n`);
  fs.writeFileSync(path.join(dir, 'LATEST_WITH_NOTE'), `${file}\n`);
  fs.writeFileSync(path.join(d, '.local', 'bin', 'fleet'), `#!/bin/sh
if [ "$1" = "whoami" ] && [ "$2" = "--session" ] && [ "$3" = "${sid}" ]; then printf '%s\\n' 'ns/courier/${seat}'; exit 0; fi
printf '%s\\n' 'address: ns/host/fleet-cli'; exit 0
`, { mode: 0o755 });
  const legacyDir = path.join(d, 'legacy');
  fs.mkdirSync(legacyDir);
  fs.writeFileSync(path.join(legacyDir, `${sid}.md`), 'LEGACY-CONTENT-MARKER\n');
  const keys = ['AUTOPILOT_FLEET_ADDRESS', 'FLEET_ADDRESS', 'AUTOPILOT_HANDOFF_ROOT', 'HOME', 'AUTOPILOT_FLEET_BIN', 'FLEET_BIN', 'CLAUDE_CODE_SESSION_ID', 'AUTOPILOT_HANDOFF_READER', ...SEAT_ENV_KEYS];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  try {
    delete process.env.AUTOPILOT_FLEET_ADDRESS;
    delete process.env.FLEET_ADDRESS;
    delete process.env.FLEET_BIN;
    delete process.env.AUTOPILOT_HANDOFF_READER;
    for (const k of SEAT_ENV_KEYS) delete process.env[k];
    process.env.HOME = d;
    process.env.AUTOPILOT_FLEET_BIN = path.join(d, 'missing-fleet');
    process.env.AUTOPILOT_HANDOFF_ROOT = root;
    const out = modelNoteSection({ sessionId: sid, now: Date.parse('2026-12-04T01:00:00Z'), dirs: { handoff: legacyDir }, deadlineAt: Date.now() + 5000 });
    assert.ok(out.includes('LATEST-INFLIGHT-MARKER'), out);
    assert.ok(out.includes('<seat-handoff '), out);
    assert.ok(!out.includes('unavailable'), out);
    assert.ok(!out.includes('LEGACY-CONTENT-MARKER'));
  } finally {
    for (const k of keys) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
      else delete process.env[k];
    }
  }
});

test('inboundSection prefers non-patrol messages when patrol wakes arrive after chats', () => {
  const chats = [0, 1, 2].map((i) => ({ message_id: `chat-${i}`, from: 'ns/member/a', kind: 'chat', first_line: 'please answer' }));
  const wakes = [0, 1, 2, 3, 4].map((i) => ({ message_id: `wake-${i}`, from: 'ns/courier/member', kind: 'wake', first_line: 'patrol wake' }));
  const items = [...chats, ...wakes];
  let listed = '';
  const out = inboundSection(items, undefined, (text) => { listed = text; return '/tmp/inbound-list.txt'; });
  assert.match(out, /這 8 則在壓縮前到達/);
  for (const chat of chats) assert.match(out, new RegExp(chat.message_id));
  assert.ok(!/wake-\d/.test(out), out);
  assert.match(listed, /wake-4/);
  assert.match(listed, /chat-0/);
  const onlyWakes = inboundSection(wakes);
  assert.match(onlyWakes, /wake-2/);
  assert.match(onlyWakes, /wake-4/);
  assert.ok(!/wake-0/.test(onlyWakes));
});

test('openTasksPart: tasks --mine --json over 1 MB still renders (PM seat, ENOBUFS, 01M9JHFRVH)', () => {
  const { openTasksPart } = require('./compaction-handoff.js');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bigfleet-'));
  const rows = path.join(d, 'rows.json');
  const list = [];
  for (let i = 0; i < 600; i++) list.push({ id: `01M9AAAAAAAAAAAAAAAAAA${String(i).padStart(4, '0')}`, state: 'running', title: 'x'.repeat(2000) });
  fs.writeFileSync(rows, JSON.stringify(list));
  withSeatEnv(d, `#!/bin/sh\ncat '${rows}'\n`, () => {
    const part = openTasksPart({ deadlineAt: Date.now() + 10000 });
    assert.ok(!part.err, JSON.stringify(part.err));
    assert.notStrictEqual(part.rendered, false);
  });
});
