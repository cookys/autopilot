'use strict';
process.env.AUTOPILOT_CARD_PREGATE = 'off'; // unrelated to the pre-open gate (scripts/lib/card-overreach.js); the gate is on by default
require('./lib/test-git-env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const OD = path.join(__dirname, 'open-decision.js');
const ids = ['01M8BPE8D7G8YZG1RECV83932A', '01M8BPE8D7G8YZG1RECV83932B'];
function scratch() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'od-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'od-repo-'));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  const bin = path.join(home, 'fleet');
  const log = path.join(home, 'calls');
  fs.writeFileSync(bin, '#!/usr/bin/env node\nrequire("fs").appendFileSync(process.env.CALL_LOG, JSON.stringify(process.argv.slice(2))+"\\n"); if (process.argv[3] === "progress" && process.argv[4] === process.env.NOT_ASSIGNEE_ID) { console.error("fleet: task_progress refused: not_assignee"); process.exit(1); } if (process.argv[3] === "progress" && process.argv[4] === process.env.FAIL_ID) { console.error("fleet: refused: requester_not_local"); process.exit(1); }\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, FLEET_BIN: bin, CALL_LOG: log, AUTOPILOT_ALLOW_SCRATCH_CARD: '1', AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', AUTOPILOT_CARD_NOTIFY: 'off' };
  for (const k of ['AUTOPILOT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'XDG_CONFIG_HOME']) delete env[k];
  return {
    env, run(extra = []) { return spawnSync(process.execPath, [OD, 'open', '--category', 'goal', '--cwd', repo, '--kind', 'step', '--executor', 'ns/courier/member', '--question', 'Do the work', '--background', 'Context', ...extra], { env, encoding: 'utf8' }); },
    cards() { const d = path.join(repo, '.git', 'autopilot', 'decisions'); return fs.existsSync(d) ? fs.readdirSync(d).filter(n => n.endsWith('.json')).flatMap(n => JSON.parse(fs.readFileSync(path.join(d, n))).decisions) : []; },
    calls() { return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []; },
    cleanup() { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); },
  };
}
test('repeatable waiting tasks append background and invoke fleet', () => {
  const s = scratch(); try {
    const r = s.run(ids.flatMap(id => ['--waiting-task', id]));
    assert.equal(r.status, 0, r.stderr);
    const card = s.cards()[0];
    assert.equal(card.background, `Context\nwaiting task: ${ids[0]}\nwaiting task: ${ids[1]}`);
    assert.deepEqual(s.calls(), ids.map(id => ['task', 'progress', id, 'waiting', '--waiting-on', `card:${card.id}`]));
    for (const id of ids) assert.match(r.stderr, new RegExp(`${id}.*ok`));
  } finally { s.cleanup(); }
});
test('a failed fleet call does not prevent later tasks or undo the card', () => {
  const s = scratch(); try {
    s.env.FAIL_ID = ids[0];
    const r = s.run(ids.flatMap(id => ['--waiting-task', id]));
    assert.equal(r.status, 18, r.stderr);
    assert.equal(s.cards().length, 1);
    assert.equal(s.calls().length, 2);
    assert.match(r.stderr, new RegExp(`等待單沒掛上：${ids[0]}（fleet: refused: requester_not_local）`));
    assert.match(r.stderr, /不要重開/);
    assert.match(r.stderr, new RegExp(`${ids[1]}.*ok`));
    assert.equal(r.stdout.trim(), s.cards()[0].id); // card id still on stdout despite the failed hang
  } finally { s.cleanup(); }
});
test('invalid IDs reject the whole open before fleet or card writes', () => {
  for (const bad of [ids[0].slice(1), ids[0].toLowerCase(), `U${ids[0].slice(1)}`]) {
    const s = scratch(); try {
      const r = s.run(['--waiting-task', ids[0], '--waiting-task', bad]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /waiting-task/i);
      assert.deepEqual(s.cards(), []);
      assert.deepEqual(s.calls(), []);
    } finally { s.cleanup(); }
  }
});
test('without waiting tasks background and fleet calls are unchanged', () => {
  const s = scratch(); try {
    const r = s.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(s.cards()[0].background, 'Context');
    assert.deepEqual(s.calls(), []);
  } finally { s.cleanup(); }
});
test('not_assignee on the waiting call leaves a task comment so the assignee lane can set waiting_on itself', () => {
  const s = scratch(); try {
    s.env.NOT_ASSIGNEE_ID = ids[0];
    const r = s.run(ids.flatMap(id => ['--waiting-task', id]));
    assert.equal(r.status, 18, r.stderr); // comment left, but the wait is still not hung
    assert.match(r.stderr, /已留言請負責席掛/);
    assert.match(r.stderr, /不要重開/);
    assert.match(r.stderr, new RegExp(`${ids[1]}.*ok`));
    const card = s.cards()[0];
    const calls = s.calls();
    assert.deepEqual(calls[0], ['task', 'progress', ids[0], 'waiting', '--waiting-on', `card:${card.id}`]);
    assert.deepEqual(calls[1], ['task', 'comment', ids[0], `卡 ${card.id} 已開，請設 waiting_on card:${card.id}`]);
    assert.deepEqual(calls[2], ['task', 'progress', ids[1], 'waiting', '--waiting-on', `card:${card.id}`]);
    assert.equal(calls.length, 3);
    assert.match(r.stderr, new RegExp(`等待單沒掛上：${ids[0]}（fleet: task_progress refused: not_assignee）。已留言請負責席掛`));
  } finally { s.cleanup(); }
});
test('a plain failure (not not_assignee) leaves no comment', () => {
  const s = scratch(); try {
    s.env.FAIL_ID = ids[0];
    const r = s.run(['--waiting-task', ids[0]]);
    assert.equal(r.status, 18, r.stderr);
    assert.equal(s.calls().filter(c => c[1] === 'comment').length, 0);
  } finally { s.cleanup(); }
});

// --json reports every hung / unhung task; success stays 0 with an empty waiting_failed.
test('--json waiting_failed lists only the tasks that did not hang', () => {
  const s = scratch(); try {
    s.env.FAIL_ID = ids[1]; // second task fails, first hangs
    const r = s.run([...ids.flatMap(id => ['--waiting-task', id]), '--json']);
    assert.equal(r.status, 18, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.waiting_failed, [ids[1]]);
    assert.match(r.stderr, /等待單沒掛上/);
    assert.match(r.stderr, /不要重開/);
  } finally { s.cleanup(); }
});
test('--json waiting_failed is [] when every waiting task hangs', () => {
  const s = scratch(); try {
    const r = s.run([...ids.flatMap(id => ['--waiting-task', id]), '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).waiting_failed, []);
  } finally { s.cleanup(); }
});
test('--json requester_not_local: exit 18, card id still printed, failure named', () => {
  const s = scratch(); try {
    s.env.FAIL_ID = ids[0]; // stub answers "simulated failure" for any failing progress call
    const r = s.run(['--waiting-task', ids[0], '--json']);
    assert.equal(r.status, 18, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.id, s.cards()[0].id);
    assert.deepEqual(out.waiting_failed, [ids[0]]);
    assert.match(r.stderr, new RegExp(`等待單沒掛上：${ids[0]}（fleet: refused: requester_not_local）`));
    assert.match(r.stderr, /不要重開/);
  } finally { s.cleanup(); }
});
// Negative control: the pre-fix shape (print the fleet reason, exit 0) fails the same assertions.
test('negative control: pre-fix ignore-failure shape is red against the failure assertions', () => {
  const preFix = (r) => r.status === 0 && /requester_not_local/.test(r.stderr); // old behaviour: failure ignored
  const s = scratch(); try {
    s.env.FAIL_ID = ids[0];
    const r = s.run(['--waiting-task', ids[0]]);
    assert.equal(preFix(r), false, 'pre-fix shape must not satisfy the new contract');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /等待單沒掛上/);
  } finally { s.cleanup(); }
});
