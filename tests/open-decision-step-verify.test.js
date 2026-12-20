'use strict';
process.env.AUTOPILOT_CARD_PREGATE = 'off';
require('../scripts/lib/test-git-env');
process.env.AUTOPILOT_ALLOW_SCRATCH_CARD = '1';
process.env.AUTOPILOT_DECISION_RECALL = 'off';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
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
    run(args) {
      return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, env, encoding: 'utf8' });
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
