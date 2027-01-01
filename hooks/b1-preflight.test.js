'use strict';
require('../scripts/lib/test-tmp').isolateTmp('bp-');
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';

require('../scripts/lib/test-git-env');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'b1-preflight-'));

function cleanEnv(extra) {
  return Object.assign({
    PATH: process.env.PATH,
    HOME,
    // Own live dir: without it the hub-down breaker state falls back to a tmpdir shared by every test process,
    // so a breaker opened by another suite running in parallel made this one read hub_down.
    AUTOPILOT_LIVE_DIR: path.join(HOME, 'live'),
    AUTOPILOT_HOOK_LOG: 'off',
    AUTOPILOT_GATE_ASSUME_BLOCK: '1',
  }, extra);
}

function runNode(script, stdin, env) {
  return spawnSync(process.execPath, [script], {
    cwd: ROOT,
    input: stdin,
    encoding: 'utf8',
    env,
  });
}

function denyReason(stdout) {
  const line = String(stdout || '').trim().split('\n').filter(Boolean)[0];
  assert.ok(line, 'expected one stdout JSON object');
  const parsed = JSON.parse(line);
  assert.equal(String(stdout).trim().split('\n').filter(Boolean).length, 1);
  assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
  return parsed.hookSpecificOutput.permissionDecisionReason;
}

const TASK26 = '01M8NBBPZ1E5H01C4AD0X41TD6';

// h07 (P0 01MA7Q5280): the guard no longer denies a brief header missing on prompt line 1 —
// an opus/fable dispatch whose only missing item is Model-Reason now downgrades to sonnet;
// with another pending denial it still denies, and all denials flush together in one payload;
// a header-less sonnet brief is allowed outright.
test('dispatch-model-guard downgrades opus without Model-Reason and flushes denials in one payload', () => {
  const script = path.join(ROOT, 'hooks/dispatch-model-guard.js');
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'b1-state-'));
  const env = cleanEnv({ AUTOPILOT_STATE_DIR: state });
  const many = runNode(script, JSON.stringify({
    tool_name: 'Agent',
    cwd: HOME,
    tool_input: { model: 'opus', prompt: 'do x\nRole: reviewer' },
  }), env);
  assert.equal(many.status, 0);
  const downgraded = JSON.parse(many.stdout.trim()).hookSpecificOutput;
  assert.notEqual(downgraded.permissionDecision, 'deny');
  assert.equal(downgraded.updatedInput.model, 'sonnet');
  assert.match(downgraded.additionalContext, /原本 opus → 換成 sonnet（缺 Model-Reason）/);

  const manyDenied = runNode(script, JSON.stringify({
    tool_name: 'Agent',
    cwd: HOME,
    tool_input: {
      subagent_type: 'general-purpose',
      model: 'opus',
      prompt: 'Engine: opus\nRole: reviewer\nLane: x\nReview this.',
    },
  }), cleanEnv({ AUTOPILOT_STATE_DIR: state, AUTOPILOT_READONLY_ROLE_GUARD: 'enforce' }));
  assert.equal(manyDenied.status, 0);
  const reason = denyReason(manyDenied.stdout);
  assert.match(reason, /個問題一次列齊/);
  assert.doesNotMatch(reason, /prompt line 1/);
  assert.match(reason, /Model-Reason/);
  assert.match(reason, /guarded expensive engine/);

  const headerless = runNode(script, JSON.stringify({
    tool_name: 'Agent',
    cwd: HOME,
    tool_input: { model: 'sonnet', prompt: 'do x\nRole: reviewer' },
  }), env);
  assert.equal(headerless.status, 0);
  assert.doesNotMatch(headerless.stdout, /"permissionDecision":"deny"/);

  const pass = runNode(script, JSON.stringify({
    tool_name: 'Agent',
    cwd: HOME,
    tool_input: { subagent_type: 'autopilot:probe', model: 'sonnet', prompt: 'Engine: sonnet\nhello' },
  }), env);
  assert.equal(pass.status, 0);
  assert.doesNotMatch(pass.stdout, /"permissionDecision":"deny"/);
});

test('open-decision preflight lists independent problems once', () => {
  const script = path.join(ROOT, 'scripts/open-decision.js');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'b1-decision-'));
  const git = spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
  assert.equal(git.status, 0);
  const env = cleanEnv({
    AUTOPILOT_RUNS_WATCH_AUTOSTART: '0',
    AUTOPILOT_AWAITING_OWNER: 'off',
    AUTOPILOT_FLEET_BIN: '/bin/false',
    AUTOPILOT_DECISION_RECALL: 'off',
    // This case checks openPreflight aggregation, not the card pre-gate.
    // card-overreach.js: AUTOPILOT_CARD_PREGATE=off skips the gate only when
    // the open carries none of --tier / --scope / --hangar-path.
    AUTOPILOT_CARD_PREGATE: 'off',
  });
  const base = ['open', '--cwd', repo, '--root-run-id', 'rt', '--question', '要改嗎？', '--title', '要改嗎', '--kind', 'decide'];
  const many = spawnSync(process.execPath, [script, ...base, '--category', 'nope'], { cwd: ROOT, encoding: 'utf8', env });
  assert.equal(many.status, 7);
  assert.match(many.stderr, /個問題一次列齊，全部修好再開卡；沒有寫入任何東西/);
  assert.match(many.stderr, /拒絕開卡/);
  assert.match(many.stderr, /at least two --option/);

  const ok = spawnSync(process.execPath, [script, ...base,
    '--category', 'presence',
    '--not-authorized', 'irreversible',
    '--executor', 'a/b/c',
    '--option', 'A::x',
    '--option', 'B::y',
    '--recommendation', 'A',
    '--operator-step-none', 'nothing to do',
  ], { cwd: ROOT, encoding: 'utf8', env });
  assert.ok(ok.status !== 2 && ok.status !== 7);
  assert.doesNotMatch(ok.stderr || '', /個問題一次列齊，全部修好再開卡/);
});
