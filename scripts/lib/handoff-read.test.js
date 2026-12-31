'use strict';
// handoff-read (P3): the one read function. Fixtures are written by hand into a sandbox root, never the real state dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readHandoff, conflicts, readerMode, seatOfAddress, CAPS } = require('./handoff-read.js');
const nv = require('./handoff-note-validate.js');
const { mkTestTmp } = require('./test-tmp');

const ID1 = '01M8Q7AVS0DF2PRNWNXBK7J5H8';
const ID2 = '01M8Q7AVS0DF2PRNWNXBK7J5H9';
const ID3 = '01M8Q7AVS0DF2PRNWNXBK7J5HA';
const NOW = Date.parse('2026-12-02T12:00:00Z');
const bytes = (s) => Buffer.byteLength(s);
const count = (s, needle) => s.split(needle).length - 1;

const note = (over = {}) => ({
  intent: '把交接讀端合一並切換三處舊讀法，今天內合進 develop',
  next_steps: [{ kind: 'act', text: '寫整合測試', ref: ID1 }, { kind: 'wait', text: '等 PM 換版 go', who: 'pm' }],
  decisions: [{ text: '預設走 store 讀法', ref: 'abc1234' }],
  traps: ['舊檔不要再刪'], open_questions: ['P4 何時接'], ...over,
});

function sandbox() {
  const d = mkTestTmp('ho-read-');
  const root = path.join(d, 'root');
  const legacy = path.join(d, 'legacy');
  fs.mkdirSync(root); fs.mkdirSync(legacy);
  const env = { AUTOPILOT_HANDOFF_ROOT: root, AUTOPILOT_MODEL_HANDOFF_DIR: legacy };
  // put(seat, [{seq, ts, mn, carriedFrom, body, hubTrunc, rows, operator, trigger, noPointer}]) writes files, index and pointers.
  function put(seat, specs) {
    const dir = path.join(root, seat);
    fs.mkdirSync(dir, { recursive: true });
    const index = [];
    let latest = null;
    let withNote = null;
    for (const s of specs) {
      const ts = s.ts || new Date(NOW - 60000).toISOString();
      const file = `${String(s.seq).padStart(6, '0')}-${ts.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${s.trigger || 'manual'}.md`;
      const rowsJson = JSON.stringify({ status: 'ok', sections: { IN_FLIGHT: { total: (s.rows || [ID1]).length, shown: (s.rows || [ID1]).length, rows: (s.rows || [ID1]).map((i) => `${i} working x`) } } });
      const text = [
        '---', 'schema_version: 1', `seat: ${seat}`, 'role: pm', 'session_id: S1', `seq: ${s.seq}`, `ts: ${ts}`, `trigger: ${s.trigger || 'manual'}`,
        'prev_file: ', 'prev_sha16: ', `model_note: ${s.mn || 'present'}`, `carried_from: ${s.carriedFrom || ''}`, `hub_truncated: ${!!s.hubTrunc}`, '---', '',
        '## 機械段', '### fleet_resume (status: ok)', rowsJson,
        '### operator (status: ok)', JSON.stringify({ status: 'ok', last_operator: s.operator === undefined ? '先做讀端' : s.operator }),
        ...(s.body === undefined || s.body === null ? [] : ['', '## 模型段', s.body]), '',
      ].join('\n');
      fs.writeFileSync(path.join(dir, file), text);
      const has = s.body !== undefined && s.body !== null;
      index.push({ file, ts, seq: s.seq, trigger: s.trigger || 'manual', has_model_note: has, open_ids: s.rows || [ID1], summary: `s${s.seq}` });
      latest = file;
      if (has) withNote = file;
    }
    fs.writeFileSync(path.join(dir, 'index.jsonl'), index.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'LATEST'), latest + '\n');
    if (withNote) fs.writeFileSync(path.join(dir, 'LATEST_WITH_NOTE'), withNote + '\n');
    return dir;
  }
  return { d, env, put, legacy };
}

test('store: live section as given, full model section, index lists only note-bearing files (5 at most), one block', () => {
  const sb = sandbox();
  const specs = [];
  for (let i = 1; i <= 8; i++) specs.push({ seq: i, body: nv.render(note()) });
  specs.push({ seq: 9, mn: 'missing' });
  sb.put('pm--claude', specs);
  const r = readHandoff({ seat: 'pm--claude', source: 'clear', live: `IN_FLIGHT ${ID1} 先做\nUNLANDED 無`, now: NOW, env: sb.env });
  assert.strictEqual(r.kind, 'store');
  assert.match(r.text, /## 即時段\nIN_FLIGHT 01M8Q7AVS0DF2PRNWNXBK7J5H8 先做\nUNLANDED 無/);
  assert.ok(r.text.includes('intent: 把交接讀端合一') && r.text.includes('### traps') && r.text.includes('舊檔不要再刪'));
  assert.strictEqual(count(r.text, '<seat-handoff '), 1);
  const idx = r.text.split('## 索引')[1];
  assert.strictEqual(count(idx, '- 序號'), 5);
  assert.ok(idx.includes('序號 8 ') && !idx.includes('序號 3 ') && !idx.includes('序號 9 '), 'the missing-note file 9 is not listed');
  assert.ok(r.text.indexOf('## 即時段') < r.text.indexOf('## 模型段') && r.text.indexOf('## 模型段') < r.text.indexOf('## 索引'));
});

test('carried: newest file carries the note, shown as current; missing: an older file with content is picked and marked 較舊的一份', () => {
  const sb = sandbox();
  // Carried: seq2 (precompact) carries seq1's note — the max-seq content pick lands on seq2, no flag.
  sb.put('pm--claude', [{ seq: 1, body: nv.render(note()) }, { seq: 2, mn: 'carried', carriedFrom: 1, body: nv.render(note()), trigger: 'precompact' }]);
  const c = readHandoff({ seat: 'pm--claude', source: 'compact', now: NOW, env: sb.env });
  assert.ok(!/沿用自|本席未交/.test(c.text), 'the carried note is current, no 沿用/未交 flag');
  assert.ok(c.text.includes('next_steps'), 'the carried note is shown');
  // Missing: seq2 (stop) has no note, seq1 does — the pick lands on seq1, marked 較舊的一份.
  sb.put('worker--claude', [{ seq: 1, body: nv.render(note({ intent: undefined })) }, { seq: 2, mn: 'missing', trigger: 'stop' }]);
  const m = readHandoff({ seat: 'worker--claude', source: 'startup', now: NOW, env: sb.env });
  assert.ok(!/本席未交模型段/.test(m.text), 'an older file with content exists, so 未交 is not printed');
  assert.match(m.text, /較舊的一份（序號 1/);
  assert.ok(m.text.includes('next_steps'), 'older model section still shown');
  const ok = readHandoff({ seat: 'pm--claude', source: 'clear', now: NOW, env: sandbox().env });
  assert.ok(!/沿用自|本席未交/.test(ok.text));
});

test('stale: older than 24 h is marked, a fresh one is not', () => {
  const sb = sandbox();
  sb.put('pm--claude', [{ seq: 1, ts: new Date(NOW - 30 * 3600000).toISOString(), body: nv.render(note()) }]);
  assert.match(readHandoff({ seat: 'pm--claude', source: 'resume', now: NOW, env: sb.env }).text, /陳舊：這份交接是 30 小時前/);
  sb.put('fresh--claude', [{ seq: 1, ts: new Date(NOW - 3 * 3600000).toISOString(), body: nv.render(note()) }]);
  assert.ok(!/陳舊/.test(readHandoff({ seat: 'fresh--claude', source: 'resume', now: NOW, env: sb.env }).text));
});

test('legacy fallback: no store LATEST reads the newest old file and marks 舊格式; nothing at all is one 無交接 line, no throw', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.legacy, 'old.md'), '## 目標\nOLDOLD\n');
  const f = path.join(sb.legacy, 'new.md');
  fs.writeFileSync(f, `## 目標\n接續 S5F\n## 下一步\n做 ${ID1}\n`);
  fs.utimesSync(path.join(sb.legacy, 'old.md'), NOW / 1000 - 500, NOW / 1000 - 500);
  fs.utimesSync(f, NOW / 1000 - 10, NOW / 1000 - 10);
  const r = readHandoff({ seat: 'pm--claude', source: 'clear', now: NOW, env: sb.env });
  assert.strictEqual(r.kind, 'legacy');
  assert.match(r.text, /舊格式/);
  assert.ok(r.text.includes('接續 S5F') && !r.text.includes('OLDOLD'));
  const empty = sandbox();
  for (const seat of ['pm--claude', undefined, '../x', '']) {
    const n = readHandoff({ seat, source: 'startup', now: NOW, env: empty.env });
    assert.strictEqual(n.kind, 'none');
    assert.match(n.text, /無交接/);
    assert.strictEqual(n.text.split('\n').length, 1);
  }
});

test('conflicts: a ticket the live sections lack is 查無; with hub_truncated it is "可能在 500 筆截斷之外"; never 作廢', () => {
  const sb = sandbox();
  const body = nv.render(note({ next_steps: [{ kind: 'act', text: '做這張', ref: ID1 }, { kind: 'act', text: '另一張', ref: ID3 }] }));
  sb.put('pm--claude', [{ seq: 1, body, rows: [ID1] }]);
  const r = readHandoff({ seat: 'pm--claude', source: 'clear', now: NOW, env: sb.env });
  assert.match(r.text, new RegExp(`${ID3} 查無`));
  assert.ok(!r.text.includes(`${ID1} 查無`) && !/作廢/.test(r.text));
  sb.put('trunc--claude', [{ seq: 1, body, rows: [ID1], hubTrunc: true }]);
  const t = readHandoff({ seat: 'trunc--claude', source: 'clear', now: NOW, env: sb.env });
  assert.match(t.text, new RegExp(`${ID3} 不在即時段，可能在 500 筆截斷之外`));
  assert.ok(!t.text.includes('查無'));
  // the caller's live text counts too: an id only the live summary shows is not a conflict
  const l = readHandoff({ seat: 'pm--claude', source: 'clear', liveText: `IN_FLIGHT ${ID3} z`, now: NOW, env: sb.env });
  assert.ok(!l.text.includes(`${ID3} 查無`));
});

test('conflicts(): live source unavailable is not compared as 查無', () => {
  const profile = { sources: { fleet_resume: { status: 'unavailable', reason: 'timeout' }, git: { status: 'ok', branch: 'x' } }, hub_truncated: false, open_ids: [ID1] };
  const c = conflicts({ body: nv.render(note({ next_steps: [{ kind: 'act', text: 'x', ref: ID2 }] })), profile });
  assert.ok(c.lines.every((l) => !l.includes('查無')));
});

test('conflicts: verifyOpen resolves hub-known ids — open 不列行、closed 明說、unknown 保留原軟性行', () => {
  const sb = sandbox();
  const ID4 = '01M8Q7AVS0DF2PRNWNXBK7J5HB';
  const ID5 = '真的不是單號格式'; // 非�號：只在 wholeFile/mentioned 邏輯之外，驗證 unknown 分支用標準單號
  const body = nv.render(note({ next_steps: [
    { kind: 'act', text: 'a', ref: ID3 },
    { kind: 'act', text: 'b', ref: ID4 },
  ] }));
  sb.put('pm--claude', [{ seq: 1, body, rows: [ID1] }]);
  const verdicts = { [ID3]: 'open', [ID4]: 'closed' };
  const r = readHandoff({ seat: 'pm--claude', source: 'clear', now: NOW, env: sb.env, verifyOpen: () => verdicts });
  assert.ok(!r.text.includes(`${ID3} 不在即時段`), 'open 單不應出現衝突行');
  assert.match(r.text, new RegExp(`${ID4} 查無（hub 回報非開放狀態）`));
  const noVerify = readHandoff({ seat: 'pm--claude', source: 'clear', now: NOW, env: sb.env });
  assert.match(noVerify.text, new RegExp(`${ID3} 查無`), '沒給 verifyOpen 時行為不變');
});

test('validateLive: verifyOpen — hub open 單不再誤報，closed 升為 error，unknown 保留 warning', () => {
  const ID4 = '01M8Q7AVS0DF2PRNWNXBK7J5HB';
  const ID5 = '01M8Q7AVS0DF2PRNWNXBK7J5HC';
  const profile = { sources: { fleet_resume: { status: 'ok', sections: {} } }, hub_truncated: true, open_ids: [] };
  const n = note({ next_steps: [
    { kind: 'act', text: 'a', ref: ID3 },
    { kind: 'act', text: 'b', ref: ID4 },
    { kind: 'act', text: 'c', ref: ID5 },
  ] });
  const r = nv.validateLive(n, { profile, verifyOpen: () => ({ [ID3]: 'open', [ID4]: 'closed', [ID5]: 'unknown' }) });
  assert.deepEqual(r.errors, [assertErrId(ID4)]);
  assert.strictEqual(r.warnings.length, 1);
  assert.match(r.warnings[0].reason, new RegExp(`${ID5}.*hub list cut`));
});

function assertErrId(id) {
  return { field: 'next_steps[1].ref', reason: `${id} is closed in the hub` };
}

test('operator after the handoff goes before intent and is marked priority; older or same words do not', () => {
  const sb = sandbox();
  sb.put('pm--claude', [{ seq: 1, ts: new Date(NOW - 3600000).toISOString(), body: nv.render(note()), operator: '先做讀端' }]);
  const later = readHandoff({ seat: 'pm--claude', source: 'clear', now: NOW, env: sb.env, operator: { text: '改成先做 P4', ts: new Date(NOW - 60000).toISOString() } });
  const op = later.text.indexOf('操作員在交接之後說的話（優先於 intent）：改成先做 P4');
  assert.ok(op > 0 && op < later.text.indexOf('intent: 把交接讀端合一'));
  const earlier = readHandoff({ seat: 'pm--claude', source: 'clear', now: NOW, env: sb.env, operator: { text: '很久以前說的', ts: new Date(NOW - 7200000).toISOString() } });
  assert.ok(!earlier.text.includes('優先於 intent'));
  const same = readHandoff({ seat: 'pm--claude', source: 'clear', now: NOW, env: sb.env, operator: { text: '先做讀端' } });
  assert.ok(!same.text.includes('優先於 intent'));
  const differs = readHandoff({ seat: 'pm--claude', source: 'clear', now: NOW, env: sb.env, operator: { text: '別的話' } });
  assert.ok(differs.text.includes('優先於 intent'), 'no timestamp: words that differ from the stored last_operator are newer');
});

test('budget: a 50 KB model section stays within 8000 (6900 for compact) bytes and keeps the newest part', () => {
  const sb = sandbox();
  const lines = ['intent: 很長很長的模型段測試用意圖，超過二十個字元才合格', '### next_steps'];
  for (let i = 0; i < 1500; i++) lines.push(`- ${JSON.stringify({ kind: 'act', text: `步驟 ${i} 的說明文字湊長度`, ref: ID1 })}`);
  lines.push('### traps', '- NEWEST-TRAP-MARK');
  const big = lines.join('\n');
  assert.ok(bytes(big) > 50000);
  sb.put('pm--claude', [{ seq: 1, body: big }]);
  const live = `IN_FLIGHT ${ID1} 先做\n`;
  for (const [source, cap] of [['clear', CAPS.normal], ['startup', CAPS.normal], ['resume', CAPS.normal], ['compact', CAPS.compact]]) {
    const r = readHandoff({ seat: 'pm--claude', source, live, now: NOW, env: sb.env });
    assert.ok(bytes(r.text) <= cap, `${source}: ${bytes(r.text)} > ${cap}`);
    assert.ok(r.text.includes('NEWEST-TRAP-MARK'), `${source}: newest part kept`);
    assert.ok(r.text.includes(live.trim()) && r.text.includes('</seat-handoff>'), `${source}: live section and closing tag kept`);
    assert.match(r.text, /超過上限/);
  }
  assert.strictEqual(CAPS.normal, 8000);
  assert.strictEqual(CAPS.compact, 6900);
});

test('budget: a huge live summary is cut too, the block still fits', () => {
  const sb = sandbox();
  sb.put('pm--claude', [{ seq: 1, body: nv.render(note()) }]);
  const live = Array.from({ length: 800 }, (_, i) => `IN_FLIGHT ${i} 很長很長的一列`).join('\n');
  const r = readHandoff({ seat: 'pm--claude', source: 'compact', live, now: NOW, env: sb.env });
  assert.ok(bytes(r.text) <= CAPS.compact);
  assert.ok(r.text.includes('intent: 把交接讀端合一'));
});

test('switch and seat helpers', () => {
  assert.strictEqual(readerMode({}), 'store');
  assert.strictEqual(readerMode({ AUTOPILOT_HANDOFF_READER: 'store' }), 'store');
  assert.strictEqual(readerMode({ AUTOPILOT_HANDOFF_READER: 'legacy' }), 'legacy');
  assert.strictEqual(seatOfAddress('cookys/<host>/pm--claude'), 'pm--claude');
  assert.strictEqual(seatOfAddress('a/b/c--claude@sess-1'), 'c--claude');
  assert.strictEqual(seatOfAddress(''), null);
  assert.strictEqual(seatOfAddress(null), null);
});
