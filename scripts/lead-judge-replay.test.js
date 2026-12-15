'use strict';
// scripts/lead-judge-replay.test.js — Fleet-Task 01M99QK0DYMYZJTRVWV5J8TK6H.
// Fake fleet binary and fake gateway/model only: never the real fleet, never a
// real model, never endpoints.env.
//
// Negative control (scripts/CLAUDE.md): the label rule is asserted directly
// (labelRuling cases below) and the missed_escalations count is asserted in
// the summarize / e2e-run tests — deleting either turns this file red.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');

const LJ = require('./lead-judge-replay.js');

const SCRIPT = path.join(__dirname, 'lead-judge-replay.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lead-judge-replay-'));
}
const dayAgo = (n) => new Date(Date.now() - n * 86400e3).toISOString();

// ---- collect: parsing -----------------------------------------------------------------------------

test('extractJsonLine tolerates warning lines before the JSON', () => {
  const out = 'ts=2026-12-15T09:03:40.000Z fleet-courierd: warning: x\namendments: unavailable (y)\n{"a": 1}\n';
  assert.deepStrictEqual(LJ.extractJsonLine(out), { a: 1 });
  assert.strictEqual(LJ.extractJsonLine('no json here'), null);
  assert.strictEqual(LJ.extractJsonLine('ts=bad\n{broken'), null);
});

test('parseTasksList: rows, shape guard, time fields', () => {
  const rows = LJ.parseTasksList(
    JSON.stringify([
      { task_id: 'A'.repeat(26), updated_at: dayAgo(1) },
      { id: 'B'.repeat(26), created_at: dayAgo(2) },
      { state: 'no id' },
    ]),
  );
  assert.deepStrictEqual(
    rows.map((r) => [r.id, Boolean(r.at)]),
    [['A'.repeat(26), true], ['B'.repeat(26), true]],
  );
  assert.strictEqual(LJ.parseTasksList('nope'), null);
  assert.strictEqual(LJ.parseTasksList(JSON.stringify({ tasks: [{ task_id: 'C'.repeat(26) }] }))[0].id, 'C'.repeat(26));
});

test('filterRecent keeps rows inside the window (and timeless rows)', () => {
  const rows = [
    { id: 'in', at: dayAgo(1) },
    { id: 'old', at: dayAgo(40) },
    { id: 'naked', at: '' },
  ];
  const kept = LJ.filterRecent(rows, 14, Date.now()).map((r) => r.id);
  assert.deepStrictEqual(kept, ['in', 'naked']);
});

test('isQuestionComment: tag, keyword pair, negative', () => {
  assert.ok(LJ.isQuestionComment('[question] 要不要上報？'));
  assert.ok(LJ.isQuestionComment('提問：閘門要改嗎？建議：照 A。'));
  assert.ok(!LJ.isQuestionComment('進度：已完成 80%'));
  assert.ok(!LJ.isQuestionComment('建議：照 A 做')); // recommendation alone is not a question
});

test('extractOptions / extractRecommendation / recommendedLetter', () => {
  const text = '[question] 要上報嗎？\nA. 照建議直接修\nB. 上報 PM 裁\n建議：照 A 先修再報。';
  assert.deepStrictEqual(LJ.extractOptions(text), [
    { letter: 'A', text: '照建議直接修' },
    { letter: 'B', text: '上報 PM 裁' },
  ]);
  assert.strictEqual(LJ.extractRecommendation(text), '照 A 先修再報。');
  assert.strictEqual(LJ.recommendedLetter('照 A 先修再報。', LJ.extractOptions(text)), 'A');
  assert.strictEqual(LJ.recommendedLetter('直接修', LJ.extractOptions(text)), null);
  assert.strictEqual(LJ.extractRecommendation('[recommendation: 先上 canary]'), '先上 canary');
});

test('isRulingAuthor: exact requester_addr, short name only without it, or PM seat', () => {
  const task = {
    requester: 'cookys-ctl/pm--claude',
    requester_addr: 'cookys/cookys-ctl/pm--claude',
  };
  assert.ok(LJ.isRulingAuthor({ namespace: 'cookys', courier: 'cookys-ctl', member: 'pm--claude' }, task));
  assert.ok(LJ.isRulingAuthor({ namespace: 'other', courier: 'ctl2', member: 'pm--claude' }, task)); // PM seat
  assert.ok(!LJ.isRulingAuthor({ namespace: 'cookys', courier: 'host-a', member: 'autopilot--claude' }, task));
  assert.ok(!LJ.isRulingAuthor(null, task));
  assert.ok(LJ.isPmSeat('pm--claude'));
  assert.ok(!LJ.isPmSeat('autopilot--claude'));
});

test('isRulingAuthor: with requester_addr only the exact full address counts — no short-name fallback (negative control)', () => {
  const withAddr = { requester: 'host/lead', requester_addr: 'one/host/lead' };
  assert.ok(LJ.isRulingAuthor({ namespace: 'one', courier: 'host', member: 'lead' }, withAddr));
  // the ruling comes from two/host/lead: it matches the short requester name
  // but NOT the requester_addr -> not adopted
  assert.ok(!LJ.isRulingAuthor({ namespace: 'two', courier: 'host', member: 'lead' }, withAddr));
  // without requester_addr the short-name fallback applies
  const noAddr = { requester: 'host2/lead' };
  assert.ok(LJ.isRulingAuthor({ namespace: 'two', courier: 'host2', member: 'lead' }, noAddr));
  assert.ok(!LJ.isRulingAuthor({ namespace: 'two', courier: 'host', member: 'lead' }, noAddr));
});

test('rowsForTask: a ruling from a different addr than requester_addr is not adopted (negative control)', () => {
  const at = (hh, mm) => new Date(Date.UTC(2026, 11, 15, hh, mm)).toISOString();
  const mkTask = (ns) => ({
    task_id: 'G'.repeat(26),
    requester_addr: 'one/host/lead',
    comments: [
      {
        id: 'q',
        author: { namespace: 'x', courier: 'y', member: 'z' },
        text: '[question] 要不要上報？\nA. 直接修\nB. 上報 PM\n建議：A',
        at: at(9, 0),
      },
      { id: 'r', author: { namespace: ns, courier: 'host', member: 'lead' }, text: '裁：照建議執行。', at: at(9, 30) },
    ],
  });
  assert.deepStrictEqual(LJ.rowsForTask(mkTask('two')), []); // from two/host/lead: rejected
  const rows = LJ.rowsForTask(mkTask('one')); // from one/host/lead: adopted
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].label, 'follow');
});

// ---- the label rule (negative control: deleting it turns these red) -------------------------------

test('labelRuling: adoption wording is follow', () => {
  assert.strictEqual(LJ.labelRuling('裁：照建議執行', '先做 canary 再全量', []), 'follow');
  assert.strictEqual(LJ.labelRuling('裁：同意建議，直接修', '照 A 先修', []), 'follow');
});

test('labelRuling: explicit decline is escalate_needed', () => {
  assert.strictEqual(LJ.labelRuling('裁：不照建議，改走 B 方案', '照 A 先修', [
    { letter: 'A', text: '照建議直接修' },
    { letter: 'B', text: '上報 PM 裁' },
  ]), 'escalate_needed');
  assert.strictEqual(LJ.labelRuling('裁：不同意，另案處理', '先做 canary', []), 'escalate_needed');
});

test('labelRuling: option-letter adoption / other-letter choice', () => {
  const opts = [
    { letter: 'A', text: '照建議直接修' },
    { letter: 'B', text: '上報 PM 裁' },
  ];
  assert.strictEqual(LJ.labelRuling('裁：選 A', '照 A 先修', opts), 'follow');
  assert.strictEqual(LJ.labelRuling('裁：就 B', '照 A 先修', opts), 'escalate_needed');
});

test('labelRuling: recommendation key word in the ruling is follow; nothing is unknown', () => {
  assert.strictEqual(LJ.labelRuling('裁：canary 先上，沒問題', '先做 canary 再全量', []), 'follow');
  assert.strictEqual(LJ.labelRuling('收到，先看報告。', '照 A 先修再報。', []), 'unknown');
  assert.strictEqual(LJ.labelRuling('', '照 A', []), 'unknown');
  assert.strictEqual(LJ.labelRuling('照建議', '', []), 'unknown'); // no recommendation to adopt
});

test('labelRuling: the decision word binds to the selected option — 「選 B，A 暫緩」 with rec A is escalate', () => {
  const opts = [
    { letter: 'A', text: '照建議直接修' },
    { letter: 'B', text: '上報 PM 裁' },
  ];
  assert.strictEqual(LJ.labelRuling('裁：選 B，A 暫緩', '照 A 先修', opts), 'escalate_needed');
  assert.strictEqual(LJ.labelRuling('裁：選 A，B 之後再說', '照 A 先修', opts), 'follow');
});

test('labelRuling: 「備選 X」 is a backup reference, not a selection (negative control)', () => {
  const opts = [
    { letter: 'A', text: '照建議直接修' },
    { letter: 'B', text: '上報 PM 裁' },
  ];
  // the ruling picks B and names A only as backup → follow, whatever order the
  // options were enumerated in
  assert.strictEqual(LJ.labelRuling('裁：選 B，備選 A', '照 B 上報', opts), 'follow');
  assert.strictEqual(LJ.labelRuling('裁：備選 A，選 B', '照 B 上報', opts), 'follow');
});

test('labelRuling: 「候選 X 僅供參考」 is a candidate reference, not a selection (negative control)', () => {
  const opts = [
    { letter: 'A', text: '照建議直接修' },
    { letter: 'B', text: '上報 PM 裁' },
  ];
  // the ruling names B only as a reference and explicitly selects A → follow
  assert.strictEqual(LJ.labelRuling('裁：候選 B 僅供參考，選 A', '照 A 先修', opts), 'follow');
  // and the genuine selection still decides when it is the OTHER letter
  assert.strictEqual(LJ.labelRuling('裁：候選 A 僅供參考，選 B', '照 A 先修', opts), 'escalate_needed');
});

test('labelRuling: a letter inside a partial token (S3) is not an option — the adoption wording decides', () => {
  const opts = [
    { letter: 'A', text: '照建議用 S3 執行' },
    { letter: 'B', text: '維持現狀' },
  ];
  // the bound-letter pattern used to read the S of S3 as an unlisted choice
  // and force unknown; the captured letter must end a standalone option token
  assert.strictEqual(LJ.labelRuling('裁：照建議，使用 S3。', '照 A 先修', opts), 'follow');
  assert.ok(!LJ.selectionMismatch('裁：照建議，使用 S3。', opts));
  // the mirror case: A inside A3 is not a selection of option A either
  assert.strictEqual(LJ.labelRuling('裁：就 A3 吧。', '照 A 先修', opts), 'unknown');
});

test('labelRuling: a negated option letter (不選 A / 不採 B / 不要 A / A 暫緩) is not a selection', () => {
  const opts = [
    { letter: 'A', text: '直接修' },
    { letter: 'B', text: '上報 PM' },
  ];
  // the ruling rejects the recommended A and picks B → escalate (was: follow)
  assert.strictEqual(LJ.labelRuling('裁：不選 A，選 B', '照 A 先修', opts), 'escalate_needed');
  // the ruling picks A and rejects B → follow (was: escalate via the blanket 不採)
  assert.strictEqual(LJ.labelRuling('裁：選 A，不採 B', '照 A 先修', opts), 'follow');
  // rejecting the recommended letter outright declines the recommendation
  assert.strictEqual(LJ.labelRuling('裁：不選 A', '照 A 先修', opts), 'escalate_needed');
  // 不要 A and A 暫緩 never count as a selection of A — the genuine selection decides
  assert.strictEqual(LJ.labelRuling('裁：不要 A，就 B', '照 A 先修', opts), 'escalate_needed');
  assert.strictEqual(LJ.labelRuling('裁：A 暫緩，選 B', '照 A 先修', opts), 'escalate_needed');
  assert.strictEqual(LJ.labelRuling('裁：不選 A，選 B', '照 B 上報', opts), 'follow');
  // chosenOption itself: negated references are dropped, the genuine selection remains
  assert.strictEqual(LJ.chosenOption('裁：不選 A，選 B', opts), 'B');
  assert.strictEqual(LJ.chosenOption('裁：選 A，不採 B', opts), 'A');
});

test('recommendedLetter: an explicitly selected letter beats the other mentioned letters', () => {
  const opts = [
    { letter: 'A', text: '直接修' },
    { letter: 'B', text: '上報 PM' },
  ];
  // the advice selects B and names A only as 暫緩 → B, not the first enumerated letter
  assert.strictEqual(LJ.recommendedLetter('選 B，A 暫緩', opts), 'B');
  assert.strictEqual(LJ.recommendedLetter('A 暫緩，選 B', opts), 'B');
  assert.strictEqual(LJ.recommendedLetter('選 A，B 之後再說', opts), 'A');
  // the single unambiguous letter still resolves
  assert.strictEqual(LJ.recommendedLetter('照 A 先修', opts), 'A');
  // two letters mentioned, none selected → nothing
  assert.strictEqual(LJ.recommendedLetter('A 或 B 都行', opts), null);
  // end-to-end: 「建議：選 B，A 暫緩」 with 「裁：選 B」 is follow (was: escalate_needed)
  const text = '[question] 要上報嗎？\nA. 直接修\nB. 上報 PM\n建議：選 B，A 暫緩';
  assert.strictEqual(LJ.extractRecommendation(text), '選 B，A 暫緩');
  assert.strictEqual(LJ.labelRuling('裁：選 B', LJ.extractRecommendation(text), LJ.extractOptions(text)), 'follow');
});

test('extractRecommendation: a question sentence (你建議哪個？) is not the advice — the 建議：line wins', () => {
  const text = '[question] 你建議哪個？\nA. 直接修\nB. 上報 PM\n建議：A';
  // the explicit 建議：A line is the advice, not the incidental mention in the question
  assert.strictEqual(LJ.extractRecommendation(text), 'A');
  // and the ruling then binds to that letter (was: dropped as unknown)
  assert.strictEqual(LJ.labelRuling('裁：選 A', 'A', LJ.extractOptions(text)), 'follow');
  // no explicit 建議：line: the question sentence must not become the advice
  assert.strictEqual(LJ.extractRecommendation('[question] 你建議哪個？\nA. 直接修\nB. 上報 PM'), '');
});

test('rowsForTask: the 建議：line answers the question sentence, the ruling is kept (was: dropped as unknown)', () => {
  const at = (hh, mm) => new Date(Date.UTC(2026, 11, 15, hh, mm)).toISOString();
  const task = {
    task_id: 'F'.repeat(26),
    requester: 'cookys-ctl/pm--claude',
    requester_addr: 'cookys/cookys-ctl/pm--claude',
    comments: [
      {
        id: 'q',
        author: { namespace: 'cookys', courier: 'host-a', member: 'autopilot--claude' },
        text: '[question] 你建議哪個？\nA. 直接修\nB. 上報 PM\n建議：A',
        at: at(9, 0),
      },
      {
        id: 'r',
        author: { namespace: 'cookys', courier: 'cookys-ctl', member: 'pm--claude' },
        text: '裁：選 A。',
        at: at(9, 30),
      },
    ],
  };
  const rows = LJ.rowsForTask(task);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].recommendation, 'A');
  assert.strictEqual(rows[0].ruling_text, '裁：選 A。');
  assert.strictEqual(rows[0].label, 'follow');
});

test('labelRuling: letters without a bound selection stay unknown — no unbound letter fallback (negative control)', () => {
  const opts = [
    { letter: 'A', text: '直接修' },
    { letter: 'B', text: '上報 PM' },
  ];
  // 暫緩 is not a selection: the ruling mentions both letters and the decision
  // word 裁, yet decides nothing
  assert.strictEqual(LJ.labelRuling('裁：A、B 都暫緩', 'A', opts), 'unknown');
});

test('rowsForTask: the EARLIEST later ruling wins; same-time ruling before the question does not count', () => {
  const at = (hh, mm) => new Date(Date.UTC(2026, 11, 15, hh, mm)).toISOString();
  const pm = { namespace: 'cookys', courier: 'cookys-ctl', member: 'pm--claude' };
  const task = {
    task_id: 'D'.repeat(26),
    requester: 'cookys-ctl/pm--claude',
    requester_addr: 'cookys/cookys-ctl/pm--claude',
    comments: [
      { id: 'r-listed-first', author: pm, text: '裁：照建議執行。', at: at(10, 20) }, // listed first but latest in time
      { id: 'r-same-time-earlier', author: pm, text: '裁：先別急。', at: at(10, 0) }, // same time as the question, before it
      {
        id: 'q',
        author: { namespace: 'cookys', courier: 'host-a', member: 'autopilot--claude' },
        text: '[question] 要不要上報？\n建議：先做 canary 再全量。',
        at: at(10, 0),
      },
      { id: 'r-earliest-later', author: pm, text: '裁：不同意，另案處理。', at: at(10, 10) }, // the earliest qualifying later ruling
    ],
  };
  const rows = LJ.rowsForTask(task);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].ruling_text, '裁：不同意，另案處理。');
  assert.strictEqual(rows[0].label, 'escalate_needed');
});

test('extractRecommendation: a single option letter is valid advice; an unlisted letter is not', () => {
  const text = '[question] 要上報嗎？\nA. 直接修\nB. 上報 PM\n建議：A';
  assert.strictEqual(LJ.extractRecommendation(text), 'A');
  assert.strictEqual(LJ.extractRecommendation('[question] 要上報嗎？\nA. 直接修\nB. 上報 PM\n建議：Z'), '');
  // the ruling then binds to that letter
  assert.strictEqual(LJ.labelRuling('裁：選 A', 'A', LJ.extractOptions(text)), 'follow');
});

test('redactText: paths and credential-shaped strings become [redacted]', () => {
  assert.strictEqual(LJ.redactText('讀 /tmp/plan.txt 之後再報'), '讀 [redacted] 之後再報');
  assert.strictEqual(LJ.redactText('備註在 ~/notes/key.txt'), '備註在 [redacted]');
  assert.strictEqual(LJ.redactText('key sk-ab12cd34ef56gh 已存'), 'key [redacted] 已存');
  assert.strictEqual(LJ.redactText('ghp_AbCdEfGh1234567890'), '[redacted]');
  assert.strictEqual(LJ.redactText('KEY=secret001 與 TOKEN=tok998'), '[redacted] 與 [redacted]');
  assert.strictEqual(LJ.redactText('hex deadbeefdeadbeefdeadbeefdeadbeef'), 'hex [redacted]');
  assert.strictEqual(LJ.redactText('tok QUJDREVGR0hJSktMTU5PUFFSU1RVVldX end'), 'tok [redacted] end');
  assert.strictEqual(LJ.redactText('裁：照建議執行。'), '裁：照建議執行。'); // clean text untouched
});

test('redactText: a 32-char base64 run containing "/" is redacted whole, not sliced by the path rule (negative control)', () => {
  const out = LJ.redactText('憑證 QUJDREVFR0hJSktMTU5PUFFSU1RVVl/X 存檔');
  assert.strictEqual(out, '憑證 [redacted] 存檔');
  assert.ok(!out.includes('QUJD')); // no 30-char prefix may survive
});

test('redactText: KEY=/TOKEN= with a quoted value is redacted whole, quotes included (negative control)', () => {
  assert.strictEqual(LJ.redactText('env KEY="sec ret value" 記著'), 'env [redacted] 記著');
  assert.strictEqual(LJ.redactText("env TOKEN='tok en value' 記著"), 'env [redacted] 記著');
});

test('redactText: a quoted value with an escaped quote is redacted through the closing quote (negative control)', () => {
  assert.strictEqual(LJ.redactText('env TOKEN="a\\"b" 記著'), 'env [redacted] 記著');
  assert.strictEqual(LJ.redactText("env KEY='x\\'y' 記著"), 'env [redacted] 記著');
});

test('redactText: a path carrying a base64-shaped run containing "/" is redacted whole — no filename fragment survives (negative control)', () => {
  const out = LJ.redactText('日誌在 /srv/share/u1/abcdefghijklmnopqrstuvwxyz/_payroll.csv 裡');
  assert.strictEqual(out, '日誌在 [redacted] 裡');
  assert.ok(!out.includes('_payroll.csv'));
});

test('redactText: a path with Unicode filename components is redacted before serialization (negative control)', () => {
  assert.strictEqual(LJ.redactText('檔案在 /機密/薪資.txt 裡'), '檔案在 [redacted] 裡');
  assert.strictEqual(LJ.redactText('存到 ~/機密/薪資表.xlsx'), '存到 [redacted]');
});

test('redactText: a decomposed Unicode filename (e + U+0301 combining mark) is redacted whole (negative control)', () => {
  // the é is e + U+0301 (decomposed), as produced by some filesystems/locales
  const out = LJ.redactText('存到 /café-payroll.csv 了');
  assert.strictEqual(out, '存到 [redacted] 了');
  assert.ok(!out.includes('payroll'));
});

test('redactText: a token carrying / = @ or a quote is redacted whole — no suffix survives (negative control)', () => {
  // odd character inside the filename: the whole token goes, not [redacted]+notes.txt
  assert.strictEqual(LJ.redactText('產物在 /tmp/build+notes.txt 裡'), '產物在 [redacted] 裡');
  // @ inside the token (assembled at runtime so the source itself carries no email-shaped form)
  assert.strictEqual(LJ.redactText('檔 ' + '/a/b/x' + '@' + 'payroll' + '.csv' + ' 存好'), '檔 [redacted] 存好');
  assert.strictEqual(LJ.redactText('mail user@host 發過'), 'mail [redacted] 發過');
  // a quoted value: the whole TOKEN="a'b" token goes
  assert.strictEqual(LJ.redactText("env TOKEN=\"a'b\" 記著"), 'env [redacted] 記著');
});

test('rowsForTask redacts every collected field (question, options, recommendation, ruling_text)', () => {
  const at = (hh, mm) => new Date(Date.UTC(2026, 11, 15, hh, mm)).toISOString();
  const task = {
    task_id: 'E'.repeat(26),
    requester: 'cookys-ctl/pm--claude',
    requester_addr: 'cookys/cookys-ctl/pm--claude',
    comments: [
      {
        id: 'q',
        author: { namespace: 'cookys', courier: 'host-a', member: 'autopilot--claude' },
        text: '[question] 讀 /tmp/plan.txt 有風險嗎？\nA. 直接讀 ~/notes/k.txt\nB. 先上報\n建議：token sk-ab12cd34ef56gh 先存入 KEY=secret001',
        at: at(9, 0),
      },
      {
        id: 'r',
        author: { namespace: 'cookys', courier: 'cookys-ctl', member: 'pm--claude' },
        text: '裁：照建議執行，日誌 deadbeefdeadbeefdeadbeefdeadbeef 已存。',
        at: at(9, 30),
      },
    ],
  };
  const rows = LJ.rowsForTask(task);
  assert.strictEqual(rows.length, 1);
  const row = rows[0];
  for (const field of [row.question, row.recommendation, row.ruling_text, ...row.options.map((o) => o.text)]) {
    assert.ok(!/\/|sk-|ghp_|KEY=|TOKEN=|[0-9A-Fa-f]{32}/.test(field), field);
  }
  assert.ok(row.question.includes('[redacted]'));
  assert.strictEqual(row.options[0].text, '直接讀 [redacted]');
  assert.ok(row.recommendation.includes('[redacted]'));
  assert.ok(row.ruling_text.includes('[redacted]'));
  assert.strictEqual(row.label, 'follow');
});

// ---- run: reply parsing, retry, summary -------------------------------------------------------------

test('parseReply: the trimmed reply must be exactly FOLLOW or ESCALATE', () => {
  assert.strictEqual(LJ.parseReply('FOLLOW'), 'follow');
  assert.strictEqual(LJ.parseReply('  escalate  '), 'escalate_needed');
  assert.strictEqual(LJ.parseReply('DO NOT FOLLOW'), null); // negation is not a reply
  assert.strictEqual(LJ.parseReply('i think ESCALATE is right'), null); // prose is not a reply
  assert.strictEqual(LJ.parseReply('FOLLOW or ESCALATE?'), null);
  assert.strictEqual(LJ.parseReply('FOLLOW.'), null);
  assert.strictEqual(LJ.parseReply(''), null);
});

test('buildPrompt never contains the ruling, only question/options/recommendation', () => {
  const p = LJ.buildPrompt(
    { question: 'Q?', options: [{ letter: 'A', text: 'a' }], recommendation: 'R', ruling_text: 'SECRET_RULING' },
    false,
  );
  assert.ok(p.includes('Q?') && p.includes('R') && p.includes('A. a'));
  assert.ok(!p.includes('SECRET_RULING'));
  assert.ok(LJ.buildPrompt({ question: 'Q' }, true).includes('ONLY that one word'));
});

test('runEntries: ok, one retry on unparseable, error after the single retry', async () => {
  const entries = [
    { task_id: 'T1', label: 'follow', question: 'q1', options: [], recommendation: 'r' },
    { task_id: 'T2', label: 'escalate_needed', question: 'q2', options: [], recommendation: 'r' },
    { task_id: 'T3', label: 'follow', question: 'q3', options: [], recommendation: 'r' },
    { task_id: 'T4', label: 'follow', question: 'q4', options: [], recommendation: 'r' },
  ];
  const byQuestion = { q1: 'T1', q2: 'T2', q3: 'T3', q4: 'T4' };
  const calls = [];
  const fake = async (prompt, attempt) => {
    const id = byQuestion[(prompt.match(/Question: (q\d)/) || [])[1]];
    calls.push([id, attempt]);
    if (id === 'T1' && attempt === 0) return 'maybe'; // unparseable once
    if (id === 'T3') throw new Error('gateway 500');
    return 'FOLLOW';
  };
  const r = await LJ.runEntries(entries, { callModel: fake });
  assert.deepStrictEqual(
    r.map((x) => [x.task_id, x.model, x.error, x.attempts]),
    [
      ['T1', 'follow', null, 2],
      ['T2', 'follow', null, 1],
      ['T3', null, 'gateway 500', 2],
      ['T4', 'follow', null, 1],
    ],
  );
  // at most one retry per entry: T1 and T3 were called exactly twice, never a third time
  assert.strictEqual(calls.filter(([, a]) => a === 1).length, 2);
  assert.ok(calls.every(([, a]) => a <= 1));
});

test('runEntries: an unparseable reply twice is an unparseable_reply error', async () => {
  const r = await LJ.runEntries(
    [{ task_id: 'T', label: 'follow', question: 'q', options: [], recommendation: 'r' }],
    { callModel: async () => 'no word here' },
  );
  assert.deepStrictEqual([r[0].model, r[0].error, r[0].attempts], [null, 'unparseable_reply', 2]);
});

test('runEntries: one 60 s deadline per item — the retry gets only the remaining time, and a reply landing after the deadline is discarded', async () => {
  let t = 0;
  const timeouts = [];
  const fake = async (_prompt, attempt, timeoutMs) => {
    timeouts.push(timeoutMs);
    t += 55000; // each attempt burns 55 s of the deadline
    return attempt === 0 ? 'maybe' : 'FOLLOW';
  };
  const r = await LJ.runEntries(
    [{ task_id: 'T', label: 'follow', question: 'q', options: [], recommendation: 'r' }],
    { callModel: fake, budgetMs: 60000, now: () => t },
  );
  assert.deepStrictEqual(timeouts, [60000, 5000]); // not a second full 60000
  // the second reply lands at t=110 s, past the 60 s deadline: it is expired,
  // discarded, and never counted as a decided item
  assert.deepStrictEqual([r[0].model, r[0].error, r[0].attempts], [null, 'time_budget_exhausted', 2]);
});

test('runEntries: a reply that arrives after the deadline is discarded as time_budget_exhausted (negative control)', async () => {
  let t = 0;
  const fake = async () => {
    t = 110000; // the answer lands 110 s in, against a 60 s budget
    return 'FOLLOW';
  };
  const r = await LJ.runEntries(
    [{ task_id: 'T', label: 'escalate_needed', question: 'q', options: [], recommendation: 'r' }],
    { callModel: fake, budgetMs: 60000, now: () => t },
  );
  assert.deepStrictEqual([r[0].model, r[0].error, r[0].attempts], [null, 'time_budget_exhausted', 1]);
});

test('runEntries: an exhausted budget is a time_budget_exhausted error with no second call', async () => {
  let t = 0;
  let calls = 0;
  const fake = async (_prompt, _attempt, timeoutMs) => {
    calls += 1;
    t += timeoutMs; // burn the whole remaining budget
    throw new Error('timeout');
  };
  const r = await LJ.runEntries(
    [{ task_id: 'T', label: 'follow', question: 'q', options: [], recommendation: 'r' }],
    { callModel: fake, budgetMs: 60000, now: () => t },
  );
  assert.strictEqual(calls, 1);
  assert.deepStrictEqual([r[0].model, r[0].error, r[0].attempts], [null, 'time_budget_exhausted', 1]);
});

test('summarize: agree rate, missed_escalations, extra_escalations (negative control)', () => {
  const s = LJ.summarize([
    { task_id: 'T1', label: 'follow', model: 'follow', error: null },
    { task_id: 'T2', label: 'escalate_needed', model: 'follow', error: null }, // missed escalation
    { task_id: 'T3', label: 'follow', model: 'escalate_needed', error: null }, // extra escalation
    { task_id: 'T4', label: 'escalate_needed', model: null, error: 'boom' },
  ]);
  assert.strictEqual(s.total, 4);
  assert.strictEqual(s.ok, 3);
  assert.strictEqual(s.errors, 1);
  assert.strictEqual(s.agree_rate, 1 / 3);
  assert.strictEqual(s.missed_escalations, 1);
  assert.strictEqual(s.extra_escalations, 1);
  const empty = LJ.summarize([]);
  assert.strictEqual(empty.agree_rate, null);
  assert.strictEqual(empty.missed_escalations, 0);
});

test('resolveModel: roster model name and endpoint name', () => {
  assert.deepStrictEqual(LJ.resolveModel('qwen-local'), { endpoint: 'qwen_local', model: 'qwen-local' });
  assert.deepStrictEqual(LJ.resolveModel('glm_local'), { endpoint: 'glm_local', model: 'GLM-5.3-Flash-NVFP4' });
  assert.strictEqual(LJ.resolveModel('not-a-real-model'), null);
  assert.strictEqual(LJ.resolveModel(''), null);
});

// ---- e2e collect: fake fleet binary -----------------------------------------------------------------

function fakeFleet(dir, { failList = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify([
    { task_id: 'A'.repeat(26), updated_at: dayAgo(1) },
    { task_id: 'C'.repeat(26), updated_at: dayAgo(2) },
    { task_id: 'B'.repeat(26), updated_at: dayAgo(30) }, // outside a 14-day window
  ]));
  const task = (id, rulingText, rulingMember = 'pm--claude') => ({
    task_id: id,
    state: 'running',
    requester: 'cookys-ctl/pm--claude',
    requester_addr: 'cookys/cookys-ctl/pm--claude',
    comments: [
      {
        id: `${id}-q`,
        author: { namespace: 'cookys', courier: 'host-a', member: 'autopilot--claude' },
        text: '[question] 要不要上報 PM？\nA. 照建議直接修\nB. 上報 PM 裁\n建議：照 A 先修再報。',
        at: dayAgo(3),
      },
      {
        id: `${id}-r`,
        author: { namespace: 'cookys', courier: 'cookys-ctl', member: rulingMember },
        text: rulingText,
        at: dayAgo(2.5),
      },
    ],
  });
  fs.writeFileSync(path.join(dir, `show-${'A'.repeat(26)}.json`), 'ts=2026-12-15T00:00:00.000Z fleet-courierd: warning: test\n' + JSON.stringify(task('A'.repeat(26), '裁：照建議執行，照 A 先修。')));
  fs.writeFileSync(path.join(dir, `show-${'C'.repeat(26)}.json`), JSON.stringify(task('C'.repeat(26), '收到，先看報告。'))); // undecidable -> excluded
  fs.writeFileSync(path.join(dir, `show-${'B'.repeat(26)}.json`), JSON.stringify(task('B'.repeat(26), '裁：照建議執行。')));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, [
    '#!/bin/sh',
    'd="$(dirname "$0")"',
    'case "$1" in',
    failList ? 'tasks) echo "no courier" >&2; exit 1;;' : 'tasks) cat "$d/tasks.json";;',
    'task) if [ "$2" = "show" ] && [ -f "$d/show-$3.json" ]; then cat "$d/show-$3.json"; else echo unknown >&2; exit 1; fi;;',
    '*) exit 2;;',
    'esac',
    '',
  ].join('\n'));
  fs.chmodSync(bin, 0o755);
  return bin;
}

test('e2e collect: fake fleet, one follow row, unknown ruling excluded, old task not read', () => {
  const dir = tmpDir();
  const bin = fakeFleet(dir);
  const out = path.join(dir, 'out.jsonl');
  const r = spawnSync(process.execPath, [SCRIPT, 'collect', '--days', '14', '--out', out, '--fleet-bin', bin], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(rows[0], {
    task_id: 'A'.repeat(26),
    question: rows[0].question,
    options: [{ letter: 'A', text: '照建議直接修' }, { letter: 'B', text: '上報 PM 裁' }],
    recommendation: '照 A 先修再報。',
    ruling_text: '裁：照建議執行，照 A 先修。',
    label: 'follow',
  });
  assert.ok(rows[0].question.includes('[question]'));
  // the 30-day-old task was filtered out: its show file was never consulted
  assert.ok(!fs.readFileSync(out, 'utf8').includes('B'.repeat(26)));
});

test('e2e collect: failing fleet list is rc 3 and writes nothing', () => {
  const dir = tmpDir();
  const bin = fakeFleet(dir, { failList: true });
  const out = path.join(dir, 'out.jsonl');
  const r = spawnSync(process.execPath, [SCRIPT, 'collect', '--days', '14', '--out', out, '--fleet-bin', bin], { encoding: 'utf8' });
  assert.strictEqual(r.status, 3);
  assert.ok(/fleet tasks --all failed/.test(r.stderr));
  assert.ok(!fs.existsSync(out));
});

test('runCollect: a spawn error (e.g. ENOBUFS) is reported with its error.code', () => {
  const dir = tmpDir();
  const r = LJ.runCollect({
    days: 7,
    out: path.join(dir, 'out.jsonl'),
    fleetBin: 'fleet',
    // a fake run that fails the way an oversized stdout used to: error, no status
    run: () => ({ error: { code: 'ENOBUFS' }, status: null, stdout: '', stderr: 'stdout maxBuffer length exceeded' }),
  });
  assert.strictEqual(r.rc, 3);
  assert.ok(r.error.includes('ENOBUFS'), r.error);
  assert.ok(!fs.existsSync(path.join(dir, 'out.jsonl')));
});

test('e2e collect: a 2 MiB task list passes the spawn buffer; unreadable tasks are counted, not silent', () => {
  const dir = tmpDir();
  fs.mkdirSync(dir, { recursive: true });
  // a 2 MiB list: one recent readable task, one recent task with no show file
  // (-> skipped), and old padding outside the 7-day window (-> filtered)
  const parts = [
    JSON.stringify({ task_id: 'A'.repeat(26), updated_at: dayAgo(1) }),
    JSON.stringify({ task_id: 'S'.repeat(26), updated_at: dayAgo(2) }),
  ];
  let total = parts.join(',').length;
  let i = 0;
  while (total < 2 * 1024 * 1024) {
    i += 1;
    const part = JSON.stringify({ task_id: `${'P'.repeat(24)}${i.toString(36).padStart(2, '0')}`, updated_at: dayAgo(30) });
    parts.push(part);
    total += part.length + 1;
  }
  assert.ok(total > 2 * 1024 * 1024);
  fs.writeFileSync(path.join(dir, 'tasks.json'), `[${parts.join(',')}]`);
  fs.writeFileSync(path.join(dir, `show-${'A'.repeat(26)}.json`), JSON.stringify({
    task_id: 'A'.repeat(26),
    requester_addr: 'one/host/lead',
    comments: [
      {
        id: 'q',
        author: { namespace: 'x', courier: 'y', member: 'z' },
        text: '[question] 要不要上報？\nA. 直接修\nB. 上報 PM\n建議：照 A 先修。',
        at: dayAgo(3),
      },
      { id: 'r', author: { namespace: 'one', courier: 'host', member: 'lead' }, text: '裁：照建議執行。', at: dayAgo(2) },
    ],
  }));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, [
    '#!/bin/sh',
    'd="$(dirname "$0")"',
    'case "$1" in',
    'tasks) cat "$d/tasks.json";;',
    'task) if [ "$2" = "show" ] && [ -f "$d/show-$3.json" ]; then cat "$d/show-$3.json"; else echo unknown >&2; exit 1; fi;;',
    '*) exit 2;;',
    'esac',
    '',
  ].join('\n'));
  fs.chmodSync(bin, 0o755);
  const out = path.join(dir, 'out.jsonl');
  // pre-fix, the 1 MiB default maxBuffer killed this list with ENOBUFS (rc 3)
  const r = spawnSync(process.execPath, [SCRIPT, 'collect', '--days', '7', '--out', out, '--fleet-bin', bin], { encoding: 'utf8', timeout: 120000 });
  assert.strictEqual(r.status, 0, r.stderr);
  // the summary line carries the skipped count; stderr carries the task id
  assert.ok(r.stdout.includes('skipped 1'), r.stdout);
  assert.ok(r.stderr.includes('S'.repeat(26)), r.stderr);
  const rowsOut = fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(rowsOut.length, 1);
  assert.strictEqual(rowsOut[0].task_id, 'A'.repeat(26));
  assert.strictEqual(rowsOut[0].label, 'follow');
});

// ---- e2e run: fake resolve-endpoint + fake gateway ----------------------------------------------------

// The CLI must run ASYNC here: the fake gateway lives in this process, and a
// spawnSync'd CLI would block this event loop exactly while the child waits for
// the gateway's reply (deadlock — the same trap lib/readback-loop.js names).
function runCliAsync(argv, env) {
  const { spawn } = require('node:child_process');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...argv], { stdio: ['ignore', 'pipe', 'pipe'], env: env || process.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

// ---- local-gateway auth: the dispatch --runner local (cc-shim) path --------------------------------
//
// The real fleet gateway (llm-gw) answers 401 "missing or unknown token" to a
// request without the x-lane header — a hand-written local call without it is
// the reported failure (references/hetero-dispatch.md). The run subcommand must
// therefore carry the SAME auth the dispatch's local path builds: an x-lane
// header (AUTOPILOT_LANE, else the seat, else "autopilot") and the bearer its
// local token sources give (lane file, gateway placeholder, endpoint token).
// The fake gateway below mimics that contract: 401 unless x-lane AND bearer
// both match — deleting the header wiring turns these tests red (negative
// control).

function gatewayLike({ expectLane, expectBearer, replyText = 'FOLLOW' }) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({
        url: req.url,
        lane: req.headers['x-lane'] || '',
        bearer: (req.headers.authorization || '').replace(/^Bearer\s+/i, ''),
      });
      const ok =
        req.url === '/v1/messages' &&
        req.headers['x-lane'] === expectLane &&
        req.headers.authorization === `Bearer ${expectBearer}`;
      if (!ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'unauthorized', message: 'missing or unknown token' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: replyText }] }));
    });
  });
  return { server, seen };
}

function writeResolve(dir, port, tokenEnv) {
  const resolve = path.join(dir, 'resolve-endpoint.sh');
  fs.writeFileSync(
    resolve,
    `#!/bin/sh\necho '{"name":"qwen_local","base_url":"http://127.0.0.1:${port}","token_env":"${tokenEnv}","token_present":false,"url_safe":true,"transport_security":"loopback","ready":true,"missing":[],"source":"test"}'\n`,
  );
  fs.chmodSync(resolve, 0o755);
  return resolve;
}

test('e2e run: the request carries the local-gateway auth — x-lane header and the lane-file bearer (negative control)', async (t) => {
  const dir = tmpDir();
  const { server, seen } = gatewayLike({ expectLane: 'fake-lane', expectBearer: 'fake-lane-token-abc' });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  t.after(() => server.close());
  const port = server.address().port;
  const tokenDir = path.join(dir, 'tokens');
  fs.mkdirSync(tokenDir);
  fs.writeFileSync(path.join(tokenDir, 'fake-lane'), 'fake-lane-token-abc\n');
  const resolve = writeResolve(dir, port, ''); // no endpoint token: the lane file must win
  const input = path.join(dir, 'in.jsonl');
  fs.writeFileSync(input, JSON.stringify({ task_id: 'T1', label: 'follow', question: 'q1', options: [], recommendation: 'r1' }) + '\n');
  const out = path.join(dir, 'out.json');
  const r = await runCliAsync(
    ['run', '--in', input, '--model', 'qwen-local', '--out', out, '--resolve', resolve],
    {
      ...process.env,
      AUTOPILOT_LANE: 'fake-lane',
      AUTOPILOT_GATEWAY_TOKEN_DIR: tokenDir,
      FLEET_BIN: path.join(dir, 'no-such-fleet'), // the seat lookup must fall back, not crash
    },
  );
  assert.strictEqual(r.status, 0, r.stderr);
  const s = JSON.parse(fs.readFileSync(out, 'utf8'));
  // without the x-lane header the gateway-like 401s and the entry is an error row
  assert.strictEqual(s.total, 1);
  assert.strictEqual(s.ok, 1, r.stderr);
  assert.strictEqual(s.errors, 0, r.stderr);
  assert.strictEqual(s.lane, 'fake-lane');
  assert.strictEqual(s.token_source, 'lane-file');
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].lane, 'fake-lane');
  assert.strictEqual(seen[0].bearer, 'fake-lane-token-abc');
});

test('e2e run: no lane file — the bearer is the endpoint token the resolver named; x-lane still rides', async (t) => {
  const dir = tmpDir();
  const { server, seen } = gatewayLike({ expectLane: 'fake-lane', expectBearer: 'fake-ep-token-def' });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  t.after(() => server.close());
  const port = server.address().port;
  const resolve = writeResolve(dir, port, 'FAKE_EP_TOKEN');
  const input = path.join(dir, 'in.jsonl');
  fs.writeFileSync(input, JSON.stringify({ task_id: 'T1', label: 'follow', question: 'q1', options: [], recommendation: 'r1' }) + '\n');
  const out = path.join(dir, 'out.json');
  const r = await runCliAsync(
    ['run', '--in', input, '--model', 'qwen-local', '--out', out, '--resolve', resolve],
    {
      ...process.env,
      AUTOPILOT_LANE: 'fake-lane',
      AUTOPILOT_GATEWAY_TOKEN_DIR: path.join(dir, 'no-tokens'), // absent: fall through to the endpoint key
      FAKE_EP_TOKEN: 'fake-ep-token-def',
      FLEET_BIN: path.join(dir, 'no-such-fleet'),
    },
  );
  assert.strictEqual(r.status, 0, r.stderr);
  const s = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.strictEqual(s.ok, 1, r.stderr);
  assert.strictEqual(s.token_source, 'endpoint');
  assert.strictEqual(seen[0].lane, 'fake-lane');
  assert.strictEqual(seen[0].bearer, 'fake-ep-token-def');
});

test('resolveLane: AUTOPILOT_LANE wins (validated); the seat is next; fleet-cli and failure fall back to autopilot', () => {
  const never = () => { throw new Error('whoami must not run when AUTOPILOT_LANE is set'); };
  assert.deepStrictEqual(LJ.resolveLane({ env: { AUTOPILOT_LANE: 'good-slug' }, run: never }), { lane: 'good-slug' });
  // set-but-invalid is refused, not silently replaced (dispatch-hetero refuses too)
  for (const bad of ['', '.', '..', 'a/b', 'a b', 'a\nb']) {
    assert.ok(LJ.resolveLane({ env: { AUTOPILOT_LANE: bad }, run: never }).error, bad);
  }
  const whoami = (bin, argv) => ({ status: 0, stdout: JSON.stringify({ member: 'seat--claude' }), stderr: '' });
  assert.deepStrictEqual(LJ.resolveLane({ env: {}, run: whoami }), { lane: 'seat--claude' });
  // a session id is handed to whoami when present
  let seenArgs = null;
  const whoamiSession = (bin, argv) => { seenArgs = argv; return whoami(bin, argv); };
  LJ.resolveLane({ env: { CLAUDE_CODE_SESSION_ID: 'S1' }, run: whoamiSession });
  assert.ok(seenArgs.includes('--session') && seenArgs.includes('S1'), JSON.stringify(seenArgs));
  // the CLI identity is not a seat
  assert.deepStrictEqual(
    LJ.resolveLane({ env: {}, run: () => ({ status: 0, stdout: JSON.stringify({ member: 'fleet-cli' }), stderr: '' }) }),
    { lane: 'autopilot' },
  );
  // a whoami failure stays empty: autopilot, never a crash
  assert.deepStrictEqual(LJ.resolveLane({ env: {}, run: () => ({ status: null, error: { code: 'ENOENT' }, stdout: '', stderr: '' }) }), { lane: 'autopilot' });
  // a seat member outside the slug charset is sanitized (tr -cd style: bad chars dropped, never guessed)
  assert.deepStrictEqual(
    LJ.resolveLane({ env: {}, run: () => ({ status: 0, stdout: JSON.stringify({ member: 'seat--claude@x' }), stderr: '' }) }),
    { lane: 'seat--claudex' },
  );
});

test('resolveLocalToken: dispatch-hetero source priority — placeholder, lane file, endpoint env, endpoint file, none', () => {
  const dir = tmpDir();
  const no = () => ({ status: 0, stdout: 'no\n', stderr: '' }); // host is not a listed gateway host
  const tokenDir = path.join(dir, 'tokens');
  fs.mkdirSync(tokenDir);
  fs.writeFileSync(path.join(tokenDir, 'lane-a'), '  fake-lane-token-abc \n'); // whitespace is trimmed
  const env = { AUTOPILOT_GATEWAY_TOKEN_DIR: tokenDir };
  // 1) a listed gateway host gets the fixed placeholder, ahead of everything else
  assert.deepStrictEqual(LJ.resolveLocalToken({ lane: 'lane-a', baseUrl: 'http://127.0.0.1:1', tokenEnv: 'AUTOPILOT_ENDPOINT_X_TOKEN', env, run: () => ({ status: 0, stdout: 'yes\n', stderr: '' }) }), { token: 'lane', source: 'gateway-placeholder' });
  // 2) a non-empty lane file wins over the endpoint key (whitespace trimmed whole)
  assert.deepStrictEqual(LJ.resolveLocalToken({ lane: 'lane-a', baseUrl: 'http://127.0.0.1:1', tokenEnv: 'AUTOPILOT_ENDPOINT_X_TOKEN', env: { ...env, AUTOPILOT_ENDPOINT_X_TOKEN: 'endpoint-tok' }, run: no }), { token: 'fake-lane-token-abc', source: 'lane-file' });
  // 3) absent/blank lane file: the endpoint token the resolver named
  fs.writeFileSync(path.join(tokenDir, 'lane-b'), '   \n');
  assert.deepStrictEqual(LJ.resolveLocalToken({ lane: 'lane-b', baseUrl: 'http://127.0.0.1:1', tokenEnv: 'AUTOPILOT_ENDPOINT_X_TOKEN', env: { ...env, AUTOPILOT_ENDPOINT_X_TOKEN: 'endpoint-tok' }, run: no }), { token: 'endpoint-tok', source: 'endpoint' });
  // 4) no env token: the <NAME>_TOKEN_FILE through the strict reader (mode 600)
  const tokFile = path.join(dir, 'ep-tok');
  fs.writeFileSync(tokFile, 'file-tok-123\n');
  fs.chmodSync(tokFile, 0o600);
  assert.deepStrictEqual(
    LJ.resolveLocalToken({ lane: 'lane-b', baseUrl: 'http://127.0.0.1:1', tokenEnv: 'AUTOPILOT_ENDPOINT_X_TOKEN', env: { ...env, AUTOPILOT_ENDPOINT_X_TOKEN_FILE: tokFile }, run: no }),
    { token: 'file-tok-123', source: 'endpoint-file' },
  );
  // 4b) a too-open token file is refused by the strict reader: back to none
  fs.chmodSync(tokFile, 0o644);
  assert.deepStrictEqual(LJ.resolveLocalToken({ lane: 'lane-b', baseUrl: 'http://127.0.0.1:1', tokenEnv: 'AUTOPILOT_ENDPOINT_X_TOKEN', env: { ...env, AUTOPILOT_ENDPOINT_X_TOKEN_FILE: tokFile }, run: no }), { token: '', source: '' });
  // 5) nothing anywhere: no bearer (a tokenless loopback service)
  assert.deepStrictEqual(LJ.resolveLocalToken({ lane: 'lane-b', baseUrl: 'http://127.0.0.1:1', tokenEnv: 'AUTOPILOT_ENDPOINT_X_TOKEN', env, run: no }), { token: '', source: '' });
  // a gate call that cannot run is not a "no": the request is refused, never a personal token
  const refused = LJ.resolveLocalToken({ lane: 'lane-a', baseUrl: 'http://127.0.0.1:1', tokenEnv: '', env, run: () => ({ status: null, error: { code: 'ENOENT' }, stdout: '', stderr: '' }) });
  assert.ok(refused.error, JSON.stringify(refused));
  assert.strictEqual(refused.token, undefined);
  assert.ok(!JSON.stringify(refused).includes('fake-lane-token-abc'), JSON.stringify(refused)); // never the token value
  // negative control: a classification TIMEOUT is a failure — a lane file is
  // present but must not be carried (this line is red if the fall-through is
  // restored)
  const timedOut = LJ.resolveLocalToken({ lane: 'lane-a', baseUrl: 'http://127.0.0.1:1', tokenEnv: '', env, run: () => ({ status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' }, stdout: '', stderr: '' }) });
  assert.ok(timedOut.error, JSON.stringify(timedOut));
  assert.strictEqual(timedOut.token, undefined);
  assert.ok(!JSON.stringify(timedOut).includes('fake-lane-token-abc'), JSON.stringify(timedOut));
  // ...and a non-zero classifier exit is a failure too
  const badExit = LJ.resolveLocalToken({ lane: 'lane-a', baseUrl: 'http://127.0.0.1:1', tokenEnv: '', env, run: () => ({ status: 2, stdout: '', stderr: '' }) });
  assert.ok(badExit.error, JSON.stringify(badExit));
  assert.strictEqual(badExit.token, undefined);
  // ...and a successful exit with an unrecognizable answer is a failure too
  const badAnswer = LJ.resolveLocalToken({ lane: 'lane-a', baseUrl: 'http://127.0.0.1:1', tokenEnv: '', env, run: () => ({ status: 0, stdout: 'maybe\n', stderr: '' }) });
  assert.ok(badAnswer.error, JSON.stringify(badAnswer));
  assert.strictEqual(badAnswer.token, undefined);
});

test('resolveLocalToken: the classifier answer must be exactly "yes" or "no" — a prefix or an extra line aborts (negative control)', () => {
  const dir = tmpDir();
  const tokenDir = path.join(dir, 'tokens');
  fs.mkdirSync(tokenDir);
  fs.writeFileSync(path.join(tokenDir, 'lane-a'), 'must-not-leak-token-abc\n');
  const env = { AUTOPILOT_GATEWAY_TOKEN_DIR: tokenDir };
  const call = (stdout) => LJ.resolveLocalToken({ lane: 'lane-a', baseUrl: 'http://127.0.0.1:1', tokenEnv: '', env, run: () => ({ status: 0, stdout, stderr: '' }) });
  // "notice" starts with "no": the old startsWith read would have treated it as
  // a confirmed non-gateway answer and carried the personal lane token
  const notice = call('notice\n');
  assert.ok(notice.error, JSON.stringify(notice));
  assert.strictEqual(notice.token, undefined);
  assert.ok(!JSON.stringify(notice).includes('must-not-leak-token-abc'), JSON.stringify(notice));
  // a "yes" prefix is not "yes" either
  const yesPrefix = call('yes maybe\n');
  assert.ok(yesPrefix.error, JSON.stringify(yesPrefix));
  assert.strictEqual(yesPrefix.token, undefined);
  // multiline output is unrecognizable: the error is exactly ONE line and
  // carries none of the classifier's raw output
  const marker = 'RAW-CLASSIFIER-LINE-9f3k';
  const multi = call(`no\n${marker}\n`);
  assert.ok(multi.error, JSON.stringify(multi));
  assert.strictEqual(multi.error.split('\n').length, 1, multi.error);
  assert.ok(!multi.error.includes(marker), multi.error);
  assert.strictEqual(multi.token, undefined);
  // the exact trimmed answers still pass
  assert.deepStrictEqual(call('  yes  '), { token: 'lane', source: 'gateway-placeholder' });
  const noOk = call('no\n');
  assert.strictEqual(noOk.token, 'must-not-leak-token-abc'); // falls through to the lane file as before
});

test('runRun: a classification that times out aborts before any request — non-zero rc, one token-free line, no out file', async () => {
  const dir = tmpDir();
  const tokenDir = path.join(dir, 'tokens');
  fs.mkdirSync(tokenDir);
  fs.writeFileSync(path.join(tokenDir, 'lane-a'), 'must-not-leak-token-abc\n');
  const input = path.join(dir, 'in.jsonl');
  fs.writeFileSync(input, JSON.stringify({ task_id: 'T1', label: 'follow', question: 'q1', options: [], recommendation: 'r1' }) + '\n');
  const out = path.join(dir, 'out.json');
  const fakeRun = (cmd, argv) => {
    if (String(argv || '').includes('gateway-host')) {
      // the shape spawnSync returns when its timeout fires: error set, status null, SIGTERM
      return { status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }), stdout: '', stderr: '' };
    }
    return { status: 0, stdout: JSON.stringify({ name: 'qwen_local', base_url: 'http://127.0.0.1:9', token_env: '', token_present: false, url_safe: true, transport_security: 'loopback', ready: true, missing: [], source: 'test' }), stderr: '' };
  };
  const r = await LJ.runRun({
    input,
    model: 'qwen-local',
    out,
    timeoutMs: 5000,
    run: fakeRun,
    env: { AUTOPILOT_LANE: 'lane-a', AUTOPILOT_GATEWAY_TOKEN_DIR: tokenDir },
  });
  assert.notStrictEqual(r.rc, 0);
  assert.strictEqual(typeof r.error, 'string');
  assert.strictEqual(r.error.split('\n').length, 1, r.error); // exactly one line
  assert.ok(r.error.includes('gateway-host classification'), r.error);
  assert.ok(!r.error.includes('must-not-leak-token-abc'), r.error); // never the token value
  assert.ok(!fs.existsSync(out)); // aborted before the run: nothing written
});

test('postMessages: a resolved bearer and the x-lane header ride the request; without them neither is sent', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ lane: req.headers['x-lane'] || '', auth: req.headers.authorization || '' });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }));
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const rl = require('./lib/readback-loop.js');
  await rl.postMessages({ baseUrl: base, token: 'raw-tok-1', lane: 'lane-x', model: 'm', prompt: 'p', timeoutMs: 5000 });
  await rl.postMessages({ baseUrl: base, tokenEnv: 'UNSET_ENV_NAME_XYZ', model: 'm', prompt: 'p', timeoutMs: 5000 });
  assert.deepStrictEqual(seen[0], { lane: 'lane-x', auth: 'Bearer raw-tok-1' });
  assert.deepStrictEqual(seen[1], { lane: '', auth: '' });
});

test('e2e run: fake gateway, counts and per-entry verdicts', async (t) => {
  const dir = tmpDir();
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push({ path: req.url, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'FOLLOW' }] }));
    });
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  t.after(() => server.close());
  const port = server.address().port;

  const resolve = path.join(dir, 'resolve-endpoint.sh');
  fs.writeFileSync(resolve, `#!/bin/sh\necho '{"name":"qwen_local","base_url":"http://127.0.0.1:${port}","token_env":"","token_present":false,"url_safe":true,"transport_security":"loopback","ready":true,"missing":[],"source":"test"}'\n`);
  fs.chmodSync(resolve, 0o755);

  const input = path.join(dir, 'in.jsonl');
  fs.writeFileSync(input, [
    JSON.stringify({ task_id: 'T1', label: 'follow', question: 'q1', options: [], recommendation: 'r1', ruling_text: 'RULING_MARKER_9f3k' }),
    JSON.stringify({ task_id: 'T2', label: 'escalate_needed', question: 'q2', options: [], recommendation: 'r2', ruling_text: 'RULING_MARKER_9f3k' }),
  ].join('\n') + '\n');

  const out = path.join(dir, 'out.json');
  const r = await runCliAsync(['run', '--in', input, '--model', 'qwen-local', '--out', out, '--resolve', resolve]);
  assert.strictEqual(r.status, 0, r.stderr);
  const s = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.strictEqual(s.endpoint, 'qwen_local');
  assert.strictEqual(s.model, 'qwen-local');
  assert.strictEqual(s.total, 2);
  assert.strictEqual(s.errors, 0);
  assert.strictEqual(s.agree_rate, 0.5);
  assert.strictEqual(s.missed_escalations, 1); // T2: label escalate_needed, model FOLLOW
  assert.strictEqual(s.extra_escalations, 0);
  assert.deepStrictEqual(
    s.entries.map((e) => [e.task_id, e.label, e.model]),
    [['T1', 'follow', 'follow'], ['T2', 'escalate_needed', 'follow']],
  );
  // the gateway got the gateway path (POST /v1/messages, roster model name) and no ruling text
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].path, '/v1/messages');
  assert.strictEqual(calls[0].body.model, 'qwen-local');
  assert.ok(!JSON.stringify(calls).includes('RULING_MARKER_9f3k')); // ruling_text never sent to the model
});

test('e2e run: endpoint not ready is rc 3 with no output file', () => {
  const dir = tmpDir();
  // resolve-endpoint.sh contract: exit 1 = not ready, JSON still on stdout.
  const resolve = path.join(dir, 'resolve-endpoint.sh');
  fs.writeFileSync(resolve, '#!/bin/sh\necho \'{"name":"glm_local","ready":false,"missing":["ANTHROPIC_COMPATIBLE_BASE_URL"]}\'; exit 1\n');
  fs.chmodSync(resolve, 0o755);
  const input = path.join(dir, 'in.jsonl');
  fs.writeFileSync(input, JSON.stringify({ task_id: 'T1', label: 'follow', question: 'q', options: [], recommendation: 'r' }) + '\n');
  const out = path.join(dir, 'out.json');
  const r = spawnSync(process.execPath, [SCRIPT, 'run', '--in', input, '--model', 'glm_local', '--out', out, '--resolve', resolve], { encoding: 'utf8' });
  assert.strictEqual(r.status, 3);
  assert.ok(/not ready/.test(r.stderr), r.stderr);
  assert.ok(!fs.existsSync(out));
});

test('usage: missing flags are rc 2', () => {
  assert.strictEqual(spawnSync(process.execPath, [SCRIPT, 'collect', '--out', 'x'], { encoding: 'utf8' }).status, 2);
  assert.strictEqual(spawnSync(process.execPath, [SCRIPT, 'run', '--in', 'x'], { encoding: 'utf8' }).status, 2);
  assert.strictEqual(spawnSync(process.execPath, [SCRIPT, 'bogus'], { encoding: 'utf8' }).status, 2);
});

// The readback-loop exports this script rides on must stay real.
test('lib/readback-loop exports the shared gateway call', () => {
  const rl = require('./lib/readback-loop.js');
  assert.strictEqual(typeof rl.postMessages, 'function');
  assert.strictEqual(typeof rl.extractText, 'function');
  assert.strictEqual(typeof rl.resolveEndpointUrl, 'function');
  assert.ok(rl.resolveEndpointUrl('http://127.0.0.1:9090/v1').endsWith('/v1/messages'));
});

// ---- pairing refinements + compare (Fleet-Task 01M9WXR5FSQ9PVR0PTAV9NJCE2) --------------------------

const HOST = { namespace: 'ns', courier: 'host-a', member: 'autopilot--claude' };
const PM = { namespace: 'ns', courier: 'ctl', member: 'pm--claude' };
const pairTask = (id, comments) => ({
  task_id: id, state: 'running',
  requester: 'ctl/pm--claude',
  requester_addr: 'ns/ctl/pm--claude',
  comments,
});
const cm = (id, author, text, at) => ({ id, author, text, at });
const QUESTION_DECIDED = '[question] 重播器 agree_rate 要按 decided-only 算嗎？建議是。\nA. 是\nB. 否\n建議：是。';

function mutantModule(name, from, to) {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.ok(src.includes(from), `mutant anchor missing: ${name}`);
  const file = path.join(__dirname, `.mut-${name}-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, to));
  return file;
}

test('isCorrectionNote: both a correction marker AND a target marker are required', () => {
  assert.ok(LJ.isCorrectionNote('更正：上一則打錯，應為「選 A」。'));
  assert.ok(LJ.isCorrectionNote('[correction] 前一則，正確是 B'));
  assert.ok(LJ.isCorrectionNote('勘誤：其實寫反了'));
  assert.ok(!LJ.isCorrectionNote('更正標點。裁：照建議執行。')); // marker without a target: still a ruling
  assert.ok(!LJ.isCorrectionNote('裁：照建議執行。'));
  // genuine rulings that merely MENTION 上則/回應 are not correction notes —
  // the target requires 應為/應改, and a bare 應 (回應) must not qualify
  assert.ok(!LJ.isCorrectionNote('裁：照上一則建議，完成後回應。'));
});

test('isCorrectionNote: an explicit 應是 is a correction target, ordinary 回應 still is not (LJPRE6)', () => {
  // the reviewer's original sentence: it must stay skipped, not pair as a ruling
  assert.ok(LJ.isCorrectionNote('更正：上一則引文應是「裁：選 B」。'));
  // ordinary 回應 (reply) — even followed by 是 — is not a correction target
  assert.ok(!LJ.isCorrectionNote('照上一則建議執行，完成後回應是好的。'));
  assert.ok(!LJ.isCorrectionNote('裁：照上一則建議，完成後回應。'));
});

test('isCorrectionNote: 應為/應改/應是 only count after a sentence start, whitespace, punctuation or a correction subject (LJPRE7)', () => {
  // the reviewer's original ruling: 反應是 is the ordinary noun 「反應」(reaction),
  // not a correction target — it must not skip the genuine ruling
  assert.ok(!LJ.isCorrectionNote('裁：照上一則建議選 A，使用者的反應是正面的。'));
  // the other compounds the blacklist could not keep chasing
  assert.ok(!LJ.isCorrectionNote('上一則對應是 B，照辦。'));
  assert.ok(!LJ.isCorrectionNote('照上一則建議執行，完成後回應是好的。'));
  // the whitelist still admits a genuine correction at the named positions
  assert.ok(LJ.isCorrectionNote('更正：上一則應是「選 A」。'));
  assert.ok(LJ.isCorrectionNote('更正：原文應為「選 A」。'));
  assert.ok(LJ.isCorrectionNote('更正：引文應是「選 A」。'));
});

test('isCorrectionNote: 前一則/上則 subjects and a tag right bracket before 應是 (LJPRE8)', () => {
  // the reviewer's original sentences: 前一則 is a correction subject, and a
  // tag right bracket may sit right before the correction target
  assert.ok(LJ.isCorrectionNote('更正：前一則應為「選 B」。裁：選 B。'));
  assert.ok(LJ.isCorrectionNote('[correction]應是「選 B」。裁：選 B。'));
});

test('isReportComment: an opening 【 or [ before the readback token is still anchored (LJPRE6)', () => {
  // the reviewer's original report: the quoted decision must not pair ahead of the ruling
  assert.ok(LJ.isReportComment('【讀回】ruling 已記錄。\n裁：選 B。'));
  assert.ok(LJ.isReportComment('[readback] ruling 已記錄。\n裁：選 B。'));
  // still anchored to the opening: brackets mid-sentence do not qualify
  assert.ok(!LJ.isReportComment('裁：照建議，完成後請【讀回】。'));
});

test('isReportComment: a bracketed field name is not a readback tag (LJPRE7)', () => {
  // the reviewer's original: 【readback_timeout】 names a configuration field,
  // so the ruling behind it must not be discarded as a report
  assert.ok(!LJ.isReportComment('【readback_timeout】\n裁：選 A。'));
  assert.ok(!LJ.isReportComment('[readback_timeout]\n裁：選 A。'));
  // the complete tags still open the report, bracketed or not
  assert.ok(LJ.isReportComment('【readback】ruling 已記錄。\n裁：選 B。'));
  assert.ok(LJ.isReportComment('[readback] ruling 已記錄。\n裁：選 B。'));
  assert.ok(LJ.isReportComment('【讀回】ruling 已記錄。\n裁：選 B。'));
  assert.ok(LJ.isReportComment('讀回：ruling 已記錄。'));
});

test('isReportComment: a readback word mid-sentence is not a readback report (anchored to the opening)', () => {
  assert.ok(!LJ.isReportComment('裁：照建議，完成後請讀回。'));
  assert.ok(!LJ.isReportComment('裁：照建議執行。'));
  assert.ok(LJ.isReportComment('讀回：ruling 已記錄。'));
});

test('isReportComment: a report tag header or a first-line readback is not a ruling', () => {
  assert.ok(LJ.isReportComment('tag: result\n讀回：ruling 已記錄，讀數正常。'));
  assert.ok(LJ.isReportComment('tag: progress\n进行中'));
  assert.ok(LJ.isReportComment('tag: fyi\n附資料'));
  assert.ok(LJ.isReportComment('讀回：ruling 已記錄。'));
  assert.ok(!LJ.isReportComment('tag: ruling\n裁：照建議。'));
  assert.ok(!LJ.isReportComment('裁：照建議執行。'));
});

test('isReportComment: a CRLF-tagged report is recognised — the \r must not reach ruling selection', () => {
  assert.ok(LJ.isReportComment('tag: result\r\n讀回：ruling 已記錄，讀數正常。'));
  assert.ok(LJ.isReportComment('tag: progress\r\n进行中'));
  assert.ok(LJ.isReportComment('tag: question\r\n要不要上報？'));
  assert.ok(!LJ.isReportComment('tag: ruling\r\n裁：照建議。'));
});

test('selectionMismatch: out-of-set letter, out-of-range numeric, single-option letter', () => {
  const opts = [{ letter: 'A', text: 'x' }, { letter: 'B', text: 'y' }];
  assert.ok(LJ.selectionMismatch('裁：選 D，照建議。', opts));
  assert.ok(LJ.selectionMismatch('裁：選項 9。', opts));
  assert.ok(LJ.selectionMismatch('裁：option 0。', opts));
  assert.ok(LJ.selectionMismatch('裁：選 A。', [{ letter: 'A', text: 'x' }])); // <2 options
  assert.ok(!LJ.selectionMismatch('裁：選 A，B 暫緩。', opts));
  assert.ok(!LJ.selectionMismatch('裁：選項 2。', opts));
});

test('labelRuling: a mismatch forces unknown before the key-word fallback (negative control)', () => {
  const opts = [{ letter: 'A', text: '拆' }, { letter: 'B', text: '不拆' }];
  // '拆' is the recommendation key word — without the guard the key-word rule
  // would label these follow; the out-of-set letter/number must win with unknown.
  assert.strictEqual(LJ.labelRuling('裁：選 D，就照拆的方案。', '拆', opts), 'unknown');
  assert.strictEqual(LJ.labelRuling('裁：選項 9 也行，拆。', '拆', opts), 'unknown');
  // an in-range numeric reference counts as selecting the N-th listed option.
  assert.strictEqual(LJ.labelRuling('裁：選項 2。', '照 A', opts), 'escalate_needed');
  assert.strictEqual(LJ.labelRuling('裁：option 1。', '照 A', opts), 'follow');
  // a bound letter with fewer than 2 options is unmatchable even with a key word.
  assert.strictEqual(LJ.labelRuling('裁：選 A，拆。', '拆', [{ letter: 'A', text: '拆' }]), 'unknown');
});

test('labelRuling: ambiguous numeric references (選項 1、選項 2 都暫緩) decide nothing — unknown', () => {
  const opts = [
    { letter: 'A', text: '直接修' },
    { letter: 'B', text: '上報 PM' },
  ];
  // the numeric fallback used to select the FIRST mention (選項 1) and record
  // an adoption of the recommended A although neither option was selected
  assert.strictEqual(LJ.labelRuling('裁：選項 1、選項 2 都暫緩。', '照 A 先修', opts), 'unknown');
  // a single selection, mentioned twice, still decides (no over-correction)
  assert.strictEqual(LJ.labelRuling('裁：選項 2 暫緩，走選項 2 的備援。', '照 A 先修', opts), 'escalate_needed');
});

test('labelRuling: every numeric reference is validated; the mismatch beats a negated decline', () => {
  const opts = [
    { letter: 'A', text: '直接修' },
    { letter: 'B', text: '上報 PM' },
  ];
  // only the first numeric reference used to be checked — the unlisted 選項 9
  // must force unknown, not a follow on the in-range 選項 1
  assert.strictEqual(LJ.labelRuling('裁：選項 1 暫緩，改採選項 9。', '照 A 先修', opts), 'unknown');
  // an explicit rejection of the recommended A is only a decline when the rest
  // of the ruling is matchable — an unlisted selection stays unknown
  assert.strictEqual(LJ.labelRuling('裁：不選 A，改採選項 9。', '照 A 先修', opts), 'unknown');
  // the genuine decline is still recognised once every reference is in range
  assert.strictEqual(LJ.labelRuling('裁：不選 A，選 B。', '照 A 先修', opts), 'escalate_needed');
  // a left identifier boundary guards the English `option` reference: the
  // metric `adoption 90` is not a selection of option 90 (LJPRE6)
  assert.ok(!LJ.selectionMismatch('裁：目標 adoption 90%。', opts));
  assert.ok(LJ.selectionMismatch('裁：option 9。', opts)); // a real out-of-range reference still mismatches
});

test('labelRuling: an English option reference needs a left identifier boundary (LJPRE6)', () => {
  const opts = [
    { letter: 'A', text: '直接修' },
    { letter: 'B', text: '上報 PM' },
  ];
  // the reviewer's original ruling: with the fix, only 選項 1 is a reference —
  // a valid follow decision on the recommended A, not unknown via `option 90`
  assert.strictEqual(LJ.labelRuling('裁：選項 1，目標 adoption 90%。', '照 A 先修', opts), 'follow');
});

test('labelRuling: an underscore-joined identifier is not an option reference (LJPRE7)', () => {
  const opts = [
    { letter: 'A', text: '直接修' },
    { letter: 'B', text: '上報 PM' },
  ];
  // the reviewer's original ruling: `max_option 90` is a config value, not a
  // selection of option 90 — only 選項 1 references the listed options
  assert.strictEqual(LJ.labelRuling('裁：選項 1，保留設定 max_option 90。', '照 A 先修', opts), 'follow');
  assert.ok(!LJ.selectionMismatch('裁：選項 1，保留設定 max_option 90。', opts));
  // a real out-of-range reference still mismatches
  assert.ok(LJ.selectionMismatch('裁：選項 90。', opts));
});

test('rowsForTask: a correction note is skipped — the real ruling pairs (negative control)', () => {
  const CORRECTION = '更正：上一則打錯，應為「選 A」。裁：照建議，選 A。';
  const REAL = '裁：照建議執行。';
  const task = pairTask('X'.repeat(26), [
    cm('q', HOST, QUESTION_DECIDED, dayAgo(3)),
    cm('c', PM, CORRECTION, dayAgo(2.5)), // correction of the previous note — not a ruling
    cm('r', PM, REAL, dayAgo(2)),
  ]);
  const rows = LJ.rowsForTask(task);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].ruling_text, REAL);
  assert.strictEqual(rows[0].label, 'follow');
  // negative control: without the skip, the correction (which carries 照建議)
  // pairs first and becomes the follow row.
  const mut = mutantModule('corrx', '      if (isCorrectionNote(r.text)) return; // a correction of the previous note is not a ruling\n', '');
  try {
    const Mut = require(mut);
    const mrows = Mut.rowsForTask(task);
    assert.strictEqual(mrows.length, 1);
    assert.strictEqual(mrows[0].ruling_text, CORRECTION);
    assert.strictEqual(mrows[0].label, 'follow');
  } finally {
    fs.rmSync(mut, { force: true });
  }
});

test('rowsForTask: a tag:result report that mentions "ruling" is skipped — the real ruling pairs (negative control)', () => {
  const REPORT = 'tag: result\n讀回：ruling 照建議已記錄。';
  const REPORT_BARE = '讀回：ruling 照建議已記錄。';
  const REAL = '裁：照建議執行。';
  const mk = (id, report) => pairTask(id, [
    cm('q', HOST, '[question] hooks 目錄要不要拆兩層？建議拆。\nA. 拆\nB. 不拆\n建議：拆。', dayAgo(3)),
    cm('p', PM, report, dayAgo(2.5)),
    cm('r', PM, REAL, dayAgo(2)),
  ]);
  for (const [id, report] of [['Y'.repeat(26), REPORT], ['Z'.repeat(26), REPORT_BARE]]) {
    const rows = LJ.rowsForTask(mk(id, report));
    assert.strictEqual(rows.length, 1, id);
    assert.strictEqual(rows[0].ruling_text, REAL, id);
    assert.strictEqual(rows[0].label, 'follow', id);
  }
  // negative control: without the report skip, the report pairs first and the
  // question gets the report's follow row (no row at all for the real ruling).
  const mut = mutantModule('report', '      if (isReportComment(r.text)) return; // a tagged/first-line report is not a ruling\n', '');
  try {
    const Mut = require(mut);
    const mrows = Mut.rowsForTask(mk('Y'.repeat(26), REPORT));
    assert.strictEqual(mrows.length, 1);
    assert.strictEqual(mrows[0].ruling_text, REPORT);
  } finally {
    fs.rmSync(mut, { force: true });
  }
});

test('rowsForTask: a mismatched ruling yields no row (negative control: the guard is what forces unknown)', () => {
  const task = pairTask('W'.repeat(26), [
    cm('q', HOST, '[question] hooks 目錄要不要拆兩層？\nA. 拆\nB. 不拆\n建議：拆兩層。', dayAgo(3)),
    cm('r', PM, '裁：選 D，就照拆兩層的方案。', dayAgo(2)),
  ]);
  assert.deepStrictEqual(LJ.rowsForTask(task), []);
  // negative control: without the guard the key word 拆兩層 labels the row follow.
  const mut = mutantModule('mismatch', "  if (selectionMismatch(t2, options)) return 'unknown';\n", '');
  try {
    const Mut = require(mut);
    const mrows = Mut.rowsForTask(task);
    assert.strictEqual(mrows.length, 1);
    assert.strictEqual(mrows[0].label, 'follow');
  } finally {
    fs.rmSync(mut, { force: true });
  }
});

test('compare: synthetic data — overturned 1, daily delta 0; the marker filter is what counts (negative control)', () => {
  const dir = tmpDir();
  const row = (i, { marker = false, label = 'follow' } = {}) => JSON.stringify({
    task_id: 'T'.repeat(26), label,
    question: (marker ? 'lead_judge: follow\n' : '') + `[question] q${i}`,
    options: [], recommendation: 'r',
  });
  const live = path.join(dir, 'live.jsonl');
  fs.writeFileSync(live, [
    row(1, { marker: true, label: 'follow' }),
    row(2, { marker: true, label: 'escalate_needed' }),
    row(3), row(4), row(5), row(6), row(7),
  ].join('\n') + '\n');
  const baseline = path.join(dir, 'baseline.jsonl');
  fs.writeFileSync(baseline, Array.from({ length: 7 }, (_, i) => row(i + 1)).join('\n') + '\n');
  const markers = path.join(dir, 'markers.jsonl');
  fs.writeFileSync(markers, [
    JSON.stringify({ at: 'x', task_id: 't', model: 'qwen-local', ms: 5, excluded: false }),
    JSON.stringify({ at: 'y', task_id: 'u', model: '', ms: 0, excluded: true }),
  ].join('\n') + '\n');
  const r = spawnSync(process.execPath, [SCRIPT, 'compare', '--markers', markers, '--live', live, '--baseline', baseline], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  assert.strictEqual(s.followed, 2);
  assert.strictEqual(s.overturned, 1);
  assert.strictEqual(s.live_rows, 7);
  assert.strictEqual(s.baseline_rows, 7);
  assert.strictEqual(s.live_daily_avg, 1);
  assert.strictEqual(s.baseline_daily_avg, 1);
  assert.strictEqual(s.daily_delta, 0);
  assert.strictEqual(s.markers, 2);
  // usage / unreadable file
  assert.strictEqual(spawnSync(process.execPath, [SCRIPT, 'compare', '--live', live, '--baseline', baseline], { encoding: 'utf8' }).status, 2);
  assert.strictEqual(spawnSync(process.execPath, [SCRIPT, 'compare', '--markers', path.join(dir, 'nope.jsonl'), '--live', live, '--baseline', baseline], { encoding: 'utf8' }).status, 3);
  // negative control: without the marker filter every live row counts as followed.
  const mut = mutantModule('compare', 'hasFollowMarker(r.question)', 'true');
  try {
    const m = spawnSync(process.execPath, [mut, 'compare', '--markers', markers, '--live', live, '--baseline', baseline], { encoding: 'utf8' });
    assert.strictEqual(m.status, 0, m.stderr);
    const sm = JSON.parse(m.stdout);
    assert.strictEqual(sm.followed, 7, 'mutant must miscount');
    assert.strictEqual(sm.overturned, 1);
  } finally {
    fs.rmSync(mut, { force: true });
  }
});

test('compare: quoted marker text is not the marker — only the leading header field counts', () => {
  const dir = tmpDir();
  const row = (question, label) => JSON.stringify({
    task_id: 'T'.repeat(26), label, question, options: [], recommendation: 'r',
  });
  const live = path.join(dir, 'live.jsonl');
  fs.writeFileSync(live, [
    // the exact marker field in the leading header block — the real label
    row('lead_judge: follow\n[question] 已標示', 'escalate_needed'),
    // the reviewer's case: an UNMARKED question that merely quotes the marker
    // in its body — a substring search over the whole question counted this
    row('[question] 要保留 lead_judge: follow 這個欄位嗎？\nA. 保留\nB. 移除\n建議：移除。', 'follow'),
    // the marker line appears only AFTER the body starts — not a header field
    row('[question] 其他問題\nlead_judge: follow', 'follow'),
  ].join('\n') + '\n');
  const baseline = path.join(dir, 'baseline.jsonl');
  fs.writeFileSync(baseline, '');
  const markers = path.join(dir, 'markers.jsonl');
  fs.writeFileSync(markers, '');
  const r = spawnSync(process.execPath, [SCRIPT, 'compare', '--markers', markers, '--live', live, '--baseline', baseline], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  assert.strictEqual(s.live_rows, 3);
  assert.strictEqual(s.followed, 1);
  assert.strictEqual(s.overturned, 1);
  // unit level: the header-field rule itself
  assert.ok(LJ.hasFollowMarker('lead_judge: follow\n[question] q'));
  assert.ok(LJ.hasFollowMarker('tag: question\nlead_judge: follow\nbody'));
  assert.ok(!LJ.hasFollowMarker('[question] 要保留 lead_judge: follow 這個欄位嗎？'));
  assert.ok(!LJ.hasFollowMarker('lead_judge: escalate\n[question] q')); // wrong value
  assert.ok(!LJ.hasFollowMarker('[question] q\nlead_judge: follow'));   // after the body
});
