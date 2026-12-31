'use strict';
require('./lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const nv = require('./lib/handoff-note-validate.js');
const { mkTestTmp, isolateTmp } = require('./lib/test-tmp');
isolateTmp('honote-');

const NOTE = path.join(__dirname, 'handoff-note.js');
const WRITER = path.join(__dirname, 'handoff-write.js');
const ID1 = '01M8Q7AVS0DF2PRNWNXBK7J5H8';
const ID2 = '01M8Q7AVS0DF2PRNWNXBK7J5H9';
const GHOST = '01M8Q7AVS0DF2PRNWNXBK7J5HA';
const RESUME_A = `IN_FLIGHT (2)\n  ${ID1} working x\n  ${ID2} waiting y\nUNLANDED (0)\nNEEDS_REPLY (0)\n`;
const RESUME_B = `IN_FLIGHT (1)\n  ${ID1} working x\nUNLANDED (0)\nNEEDS_REPLY (0)\n`;
const INTENT = '把交接模型段入口做完並過驗證，讓每個席位壓縮後都拿到有內容的交接';

// Sandbox: handoff root, a fake `fleet` (FLEET_BIN) whose resume text can change between runs, a throwaway git repo as cwd.
function sandbox({ resume = RESUME_A, fail = false } = {}) {
  const d = mkTestTmp('ho-note-');
  const resumeFile = path.join(d, 'resume.txt');
  fs.writeFileSync(resumeFile, resume);
  const stub = path.join(d, 'fleet');
  fs.writeFileSync(stub, `#!/bin/sh\n[ -f "${d}/down" ] && exit 1\ncase "$*" in\n  *--check*) echo '{"last_operator":"請先做 P2。"}' ;;\n  *) cat "${resumeFile}" ;;\nesac\n`, { mode: 0o755 });
  if (fail) fs.writeFileSync(path.join(d, 'down'), '');
  const repo = path.join(d, 'repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: path.join(d, 'root'), FLEET_BIN: stub, AUTOPILOT_SCRUB_HOSTS: 'fakebox' };
  const seatDir = (seat) => path.join(d, 'root', seat);
  const note = (obj, { seat = 'pm--claude', role = 'pm', trigger = 'manual' } = {}) =>
    spawnSync(process.execPath, [NOTE, '--seat', seat, '--role', role, '--trigger', trigger, '--cwd', repo], { env, encoding: 'utf8', input: typeof obj === 'string' ? obj : JSON.stringify(obj) });
  const write = (trigger, seat = 'pm--claude', role = 'pm') => spawnSync(process.execPath, [WRITER, '--seat', seat, '--role', role, '--trigger', trigger, '--cwd', repo], { env, encoding: 'utf8' });
  const files = (seat = 'pm--claude') => { try { return fs.readdirSync(seatDir(seat)).filter((f) => /^\d{6}-.*\.md$/.test(f)); } catch { return []; } };
  const read = (res, seat = 'pm--claude') => fs.readFileSync(path.join(seatDir(seat), JSON.parse(res.stdout).file), 'utf8');
  const setResume = (t) => fs.writeFileSync(resumeFile, t);
  return { d, env, note, write, files, read, setResume, seatDir, repo };
}
const fm = (text, key) => (new RegExp(`^${key}: (.*)$`, 'm').exec(text) || [])[1];
const good = (over = {}) => ({
  intent: INTENT,
  next_steps: [{ kind: 'act', text: '跑 handoff-note 測試', ref: ID1 }, { kind: 'wait', text: '等操作員回覆卡片', who: 'operator' }],
  decisions: [{ text: '不採 landed 型', ref: ID1 }],
  traps: ['fleet 假程式要設 FLEET_BIN'],
  open_questions: ['P3 讀端要不要重排欄位'],
  ...over,
});

test('a valid note is written as the 模型段 and parses back', () => {
  const sb = sandbox();
  const r = sb.note(good());
  assert.strictEqual(r.status, 0, r.stderr);
  const text = sb.read(r);
  assert.strictEqual(fm(text, 'model_note'), 'present');
  const body = nv.noteBody(text);
  assert.ok(text.includes('\n## 模型段\n') && body.includes(`intent: ${INTENT}`));
  assert.deepStrictEqual(nv.parse(body), good());
});

test('PM without intent is rejected naming the field; a worker without intent is accepted', () => {
  const sb = sandbox();
  const pm = sb.note(good({ intent: undefined }));
  assert.strictEqual(pm.status, 2);
  assert.match(pm.stderr, /intent: required for the pm seat/);
  assert.strictEqual(sb.files().length, 0);
  const short = sb.note(good({ intent: '太短' }));
  assert.strictEqual(short.status, 2);
  assert.match(short.stderr, /intent: too short/);
  const w = sb.note(good({ intent: undefined }), { seat: 'ops--claude', role: 'worker' });
  assert.strictEqual(w.status, 0, w.stderr);
});

test('placeholder text is rejected in every text field', () => {
  const sb = sandbox();
  const cases = [
    [good({ traps: ['無'] }), /traps\[0\]: placeholder/],
    [good({ open_questions: ['略'] }), /open_questions\[0\]: placeholder/],
    [good({ next_steps: [{ kind: 'act', text: '見 fleet pm resume', ref: ID1 }] }), /next_steps\[0\]\.text: placeholder/],
    [good({ decisions: [{ text: '(無)', ref: ID1 }] }), /decisions\[0\]\.text: placeholder/],
    [good({ intent: '見 fleet pm resume，其他的都不用再寫了，請直接看那邊的輸出' }), /intent: placeholder/],
  ];
  for (const [n, re] of cases) {
    const r = sb.note(n);
    assert.strictEqual(r.status, 2, JSON.stringify(n));
    assert.match(r.stderr, re);
  }
  assert.strictEqual(sb.files().length, 0);
});

test('schema: unknown field (no landed type), bad kind, decision without ref, total over 1800, wait without who', () => {
  const sb = sandbox();
  assert.match(sb.note(good({ landed: [ID1] })).stderr, /landed: unknown field/);
  assert.match(sb.note(good({ next_steps: [{ kind: 'maybe', text: 'x 做事情', ref: ID1 }] })).stderr, /next_steps\[0\]\.kind/);
  assert.match(sb.note(good({ decisions: [{ text: '決定了某事' }] })).stderr, /decisions\[0\]\.ref: required/);
  assert.match(sb.note(good({ traps: ['長'.repeat(1900)] })).stderr, /too long|total JSON/);
  const many = sb.note(good({ traps: Array.from({ length: 12 }, (_, i) => `第${i}個陷阱，${'字'.repeat(150)}`) }));
  assert.strictEqual(many.status, 2);
  assert.match(many.stderr, /note: total JSON longer than 1800/);
  assert.match(sb.note(good({ next_steps: [{ kind: 'wait', text: '等某件事發生' }] })).stderr, /needs who/);
  assert.match(sb.note('{not json').stderr, /not valid JSON/);
});

test('wait items need no ticket; all-act needs an in-flight ref', () => {
  const sb = sandbox();
  const onlyWait = sb.note(good({ next_steps: [{ kind: 'wait', text: '等操作員決定 P3 範圍', who: 'operator' }], decisions: [] }));
  assert.strictEqual(onlyWait.status, 0, onlyWait.stderr);
  const allActNoRef = sb.note(good({ next_steps: [{ kind: 'act', text: '先跑一次全部測試看看' }] }));
  assert.strictEqual(allActNoRef.status, 2);
  assert.match(allActNoRef.stderr, /all items are act/);
});

test('a ref missing from the live sections is rejected; with a cut hub list or an unavailable source it is a warning', () => {
  const sb = sandbox();
  const bad = sb.note(good({ decisions: [{ text: '決定的對象查不到', ref: GHOST }] }));
  assert.strictEqual(bad.status, 2);
  assert.match(bad.stderr, new RegExp(`decisions\\[0\\]\\.ref: ${GHOST} is not in any live section`));
  assert.strictEqual(sb.files().length, 0);

  const cut = sandbox({ resume: `${RESUME_A}（已截斷，只顯示前 500 筆）\n` });
  const w = cut.note(good({ decisions: [{ text: '決定的對象查不到', ref: GHOST }] }));
  assert.strictEqual(w.status, 0, w.stderr);
  const out = JSON.parse(w.stdout);
  assert.match(out.warnings[0].reason, /possibly beyond the truncation/);
  assert.strictEqual(fm(cut.read(w), 'hub_truncated'), 'true');

  const down = sandbox({ fail: true });
  const w2 = down.note(good({ decisions: [{ text: '決定的對象查不到', ref: GHOST }] }));
  assert.strictEqual(w2.status, 0, w2.stderr);
  assert.match(JSON.parse(w2.stdout).warnings[0].reason, /source unavailable/);
});

test('a task query that reports task query 失敗 or 快取過期 in its output is unreadable: the note is accepted, with a warning that names the marker (old code red)', () => {
  // The hub can exit 0 (or still emit other text) with the failure inline. Detection keys on the marker
  // phrases only, never the parenthesised error text (it changes) — so the parentheticals vary per case.
  const cases = [
    [`task query 失敗 (hub: connection refused)`, /task query 失敗/],
    [`task query 失敗 (db timeout after 30s)`, /task query 失敗/],
    [`快取過期 (age: 72h)`, /快取過期/],
    // a stale cache that still carries old rows: the marker wins, nothing is compared
    [`快取過期 (age: 72h)\nIN_FLIGHT (1)\n  ${ID1} working x\n`, /快取過期/],
  ];
  for (const [resume, marker] of cases) {
    const sb = sandbox({ resume });
    const r = sb.note(good({ decisions: [{ text: '決定的對象查不到', ref: GHOST }] }));
    assert.strictEqual(r.status, 0, `resume=${JSON.stringify(resume)}: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    const w = out.warnings.find((x) => x.field === 'decisions[0].ref');
    assert.ok(w, `resume=${JSON.stringify(resume)}: no warning for decisions[0].ref`);
    assert.match(w.reason, new RegExp(`${GHOST} not in the live sections`));
    assert.match(w.reason, /source unavailable/);
    assert.match(w.reason, marker);
    assert.strictEqual(sb.files().length, 1);
  }
});

test('an unreadable query warns even when the note has no ticket refs', () => {
  const sb = sandbox({ resume: 'task query 失敗 (hub down)' });
  const r = sb.note(good({ next_steps: [{ kind: 'wait', text: '等回覆', who: 'PM' }], decisions: [] }));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout).warnings.some((w) => /task query 失敗/.test(w.reason)));
});

test('a successful query still rejects a ref that is not in any live section', () => {
  const sb = sandbox(); // RESUME_A: IN_FLIGHT has ID1 and ID2 only
  const r = sb.note(good({ decisions: [{ text: '決定的對象查不到', ref: GHOST }] }));
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, new RegExp(`decisions\\[0\\]\\.ref: ${GHOST} is not in any live section`));
  assert.strictEqual(sb.files().length, 0);
});

test('when open work changed, a verbatim copy of the previous model section is rejected; unchanged work may reuse it', () => {
  const sb = sandbox();
  assert.strictEqual(sb.note(good()).status, 0);
  // same open_ids: re-filing the identical note is allowed
  assert.strictEqual(sb.note(good()).status, 0);
  // open work changes (ID2 landed): the same text again is a stale copy
  sb.setResume(RESUME_B);
  const copy = sb.note(good({ next_steps: [{ kind: 'act', text: '跑 handoff-note 測試', ref: ID1 }, { kind: 'wait', text: '等操作員回覆卡片', who: 'operator' }] }));
  assert.strictEqual(copy.status, 2);
  assert.match(copy.stderr, /verbatim copy of the previous one/);
  const n = sb.files().length;
  const edited = sb.note(good({ traps: ['ID2 已落地，不再等它'] }));
  assert.strictEqual(edited.status, 0, edited.stderr);
  assert.strictEqual(sb.files().length, n + 1);
});

test('scrub hit in a note is rejected before anything is written', () => {
  const sb = sandbox();
  const r = sb.note(good({ traps: ['內網在 10.20.30.40 上'] }));
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /model_note:\d+:\d+ ipv4/);
  assert.strictEqual(sb.files().length, 0);
});

test('bad way 3: precompact after a note carries it and never writes a new one; a precompact note is refused', () => {
  const sb = sandbox();
  const first = sb.note(good());
  assert.strictEqual(first.status, 0);
  const pre = sb.write('precompact');
  assert.strictEqual(pre.status, 0, pre.stderr);
  const text = sb.read(pre);
  assert.strictEqual(fm(text, 'model_note'), 'carried');
  assert.strictEqual(nv.noteBody(text), nv.noteBody(sb.read(first)));
  const refused = spawnSync(process.execPath, [WRITER, '--seat', 'pm--claude', '--role', 'pm', '--trigger', 'precompact', '--model-note-file', path.join(sb.d, 'x')], { env: sb.env, encoding: 'utf8' });
  assert.strictEqual(refused.status, 3);
  const viaNote = sb.note(good(), { trigger: 'precompact' });
  assert.strictEqual(viaNote.status, 3);
  assert.strictEqual(sb.files().length, 2);
});

test('gateStatus: valid only for a freshly written note not older than the last open_ids change', () => {
  const sb = sandbox();
  assert.strictEqual(nv.gateStatus('pm--claude', sb.env).valid, false); // nothing yet
  assert.strictEqual(sb.note(good()).status, 0);
  assert.strictEqual(nv.gateStatus('pm--claude', sb.env).valid, true);
  // carried over by precompact: still the same fresh note underneath (LATEST_WITH_NOTE points at the carried file)
  sb.write('precompact');
  const carried = nv.gateStatus('pm--claude', sb.env);
  assert.strictEqual(carried.valid, false);
  assert.match(carried.reason, /carried/);
  assert.strictEqual(sb.note(good()).status, 0);
  assert.strictEqual(nv.gateStatus('pm--claude', sb.env).valid, true);
  // open work changes after the note (a mechanical-only handoff records the new open_ids)
  sb.setResume(RESUME_B);
  sb.write('manual');
  const g = nv.gateStatus('pm--claude', sb.env);
  assert.strictEqual(g.valid, false);
  assert.match(g.reason, /open work changed/);
});

test('gateStatus rejects a stored note that fails the schema (placeholder written by hand)', () => {
  const sb = sandbox();
  const f = path.join(sb.d, 'hand.md');
  fs.writeFileSync(f, 'intent: 無\n### next_steps\n- {"kind":"wait","text":"略","who":"x"}\n### decisions\n### traps\n### open_questions');
  const r = spawnSync(process.execPath, [WRITER, '--seat', 'pm--claude', '--role', 'pm', '--trigger', 'manual', '--model-note-file', f, '--cwd', sb.repo], { env: sb.env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const g = nv.gateStatus('pm--claude', sb.env);
  assert.strictEqual(g.valid, false);
  assert.match(g.reason, /placeholder|required|too short/);
});
