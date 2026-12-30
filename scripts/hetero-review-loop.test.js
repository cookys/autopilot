'use strict';
// hetero-review-loop.test.js — PM ruling 01MB00HT0CS4ETQY28QCA86QNG (stopgap B): a run recorded
// against an ORIGINAL fleet task writes ONE task_progress record on the original task instead of
// opening a child task; a child is opened only when no original task can be found, with one reason
// line on stderr. Sandboxed: the fleet bin is a stub via AUTOPILOT_FLEET_BIN (the real fleet CLI is
// never called) and the sandbox root walks up from this file to the first writable ancestor, the
// same pattern gate-prune.test.js uses (/tmp can be a read-only mount in the dispatch sandbox).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { openCapFollowupTicket, capFollowupParentTaskId } = require('./hetero-review-loop');

function tmpRoot() {
  let dir = __dirname;
  for (;;) {
    try {
      const probe = fs.mkdtempSync(path.join(dir, 'hr-loop-probe-'));
      fs.rmSync(probe, { recursive: true, force: true });
      return dir;
    } catch { /* not writable here */ }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('no writable root found above ' + __dirname);
    dir = parent;
  }
}

const ROOT = tmpRoot();
const SANDBOXES = [];
test.after(() => {
  for (const dir of SANDBOXES) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
});

function sandbox() {
  const dir = fs.mkdtempSync(path.join(ROOT, 'hetero-review-loop-test-'));
  SANDBOXES.push(dir);
  return dir;
}

// A 26-char Crockford-base32 id, the shape capFollowupParentTaskId and the dispatch result parser accept.
const PARENT = '01MB00HT0CS4ETQY28QCA86QNG';
const CREATED = '01MB00HT0CS4ETQY28QCA86QNH';

// The stub fleet bin: one log line per call (args space-joined, embedded newlines flattened) and,
// for dispatch only, the success JSON whose message_id the ticket path parses.
function fakeFleet(dir) {
  const bin = path.join(dir, 'fake-fleet');
  const log = path.join(dir, 'fleet.log');
  fs.writeFileSync(bin, `#!/usr/bin/env bash
line=$(printf '%s ' "$@" | tr '\\n' ' ')
echo "\${line% }" >> ${JSON.stringify(log)}
if [ "\${1:-}" = "dispatch" ]; then
  echo '{"ok":true,"message_id":"${CREATED}"}'
fi
exit 0
`);
  fs.chmodSync(bin, 0o755);
  return { bin, log };
}

function callLines(log) {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').split('\n').filter((l) => l !== '');
}

// Env keys the function reads; saved and restored so the suite never leaks into (or picks up from)
// the caller's environment.
const ENV_KEYS = [
  'AUTOPILOT_FLEET_BIN',
  'AUTOPILOT_FLEET_ADDRESS',
  'FLEET_ADDRESS',
  'AUTOPILOT_FLEET_TASK',
  'AUTOPILOT_UPSTREAM_TASK_ID',
];

function withEnv(overrides, fn) {
  const saved = ENV_KEYS.map((k) => [k, process.env[k]]);
  try {
    for (const k of ENV_KEYS) delete process.env[k];
    for (const [k, v] of Object.entries(overrides)) process.env[k] = v;
    return fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function captureStderr(fn) {
  const orig = process.stderr.write;
  let text = '';
  process.stderr.write = (chunk) => { text += String(chunk); return true; };
  try {
    const result = fn();
    return { result, stderr: text };
  } finally {
    process.stderr.write = orig;
  }
}

const DECISIONS = [
  { id: 'F-1', severity: 'Blocker', klass: 'coverage', text: 'missing test for the empty range', seat: 'seat-a', reason: 'no reachable scenario' },
];

test('case 1: an original task resolves -> exactly one task progress record, zero dispatch, recordedOn returned', () => {
  const dir = sandbox();
  const fleet = fakeFleet(dir);
  withEnv({ AUTOPILOT_FLEET_BIN: fleet.bin }, () => {
    const { result, stderr } = captureStderr(() => openCapFollowupTicket({
      phase: 'review',
      generation: 3,
      decisions: DECISIONS,
      flags: { 'fleet-task': PARENT },
    }));
    // The seat address is NOT required on this path: no seat env is set and the call still records.
    assert.equal(result.recordedOn, PARENT);
    assert.equal(result.ticketId, undefined);
    assert.equal(result.error, undefined);
    assert.match(stderr, new RegExp(`run-record: wrote task_progress on original task ${PARENT}; no child task opened`));
    const lines = callLines(fleet.log);
    const progress = lines.filter((l) => l.startsWith('task progress'));
    const dispatch = lines.filter((l) => l.startsWith('dispatch'));
    assert.equal(progress.length, 1, `exactly one task progress call, log was:\n${lines.join('\n')}`);
    assert.equal(dispatch.length, 0, 'no dispatch call on the record path');
    assert.ok(
      progress[0].includes(`task progress ${PARENT} running [run-record] engine=hetero-review-loop run=review-g3 result=cap_followup_recorded commit=- demoted=1`),
      `progress call carries the single-argv run-record note, got: ${progress[0]}`
    );
    assert.ok(!progress[0].includes('\n'), 'the note is a single argv with no newlines');
  });
});

test('case 2: no original task -> one dispatch without --parent and the reason line on stderr', () => {
  const dir = sandbox();
  const fleet = fakeFleet(dir);
  withEnv({ AUTOPILOT_FLEET_BIN: fleet.bin, AUTOPILOT_FLEET_ADDRESS: 'ns/host-x/seat--test' }, () => {
    const { result, stderr } = captureStderr(() => openCapFollowupTicket({
      phase: 'review',
      generation: 1,
      decisions: DECISIONS,
      flags: {},
    }));
    assert.equal(capFollowupParentTaskId({}), '', 'no parent resolves from empty flags/env');
    assert.equal(result.ticketId, CREATED);
    assert.equal(result.recordedOn, undefined);
    assert.equal(result.error, undefined);
    assert.match(
      stderr,
      /run-record: no original task found \(--fleet-task \/ AUTOPILOT_FLEET_TASK \/ AUTOPILOT_UPSTREAM_TASK_ID all unset\); opening a new task/
    );
    const lines = callLines(fleet.log);
    const dispatch = lines.filter((l) => l.startsWith('dispatch'));
    const progress = lines.filter((l) => l.startsWith('task progress'));
    assert.equal(dispatch.length, 1, `exactly one dispatch call, log was:\n${lines.join('\n')}`);
    assert.equal(progress.length, 0, 'no progress record on the child-task path');
    assert.ok(!dispatch[0].includes('--parent'), `dispatch carries no --parent flag, got: ${dispatch[0]}`);
    assert.ok(dispatch[0].includes('dispatch ns/host-x/seat--test --size S'), 'dispatch still goes to the seat at size S');
  });
});