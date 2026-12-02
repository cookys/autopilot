'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scopeFromCwd } = require('../src/status/project-key');
const { scopeKeyOf, commonDirOf } = require('../src/status/scope-key');

const HOOK = path.join(__dirname, 'pm-intake-b.js');
const SCHEMA = 'autopilot.decision/2';
const PM = 'cookys/aimax395/pm--claude';
const NOT_PM = 'cookys/aimax395/fleet--claude';
const USER_TS = '2026-12-03T00:00:00.000Z';
const AFTER = '2026-12-03T00:00:01.000Z';
const BEFORE = '2026-12-02T23:00:00.000Z';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

function git(repo, home, args) {
  const result = spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    }),
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || 'git failed');
}

function fresh() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-d3-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-d3-repo-'));
  git(repo, home, ['init']);
  git(repo, home, ['config', 'user.email', 't@example.com']);
  git(repo, home, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(repo, 'README'), 'x\n');
  git(repo, home, ['add', 'README']);
  git(repo, home, ['commit', '-m', 'init']);
  return { home, repo };
}

function scopeFile(repo) {
  const scope = scopeFromCwd(path.resolve(repo));
  if (!scope || !scope.project_key || !scope.repo_identity) throw new Error('scopeFromCwd');
  const commonDir = commonDirOf(scope.repo_identity);
  if (!commonDir) throw new Error('commonDir');
  const key = scopeKeyOf(scope.project_key, null);
  const file = path.join(commonDir, 'autopilot', 'decisions', `${key}.json`);
  return { scope, file };
}

function writeCards(repo, cards) {
  const { scope, file } = scopeFile(repo);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({
    schema: SCHEMA,
    project_key: scope.project_key,
    repo_identity: scope.repo_identity,
    decisions: cards,
  }, null, 2)}\n`);
}

function writeTranscript(dir, assistant) {
  const file = path.join(dir, 'transcript.jsonl');
  const lines = [
    JSON.stringify({ type: 'user', timestamp: USER_TS, message: { role: 'user', content: 'go' } }),
    JSON.stringify({ type: 'assistant', timestamp: AFTER, message: { role: 'assistant', content: assistant } }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

function run(ctx, { assistant, cards, seat, stop, transcript }) {
  if (cards) writeCards(ctx.repo, cards);
  const tp = transcript || writeTranscript(ctx.home, assistant);
  const input = { session_id: 's-d3', cwd: ctx.repo, transcript_path: tp };
  if (stop) input.stop_hook_active = true;
  return spawnSync(process.execPath, [HOOK], {
    encoding: 'utf8',
    input: JSON.stringify(input),
    env: Object.assign({}, process.env, {
      HOME: ctx.home,
      FLEET_ADDRESS: seat || PM,
      AUTOPILOT_FLEET_ADDRESS: seat || PM,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      PM_INTAKE_LOG: path.join(ctx.home, 'pm-intake.jsonl'),
    }),
  });
}

function parked(id, extra) {
  return Object.assign({
    id,
    status: 'pending_dispatch',
    pending_dispatch_at: AFTER,
    question: 'q',
  }, extra || {});
}

test('unbound card parked after the user entry blocks and names the id', () => {
  const ctx = fresh();
  const result = run(ctx, {
    assistant: '',
    cards: [parked('d-11111111', { answer_id: 'a1' })],
  });
  assert.equal(result.status, 0);
  const msg = JSON.parse(result.stdout);
  assert.equal(msg.decision, 'block');
  assert.match(msg.reason, /d-11111111/);
  assert.match(msg.reason, /a1/);
  assert.match(msg.reason, /close --id d-11111111 --dispatched <task_id>/);
  assert.match(msg.reason, /done --id d-11111111 --note <evidence>/);
});

test('closed card with dispatched_task_id passes', () => {
  const ctx = fresh();
  const result = run(ctx, {
    assistant: '收到。',
    cards: [parked('d-22222222', {
      status: 'closed',
      dispatched_task_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      closed_at: AFTER,
      answer: 'done',
    })],
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), '');
});

test('bound card A and unbound card B lists only B', () => {
  const ctx = fresh();
  const result = run(ctx, {
    assistant: '收到。',
    cards: [
      parked('d-aaaaaaaa', { dispatched_task_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }),
      parked('d-bbbbbbbb', { answer_id: 'b2' }),
    ],
  });
  assert.equal(result.status, 0);
  const msg = JSON.parse(result.stdout);
  assert.equal(msg.decision, 'block');
  assert.match(msg.reason, /d-bbbbbbbb/);
  assert.doesNotMatch(msg.reason, /d-aaaaaaaa/);
});

test('card parked before this turn passes', () => {
  const ctx = fresh();
  const result = run(ctx, {
    assistant: '收到。',
    cards: [parked('d-33333333', { pending_dispatch_at: BEFORE })],
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), '');
});

test('reply without cards passes with no text match', () => {
  const ctx = fresh();
  const result = run(ctx, { assistant: '還沒做最後決定，明天再排', cards: [] });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), '');
});

test('stop_hook_active passes', () => {
  const ctx = fresh();
  const result = run(ctx, {
    assistant: '建議方案 A) 明天再排',
    cards: [parked('d-44444444')],
    stop: true,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), '');
});

test('non-PM seat is silent', () => {
  const ctx = fresh();
  const result = run(ctx, {
    assistant: '建議方案 A) 明天再排',
    cards: [parked('d-55555555')],
    seat: NOT_PM,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), '');
});
