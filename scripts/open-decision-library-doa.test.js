'use strict';
// BL-0320: the library path openDecision() must run the SAME --not-authorized / DOA check the
// CLI `open` runs before it writes (checkNotAuthorized + the session's autonomy marker), so the
// hook callers (hooks/ask-decision.js, hooks/subagent-budget.js, scripts/lib/qualification-confirm.js)
// cannot open a card whose boundary is inside the session's DOA in an autonomous session.
process.env.AUTOPILOT_CARD_PREGATE = 'off'; // unrelated to this suite (scripts/lib/card-overreach.js)
process.env.AUTOPILOT_ALLOW_SCRATCH_CARD = '1'; // this suite opens cards in temp repos on purpose (scratch-card guard)
process.env.AUTOPILOT_CARD_NOTIFY = 'off'; // no fleet notice for temp-repo cards
process.env.AUTOPILOT_RUNS_WATCH_AUTOSTART = '0';
require('./lib/test-git-env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OD = path.join(__dirname, 'open-decision.js');
const SID = 'bl0320-session';
const QUESTION = '要不要把 helper 改名？';
const OPTS = [{ label: '改', description: '改名' }, { label: '留', description: '不改' }];
const SESSION_ENV = ['AUTOPILOT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID'];

// A temp HOME (with an optional l3-l6 session marker for SID) and a temp git repo.
function scratch(level) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'odlib-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'odlib-repo-'));
  const g = spawnSync('git', ['init', '-q'], { cwd: repo, env: process.env });
  if (g.status !== 0) throw new Error(`git init failed: ${g.stderr}`);
  if (level) {
    const dir = path.join(home, '.autopilot', 'session-mode');
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(path.join(dir, `${SID}.json`), JSON.stringify({
      session_id: SID, level, repo_root: repo,
      started_at: new Date(now - 1000).toISOString(),
      expires_at: new Date(now + 3600e3).toISOString(),
      root_run_id: 'root-t',
    }));
  }
  return { home, repo, cleanup() { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); } };
}

// Runs fn with a sandbox HOME and no session id in the environment, so the autonomy marker is
// found only through the session the caller passes to openDecision (the hook payload path).
function withSandbox(s, fn) {
  const prev = {};
  for (const k of ['HOME', 'XDG_CONFIG_HOME', 'AUTOPILOT_SESSION_MODE_DIR', ...SESSION_ENV]) prev[k] = process.env[k];
  process.env.HOME = s.home;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.AUTOPILOT_SESSION_MODE_DIR;
  for (const k of SESSION_ENV) delete process.env[k];
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    s.cleanup();
  }
}

function libOpen(fields) {
  const od = require('./open-decision.js');
  return od.openDecision({
    cwd: fields.cwd,
    session: fields.session,
    question: QUESTION,
    options: OPTS,
    recommendation: '留',
    not_authorized: fields.not_authorized,
    ...(fields.extra || {}),
  });
}

function cardFiles(repo) {
  const dir = path.join(repo, '.git', 'autopilot', 'decisions');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

test('autonomous session: a DOA-inside boundary is refused by the library path and writes nothing', () => {
  const s = scratch('l3');
  withSandbox(s, () => {
    // cloud-high-trust (default preset for tier sonnet): read_only/reversible autonomous, external logged.
    for (const boundary of ['reversible:which helper name', 'external', 'read_only']) {
      const r = libOpen({ cwd: s.repo, session: SID, not_authorized: boundary });
      assert.equal(r.status, 'error', `${boundary}: refused, not opened (${JSON.stringify(r)})`);
      assert.equal(r.code, 3, `${boundary}: DOA refusal code 3`);
      assert.match(r.message, /decide it yourself/, `${boundary}: refusal says decide it yourself`);
      assert.deepEqual(cardFiles(s.repo), [], `${boundary}: no scope file written`);
    }
  });
});

test('autonomous session: an unknown boundary is refused the same as the CLI (code 2)', () => {
  const s = scratch('l3');
  withSandbox(s, () => {
    const r = libOpen({ cwd: s.repo, session: SID, not_authorized: 'force-push to origin/main' });
    assert.equal(r.status, 'error');
    assert.equal(r.code, 2);
    assert.match(r.message, /not a known boundary/);
    assert.deepEqual(cardFiles(s.repo), []);
  });
});

test('autonomous session: escalate and Board boundaries still open', () => {
  const s = scratch('l3');
  withSandbox(s, () => {
    const irr = libOpen({ cwd: s.repo, session: SID, not_authorized: 'irreversible:merge to main' });
    assert.equal(irr.status, 'ok', irr.message);
    assert.match(irr.id, /^d-[0-9a-f]{8}$/);
    const board = libOpen({ cwd: s.repo, session: SID, not_authorized: 'goal-change' });
    assert.equal(board.status, 'ok', board.message);
  });
});

test('plain session: a known boundary opens without a DOA lookup', () => {
  const s = scratch(null); // no marker at all
  withSandbox(s, () => {
    const r = libOpen({ cwd: s.repo, session: SID, not_authorized: 'reversible' });
    assert.equal(r.status, 'ok', r.message);
  });
});

test('autonomous session: no not_authorized still opens (the flag is optional)', () => {
  const s = scratch('l3');
  withSandbox(s, () => {
    const r = libOpen({ cwd: s.repo, session: SID });
    assert.equal(r.status, 'ok', r.message);
  });
});

test('env-keyed session: the autonomy marker is found when only the environment carries the id', () => {
  const s = scratch('l3');
  const prev = process.env.AUTOPILOT_SESSION_ID;
  process.env.AUTOPILOT_SESSION_ID = SID;
  try {
    withSandbox(s, () => {
      process.env.AUTOPILOT_SESSION_ID = SID; // withSandbox strips it; put it back for this case
      const r = libOpen({ cwd: s.repo, not_authorized: 'reversible:why' }); // no session passed
      assert.equal(r.status, 'error', `refused via the env-keyed session (${JSON.stringify(r)})`);
      assert.equal(r.code, 3);
      assert.deepEqual(cardFiles(s.repo), []);
    });
  } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_SESSION_ID;
    else process.env.AUTOPILOT_SESSION_ID = prev;
  }
});