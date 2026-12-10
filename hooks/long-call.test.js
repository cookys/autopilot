process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const BASH = path.join(__dirname, 'bash-test-timeout-guard.js');
const SHED = path.join(__dirname, 'agent-dispatch-shed.js');

function envFor(address) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'long-call-'));
  const env = { ...process.env, HOME: home };
  delete env.AUTOPILOT_FLEET_ADDRESS;
  delete env.FLEET_ADDRESS;
  delete env.AUTOPILOT_SEAT_CAP_CHILD;
  env.FLEET_ADDRESS = address;
  return env;
}

function run(hook, payload, address) {
  return spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 10000,
    env: envFor(address),
  });
}

function decision(r) {
  if (!r.stdout || !r.stdout.trim()) return null;
  return JSON.parse(r.stdout).hookSpecificOutput.permissionDecision;
}

const FOUND = 'ns/host/ops--claude';
const OTHER = 'ns/host/autopilot--claude';

test('bash long timeout on a foundation seat denies', () => {
  const r = run(BASH, { tool_name: 'Bash', tool_input: { command: 'echo hi', timeout: 60001 } }, FOUND);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(decision(r), 'deny');
  assert.match(r.stdout, /run_in_background:true/);
  assert.match(r.stdout, /fleet watch/);
  assert.match(r.stdout, /60000/);
});

test('bash negative controls do not deny', () => {
  const cases = [
    [OTHER, { tool_name: 'Bash', tool_input: { command: 'echo hi', timeout: 120000 } }],
    [FOUND, { tool_name: 'Bash', tool_input: { command: 'echo hi', timeout: 120000, run_in_background: true } }],
    [FOUND, { tool_name: 'Bash', tool_input: { command: 'echo hi', timeout: 60000 } }],
    [FOUND, { tool_name: 'Bash', tool_input: { command: 'echo hi', timeout: 120000 }, agent_id: 'sub' }],
  ];
  for (const [addr, payload] of cases) {
    const r = run(BASH, payload, addr);
    assert.notStrictEqual(decision(r), 'deny', JSON.stringify(payload) + r.stdout + r.stderr);
  }
});

test('agent foreground false on a foundation seat denies', () => {
  for (const tool_name of ['Agent', 'Task']) {
    const r = run(SHED, { tool_name, tool_input: { prompt: 'hello', run_in_background: false } }, FOUND);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(decision(r), 'deny');
    assert.match(r.stdout, /run_in_background:true/);
    assert.match(r.stdout, /fleet watch/);
  }
});

test('agent negative controls do not deny', () => {
  const cases = [
    [OTHER, { tool_name: 'Task', tool_input: { prompt: 'hello', run_in_background: false } }],
    [FOUND, { tool_name: 'Task', tool_input: { prompt: 'hello', run_in_background: true } }],
    [FOUND, { tool_name: 'Agent', tool_input: { prompt: 'hello', run_in_background: false }, agent_id: 'abc' }],
  ];
  for (const [addr, payload] of cases) {
    const r = run(SHED, payload, addr);
    assert.notStrictEqual(decision(r), 'deny', r.stdout + r.stderr);
  }
});

test('opted-out non-base seat exits without waiting for stdin EOF', async () => {
  const { spawn } = require('node:child_process');
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, AUTOPILOT_BASH_TEST_TIMEOUT: '0' };
  const child = spawn(process.execPath, [require('node:path').join(__dirname, 'bash-test-timeout-guard.js')], { env, stdio: ['pipe', 'ignore', 'ignore'] });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('hung'); }, 5000);
    child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
  });
  require('node:assert').strictEqual(code, 0);
});

test('omitted bash timeout on a js test command denies on a foundation seat', () => {
  const r = run(BASH, { tool_name: 'Bash', tool_input: { command: 'node --test' } }, FOUND);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(decision(r), 'deny');
  assert.match(r.stdout, /120000/);
  assert.match(r.stdout, /run_in_background:true/);
  assert.match(r.stdout, /fleet watch/);
  assert.match(r.stdout, /60000/);
});

test('omitted tool timeout is denied only when the shell timeout prefix is missing or over 60s', () => {
  const longPrefix = run(BASH, { tool_name: 'Bash', tool_input: { command: 'timeout 600s node --test' } }, FOUND);
  const summed = run(BASH, { tool_name: 'Bash', tool_input: { command: 'timeout 40 node --test a.test.js && timeout 40 node --test b.test.js' } }, FOUND);
  assert.strictEqual(decision(summed), 'deny', summed.stdout + summed.stderr);
  const repeated = run(BASH, { tool_name: 'Bash', tool_input: { command: 'xargs -n1 timeout 40 node --test < test-files.txt' } }, FOUND);
  assert.strictEqual(decision(repeated), 'deny', repeated.stdout + repeated.stderr);
  for (const command of ["xargs -n1 timeout 40 sh -c 'node --test' < test-files.txt", 'xargs -n1 gtimeout 40 node --test < test-files.txt']) {
    const r = run(BASH, { tool_name: 'Bash', tool_input: { command } }, FOUND);
    assert.strictEqual(decision(r), 'deny', command + r.stdout + r.stderr);
  }
  assert.strictEqual(longPrefix.status, 0, longPrefix.stderr);
  assert.strictEqual(decision(longPrefix), 'deny');
  assert.match(longPrefix.stdout, /120000/);

  const cases = [
    [FOUND, { tool_name: 'Bash', tool_input: { command: 'timeout 50s node --test' } }],
    [FOUND, { tool_name: 'Bash', tool_input: { command: 'ls -la' } }],
    [FOUND, { tool_name: 'Bash', tool_input: { command: 'node --test', timeout: 60000 } }],
    [FOUND, { tool_name: 'Bash', tool_input: { command: 'node --test', run_in_background: true } }],
    [OTHER, { tool_name: 'Bash', tool_input: { command: 'node --test' } }],
  ];
  for (const [addr, payload] of cases) {
    const r = run(BASH, payload, addr);
    assert.notStrictEqual(decision(r), 'deny', JSON.stringify(payload) + r.stdout + r.stderr);
  }
});
