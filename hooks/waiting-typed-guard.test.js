#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const F = require('../scripts/lib/g6-fleet-fields.js');

const SRC = path.resolve(__dirname, 'waiting-typed-guard.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wtg-'));
const T = F.fakeId(20);
const U = F.fakeId(21);

function run(input, { env = {}, hook = SRC } = {}) {
  return spawnSync(process.execPath, [hook], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 8000,
    env: { PATH: process.env.PATH, HOME: TMP, XDG_STATE_HOME: path.join(TMP, 'state'), AUTOPILOT_GUARD_STATS: 'off', ...env },
  });
}
const bash = (command, env, hook) => run({ tool_name: 'Bash', tool_input: { command } }, { env, hook });
const mcp = (tool, ti, env, hook) => run({ tool_name: `mcp__fleet__${tool}`, tool_input: ti }, { env, hook });
const denied = (r) => r.status === 2 && /BLOCKED/.test(r.stderr);
const passed = (r) => r.status === 0 && r.stderr === '';

test('reverse: progress waiting without --waiting-on is blocked; typed one passes (one-change control)', () => {
  assert.ok(denied(bash(`fleet task progress ${T} waiting 等人`)));
  assert.ok(passed(bash(`fleet task progress ${T} waiting --waiting-on task:${U} 等人`)));
});

test('negative control: gate off -> passes with audit row; on -> blocks', () => {
  const log = path.join(TMP, 'audit.jsonl');
  const cmd = `fleet task progress ${T} waiting`;
  assert.ok(passed(bash(cmd, { AUTOPILOT_WAITING_TYPED_GUARD: 'off', AUTOPILOT_HOOK_LOG: log })));
  const row = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
  assert.deepEqual([row.hook, row.rule], ['waiting-typed-guard', 'off']);
  for (const v of ['0', 'false', 'no']) assert.ok(passed(bash(cmd, { AUTOPILOT_WAITING_TYPED_GUARD: v, AUTOPILOT_HOOK_LOG: log })));
  assert.ok(denied(bash(cmd)));
});

test('Bash variants: --waiting-on= form, empty, untyped, variable value, --state form', () => {
  assert.ok(passed(bash(`fleet task progress ${T} waiting --waiting-on=card:d-1234abcd note`)));
  assert.ok(passed(bash(`fleet task progress ${T} waiting note --waiting-on msg:${U}`)));
  assert.ok(passed(bash(`fleet task progress ${T} waiting --waiting-on external:ci-run`)));
  assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on ''`)));
  assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on 等 PM`)));
  assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on "$W"`)));
  assert.ok(denied(bash(`fleet task progress ${T} --state waiting`)));
  assert.ok(denied(bash(`fleet task progress ${T} --state=waiting`)));
  assert.ok(passed(bash(`fleet task progress ${T} --state waiting --waiting-on task:${U}`)));
});

test('Bash nesting: bash -c, timeout wrapper, path-qualified fleet', () => {
  assert.ok(denied(bash(`bash -c "fleet task progress ${T} waiting"`)));
  assert.ok(denied(bash(`timeout 30 fleet task progress ${T} waiting`)));
  assert.ok(denied(bash(`/usr/local/bin/fleet task progress ${T} waiting`)));
});

test('Bash: waiting-on none and untyped targets are blocked, typed passes', () => {
  assert.ok(denied(bash(`fleet task waiting-on ${T} none`)));
  assert.ok(denied(bash(`fleet task waiting-on ${T} soon`)));
  assert.ok(passed(bash(`fleet task waiting-on ${T} task:${U}`)));
});

test('MCP task_progress: waiting needs typed waiting_on', () => {
  assert.ok(denied(mcp('task_progress', { task_id: T, state: 'waiting' })));
  assert.ok(denied(mcp('task_progress', { task_id: T, state: 'waiting', waiting_on: '' })));
  assert.ok(denied(mcp('task_progress', { task_id: T, state: 'waiting', waiting_on: 'PM 回覆' })));
  assert.ok(passed(mcp('task_progress', { task_id: T, state: 'waiting', waiting_on: `task:${U}` })));
});

test('MCP task_result progress with waiting state is covered (result ?? status)', () => {
  assert.ok(denied(mcp('task_result', { message_id: T, result: 'progress', state: 'waiting' })));
  assert.ok(denied(mcp('task_result', { message_id: T, status: 'progress', state: 'waiting', waiting_on: 'x' })));
  assert.ok(passed(mcp('task_result', { message_id: T, result: 'progress', state: 'waiting', waiting_on: `msg:${U}` })));
});

test('false-positive guard: non-waiting progress, other results, reads, mentions pass', () => {
  for (const c of [
    `fleet task progress ${T} running 做到一半`,
    `fleet task progress ${T} blocked --blocked-on ${U} 卡住`,
    `fleet task progress ${T} blocked_human --card d-1234abcd`,
    `fleet task progress ${T} running waiting for CI`,
    `fleet task show ${T}`,
    `fleet task result ${T} done waiting`,
    `echo "fleet task progress ${T} waiting"`,
    'git merge --no-ff feat/x',
    'ls',
  ]) assert.ok(passed(bash(c)), c);
  assert.ok(passed(mcp('task_progress', { task_id: T, state: 'running' })));
  assert.ok(passed(mcp('task_progress', { task_id: T, state: 'blocked', waiting_on: '' })));
  assert.ok(passed(mcp('task_result', { message_id: T, result: 'done', content: 'waiting' })));
  assert.ok(passed(run({ tool_name: 'mcp__fleet__send', tool_input: { to: 'x', content: 'waiting' } })));
});

test('negative control: TYPED_WAIT without release|go blocks release:autopilot@abc1234 and go:<26>', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  const from = 'const TYPED_WAIT = /^((task|card|msg|message|external|person|operator|host|time|resource):\\S|release:[a-z][a-z0-9_-]*@[0-9a-f]{7,40}$|go:[0-9A-HJKMNP-TV-Z]{26}$)/;';
  assert.ok(src.includes(from));
  const file = path.join(__dirname, `.mut-wtg-types-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, 'const TYPED_WAIT = /^(task|card|msg|message|external|person|operator|host|time|resource):\\S/;'));
  try {
    assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on release:autopilot@abc1234`, {}, file)));
    assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on go:${U}`, {}, file)));
    assert.ok(passed(bash(`fleet task progress ${T} waiting --waiting-on release:autopilot@abc1234`)));
    assert.ok(passed(bash(`fleet task progress ${T} waiting --waiting-on go:${U}`)));
  } finally { fs.rmSync(file, { force: true }); }
});

test('mutant: dropping the waiting check lets the reverse case through (control)', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  const from = 'if (waiting) {';
  assert.ok(src.includes(from));
  const file = path.join(__dirname, `.mut-wtg-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, 'if (false) {'));
  try {
    assert.ok(passed(bash(`fleet task progress ${T} waiting`, {}, file)));
    assert.ok(denied(bash(`fleet task progress ${T} waiting`)));
  } finally { fs.rmSync(file, { force: true }); }
});

test('courier wait types release:fleet@<hex> and go:<26-char id> pass; malformed ones are blocked', () => {
  assert.ok(passed(bash(`fleet task progress ${T} waiting --waiting-on release:autopilot@abc1234 等班車`)), 'release:autopilot@abc1234');
  assert.ok(passed(bash(`fleet task progress ${T} waiting --waiting-on go:${U} 等 go`)), 'go:<26-char id>');
  assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on release:autopilot 等班車`)), 'release without sha');
  assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on 等 PM`)), 'untyped text');
  assert.ok(passed(bash(`fleet task progress ${T} waiting --waiting-on release:fleet@72d3e4adf 等班車`)));
  assert.ok(passed(mcp('task_progress', { task_id: T, state: 'waiting', waiting_on: `go:${U}` })));
  assert.ok(passed(mcp('task_progress', { task_id: T, state: 'waiting', waiting_on: 'release:fleet@72d3e4adf' })));
  assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on release:fleet@zz 等班車`)), 'non-hex release target');
  assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on release:fleet@abc12 等班車`)), 'release hash under 7 chars');
  assert.ok(passed(bash(`fleet task progress ${T} waiting --waiting-on release:autopilot@7a962614b`)), 'any component');
  assert.ok(passed(mcp('task_progress', { task_id: T, state: 'waiting', waiting_on: 'release:hangar@7a962614b' })), 'any component (MCP)');
  assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on release:fleet@ 等班車`)), 'empty release hash');
  assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on release:@7a962614b 等班車`)), 'empty component');
  assert.ok(denied(bash(`fleet task progress ${T} waiting --waiting-on go:short 等 go`)), 'go target is not a 26-char id');
  assert.ok(denied(mcp('task_progress', { task_id: T, state: 'waiting', waiting_on: `go:${U}x` })));
});
