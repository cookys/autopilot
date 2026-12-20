#!/usr/bin/env node
'use strict';
require('../scripts/lib/test-git-env');
process.env.AUTOPILOT_ALLOW_SCRATCH_CARD = '1';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'open-decision.js');

test('decide card opens with only --category --question --executor --option --recommendation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'od-min-'));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

  const question = '只要五類旗標能開卡嗎？';
  const r = spawnSync(process.execPath, [
    SCRIPT, 'open',
    '--category', 'goal',
    '--question', question,
    '--executor', 'ns/cc/exec--claude',
    '--option', 'A::改',
    '--option', 'B::不改',
    '--recommendation', 'A',
    '--cwd', repo,
    '--json',
  ], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      AUTOPILOT_RUNS_WATCH_AUTOSTART: '0',
      AUTOPILOT_CARD_NOTIFY: 'off',
      AUTOPILOT_DECISION_RECALL: 'off',
      CLAUDE_CODE_SESSION_ID: '',
      AUTOPILOT_SESSION_ID: '',
      AUTOPILOT_ROOT_RUN_ID: '',
    },
  });
  assert.ok(r.status === 0 || r.status === 5, `${r.status} ${r.stderr}`);
  const shown = spawnSync(process.execPath, [SCRIPT, 'show', '--all', '--json', '--cwd', repo], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, AUTOPILOT_CARD_NOTIFY: 'off' },
  });
  const cards = shown.stdout.trim() ? JSON.parse(shown.stdout).decisions : [];
  assert.ok(cards.length >= 1, shown.stderr || shown.stdout);
  assert.strictEqual(cards[0].question, question);
  assert.deepStrictEqual((cards[0].options || []).map((o) => o.label), ['A', 'B']);
  fs.rmSync(root, { recursive: true, force: true });
});
