'use strict';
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
