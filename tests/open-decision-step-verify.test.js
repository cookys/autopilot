'use strict';
require('../hooks/tests/isolate-self.js');
process.env.AUTOPILOT_CARD_PREGATE = 'off';
require('../scripts/lib/test-git-env');
process.env.AUTOPILOT_ALLOW_SCRATCH_CARD = '1';
process.env.AUTOPILOT_DECISION_RECALL = 'off';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'open-decision.js');
const { cardState } = require(path.join(REPO_ROOT, 'src', 'status', 'scope-key.js'));

function scratch() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'od-stepv-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'od-stepv-repo-'));
  const init = spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const env = {
    ...process.env,
    HOME: home,
    AUTOPILOT_RUNS_WATCH_AUTOSTART: '0',
    AUTOPILOT_CARD_NOTIFY: 'off',
    AUTOPILOT_CARD_PREGATE: 'off',
    AUTOPILOT_DECISION_RECALL: 'off',
    AUTOPILOT_ALLOW_SCRATCH_CARD: '1',
  };
  for (const key of ['AUTOPILOT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'AUTOPILOT_ROOT_RUN_ID']) {
    delete env[key];
  }
  return {
    home,
    repo,
    env,
    run(args, extraEnv) {
      return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, env: extraEnv ? { ...env, ...extraEnv } : env, encoding: 'utf8' });
    },
    card(id) {
      const dir = path.join(repo, '.git', 'autopilot', 'decisions');
      const files = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
      for (const name of files) {
        const doc = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        const hit = (doc.decisions || []).find((e) => e.id === id);
        if (hit) return hit;
      }
      return null;
    },
    cleanup() {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

function openStep(s, extra = []) {
  const r = s.run([
    'open', '--category', 'goal', '--kind', 'step', '--cwd', s.repo,
    '--executor', 'ns/courier/member',
    '--question', '請在本機裝好 wrapper 並確認服務起來',
    ...extra,
  ]);
  assert.equal(r.status, 0, r.stderr);
  const id = r.stdout.trim();
  assert.match(id, /^d-[0-9a-f]{8}$/);
  return id;
}

test('cardState recognizes verifying', () => {
  assert.equal(cardState({ status: 'verifying' }), 'verifying');
});

test('step --verify success closes as done', () => {
  const s = scratch();
  try {
    const id = openStep(s, ['--verify', 'printf "ok-line\\n"']);
    const stored = s.card(id);
    assert.equal(stored.verify, 'printf "ok-line\\n"');
    const done = s.run(['done', '--id', id, '--cwd', s.repo]);
    assert.equal(done.status, 0, done.stderr + done.stdout);
    const card = s.card(id);
    assert.equal(card.status, 'closed');
    assert.equal(card.evidence.rc, 0);
    assert.ok(Array.isArray(card.evidence.stdout_tail));
    assert.ok(card.evidence.at);
  } finally {
    s.cleanup();
  }
});

test('step --verify failure returns awaiting with rc (negative control: dropping rc check would close)', () => {
  const s = scratch();
  try {
    const id = openStep(s, ['--verify', 'echo fail-out; echo fail-err >&2; exit 7']);
    const done = s.run(['done', '--id', id, '--cwd', s.repo]);
    assert.notEqual(done.status, 0, 'verify rc!=0 must not close the card');
    const out = `${done.stdout}\n${done.stderr}`;
    assert.match(out, /verify_failed/);
    assert.match(out, /\b7\b/);
    const card = s.card(id);
    assert.equal(card.status, 'awaiting_operator_action');
    assert.equal(card.verify_failed, true);
    assert.equal(card.verify_rc, 7);
    assert.equal(card.evidence.rc, 7);
    assert.ok(card.evidence.stdout_tail.join('\n').includes('fail-out'));
    assert.ok(card.evidence.stderr_tail.join('\n').includes('fail-err'));
  } finally {
    s.cleanup();
  }
});

test('step without verify and without --evidence is refused', () => {
  const s = scratch();
  try {
    const id = openStep(s);
    const done = s.run(['done', '--id', id, '--cwd', s.repo]);
    assert.notEqual(done.status, 0);
    assert.match(done.stderr, /要附機器證據/);
    assert.match(done.stderr, /新 log、rc、服務狀態/);
    assert.equal(s.card(id).status, 'open');
  } finally {
    s.cleanup();
  }
});

test('awaiting step without verify and without --evidence is refused (negative control: open-only check would close)', () => {
  const s = scratch();
  try {
    const id = openStep(s);
    const dir = path.join(s.repo, '.git', 'autopilot', 'decisions');
    const file = fs.readdirSync(dir).find((n) => n.endsWith('.json'));
    const p = path.join(dir, file);
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    const hit = doc.decisions.find((e) => e.id === id);
    hit.status = 'awaiting_operator_action';
    fs.writeFileSync(p, `${JSON.stringify(doc, null, 2)}\n`);
    const done = s.run(['done', '--id', id, '--cwd', s.repo]);
    assert.notEqual(done.status, 0, 'awaiting step without evidence must not close');
    assert.match(done.stderr, /要附機器證據/);
    assert.equal(s.card(id).status, 'awaiting_operator_action');

    const related = openStep(s, ['--title', '檢查 hub', '--question', '檢查 cookys-openclaw openclaw host，確認 hub 是否重開？']);
    const answeredOpen = s.run([
      'open', '--category', 'goal', '--kind', 'step', '--cwd', s.repo,
      '--executor', 'ns/courier/member',
      '--title', '檢查 host',
      '--question', '檢查 cookys-openclaw 的 openclaw host 是否重開 hub？',
      '--not-duplicate-of', related,
      '--not-duplicate-reason', '另一張同題步驟卡',
    ]);
    assert.equal(answeredOpen.status, 0, answeredOpen.stderr);
    const answeredId = answeredOpen.stdout.trim();
    const answered = s.run(['close', '--id', answeredId, '--cwd', s.repo, '--answer', '已處理', '--awaiting-operator', '確認服務正常']);
    assert.equal(answered.status, 0, answered.stderr);
    const awaiting = s.card(answeredId);
    assert.equal(awaiting.status, 'awaiting_operator_action');
    assert.equal(awaiting.awaiting_operator, '確認服務正常');
    const bare = s.run(['done', '--id', answeredId, '--cwd', s.repo]);
    assert.notEqual(bare.status, 0, 'close --answer --awaiting-operator must not let bare done skip evidence');
    assert.match(bare.stderr, /要附機器證據/);
    assert.match(bare.stderr, new RegExp(`同主題還有 ${related}`));
    assert.equal(s.card(answeredId).status, 'awaiting_operator_action');
    assert.equal(s.card(related).status, 'open');
  } finally {
    s.cleanup();
  }
});

function runDoneAsync(s, id) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, 'done', '--id', id, '--cwd', s.repo], { cwd: s.repo, env: s.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('overlapping done requests cannot both verify the same step', async () => {
  const s = scratch();
  try {
    const id = openStep(s, ['--verify', 'sleep 1; exit 0']);
    const [a, b] = await Promise.all([runDoneAsync(s, id), runDoneAsync(s, id)]);
    const wins = [a, b].filter((r) => r.status === 0);
    const losses = [a, b].filter((r) => r.status !== 0);
    assert.equal(wins.length, 1, `exactly one done should close: ${JSON.stringify([a, b])}`);
    assert.equal(losses.length, 1);
    assert.equal(s.card(id).status, 'closed');
  } finally {
    s.cleanup();
  }
});

test('already-verifying step rejects a second done (negative control: reclaiming verifying would close)', () => {
  const s = scratch();
  try {
    const id = openStep(s, ['--verify', 'exit 0']);
    const dir = path.join(s.repo, '.git', 'autopilot', 'decisions');
    const file = fs.readdirSync(dir).find((n) => n.endsWith('.json'));
    const p = path.join(dir, file);
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    const hit = doc.decisions.find((e) => e.id === id);
    hit.status = 'verifying';
    hit.verifying_at = new Date().toISOString();
    fs.writeFileSync(p, `${JSON.stringify(doc, null, 2)}\n`);
    const done = s.run(['done', '--id', id, '--cwd', s.repo]);
    assert.notEqual(done.status, 0, 'concurrent done must not claim a verifying card');
    assert.equal(s.card(id).status, 'verifying');
  } finally {
    s.cleanup();
  }
});

test('pending step with failing --verify cannot close on --note alone (negative control: pending handler first would close)', () => {
  const s = scratch();
  try {
    const id = openStep(s, ['--verify', 'exit 7']);
    const dir = path.join(s.repo, '.git', 'autopilot', 'decisions');
    const file = fs.readdirSync(dir).find((n) => n.endsWith('.json'));
    const p = path.join(dir, file);
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    const hit = doc.decisions.find((e) => e.id === id);
    hit.status = 'pending_dispatch';
    hit.pending_dispatch_at = new Date().toISOString();
    fs.writeFileSync(p, `${JSON.stringify(doc, null, 2)}\n`);
    const bare = s.run(['done', '--id', id, '--cwd', s.repo]);
    assert.notEqual(bare.status, 0, 'pending_dispatch still requires --note');
    const done = s.run(['done', '--id', id, '--cwd', s.repo, '--note', 'did the work']);
    assert.notEqual(done.status, 0, 'failing verifier must not close a pending step');
    assert.match(`${done.stdout}\n${done.stderr}`, /verify_failed/);
    const card = s.card(id);
    assert.equal(card.status, 'awaiting_operator_action');
    assert.equal(card.verify_rc, 7);
  } finally {
    s.cleanup();
  }
});

test('verify timeout kills the process group, not only the shell (negative control: leftover child stays alive)', () => {
  const s = scratch();
  try {
    const pidFile = path.join(s.repo, 'verify-child.pid');
    const id = openStep(s, ['--verify', `sleep 30 & echo $! > "${pidFile}"; wait`]);
    const done = s.run(['done', '--id', id, '--cwd', s.repo], { OPEN_DECISION_STEP_VERIFY_TIMEOUT_MS: '800' });
    assert.notEqual(done.status, 0);
    assert.match(`${done.stdout}\n${done.stderr}`, /verify_failed/);
    const card = s.card(id);
    assert.equal(card.status, 'awaiting_operator_action');
    assert.equal(card.verify_rc, 124);
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 1, `expected child pid, got ${pid}`);
    let alive = true;
    try { process.kill(pid, 0); } catch (_e) { alive = false; }
    if (alive) {
      try { process.kill(pid, 'SIGKILL'); } catch (_e) { /* already gone */ }
    }
    assert.equal(alive, false, `verify child ${pid} still running after timeout`);
  } finally {
    s.cleanup();
  }
});

test('verbose verify over 2 MiB keeps rc and last lines (negative control: maxBuffer kill would lose rc=0)', () => {
  const s = scratch();
  try {
    const script = `${process.execPath} -e 'for (let i = 0; i < 250000; i++) console.log("L" + i + " " + "x".repeat(80)); console.log("TAIL-MARKER")'`;
    const id = openStep(s, ['--verify', script]);
    const done = s.run(['done', '--id', id, '--cwd', s.repo]);
    assert.equal(done.status, 0, done.stderr + done.stdout);
    const card = s.card(id);
    assert.equal(card.status, 'closed');
    assert.equal(card.evidence.rc, 0);
    assert.ok(card.evidence.stdout_tail.join('\n').includes('TAIL-MARKER'));
    assert.ok(card.evidence.stdout_tail.length <= 20);
  } finally {
    s.cleanup();
  }
});

test('step without verify and with --evidence closes as done', () => {
  const s = scratch();
  try {
    const id = openStep(s);
    const done = s.run(['done', '--id', id, '--cwd', s.repo, '--evidence', 'wrapper.log rc=0 service=active']);
    assert.equal(done.status, 0, done.stderr + done.stdout);
    const card = s.card(id);
    assert.equal(card.status, 'closed');
    assert.equal(card.evidence, 'wrapper.log rc=0 service=active');
  } finally {
    s.cleanup();
  }
});

function scopeFileOf(s, id) {
  const dir = path.join(s.repo, '.git', 'autopilot', 'decisions');
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    const file = path.join(dir, name);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if ((doc.decisions || []).some((e) => e.id === id)) return file;
  }
  throw new Error(`scope file not found for ${id}`);
}

test('step card without awaiting_operator or operator_steps waits for evidence after done answer', () => {
  const s = scratch();
  try {
    const id = openStep(s);
    const question = '請在本機裝好 wrapper 並確認服務起來';
    const answer = s.run(['close', '--id', id, '--answer', 'done', '--cwd', s.repo]);
    assert.equal(answer.status, 0, answer.stderr + answer.stdout);
    let card = s.card(id);
    assert.equal(card.status, 'awaiting_operator_action');
    assert.equal(card.awaiting_operator, question);
    assert.equal(card.answer, 'done');
    assert.equal(card.closed_at, undefined);

    const shown = s.run(['show', '--id', id, '--cwd', s.repo]);
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, new RegExp(`awaiting_operator: ${question}`));

    const bare = s.run(['done', '--id', id, '--cwd', s.repo]);
    assert.equal(bare.status, 2, 'step awaiting card without evidence must not close');
    assert.match(bare.stderr, /要附機器證據/);
    assert.equal(s.card(id).status, 'awaiting_operator_action');

    const done = s.run(['done', '--id', id, '--evidence', 'wrapper.log rc=0 service=active', '--cwd', s.repo]);
    assert.equal(done.status, 0, done.stderr + done.stdout);
    card = s.card(id);
    assert.equal(card.status, 'closed');
    assert.equal(card.evidence, 'wrapper.log rc=0 service=active');
  } finally {
    s.cleanup();
  }
});

test('awaitingTextFor treats blank explicit text as not given: step card still waits for evidence', () => {
  const od = require('../scripts/open-decision.js');
  // Step card with no operator_steps, answered done, explicit step text of three
  // spaces: blank is not given, so the question becomes the step and the card
  // must stay awaiting_operator_action instead of skipping the evidence wait.
  assert.equal(od.awaitingTextFor({ kind: 'step', question: '請在本機裝好 wrapper 並確認服務起來' }, '   '), '請在本機裝好 wrapper 並確認服務起來');
  // Stored steps still win over a blank explicit.
  assert.equal(od.awaitingTextFor({ kind: 'step', question: '問題', operator_steps: ['  刷卡  ', ''] }, '   '), '刷卡');
  // Other kinds unchanged: blank explicit with no stored steps gives null.
  assert.equal(od.awaitingTextFor({ kind: 'decide', question: '要不要？' }, '   '), null);
  // A real explicit still wins.
  assert.equal(od.awaitingTextFor({ kind: 'step', question: '問題' }, '確認服務正常'), '確認服務正常');
});

// A blank explicit --awaiting-operator is refused by the CLI before awaitingTextFor runs
// (open-decision.js line 1703), so the blank-is-not-given fallthrough that the test above
// checks directly is unreachable through `close`. This pins the real contract at that entry:
// the card is left untouched. It cannot go red on an awaitingTextFor change, and says so.
test('close refuses a blank --awaiting-operator instead of guessing the step text (CLI entry: awaitingTextFor is not reached)', () => {
  const s = scratch();
  try {
    const id = openStep(s);
    const closed = s.run(['close', '--id', id, '--answer', 'done', '--awaiting-operator', '   ', '--cwd', s.repo]);
    assert.notEqual(closed.status, 0, 'a blank --awaiting-operator must be refused, not accepted');
    assert.match(closed.stderr, /--awaiting-operator needs the step the operator must do/);
    const card = s.card(id);
    assert.equal(card.status, 'open', 'the card must not move on a refused close');
    assert.equal(card.answer, undefined);
    assert.equal(card.awaiting_operator, undefined);
    assert.equal(card.answered_at, undefined);
  } finally {
    s.cleanup();
  }
});

test('panel answer and executor delivery use the same step awaiting transition', () => {
  const od = require('../scripts/open-decision.js');
  const s = scratch();
  try {
    const opened = od.openDecision({ cwd: s.repo, root: null, session: null, question: '面板完成的步驟', options: null, kind: 'step' });
    assert.equal(opened.status, 'ok', opened.message);
    const panel = od.closePanelAnswer(opened.file, opened.id, `${opened.id} → done`);
    assert.equal(panel.status, 'awaiting', JSON.stringify(panel));
    let card = s.card(opened.id);
    assert.equal(card.status, 'awaiting_operator_action');
    assert.equal(card.awaiting_operator, '面板完成的步驟');

    const id = openStep(s);
    const file = scopeFileOf(s, id);
    const delivered = od.deliverAnswer(file, id, { answer: { option: null, free_text: 'done' }, answer_id: 'A'.repeat(24) }, () => ({ ok: true, message_id: 'msg-step-1' }));
    assert.equal(delivered.status, 'sent', JSON.stringify(delivered));
    card = s.card(id);
    assert.equal(card.status, 'awaiting_operator_action');
    assert.equal(card.awaiting_operator, '請在本機裝好 wrapper 並確認服務起來');
    assert.equal(card.answers[0].sent_message_id, 'msg-step-1');
  } finally {
    s.cleanup();
  }
});

test('open step without verification method warns but still opens with exit 0', () => {
  const s = scratch();
  try {
    const bare = s.run([
      'open', '--category', 'goal', '--kind', 'step', '--cwd', s.repo,
      '--executor', 'ns/courier/member',
      '--question', '沒有驗證方式的步驟',
    ]);
    assert.equal(bare.status, 0, bare.stderr);
    const id = bare.stdout.trim();
    assert.match(id, /^d-[0-9a-f]{8}$/);
    assert.match(bare.stderr, /--verify/);
    assert.match(bare.stderr, /驗證/);
    assert.equal(s.card(id).verify, undefined);
    assert.equal(s.card(id).verify_text, undefined);

    const verified = s.run([
      'open', '--category', 'goal', '--kind', 'step', '--cwd', s.repo,
      '--executor', 'ns/courier/member',
      '--question', '有驗證方式的步驟',
      '--verify', 'printf "ok\\n"',
    ]);
    assert.equal(verified.status, 0, verified.stderr);
    assert.doesNotMatch(verified.stderr, /沒有給驗證方式/);

    const described = s.run([
      'open', '--category', 'goal', '--kind', 'step', '--cwd', s.repo,
      '--executor', 'ns/courier/member',
      '--question', '有文字驗證的步驟',
      '--verification', '看到服務狀態 active',
    ]);
    assert.equal(described.status, 0, described.stderr);
    assert.doesNotMatch(described.stderr, /沒有給驗證方式/);
  } finally {
    s.cleanup();
  }
});

test('show uses the question as the step for an awaiting card without an awaiting_operator field', () => {
  const s = scratch();
  try {
    const id = openStep(s);
    const file = scopeFileOf(s, id);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const hit = doc.decisions.find((e) => e.id === id);
    hit.status = 'awaiting_operator_action';
    hit.answered_at = new Date().toISOString();
    hit.answer = 'done';
    delete hit.awaiting_operator;
    fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
    const shown = s.run(['show', '--id', id, '--cwd', s.repo]);
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /awaiting_operator: 請在本機裝好 wrapper 並確認服務起來/);
  } finally {
    s.cleanup();
  }
});

test('decline answer and decide/go/remind cards keep their existing answer behavior', () => {
  const s = scratch();
  try {
    const step = openStep(s);
    const declined = s.run(['close', '--id', step, '--answer', '晚點', '--cwd', s.repo]);
    assert.equal(declined.status, 0, declined.stderr);
    const declinedCard = s.card(step);
    assert.equal(declinedCard.status, 'open');
    assert.equal(declinedCard.last_answer, '晚點');
    assert.equal(declinedCard.awaiting_operator, undefined);
    assert.equal(declinedCard.answer, undefined);

    const decide = s.run([
      'open', '--category', 'goal', '--cwd', s.repo, '--executor', 'ns/courier/member',
      '--question', '要改設定嗎？', '--option', '改::改', '--option', '不改::不改',
      '--recommendation', '改', '--not-authorized', 'irreversible', '--title', '要改設定嗎',
    ]);
    assert.equal(decide.status, 0, decide.stderr);
    const decideId = decide.stdout.trim();
    const decideAnswer = s.run(['close', '--id', decideId, '--answer', '改', '--cwd', s.repo]);
    assert.equal(decideAnswer.status, 0, decideAnswer.stderr);
    assert.equal(s.card(decideId).status, 'pending_dispatch');

    const go = s.run([
      'open', '--category', 'goal', '--kind', 'go', '--cwd', s.repo, '--executor', 'ns/courier/member',
      '--question', '照計畫執行', '--free-text',
    ]);
    assert.equal(go.status, 0, go.stderr);
    const goId = go.stdout.trim();
    const goAnswer = s.run(['close', '--id', goId, '--answer', '照做', '--cwd', s.repo]);
    assert.equal(goAnswer.status, 0, goAnswer.stderr);
    assert.equal(s.card(goId).status, 'pending_dispatch');

    const remind = s.run([
      'open', '--category', 'goal', '--kind', 'remind', '--cwd', s.repo, '--executor', 'ns/courier/member',
      '--question', '喝水提醒',
    ]);
    assert.equal(remind.status, 0, remind.stderr);
    const remindId = remind.stdout.trim();
    const remindDone = s.run(['done', '--id', remindId, '--cwd', s.repo]);
    assert.equal(remindDone.status, 0, remindDone.stderr);
    assert.equal(s.card(remindId).status, 'closed');
    assert.equal(s.card(remindId).answer, 'done');
  } finally {
    s.cleanup();
  }
});
