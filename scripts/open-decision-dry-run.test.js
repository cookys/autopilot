'use strict';
process.env.AUTOPILOT_CARD_PREGATE = 'off'; // unrelated to the pre-open gate (scripts/lib/card-overreach.js); the gate is on by default
process.env.AUTOPILOT_ALLOW_SCRATCH_CARD = '1'; // this suite opens cards in temp repos on purpose (scratch-card guard, scripts/open-decision.js)
require('./lib/test-git-env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OD = path.join(__dirname, 'open-decision.js');

function scratch(t, seat) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'od-dry-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'od-dry-repo-'));
  t.after(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo, env: process.env }).status, 0);
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(home, '.autopilot', 'team.json'), '{"role":"pm"}\n');
  // fleet stub: every call is recorded, so "sent nothing" is observable
  const calls = path.join(home, 'fleet-calls');
  const bin = path.join(home, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${calls}'\necho '{"message_id":"m1"}'\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, FLEET_BIN: bin, AUTOPILOT_FLEET_BIN: bin, AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', AUTOPILOT_CARD_NOTIFY: 'off', AUTOPILOT_DECISION_RECALL: 'off' };
  for (const k of ['AUTOPILOT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'FLEET_ADDRESS', 'AUTOPILOT_FLEET_ADDRESS', 'PM_CONSTRAINTS_FILE', 'AUTOPILOT_ROOT_RUN_ID']) delete env[k];
  if (seat) env.FLEET_ADDRESS = seat;
  const od = (...a) => spawnSync(process.execPath, [OD, ...a, '--cwd', repo], { env, encoding: 'utf8' });
  const decisions = path.join(repo, '.git', 'autopilot');
  const sent = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '');
  return { od, decisions, sent };
}

const OPEN = ['open', '--category', 'goal', '--question', '要不要刪掉這個分支？', '--title', '要刪分支嗎', '--option', '刪::刪掉', '--option', '留::留下',
  '--recommendation', '刪', '--not-authorized', 'irreversible', '--executor', 'ns/courier/member'];

test('open --dry-run passes the checks and writes and sends nothing', (t) => {
  const s = scratch(t);
  const r = s.od(...OPEN, '--waiting-task', '01M8W42N08E47G7X6YKPQHYF5M', '--dry-run', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, dry_run: true });
  assert.equal(fs.existsSync(s.decisions), false);
  assert.equal(s.sent(), '');
});

test('open --dry-run refuses what a real open refuses', (t) => {
  const s = scratch(t);
  const noExec = s.od(...OPEN.slice(0, -2), '--dry-run');
  assert.equal(noExec.status, 2, noExec.stdout);
  assert.match(noExec.stderr, /--executor/);
  assert.equal(fs.existsSync(s.decisions), false);
  assert.equal(s.od(...OPEN).status, 0);
  const dup = s.od(...OPEN, '--dry-run');
  assert.equal(dup.status, 14, dup.stderr);
});

test('open --dry-run on a forwarding seat does not send to the PM', (t) => {
  const s = scratch(t, 'ns/host/autopilot--claude');
  const r = s.od(...OPEN, '--dry-run');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /會轉送 PM/);
  assert.equal(s.sent(), '');
});

test('--dry-run is refused on every other command, and the card stays open', (t) => {
  const s = scratch(t);
  const id = s.od(...OPEN).stdout.trim();
  const before = s.od('show', '--id', id, '--json').stdout;
  for (const a of [['close', '--id', id, '--answer', '刪'], ['close', '--id', id, '--withdraw', 'x', '--by', 'me'], ['done', '--id', id], ['show'], ['due-sweep'], ['redeliver']]) {
    const r = s.od(...a, '--dry-run');
    assert.equal(r.status, 2, `${a.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, /--dry-run 只用於 open/);
  }
  assert.equal(s.od('show', '--id', id, '--json').stdout, before);
});
