'use strict';
process.env.AUTOPILOT_CARD_PREGATE = 'off'; // unrelated to the pre-open gate (scripts/lib/card-overreach.js); the gate is on by default
require('./lib/test-git-env.js');
process.env.AUTOPILOT_DECISION_RECALL = 'off'; // Decision recall would read the real fleet card list and print its warnings; not this suite's subject.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OD = path.join(__dirname, 'open-decision.js');
const SCHEMA_PATH = path.join(__dirname, '..', 'schemas', 'decision.schema.json');
const { readDecision } = require('../src/status/decision-input');
const { buildJobModel } = require('./render-review-page');
const { findDuplicateCards } = require('./open-decision.js');

const EXEC = 'ns/courier/member';

// identity/presence cards need concrete operator steps (open-decision refuses otherwise); these tests are about executors and duplicates, so declare none
function withStep(args) {
  const c = args.indexOf('--category');
  const needs = args[0] === 'open' && c >= 0 && ['identity', 'presence'].includes(args[c + 1]) && !args.some((a) => a.startsWith('--operator-step'));
  return needs ? [...args, '--operator-step-none', 'test fixture: not about operator steps'] : args;
}

function scratch(role = 'solo') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'od-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'od-repo-'));
  const g = spawnSync('git', ['init', '-q'], { cwd: repo, env: process.env });
  if (g.status !== 0) throw new Error(`git init failed: ${g.stderr}`);
  const d = path.join(home, '.autopilot');
  fs.mkdirSync(d, { recursive: true });
  if (role) fs.writeFileSync(path.join(d, 'team.json'), `${JSON.stringify({ role })}\n`);
  const env = {
    ...process.env,
    HOME: home,
    AUTOPILOT_RUNS_WATCH_AUTOSTART: '0',
    AUTOPILOT_CARD_NOTIFY: 'off',
    // Withdrawals claim on the hub first; point fleet at a nonexistent binary so these
    // tests stay hermetic on hosts with a real fleet (the withdraw tests use their own stub).
    AUTOPILOT_FLEET_BIN: path.join(home, 'no-fleet'),
  };
  delete env.AUTOPILOT_SESSION_ID;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  delete env.XDG_CONFIG_HOME;
  return {
    home,
    repo,
    env,
    run(args) {
      return spawnSync(process.execPath, [OD, ...withStep(args)], { env, encoding: 'utf8' });
    },
    runAsync(args) {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [OD, ...withStep(args)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
        child.once('error', reject);
        child.once('close', (status) => resolve({ status, stdout, stderr }));
      });
    },
    files() {
      const dir = path.join(repo, '.git', 'autopilot', 'decisions');
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort().map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
    },
    cleanup() {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

function assertMatchesDecisionSchema(doc) {
  const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  const topAllowed = new Set(Object.keys(schema.properties));
  for (const k of schema.required) assert.ok(k in doc, `missing top-level required field ${k}`);
  for (const k of Object.keys(doc)) assert.ok(topAllowed.has(k), `unexpected top-level field ${k}`);
  const itemSchema = schema.properties.decisions.items;
  const itemAllowed = new Set(Object.keys(itemSchema.properties));
  assert.ok(Array.isArray(doc.decisions) && doc.decisions.length >= 1);
  for (const entry of doc.decisions) {
    for (const k of itemSchema.required) assert.ok(k in entry, `missing entry required field ${k}`);
    for (const k of Object.keys(entry)) assert.ok(itemAllowed.has(k), `unexpected entry field ${k}`);
    if (entry.kind !== undefined) assert.ok(itemSchema.properties.kind.enum.includes(entry.kind), `invalid kind ${entry.kind}`);
    if (entry.attachments !== undefined) {
      assert.ok(Array.isArray(entry.attachments));
      for (const a of entry.attachments) assert.equal(typeof a, 'string');
    }
  }
}

test('open --attach is repeatable on decision cards, stored in attachments, and round-trips through decision-input and buildJobModel', () => {
  const s = scratch('pm');
  try {
    const r = s.run([
      'open', '--category', 'goal', '--cwd', s.repo,
      '--executor', EXEC,
      '--not-authorized', 'external:owner must verify artifact',
      '--title', '要改嗎',
      '--question', '核對這份計畫與 artifact 後決定要不要合併？',
      '--option', '合併::照計畫合併',
      '--option', '退回::重寫',
      '--recommendation', '合併',
      '--attach', 'docs/plans/review.md:42',
      '--attach', 'https://claude.ai/public/artifacts/00000000-1111-2222-3333-444444444444',
    ]);
    assert.equal(r.status, 0, r.stderr);
    const id = r.stdout.trim();
    assert.match(id, /^d-[0-9a-f]{8}$/);

    const docs = s.files();
    assert.equal(docs.length, 1);
    assertMatchesDecisionSchema(docs[0]);
    const card = docs[0].decisions[0];
    assert.deepEqual(card.attachments, [
      'docs/plans/review.md:42',
      'https://claude.ai/public/artifacts/00000000-1111-2222-3333-444444444444',
    ]);

    const shown = s.run(['show', '--cwd', s.repo]);
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /attach: docs\/plans\/review\.md:42, https:\/\/claude\.ai\/public\/artifacts\//);

    const commonDir = path.join(s.repo, '.git');
    const read = readDecision({
      commonDir,
      key: docs[0].project_key,
      identity: docs[0].repo_identity,
      nowMs: Date.now(),
      liveBase: null,
    });
    assert.ok(read);
    assert.equal(read.value.length, 1);
    assert.deepEqual(read.value[0].attachments, card.attachments);

    const model = buildJobModel({
      project: docs[0].project_key,
      decisions: read.value,
      now: Date.now(),
    });
    assert.equal(model.needs_decision, true);
    assert.deepEqual(model.decisions[0].attachments, card.attachments);
  } finally {
    s.cleanup();
  }
});

test('open --kind step requires no options or not-authorized; allows --attach; works across roles; closes cleanly', () => {
  for (const role of ['solo', 'pm', 'lane', 'lead']) {
    const s = scratch(role);
    try {
      const r = s.run([
        'open', '--category', 'goal', '--cwd', s.repo,
        '--kind', 'step',
        '--executor', EXEC,
        '--question', '請替換過期的 token 並套用補丁',
        '--background', '舊 token 已在 09:00 到期',
        '--attach', 'patches/fix-auth.patch',
        '--attach', 'https://claude.ai/public/artifacts/step-guide',
      ]);
      assert.equal(r.status, 0, `${role}: ${r.stderr}`);
      const id = r.stdout.trim();
      assert.match(id, /^d-[0-9a-f]{8}$/);

      const docs = s.files();
      assert.equal(docs.length, 1);
      assertMatchesDecisionSchema(docs[0]);
      const card = docs[0].decisions[0];
      assert.equal(card.kind, 'step');
      assert.equal(card.options, null);
      assert.equal(card.executor, EXEC);
      assert.equal(card.not_authorized, null);
      assert.deepEqual(card.attachments, [
        'patches/fix-auth.patch',
        'https://claude.ai/public/artifacts/step-guide',
      ]);

      const read = readDecision({
        commonDir: path.join(s.repo, '.git'),
        key: docs[0].project_key,
        identity: docs[0].repo_identity,
        nowMs: Date.now(),
        liveBase: null,
      });
      assert.ok(read);
      assert.equal(read.value[0].kind, 'step');
      assert.deepEqual(read.value[0].attachments, card.attachments);

      const model = buildJobModel({
        project: docs[0].project_key,
        decisions: read.value,
        now: Date.now(),
      });
      assert.equal(model.needs_decision, true);
      assert.equal(model.decisions[0].kind, 'step');
      assert.deepEqual(model.decisions[0].attachments, card.attachments);

      const closed = s.run(['close', '--cwd', s.repo, '--id', id, '--withdraw', 'step complete', '--by', EXEC]);
      assert.equal(closed.status, 0, closed.stderr);
      const after = readDecision({
        commonDir: path.join(s.repo, '.git'),
        key: docs[0].project_key,
        identity: docs[0].repo_identity,
        nowMs: Date.now(),
        liveBase: null,
      });
      assert.equal(after, null);
    } finally {
      s.cleanup();
    }
  }
});

test('presence and step cards require an executor while other categories retain the existing requirement', () => {
  const s = scratch('pm');
  try {
    for (const args of [
      ['--category', 'presence', '--kind', 'step', '--question', '檢查 cookys-openclaw hub 是否重開'],
      ['--category', 'goal', '--kind', 'step', '--question', '檢查 cookys-openclaw hub 是否重開'],
    ]) {
      const r = s.run(['open', '--cwd', s.repo, ...args]);
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /拒絕開卡/);
      assert.match(r.stderr, /--executor/);
      assert.equal(s.files().length, 0);
    }
    const other = s.run(['open', '--cwd', s.repo, '--category', 'goal', '--executor', EXEC, '--title', '改設定嗎', '--question', '要不要改設定？', '--option', '改', '--option', '不改', '--recommendation', '改', '--not-authorized', 'external']);
    assert.equal(other.status, 0, other.stderr);
    assert.equal(s.files()[0].decisions.length, 1);
  } finally { s.cleanup(); }
});

test('duplicate presence card is refused, explicit override is recorded, and unrelated cards remain allowed', () => {
  const s = scratch('pm');
  try {
    const original = s.run(['open', '--category', 'presence', '--cwd', s.repo, '--executor', EXEC, '--question', '檢查 cookys-openclaw 的 openclaw host，確認 hub 是否需要重開', '--kind', 'step', '--title', '檢查 hub']);
    assert.equal(original.status, 0, original.stderr);
    const doc = s.files()[0];
    doc.decisions[0].id = 'd-ca6233d5';
    doc.decisions[0].title = '檢查 hub';
    doc.decisions[0].blocks = '如果沒有檢查 cookys-openclaw，openclaw 的 hub 可能不能重開';
    const decisionFile = path.join(s.repo, '.git', 'autopilot', 'decisions', fs.readdirSync(path.join(s.repo, '.git', 'autopilot', 'decisions')).find((n) => n.endsWith('.json')));
    fs.writeFileSync(decisionFile, `${JSON.stringify(doc, null, 2)}\n`);
    const before = JSON.stringify(s.files());
    const duplicateArgs = ['open', '--category', 'presence', '--cwd', s.repo, '--kind', 'step', '--title', '檢查 host', '--question', '檢查 cookys-openclaw openclaw host，是否重開 hub？', '--blocks', '需要檢查 cookys-openclaw 的 hub'];
    const refused = s.run(duplicateArgs);
    assert.equal(refused.status, 14, refused.stderr);
    assert.match(refused.stderr, /拒絕開卡：已有 d-ca6233d5/);
    assert.equal(JSON.stringify(s.files()), before);

    const allowed = s.run([...duplicateArgs, '--executor', EXEC, '--not-duplicate-of', 'd-ca6233d5', '--not-duplicate-reason', '經確認是另一個服務']);
    assert.equal(allowed.status, 0, allowed.stderr);
    const cards = s.files()[0].decisions;
    assert.equal(cards.length, 2);
    assertMatchesDecisionSchema(s.files()[0]);
    assert.equal(cards[1].not_duplicate_of[0], 'd-ca6233d5');
    assert.equal(cards[1].not_duplicate_reason, '經確認是另一個服務');
    const currentDoc = s.files()[0];
    currentDoc.decisions[1].id = 'd-bf31ba56';
    fs.writeFileSync(decisionFile, `${JSON.stringify(currentDoc, null, 2)}\n`);

    const unrelated = s.run(['open', '--category', 'presence', '--cwd', s.repo, '--executor', EXEC, '--kind', 'step', '--title', '巡查 api', '--question', '檢查 <host> 的 api gateway 是否重開？']);
    assert.equal(unrelated.status, 0, unrelated.stderr);
    const close = s.run(['close', '--cwd', s.repo, '--id', 'd-ca6233d5', '--withdraw', '已處理', '--by', EXEC]);
    assert.equal(close.status, 0, close.stderr);
    assert.match(close.stderr, /同主題還有 d-bf31ba56（檢查 host），請一併處理/);
  } finally { s.cleanup(); }
});

test('close and done print same-topic live cards without closing them', () => {
  const s = scratch('pm');
  try {
    const first = s.run(['open', '--category', 'presence', '--cwd', s.repo, '--executor', EXEC, '--kind', 'step', '--title', '檢查 hub', '--question', '檢查 cookys-openclaw openclaw host，確認 hub 是否重開？']);
    assert.equal(first.status, 0, first.stderr);
    const firstId = first.stdout.trim();
    const second = s.run(['open', '--category', 'presence', '--cwd', s.repo, '--executor', EXEC, '--kind', 'step', '--title', '檢查 host', '--question', '檢查 cookys-openclaw 的 openclaw host 是否重開 hub？', '--not-duplicate-of', firstId, '--not-duplicate-reason', '確認是另一個檢查工作']);
    assert.equal(second.status, 0, second.stderr);
    const secondId = second.stdout.trim();

    const answered = s.run(['close', '--cwd', s.repo, '--id', firstId, '--answer', '檢查完成', '--awaiting-operator', '確認服務正常']);
    assert.equal(answered.status, 0, answered.stderr);
    const done = s.run(['done', '--cwd', s.repo, '--id', firstId]);
    assert.notEqual(done.status, 0, done.stderr);
    assert.match(done.stderr, /要附機器證據/);
    assert.match(done.stderr, new RegExp(`同主題還有 ${secondId}（檢查 host），請一併處理`));
    const remaining = s.files()[0].decisions.find((e) => e.id === secondId);
    assert.equal(remaining.status, 'open');
    assert.equal(s.files()[0].decisions.find((e) => e.id === firstId).status, 'awaiting_operator_action');
  } finally { s.cleanup(); }
});

test('concurrent duplicate opens serialize the similarity check and append', async () => {
  const s = scratch('pm');
  try {
    const args = ['open', '--category', 'presence', '--cwd', s.repo, '--executor', EXEC, '--kind', 'step', '--title', '檢查 hub', '--question', '檢查 cookys-openclaw openclaw host，確認 hub 是否重開？'];
    const results = await Promise.all([s.runAsync(args), s.runAsync(args)]);
    assert.deepEqual(results.map((r) => r.status).sort((a, b) => a - b), [0, 14]);
    assert.equal(s.files().reduce((n, doc) => n + doc.decisions.length, 0), 1);
  } finally { s.cleanup(); }
});

test('findDuplicateCards requires category match and ignores closed cards', () => {
  const candidate = { id: 'd-new', category: 'presence', question: '檢查 cookys-openclaw openclaw host，是否重開 hub？', title: '檢查 hub', blocks: '需要檢查 cookys-openclaw 的 hub' };
  const sameTextDifferentCategory = { id: 'd-other-cat', category: 'goal', question: candidate.question, title: candidate.title, blocks: candidate.blocks, status: 'open' };
  const closed = { id: 'd-closed', category: 'presence', question: candidate.question, title: candidate.title, blocks: candidate.blocks, status: 'closed' };
  assert.deepEqual(findDuplicateCards([sameTextDifferentCategory, closed], candidate), []);
  const incidentOriginal = { id: 'd-ca6233d5', category: 'presence', status: 'open', question: '檢查 cookys-openclaw 的 openclaw host，確認 hub 是否需要重開', title: '檢查 hub', blocks: '如果沒有檢查 cookys-openclaw，openclaw 的 hub 可能不能重開' };
  const incidentSecond = { id: 'd-bf31ba56', category: 'presence', question: '檢查 cookys-openclaw openclaw host，是否重開 hub？', title: '檢查 host', blocks: '需要檢查 cookys-openclaw 的 hub' };
  assert.equal(findDuplicateCards([incidentOriginal], incidentSecond)[0].id, 'd-ca6233d5');

  const distinctPairs = [
    [
      { id: 'd-reopen', category: 'presence', question: '重開 cookys-openclaw hub？' },
      { id: 'd-token', category: 'presence', question: '替換 cookys-openclaw token？' },
    ],
    [
      { id: 'd-check', category: 'presence', question: '檢查 cookys-openclaw hub？' },
      { id: 'd-firmware', category: 'presence', question: '更新 cookys-openclaw hub 韌體？' },
    ],
    [
      { id: 'd-cookys', category: 'presence', question: '重開 cookys-openclaw hub？' },
      { id: 'd-aimax', category: 'presence', question: '重開 <host> hub？' },
    ],
    [
      { id: 'd-power', category: 'presence', question: '按下電源鍵' },
      { id: 'd-reset', category: 'presence', question: '按下重置鍵' },
    ],
  ];
  for (const [existing, next] of distinctPairs) {
    assert.deepEqual(findDuplicateCards([existing], next), [], `${existing.question} vs ${next.question}`);
  }
});

test('open --kind look stores look_target for persistent show items and round-trips until dismissed', () => {
  const s = scratch('lane');
  try {
    const target = { kind: 'path', path: 'mods/viewer/show.ts', start: 10, end: 30 };
    const r = s.run([
      'open', '--category', 'goal', '--cwd', s.repo,
      '--kind', 'look',
      '--question', '給你看：show.ts（autopilot）',
      '--source', 'autopilot',
      '--look-target', JSON.stringify(target),
    ]);
    assert.equal(r.status, 0, r.stderr);
    const id = r.stdout.trim();
    const docs = s.files();
    assertMatchesDecisionSchema(docs[0]);
    assert.equal(docs[0].decisions[0].kind, 'look');
    assert.deepEqual(docs[0].decisions[0].look_target, target);

    const read = readDecision({
      commonDir: path.join(s.repo, '.git'),
      key: docs[0].project_key,
      identity: docs[0].repo_identity,
      nowMs: Date.now(),
      liveBase: null,
    });
    assert.equal(read.value[0].kind, 'look');
    assert.deepEqual(read.value[0].look_target, target);

      const closed = s.run(['close', '--cwd', s.repo, '--id', id, '--withdraw', 'step complete', '--by', EXEC]);
    assert.equal(closed.status, 0, closed.stderr);
    assert.equal(readDecision({
      commonDir: path.join(s.repo, '.git'),
      key: docs[0].project_key,
      identity: docs[0].repo_identity,
      nowMs: Date.now(),
      liveBase: null,
    }), null);
  } finally {
    s.cleanup();
  }
});

test('negative controls: step rejects --option, invalid --kind exits 7, empty or misplaced --attach exits 2 and writes nothing', () => {
  const s = scratch('pm');
  try {
    const withOpt = s.run([
      'open', '--category', 'goal', '--cwd', s.repo, '--kind', 'step', '--question', 'do x', '--option', 'A::a', '--option', 'B::b',
    ]);
    assert.equal(withOpt.status, 2);
    assert.deepEqual(s.files(), []);

    const badKind = s.run([
      'open', '--category', 'goal', '--cwd', s.repo, '--kind', 'bogus', '--question', 'do x', '--free-text', '--executor', EXEC, '--not-authorized', 'external',
    ]);
    assert.equal(badKind.status, 7);
    assert.deepEqual(s.files(), []);

    const emptyAttach = s.run([
      'open', '--category', 'goal', '--cwd', s.repo, '--kind', 'step', '--question', 'do x', '--attach', '   ',
    ]);
    assert.equal(emptyAttach.status, 2);
    assert.deepEqual(s.files(), []);

    const showAttach = s.run(['show', '--cwd', s.repo, '--attach', 'README.md']);
    assert.equal(showAttach.status, 2);
    assert.deepEqual(s.files(), []);
  } finally {
    s.cleanup();
  }
});

// --- close --withdraw writes the local record first, then notifies the hub (fleet decision claim <id> --withdraw) ---
// Stub fleet: --help lists `fleet decision` unless NO_DECISION; `decision claim --withdraw` is driven
// by $WITHDRAW_MODE (ok / console / unknown / closed / pending / bad / down / flaky / inspect / oldfleet / probe_error / banner), every
// call is appended to $CALL_LOG so "which flag went out" is observable.
const WITHDRAW_STUB = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.CALL_LOG, a.join(' ') + '\\n');
const mode = () => process.env.WITHDRAW_MODE || 'ok';
if (a[0] === '--help') {
  if (mode() === 'probe_error') process.exit(2);
  if (mode() === 'banner') { process.stdout.write('fleet - courier CLI\\ninitialization failed\\n'); process.exit(1); }
  process.stdout.write('fleet - courier CLI\\n\\nUSAGE:\\n  fleet send x\\n' + (process.env.NO_DECISION ? '' : '  fleet decision claim|verify <card_id>\\n'));
  process.exit(1);
}
if (a[0] === 'decision' && a[1] === 'claim' && a.includes('--withdraw')) {
  const m = mode();
  if (m === 'ok') { process.stdout.write(JSON.stringify({ outcome: 'withdrawn', card_id: a[2] }) + '\\n'); process.exit(0); }
  if (m === 'console') { process.stdout.write(JSON.stringify({ outcome: 'already_answered', card_id: a[2], answer_id: 'CONSOLE0000000000000000000A', option: 'B' }) + '\\n'); process.exit(3); }
  if (m === 'unknown') process.exit(4);
  if (m === 'closed') process.exit(10);
  if (m === 'pending') process.exit(13);
  if (m === 'bad') process.exit(1);
  if (m === 'flaky') {
    const state = process.env.CALL_LOG + '.flaky';
    if (!fs.existsSync(state)) { fs.writeFileSync(state, '1'); process.exit(9); }
    process.stdout.write(JSON.stringify({ outcome: 'withdrawn', card_id: a[2] }) + '\\n'); process.exit(0);
  }
  if (m === 'inspect') {
    let st = 'missing';
    try {
      for (const n of fs.readdirSync(process.env.DECISIONS_DIR)) {
        if (!n.endsWith('.json')) continue;
        const v = JSON.parse(fs.readFileSync(path.join(process.env.DECISIONS_DIR, n), 'utf8'));
        const e = (v.decisions || []).find((x) => x.id === a[2]);
        if (e) st = e.status + '/' + (e.closed_via || '-');
      }
    } catch {}
    fs.appendFileSync(process.env.CALL_LOG, 'inspect ' + a[2] + ' ' + st + '\\n');
    process.stdout.write(JSON.stringify({ outcome: 'withdrawn', card_id: a[2] }) + '\\n'); process.exit(0);
  }
  if (m === 'down') process.exit(9);
  if (m === 'oldfleet') process.exit(2);
  process.exit(1);
}
if (a[0] === 'decision' && a[1] === 'claim') { // the --option path: claim it, like fleet does
  process.stdout.write(JSON.stringify({ outcome: 'claimed', card_id: a[2], answer_id: 'A0000000000000000000000000' }) + '\\n');
  process.exit(0);
}
process.exit(1);
`;

function withdrawScratch(t, mode) {
  const s = scratch('pm');
  const bin = path.join(s.home, 'fleet');
  fs.writeFileSync(bin, WITHDRAW_STUB, { mode: 0o755 });
  const calls = path.join(s.home, 'fleet-calls');
  // Point both fleet lookups at the stub, else a real fleet on PATH claims the card before the stub runs.
  s.env.AUTOPILOT_FLEET_BIN = bin;
  s.env.FLEET_BIN = bin;
  s.env.CALL_LOG = calls;
  s.env.WITHDRAW_MODE = mode;
  s.env.AUTOPILOT_PROBE_CACHE = '0';
  s.env.AUTOPILOT_CLAIM_RETRY_MS = '0';
  s.env.AUTOPILOT_CLAIM_RETRIES = '3';
  t.after(() => s.cleanup());
  s.env.DECISIONS_DIR = path.join(s.repo, '.git', 'autopilot', 'decisions');
  const sent = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '');
  const open = () => {
    const r = s.run(['open', '--category', 'goal', '--cwd', s.repo, '--executor', EXEC, '--not-authorized', 'irreversible',
      '--title', '要改嗎', '--question', '撤回通知測試要改嗎？', '--option', '改::改', '--option', '不改::不改', '--recommendation', '改']);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const card = (id) => s.files().flatMap((d) => d.decisions).find((e) => e.id === id);
  const closeWithdraw = (id) => s.run(['close', '--cwd', s.repo, '--id', id, '--withdraw', '改主意了', '--by', EXEC]);
  const status = (id) => card(id)?.status;
  return { ...s, sent, open, card, closeWithdraw, status };
}

test('close --withdraw writes the local record first, then claims --withdraw on the hub', (t) => {
  const s = withdrawScratch(t, 'ok');
  const id = s.open();
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 0, r.stderr);
  assert.match(s.sent(), new RegExp(`decision claim ${id} --withdraw`));
  assert.equal(s.status(id), 'closed');
  const card = s.files().flatMap((d) => d.decisions).find((e) => e.id === id);
  assert.equal(card.closed_via, 'withdrawn');
  assert.equal(card.withdraw_reason, '改主意了');
  assert.equal(card.withdrawn_by, EXEC);
});

test('close --withdraw notifies the hub only after the card file already shows the withdrawal', (t) => {
  const s = withdrawScratch(t, 'inspect');
  const id = s.open();
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 0, r.stderr);
  assert.match(s.sent(), new RegExp(`inspect ${id} closed/withdrawn`), 'the stub saw the withdrawal already stored when it was called');
  assert.equal(s.status(id), 'closed');
});

test('close --withdraw with hub exit 3 prints the console answer and reverts the local withdrawal', (t) => {
  const s = withdrawScratch(t, 'console');
  const id = s.open();
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /already answered on the console/);
  assert.match(r.stdout, /CONSOLE0000000000000000000A/);
  const card = s.card(id);
  assert.equal(card.status, undefined, 'reverted to open (no status field, as opened)');
  assert.equal(card.answer, undefined, 'no answer stored on an open card');
  assert.equal(card.closed_via, undefined);
  assert.equal(card.closed_at, undefined);
  assert.equal(card.withdrawn_by, undefined);
  assert.equal(card.withdraw_reason, undefined);
});

test('close --withdraw with hub exit 4 (no such card) returns 0 and keeps the local withdrawal', (t) => {
  const s = withdrawScratch(t, 'unknown');
  const id = s.open();
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /hub has no such card/);
  assert.equal(s.status(id), 'closed');
});

test('close --withdraw with hub exit 10 (already closed) counts as success', (t) => {
  const s = withdrawScratch(t, 'closed');
  const id = s.open();
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.status(id), 'closed');
});

test('close --withdraw with hub exit 13 keeps the local withdrawal and returns 13', (t) => {
  const s = withdrawScratch(t, 'pending');
  const id = s.open();
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 13, r.stderr);
  assert.match(r.stderr, /本機已撤回，中樞未確認/);
  assert.match(r.stderr, new RegExp(`close --id ${id} --withdraw`));
  assert.equal(s.status(id), 'closed');
  assert.equal(s.card(id).closed_via, 'withdrawn');
});

test('close --withdraw with hub exit 9 retried then returns 9, local withdrawal stays', (t) => {
  const s = withdrawScratch(t, 'down');
  const id = s.open();
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 9, r.stderr);
  assert.match(r.stderr, /本機已撤回，中樞未確認/);
  assert.match(r.stderr, /unreachable after 3 attempts/);
  assert.match(r.stderr, new RegExp(`close --id ${id} --withdraw`));
  assert.equal(s.status(id), 'closed', 'local withdrawal is written even though the hub is unreachable');
  assert.equal(s.sent().match(new RegExp(`decision claim ${id} --withdraw`, 'g')).length, 3, 'exactly 3 attempts (bounded)');
});

test('close --withdraw with an unrecognized hub error returns 1 and keeps the local withdrawal', (t) => {
  const s = withdrawScratch(t, 'bad');
  const id = s.open();
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /本機已撤回，中樞未確認/);
  assert.match(r.stderr, /hub card may still be open/);
  assert.equal(s.status(id), 'closed');
});

test('close --withdraw re-run after a hub failure re-sends and keeps the original withdrawal fields', (t) => {
  const s = withdrawScratch(t, 'down');
  const id = s.open();
  const first = s.closeWithdraw(id);
  assert.equal(first.status, 9, first.stderr);
  const before = s.card(id);
  s.env.WITHDRAW_MODE = 'flaky';
  const second = s.closeWithdraw(id);
  assert.equal(second.status, 0, second.stderr);
  assert.match(s.sent(), new RegExp(`decision claim ${id} --withdraw`, 'g'));
  const after = s.card(id);
  assert.equal(after.closed_at, before.closed_at, 'original closed_at kept on re-run');
  assert.equal(after.withdraw_reason, before.withdraw_reason);
  assert.equal(after.withdrawn_by, before.withdrawn_by);
  assert.equal(after.closed_via, 'withdrawn');
});

test('close --withdraw with a fleet too old for --withdraw returns 1 and keeps the local withdrawal', (t) => {
  const s = withdrawScratch(t, 'oldfleet');
  const id = s.open();
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /本機已撤回，中樞未確認/);
  assert.match(r.stderr, /hub card may still be open/);
  assert.equal(s.status(id), 'closed');
});

test('close --withdraw with no fleet decision closes locally only', (t) => {
  const s = withdrawScratch(t, 'ok');
  const id = s.open();
  s.env.NO_DECISION = '1';
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no fleet decision on this host/);
  assert.equal(s.status(id), 'closed');
});

test('close --withdraw with a missing fleet binary closes locally only', (t) => {
  const s = withdrawScratch(t, 'ok');
  const id = s.open();
  s.env.AUTOPILOT_FLEET_BIN = path.join(s.home, 'no-such-fleet');
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no fleet decision on this host/);
  assert.equal(s.status(id), 'closed');
});

test('close --withdraw with a failed probe returns 1 and keeps the local withdrawal', (t) => {
  const s = withdrawScratch(t, 'probe_error');
  const id = s.open();
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /本機已撤回，中樞未確認/);
  assert.match(r.stderr, /probe failed/);
  assert.equal(s.status(id), 'closed');
});

test('close --withdraw of an awaiting card also notifies the hub', (t) => {
  const s = withdrawScratch(t, 'ok');
  const id = s.open();
  const answered = s.run(['close', '--cwd', s.repo, '--id', id, '--answer', '跑步驟', '--awaiting-operator', '跑 scripts/x.sh']);
  assert.equal(answered.status, 0, answered.stderr);
  assert.equal(s.status(id), 'awaiting_operator_action');
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 0, r.stderr);
  assert.match(s.sent(), new RegExp(`decision claim ${id} --withdraw`), 'awaiting cards notify the hub too');
  const card = s.card(id);
  assert.equal(card.closed_via, 'withdrawn');
  assert.equal(card.answer, null);
  assert.equal(card.withdrawn_answer, '跑步驟');
});

test('close --withdraw of an awaiting card reverted by hub exit 3 restores awaiting_operator_action', (t) => {
  const s = withdrawScratch(t, 'console');
  const id = s.open();
  const answered = s.run(['close', '--cwd', s.repo, '--id', id, '--answer', '跑步驟', '--awaiting-operator', '跑 scripts/x.sh']);
  assert.equal(answered.status, 0, answered.stderr);
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 3, r.stderr);
  const card = s.card(id);
  assert.equal(card.status, 'awaiting_operator_action');
  assert.equal(card.answer, '跑步驟');
  assert.equal(card.closed_via, undefined);
  assert.equal(card.withdrawn_by, undefined);
});

test('close --withdraw records the seat address in withdrawn_by and the --by actor in withdrawn_actor', (t) => {
  const s = withdrawScratch(t, 'ok');
  const id = s.open();
  // set after open: FLEET_ADDRESS also feeds the open role gate, which would forward instead of opening
  s.env.FLEET_ADDRESS = 'ns/cc/operator--claude';
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 0, r.stderr);
  const card = s.card(id);
  assert.equal(card.withdrawn_by, 'ns/cc/operator--claude');
  assert.equal(card.withdrawn_actor, EXEC);
});

test('close --withdraw of a card closed another way still just says not open', (t) => {
  const s = withdrawScratch(t, 'ok');
  // a step card: answering it parks it in awaiting_operator_action, then `done` closes it directly
  const opened = s.run(['open', '--category', 'goal', '--cwd', s.repo, '--kind', 'step', '--question', '關閉他法測試', '--executor', EXEC, '--operator-step', '自己執行']);
  assert.equal(opened.status, 0, opened.stderr);
  const id = opened.stdout.trim();
  const answered = s.run(['close', '--cwd', s.repo, '--id', id, '--answer', '就照 A 做']);
  assert.equal(answered.status, 0, answered.stderr);
  assert.equal(s.status(id), 'awaiting_operator_action');
  const done = s.run(['done', '--cwd', s.repo, '--id', id, '--evidence', '已執行']);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(s.status(id), 'closed');
  const before = s.card(id);
  const r = s.closeWithdraw(id);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /not open/);
  assert.doesNotMatch(s.sent(), /decision claim/, 'no hub call for a card closed another way');
  assert.deepEqual(s.card(id), before, 'stored record untouched');
});

test('close --option still claims without --withdraw and its behaviour is unchanged', (t) => {
  const s = withdrawScratch(t, 'ok');
  const id = s.open();
  const r = s.run(['close', '--cwd', s.repo, '--id', id, '--option', '改']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(s.sent(), new RegExp(`decision claim ${id} --option 改`));
  assert.doesNotMatch(s.sent(), /--withdraw/);
  assert.equal(s.status(id), 'pending_dispatch'); // executor present: parked, not closed
});

// Negative controls for the two orderings above: treat hub exit 13 as success, and call the hub before
// the local write. Each sabotaged copy must fail the same assertions the real code passes. The copy lives
// in a <tmp>/scripts/ dir with lib/src/hooks symlinked to the real dirs, so it actually runs (a bare copy
// dies on MODULE_NOT_FOUND and every assertion would pass vacuously).
test('negative controls: hub exit 13 as success, or hub-before-local, both go red', (t) => {
  const s = withdrawScratch(t, 'ok');
  const sabotage = (pairs, label) => {
    let src = fs.readFileSync(OD, 'utf8');
    for (const [needle, replacement] of pairs) {
      assert.ok(src.includes(needle), `${label}: needle present in ${OD}`);
      src = src.replace(needle, replacement);
    }
    const scriptsDir = path.join(s.home, `bad-${label}`, 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    const bad = path.join(scriptsDir, 'open-decision.js');
    fs.writeFileSync(bad, src);
    fs.symlinkSync(path.join(__dirname, 'lib'), path.join(scriptsDir, 'lib'), 'dir');
    fs.symlinkSync(path.join(__dirname, '..', 'src'), path.join(s.home, `bad-${label}`, 'src'), 'dir');
    fs.symlinkSync(path.join(__dirname, '..', 'hooks'), path.join(s.home, `bad-${label}`, 'hooks'), 'dir');
    const runBad = (mode, args) => {
      s.env.WITHDRAW_MODE = mode;
      return spawnSync(process.execPath, [bad, ...args], { env: s.env, encoding: 'utf8' });
    };
    return { runBad };
  };
  // NC-13: map hub_pending onto the success branch -> the exit-13 assertion fails (status 0, not 13)
  const id1 = s.open();
  const nc13 = sabotage([["if (c.outcome === 'withdrawn' || c.outcome === 'card_closed') return { code: 0 };",
    "if (c.outcome === 'withdrawn' || c.outcome === 'card_closed' || c.outcome === 'hub_pending') return { code: 0 };"]], 'nc13');
  const r13 = nc13.runBad('pending', ['close', '--cwd', s.repo, '--id', id1, '--withdraw', '改主意了', '--by', EXEC]);
  assert.equal(r13.status, 0, 'NC-13 the sabotaged copy wrongly succeeds for hub exit 13 (the real assertion would fail)');
  assert.doesNotMatch(r13.stderr, /MODULE_NOT_FOUND/, 'NC-13 copy must actually run, not die on a missing module');
  // NC-order: move notifyWithdraw before patchDecision (not an extra call) -> the stub sees the card still
  // open when it is called, even though the run still succeeds.
  // A distinct question, or the duplicate check refuses the second open.
  const opened2 = s.run(['open', '--category', 'goal', '--cwd', s.repo, '--executor', EXEC, '--not-authorized', 'irreversible',
    '--title', '要改嗎', '--question', '撤回順序負對照要改嗎？', '--option', '改::改', '--option', '不改::不改', '--recommendation', '改']);
  assert.equal(opened2.status, 0, opened2.stderr);
  const id2 = opened2.stdout.trim();
  const ncOrder = sabotage([
    ['const r = patchDecision(found.file, args.id, withdrawPatch',
     'const g = notifyWithdraw(args, rerun);\n      const r = patchDecision(found.file, args.id, withdrawPatch'],
    ['      const g = notifyWithdraw(args, rerun);\n      if (g.revert) {',
     '      if (g.revert) {'],
  ], 'ncorder');
  const rOrder = ncOrder.runBad('inspect', ['close', '--cwd', s.repo, '--id', id2, '--withdraw', '改主意了', '--by', EXEC]);
  assert.equal(rOrder.status, 0, 'NC-order the sabotaged copy still succeeds, so only the inspect state exposes the order');
  assert.doesNotMatch(rOrder.stderr, /MODULE_NOT_FOUND/, 'NC-order copy must actually run, not die on a missing module');
  assert.match(s.sent(), new RegExp(`inspect ${id2} `), 'NC-order the stub was called');
  assert.doesNotMatch(s.sent(), new RegExp(`inspect ${id2} closed/withdrawn`), 'NC-order the hub was called before the local write: the card was not yet closed/withdrawn');
});

test('close --withdraw sends no closed notice to the PM when the hub reverts (exit 3), but does on hub success', (t) => {
  for (const [mode, expectClosed] of [['console', false], ['ok', true]]) {
    const s = withdrawScratch(t, mode);
    const id = s.open();
    // Enable PM notices only now, after the open, so the log holds only this close's notice.
    s.env.AUTOPILOT_CARD_NOTIFY = 'on';
    s.env.AUTOPILOT_CARD_NOTIFY_TO = 'ns/pm/member';
    const r = s.closeWithdraw(id);
    assert.equal(r.status, expectClosed ? 0 : 3, r.stderr);
    const closedNotice = new RegExp(`send ns/pm/member AUTOPILOT-CARD/1 .*\\"card_id\\":\\"${id}\\"[^\\n]*\\"event\\":\\"close\\"`);
    if (expectClosed) assert.match(s.sent(), closedNotice, 'hub success sends the closed notice');
    else assert.doesNotMatch(s.sent(), closedNotice, 'hub exit 3 must not send a closed notice');
  }
});

