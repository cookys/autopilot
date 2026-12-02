'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CAP = path.join(__dirname, '_shared/seat-cap.js');
const LINE = "if (require.main === module) require('./_shared/seat-cap.js').capSelf(__filename);";
const HOOKS = [
  'pm-intake-c.js',
  'decision-recall-guard.js',
  'pii-read-guard.js',
  'dispatch-model-guard.js',
  'run-approval-gate.js',
  'agent-dispatch-shed.js',
  'depth0-delegate-gate.js',
];

function seatEnv(address) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-cap-'));
  const env = { ...process.env, HOME: home };
  delete env.AUTOPILOT_FLEET_ADDRESS;
  delete env.FLEET_ADDRESS;
  delete env.AUTOPILOT_SEAT_CAP_CHILD;
  if (address) env.FLEET_ADDRESS = address;
  return { home, env };
}

function runScript(home, env, body, input, name = 'cap-subject.js') {
  const file = path.join(home, name);
  fs.writeFileSync(file, body);
  return spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 5000, env, input });
}

test('foundation seat hang fails open: exit 0, empty stdout, patrol row', () => {
  const { home, env } = seatEnv('ns/host/ops--claude');
  const notices = path.join(home, 'patrol.jsonl');
  env.AUTOPILOT_SEAT_CAP_MS = '200';
  env.AUTOPILOT_PATROL_NOTICES = notices;
  const body = `'use strict';
const { capSelf } = require(${JSON.stringify(CAP)});
capSelf(__filename);
setInterval(() => {}, 1000000);
`;
  const r = runScript(home, env, body);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  const row = JSON.parse(fs.readFileSync(notices, 'utf8').trim().split('\n').pop());
  assert.strictEqual(row.gate, 'cap-subject');
  assert.strictEqual(row.kind, 'fail_open');
  assert.strictEqual(row.task_id, null);
});

test('non-foundation seat is not capped', () => {
  const { home, env } = seatEnv('ns/host/autopilot--claude');
  env.AUTOPILOT_SEAT_CAP_MS = '200';
  const body = `'use strict';
const { capSelf } = require(${JSON.stringify(CAP)});
capSelf(__filename);
setTimeout(() => process.exit(2), 600);
`;
  const r = runScript(home, env, body);
  assert.strictEqual(r.status, 2, r.stderr);
});

test('foundation seat fast exit 2 keeps status and stderr', () => {
  const { home, env } = seatEnv('ns/host/ops--claude');
  const body = `'use strict';
const { capSelf } = require(${JSON.stringify(CAP)});
capSelf(__filename);
process.stderr.write('keep-stderr\\n');
process.exit(2);
`;
  const r = runScript(home, env, body);
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /keep-stderr/);
});

test('foundation seat deny JSON stdout is preserved and stdin is passed through', () => {
  const { home, env } = seatEnv('ns/host/ops--claude');
  const payload = '{"permissionDecision":"deny"}\n';
  const body = `'use strict';
const fs = require('fs');
const { capSelf } = require(${JSON.stringify(CAP)});
capSelf(__filename);
process.stdout.write(fs.readFileSync(0, 'utf8'));
process.exit(0);
`;
  const r = runScript(home, env, body, payload);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, payload);
});

test('seven hooks call capSelf when run as main', () => {
  for (const name of HOOKS) {
    const text = fs.readFileSync(path.join(__dirname, name), 'utf8');
    assert.ok(text.includes(LINE), name);
  }
});

function hangBody(statement) {
  return `'use strict';
const { capSelf } = require(${JSON.stringify(CAP)});
capSelf(__filename);
${statement}
setInterval(() => {}, 1000000);
`;
}

function armCap(home, env) {
  const notices = path.join(home, 'patrol.jsonl');
  env.AUTOPILOT_SEAT_CAP_MS = '300';
  env.AUTOPILOT_PATROL_NOTICES = notices;
  return notices;
}

test('timeout keeps a complete deny JSON, with or without a trailing newline, and writes no patrol row', () => {
  for (const payload of [
    '{"hookSpecificOutput":{"permissionDecision":"deny"}}\n',
    '{"hookSpecificOutput":{"permissionDecision":"deny"}}',
  ]) {
    const { home, env } = seatEnv('ns/host/ops--claude');
    const notices = armCap(home, env);
    const r = runScript(home, env, hangBody('process.stdout.write(' + JSON.stringify(payload) + ');'));
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, payload);
    assert.doesNotMatch(r.stderr, /fail-open/);
    assert.strictEqual(fs.existsSync(notices), false);
  }
});

test('timeout keeps a complete ask JSON and writes no patrol row', () => {
  const { home, env } = seatEnv('ns/host/ops--claude');
  const notices = armCap(home, env);
  const payload = '{"hookSpecificOutput":{"permissionDecision":"ask"}}\n';
  const r = runScript(home, env, hangBody('process.stdout.write(' + JSON.stringify(payload) + ');'));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, payload);
  assert.strictEqual(fs.existsSync(notices), false);
});

test('timeout keeps decision-recall-guard BLOCKED stderr as exit 2', () => {
  const { home, env } = seatEnv('ns/host/ops--claude');
  const notices = armCap(home, env);
  const r = runScript(
    home,
    env,
    hangBody('process.stderr.write(' + JSON.stringify('BLOCKED: recalled\n') + ');'),
    undefined,
    'decision-recall-guard.js',
  );
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /^BLOCKED: .*\n/m);
  assert.doesNotMatch(r.stderr, /fail-open/);
  assert.strictEqual(fs.existsSync(notices), false);
});

test('timeout partial JSON fails open with empty stdout', () => {
  const { home, env } = seatEnv('ns/host/ops--claude');
  const notices = armCap(home, env);
  const partial = '{"hookSpecificOutput":{"permissionDecision":"deny"';
  const r = runScript(home, env, hangBody('process.stdout.write(' + JSON.stringify(partial) + ');'));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  const row = JSON.parse(fs.readFileSync(notices, 'utf8').trim().split('\n').pop());
  assert.strictEqual(row.gate, 'cap-subject');
  assert.strictEqual(row.kind, 'fail_open');
});

test('timeout allow JSON fails open with empty stdout', () => {
  const { home, env } = seatEnv('ns/host/ops--claude');
  const notices = armCap(home, env);
  const payload = '{"hookSpecificOutput":{"permissionDecision":"allow"}}\n';
  const r = runScript(home, env, hangBody('process.stdout.write(' + JSON.stringify(payload) + ');'));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  const row = JSON.parse(fs.readFileSync(notices, 'utf8').trim().split('\n').pop());
  assert.strictEqual(row.kind, 'fail_open');
});

test('timeout BLOCKED stderr on another gate fails open', () => {
  const { home, env } = seatEnv('ns/host/ops--claude');
  const notices = armCap(home, env);
  const r = runScript(home, env, hangBody('process.stderr.write(' + JSON.stringify('BLOCKED: other\n') + ');'));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  assert.match(r.stderr, /seat-cap: fail-open:/);
  assert.doesNotMatch(r.stderr, /^BLOCKED: /m);
  const row = JSON.parse(fs.readFileSync(notices, 'utf8').trim().split('\n').pop());
  assert.strictEqual(row.gate, 'cap-subject');
  assert.strictEqual(row.kind, 'fail_open');
});
