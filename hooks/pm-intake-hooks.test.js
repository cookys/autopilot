'use strict';
/**
 * PM-seat intake hook A, plus the verdict script that still records a dispatch judgement.
 * Run: node --test hooks/pm-intake-hooks.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HOOK_A = path.join(__dirname, 'pm-intake-a.js');
const VERDICT_SH = path.join(ROOT, 'scripts/pm-intake-verdict.sh');
const PM = 'cookys/<host>/pm--claude';
const OTHER = 'cookys/<host>/fleet--claude';
const TASK = '01M7XFGT2GCRD8WFJVCANF4HCK';
const CONFIRM = '01M7XFGT2GCRD8WFJVCANF4HCM';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pm-intake-'));
}

function run(hook, payload, env) {
  return spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      HOME: env.HOME,
      FLEET_ADDRESS: env.FLEET_ADDRESS || '',
      AUTOPILOT_FLEET_ADDRESS: env.FLEET_ADDRESS || '',
      PM_INTAKE_BIN: env.PM_INTAKE_BIN || '',
      PM_HOST_DENY_FILE: env.PM_HOST_DENY_FILE || path.join(env.HOME, 'no-deny.txt'),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

function writeExe(file, body) {
  fs.writeFileSync(file, body, { mode: 0o755 });
}

test('stub output reaches additionalContext', () => {
  const home = tmp();
  const bin = path.join(home, 'pm-intake');
  writeExe(bin, '#!/bin/sh\ncat >/dev/null\nprintf "%s\\n" "## constraints" "- all of them" "- second" "## hits"\n');
  for (let i = 1; i <= 12; i += 1) fs.appendFileSync(bin, `echo hit-${i}\n`);
  const r = run(HOOK_A, { hook_event_name: 'UserPromptSubmit', prompt: 'Flash-Next 在哪' }, {
    HOME: home, FLEET_ADDRESS: PM, PM_INTAKE_BIN: bin,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /all of them/);
  assert.match(ctx, /second/);
  assert.match(ctx, /hit-10/);
  assert.doesNotMatch(ctx, /hit-11/);
  assert.doesNotMatch(ctx, /hit-12/);
});

test('non-PM seat is silent exit 0', () => {
  const home = tmp();
  const bin = path.join(home, 'pm-intake');
  writeExe(bin, '#!/bin/sh\necho SHOULD_NOT_RUN; exit 99\n');
  const r = run(HOOK_A, { hook_event_name: 'UserPromptSubmit', prompt: 'hello' }, {
    HOME: home, FLEET_ADDRESS: OTHER, PM_INTAKE_BIN: bin,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

function sh(args, env) {
  const home = env.HOME;
  return spawnSync('sh', [VERDICT_SH, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, PM_HOST_DENY_FILE: path.join(home, 'no-deny.txt'), ...env },
  });
}

test('pm-intake-verdict.sh records a valid verdict', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const r = sh(['沒有', TASK, 'fleet'], { HOME: home, PM_INTAKE_LOG: log, CLAUDE_SESSION_ID: 'abc-1' });
  assert.strictEqual(r.status, 0, r.stderr);
  const rec = JSON.parse(fs.readFileSync(log, 'utf8'));
  assert.deepStrictEqual(Object.keys(rec), ['ts', 'verdict', 'ref', 'source', 'session_id']);
  assert.strictEqual(rec.source, 'script');
  assert.strictEqual(rec.session_id, 'abc-1');
  assert.strictEqual(rec.verdict, '沒有');
  assert.strictEqual(rec.ref, TASK);
});

test('pm-intake-verdict.sh accepts path@sha and 已經有 with a confirm id', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  assert.strictEqual(sh(['已經有', 'docs/a.md@abc1234', CONFIRM], { HOME: home, PM_INTAKE_LOG: log }).status, 0);
  assert.strictEqual(sh(['衝突', TASK], { HOME: home, PM_INTAKE_LOG: log }).status, 0);
});

test('pm-intake-verdict.sh rejects bad verdict, bad ref, missing 3rd arg with exit 2', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const env = { HOME: home, PM_INTAKE_LOG: log };
  assert.strictEqual(sh(['也許', TASK, 'fleet'], env).status, 2);
  assert.strictEqual(sh(['沒有', 'not-a-ref', 'fleet'], env).status, 2);
  assert.strictEqual(sh(['已經有', TASK], env).status, 2);
  assert.strictEqual(sh(['沒有', TASK], env).status, 2);
  assert.strictEqual(fs.existsSync(log), false);
});

test('pm-intake-verdict.sh refuses to write on a host-name hit (exit 3)', () => {
  const home = tmp();
  const log = path.join(home, 'l.jsonl');
  const deny = path.join(home, 'deny.txt');
  fs.writeFileSync(deny, '# c\nsecretbox\n');
  const r = sh(['沒有', TASK, 'secretbox'], { HOME: home, PM_INTAKE_LOG: log, PM_HOST_DENY_FILE: deny });
  assert.strictEqual(r.status, 3);
  assert.strictEqual(fs.existsSync(log), false);
});
