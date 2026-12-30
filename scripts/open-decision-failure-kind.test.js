'use strict';
require('./lib/test-git-env');
// Delivery failures are told apart (PM 01M85R084V ruling A): env (nothing reached the peer) vs rejected (the peer or hub refused).
const test = require('node:test');
const assert = require('node:assert');
const { receiptLine, failureKind } = require('./open-decision.js');

const ENV = ['no fleet binary', 'spawnSync fleet ETIMEDOUT', 'fleet send exit 1: hub unreachable', 'fleet send exit 1: connect ECONNREFUSED /run/fleet.sock', 'hook_budget'];
const REJECTED = ['fleet send exit 1: not_assignee', 'fleet send exit 2: no output', 'fleet send exit 0 but stdout is not JSON', 'fleet send exit 0 but the output has no ok:true + message_id'];

test('env failures are classified env', () => { for (const e of ENV) assert.strictEqual(failureKind(e), 'env', e); });
test('refusals are classified rejected', () => { for (const e of REJECTED) assert.strictEqual(failureKind(e), 'rejected', e); });

test('the 未送達 line prints the kind for each', () => {
  const line = (error) => receiptLine({ status: 'failed', id: 'd-12345678', executor: 'ns/c/m', error, attempts: 1 });
  assert.match(line(ENV[0]), /\[環境類\]/);
  assert.match(line(REJECTED[0]), /\[對方拒收類\]/);
});

test('redeliver --classify counts parked cards by kind and sends nothing', () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const cp = require('node:child_process');
  const { mkTestTmp } = require('./lib/test-tmp');
  const dir = mkTestTmp('odfk-');
  cp.spawnSync('git', ['init', '-q', dir]);
  const od = path.join(__dirname, 'open-decision.js');
  const env = { ...process.env, HOME: dir, AUTOPILOT_STATE_DIR: path.join(dir, 'state'), FLEET_BIN: '/nonexistent/fleet' };
  const r = cp.spawnSync('node', [od, 'redeliver', '--classify', '--cwd', dir], { encoding: 'utf8', env });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /pending_dispatch cards: 0; 環境類 0; 對方拒收類 0/);
});

// A card left in the process-cwd repo while the live marker names another repo. show --id already searches that fallback; redeliver must too.
function strayPair() {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const cp = require('node:child_process');
  const { scopeFromCwd } = require('../src/status/project-key');
  const { scopeKeyOf, commonDirOf } = require('../src/status/scope-key');
  const { mkTestTmp } = require('./lib/test-tmp');
  const root = mkTestTmp('odfk-stray-');
  const markerRepo = path.join(root, 'marker');
  const cwdRepo = path.join(root, 'cwd');
  fs.mkdirSync(markerRepo);
  fs.mkdirSync(cwdRepo);
  for (const d of [markerRepo, cwdRepo]) assert.strictEqual(cp.spawnSync('git', ['init', '-q', d]).status, 0);
  const mode = path.join(root, 'mode');
  fs.mkdirSync(mode);
  const sid = 'odstray';
  fs.writeFileSync(path.join(mode, `${sid}.json`), JSON.stringify({
    session_id: sid, repo_root: markerRepo, expires_at: new Date(Date.now() + 3600000).toISOString(),
  }));
  const log = path.join(root, 'fleet.log');
  const fleet = path.join(root, 'fleet.sh');
  fs.writeFileSync(fleet, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$FAKE_FLEET_LOG"\nif [ "$1" = send ]; then printf "%s\\n" \'{"ok":true,"message_id":"m-fake-1"}\'; fi\n');
  fs.chmodSync(fleet, 0o755);
  const env = { ...process.env, HOME: root, AUTOPILOT_STATE_DIR: path.join(root, 'state'), AUTOPILOT_SESSION_MODE_DIR: mode, AUTOPILOT_SESSION_ID: sid, FLEET_BIN: fleet, FAKE_FLEET_LOG: log };
  for (const k of ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'AUTOPILOT_ROOT_RUN_ID', 'AUTOPILOT_FLEET_BIN']) delete env[k];
  const writeCard = (repo, card) => {
    const scope = scopeFromCwd(repo);
    const dir = path.join(commonDirOf(scope.repo_identity), 'autopilot', 'decisions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${scopeKeyOf(scope.project_key, null)}.json`), `${JSON.stringify({ schema: 'autopilot.decision/2', project_key: scope.project_key, repo_identity: scope.repo_identity, root_run_id: null, decisions: [card] }, null, 2)}\n`);
  };
  const card = (id) => ({
    id, question: 'stranded', opened_at: '2026-01-01T00:00:00.000Z', status: 'pending_dispatch',
    pending_dispatch_at: '2026-01-02T00:00:00.000Z', executor: 'ns/c/m', dispatch_error: 'fleet send exit 1: hub unreachable',
    answers: [{ answer_id: 'a1', answer: 'go', answer_option: 'go', answer_free_text: null, answer_digest: 'abcd', sent_message_id: null, sent_at: null }],
  });
  const run = (args) => cp.spawnSync(process.execPath, [path.join(__dirname, 'open-decision.js'), ...args], { encoding: 'utf8', env, cwd: cwdRepo });
  const sends = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('send ')).length : 0);
  return { markerRepo, cwdRepo, writeCard, card, run, sends };
}

test('redeliver --classify counts a pending_dispatch card stranded in the process-cwd repo', () => {
  const fx = strayPair();
  fx.writeCard(fx.cwdRepo, fx.card('d-58380e15'));
  const r = fx.run(['redeliver', '--classify']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /pending_dispatch cards: 1; 環境類 1; 對方拒收類 0/);
  assert.strictEqual(fx.sends(), 0);
});

test('redeliver sends a pending_dispatch card stranded in the process-cwd repo', () => {
  const fx = strayPair();
  fx.writeCard(fx.cwdRepo, fx.card('d-58380e15'));
  const r = fx.run(['redeliver']);
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /\[答覆已送達\] d-58380e15/);
  assert.strictEqual(fx.sends(), 1);
});

test('the same pending_dispatch card in the marker repo and the process-cwd repo is counted and sent once', () => {
  const fx = strayPair();
  const card = fx.card('d-aaaaaaaa');
  fx.writeCard(fx.markerRepo, card);
  fx.writeCard(fx.cwdRepo, card);
  const classified = fx.run(['redeliver', '--classify']);
  assert.strictEqual(classified.status, 0, classified.stderr);
  assert.match(classified.stdout, /pending_dispatch cards: 1;/);
  const sent = fx.run(['redeliver']);
  assert.strictEqual(sent.status, 0, `${sent.stderr}\n${sent.stdout}`);
  assert.strictEqual(fx.sends(), 1);
  assert.strictEqual((sent.stdout.match(/\[答覆已送達\]/g) || []).length, 1);
});
