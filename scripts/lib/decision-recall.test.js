'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dr = require('./decision-recall.js');

// Synthetic cards (the 搬遷後權限表 PM-address case); no real card content.
const CARDS = [
  { state: 'answered', card: { card_id: 'd-3f8dd50f', question: '搬遷後權限表要把 PM 地址換成哪個？', options: [{ label: 'A', description: '換成 cookys/<host>/pm--claude' }, { label: 'B', description: '維持舊地址' }] }, answer: { answer_id: 'a-0001', option: 'A', free_text: '換成 cookys/<host>/pm--claude', answered_at: '2026-11-30T00:00:00Z' } },
  { state: 'answered', card: { card_id: 'd-1ced5a06', question: '搬遷後權限表要把 PM 地址換成哪個？', options: null }, answer: { answer_id: 'a-0002', free_text: '換成 cookys/<host>/pm--claude' } },
  { state: 'open', card: { card_id: 'd-open0001', question: '搬遷後權限表要把 PM 地址換成哪個？' } },
];
const env0 = { AUTOPILOT_DECISION_RECALL_EMBED: 'off', AUTOPILOT_RECALL_RECORDS_DIR: '/nonexistent-dr-records', AUTOPILOT_CONFIG_FILE: '/nonexistent-dr-config.json' };
const run = (q, extra = {}) => dr.recall(q, { env: env0, fleetCards: () => CARDS, ...extra });

test('thresholds are pinned', () => {
  assert.equal(dr.THRESHOLD, 0.4);
  assert.equal(dr.MIN_SHARED, 3);
  assert.equal(dr.MAX_HITS, 3);
});

test('new wording hits both answered cards with card id and answer_id; open card is ignored', () => {
  const r = run('PM 新地址換授權表');
  assert.deepEqual(r.hits.map((h) => h.card_id).sort(), ['d-1ced5a06', 'd-3f8dd50f']);
  assert.deepEqual(r.hits.map((h) => h.answer_id).sort(), ['a-0001', 'a-0002']);
  assert.match(dr.describe(r.hits[0]), /d-[0-9a-f]{8} a-000\d：(A )?換成 cookys\/<host>\/pm--claude/);
});

test('four phrasings of the same question all hit', () => {
  for (const q of ['PM 新地址換授權表', '搬遷後權限表要換成哪個 PM 地址', '授權表的 PM 位址怎麼改', 'PM 換了新地址，權限表要更新嗎']) {
    assert.ok(run(q).hits.length >= 1, q);
  }
});

test('unrelated questions do not hit', () => {
  for (const q of ['是否要為 kimi 週額度續約', '要不要把授權表的備份排程改成每週一次']) assert.equal(run(q).hits.length, 0, q);
});

test('all sources missing -> no hits, no throw', () => {
  const r = dr.recall('PM 新地址換授權表', { env: env0, fleetCards: () => { throw new Error('no fleet'); } });
  assert.deepEqual(r.hits, []);
  assert.ok(r.notes.some((n) => /fleet skipped: no fleet/.test(n)));
});

test('ledger source: .tsv lines compared as plain text', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-ledger-'));
  const f = path.join(dir, 'go.tsv');
  fs.writeFileSync(f, '2026-11-30\t權限表 PM 地址 已換成 cookys/<host>/pm--claude\n2026-11-30\t週額度續約 kimi\n');
  try {
    const r = dr.recall('PM 新地址換授權表', { env: { ...env0, AUTOPILOT_DECISION_RECALL_LEDGER: f }, fleetCards: () => [] });
    assert.equal(r.hits.length, 1);
    assert.equal(r.hits[0].source, 'ledger');
    assert.equal(r.hits[0].ref, 'go.tsv');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('records source: dir lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-rec-'));
  fs.writeFileSync(path.join(dir, 'r.md'), '操作員答：權限表的 PM 地址換成新的 pm--claude 地址\n');
  try {
    const r = dr.recall('PM 新地址換授權表', { env: { ...env0, AUTOPILOT_RECALL_RECORDS_DIR: dir }, fleetCards: () => [] });
    assert.equal(r.hits[0].source, 'records');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('injected similarity backend is used; a failing backend falls back to keywords with a note', () => {
  const only = run('完全無關的字', { similarity: (q, c) => c.map(() => 0.9) });
  assert.equal(only.hits.length, 2);
  const bad = run('PM 新地址換授權表', { similarity: () => { throw new Error('embedding down'); } });
  assert.equal(bad.hits.length, 2);
  assert.ok(bad.notes.some((n) => /similarity backend failed \(embedding down\); fell back to keywords/.test(n)));
  const shape = run('PM 新地址換授權表', { similarity: () => [1] });
  assert.ok(shape.notes.some((n) => /fell back/.test(n)));
});

test('max 3 hits', () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ ...CARDS[0], card: { ...CARDS[0].card, card_id: `d-0000000${i}` }, answer: { answer_id: `a-${i}`, option: 'A' } }));
  assert.equal(run('PM 新地址換授權表', { fleetCards: () => many }).hits.length, 3);
});

// Shapes of `fleet decision list --all --json` for hub cards answered in-session: no `answer` object.
const HUB = (extra) => ({ state: 'answered', basis: 'in_session', source: 'hub', card: { card_id: 'd-aaaa0001', question: '搬遷後權限表要把 PM 地址換成哪個？', options: [{ label: '甲', description: '長說明'.repeat(50) }] }, ...extra });
const fakeFleet = (body) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-fleet-'));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(path.join(dir, 'out'), body);
  fs.writeFileSync(bin, `#!/bin/sh\ncat "${path.join(dir, 'out')}"\n`, { mode: 0o755 });
  return { dir, env: { ...env0, PATH: process.env.PATH, AUTOPILOT_DECISION_RECALL_FLEET_BIN: bin } };
};

test('answered hub card without an answer object still hits (original question)', () => {
  for (const extra of [{}, { answer_content_sha256: 'x' }]) {
    const f = fakeFleet(JSON.stringify({ cards: [HUB(extra)] }));
    try {
      const r = dr.recall(HUB().card.question, { env: f.env });
      assert.equal(r.hits.length, 1);
      assert.equal(r.hits[0].card_id, 'd-aaaa0001');
      assert.match(r.hits[0].answer, /答覆內容未同步/);
    } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
  }
});

test('fleet output above 1 MiB is read', () => {
  const f = fakeFleet(JSON.stringify({ cards: [HUB()], pad: 'x'.repeat(2 * 1024 * 1024) }));
  try { assert.equal(dr.recall(HUB().card.question, { env: f.env }).hits.length, 1); } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('verbatim question hits even when the similarity backend scores it low', () => {
  const r = dr.recall(`${HUB().card.question}\n背景`, { env: env0, fleetCards: () => [HUB()], similarity: (q, c) => c.map(() => 0.1) });
  assert.equal(r.hits.length, 1);
});

test('short verbatim question hits when the backend scores it low', () => {
  const short = HUB({ card: { ...HUB().card, question: '要部署嗎？' } });
  const r = dr.recall('要部署嗎？', { env: env0, fleetCards: () => [short], similarity: (q, c) => c.map(() => 0.1) });
  assert.equal(r.hits.length, 1);
});

test('source read failures are user-visible warnings', () => {
  const f = fakeFleet('not json');
  try {
    assert.ok(dr.warnings(dr.recall('PM 新地址換授權表', { env: f.env }).notes).some((n) => /^fleet skipped/.test(n)));
    const g = dr.recall('PM 新地址換授權表', { env: { ...env0, AUTOPILOT_DECISION_RECALL_FLEET_BIN: '/nonexistent-fleet' } });
    assert.ok(dr.warnings(g.notes).some((n) => /fleet decision list skipped/.test(n)));
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

// Keyword fallback (embedding down): a long records paragraph that restates the question and then adds rationale used to dilute
// the overlap coefficient below THRESHOLD, so a reworded re-ask passed the guard (live miss on card d-3f8dd50f). Synthetic text.
const LONG_REC = '- 操作員已答（d-3f8dd50f）：「搬遷後權限表要把 PM 地址換成哪個？」選 A，換成 cookys/aimax395/pm--claude；理由是舊地址已退役，新地址由新的 PM 席持有，授權表、fleet 路由、備份排程清單都照這個改，不另開卡，之後各 lane 以此為準。';
const withRecords = (q) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-long-'));
  fs.writeFileSync(path.join(dir, 'r.md'), `${LONG_REC}\n`);
  try { return dr.recall(q, { env: { ...env0, AUTOPILOT_RECALL_RECORDS_DIR: dir }, fleetCards: () => [] }); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

test('keyword fallback: reworded multi-line re-ask hits a long records paragraph', () => {
  const r = withRecords('背景：機器搬遷完成。\n問題：授權表裡 PM 的位址，要改成新的還是維持舊的？\n選項 A 換新 B 維持舊\n建議 A。');
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].source, 'records');
});

test('keyword fallback: a different question against the same long paragraph still passes', () => {
  const r = withRecords('背景：kimi 週額度即將重置。\n問題：要不要續約 kimi 週額度？\n選項 A 續約 B 不續。建議 A。');
  assert.equal(r.hits.length, 0);
});

test('keyword fallback: shared background wording with a different question still passes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-ctx-'));
  fs.writeFileSync(path.join(dir, 'r.md'), '生產環境 資料庫 備份 保留；保留期限改為九十天，過期備份由排程清除，並且每週一由維運席檢查清除結果、把異常回報給 PM，歸檔舊的備份清單到冷儲存，操作員已答 A，之後各 lane 照辦不再詢問，也不必另外開卡確認，理由已寫進 ledger，後續變更才需要重新詢問操作員。\n');
  try {
    const r = dr.recall('生產環境 資料庫 備份 加密金鑰要不要每季輪替？選項 A 輪替 B 不輪替，建議 A，請決定。', { env: { ...env0, AUTOPILOT_RECALL_RECORDS_DIR: dir }, fleetCards: () => [] });
    assert.equal(r.hits.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
