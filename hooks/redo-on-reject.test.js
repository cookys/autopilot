'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const hook = path.join(__dirname, 'redo-on-reject.js');
const task = '01M9QYW4XSG9YYVZ8RDM9Q79Y0';

// The hook spawns the dispatch with --detach: the stub target runs synchronously, but a real
// redo-dispatch.js detaches its child and returns before the child writes. Any test that
// observes the dispatch target must wait with a bounded deadline instead of reading the file
// the instant the hook exits (the detached child can still be starting).
function sleepSync(ms) {
  // A real blocking sleep; spawnSync('sleep') keeps the event loop free for the child to run.
  spawnSync('sleep', [String(ms / 1000)]);
}
function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    sleepSync(intervalMs);
  }
}

test('fleet rejection dispatches only assigned new messages once per ten minutes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-hook-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf "warning\\n{\\"task\\":{\\"assignee\\":\\"%s\\" ,\\"state\\":\\"running\\"}}\\n" "$ASSIGNEE"\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, JSON.stringify(process.argv.slice(2))+'\\n'); console.log(JSON.stringify({pid:123}));\n");
    fs.writeFileSync(transcript, '');
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'team/host/seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls, ASSIGNEE: 'team/host/seat' };
    const append = (text, source = 'fleet', type = 'user') => fs.appendFileSync(transcript, JSON.stringify({ type, message: { content: `<channel source="${source}">${text}</channel>` } }) + '\n');
    const run = (extra = {}) => { const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir, ...extra }), env, encoding: 'utf8' }); assert.equal(r.status, 0); assert.equal(r.stdout, ''); };
    const count = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').length : 0;
    append(`ordinary update ${task}`); run(); assert.equal(count(), 0);
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/other'; run();
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/seat';
    env.ASSIGNEE = 'team/host/other';
    append(`result_rejected ${task}`); run(); assert.equal(count(), 0);
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/other';
    run(); assert.equal(count(), 1);
    env.AUTOPILOT_FLEET_ADDRESS = 'team/host/seat';
    env.ASSIGNEE = 'team/host/seat';
    fs.unlinkSync(calls);
    fs.unlinkSync(path.join(dir, 'redo-on-reject-audit.jsonl'));
    append(`result_rejected ${task}`, 'other'); run(); assert.equal(count(), 0);
    append(`result_rejected ${task}`, 'fleet', 'assistant'); run(); assert.equal(count(), 0);
    append(`result_rejected ${task}`); run({ agent_id: 'child' }); assert.equal(count(), 0);
    run(); assert.equal(count(), 1);
    const args = JSON.parse(fs.readFileSync(calls, 'utf8').trim()); assert.ok(args.includes(task)); assert.ok(args.includes('--detach')); assert.equal(args[args.indexOf('--repo-root') + 1], dir);
    const audit = path.join(dir, 'redo-on-reject-audit.jsonl');
    const rows = fs.readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1); assert.equal(rows[0].task, task); assert.equal(rows[0].pid, 123);
    append(`退回 ${task}`); run(); assert.equal(count(), 1);
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    const stamp = path.join(dir, `redo-on-reject-${seatHash}-${task}.stamp`);
    const old = new Date(Date.now() - 601000); fs.utimesSync(stamp, old, old);
    run(); assert.equal(count(), 1);
    append(`result_rejected ${task}`); run(); assert.equal(count(), 2);

  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('failed task lookup does not block a later assigned task', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-hook-'));
  try {
    const missing = '01M9QYW4XSG9YYVZ8RDM9Q79Y1';
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(fleet, `#!/bin/sh\n[ "$3" = "${missing}" ] && exit 1\nprintf '{"task":{"assignee":"seat","state":"running"}}\\n'\n`, { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, 'dispatch\\n'); console.log(JSON.stringify({pid:123}));\n");
    fs.writeFileSync(transcript, '');
    const row = JSON.stringify({ type: 'user', message: { content: `<channel source="fleet">result_rejected ${missing} ${task}</channel>` } }) + '\n';
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    fs.appendFileSync(transcript, row);
    for (let i = 0; i < 3; i++) {
      const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
      assert.equal(result.status, 0);
    }
    assert.equal(fs.readFileSync(calls, 'utf8'), 'dispatch\n');
    const hash = crypto.createHash('sha256').update(transcript).digest('hex');
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    assert.equal(Number(fs.readFileSync(path.join(dir, `redo-on-reject-${hash}-${seatHash}.offset`), 'utf8')), fs.statSync(transcript).size);
    const audit = fs.readFileSync(path.join(dir, 'redo-on-reject-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(audit[0].reason, 'fleet-task-show-failed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('FLEET_SEAT alone identifies the assigned seat', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-seat-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"team/host/seat","state":"running"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, 'dispatch\\n'); console.log(JSON.stringify({pid:123}));\n");
    fs.writeFileSync(transcript, '');
    const row = JSON.stringify({ type: 'user', message: { content: `<channel source="fleet">result_rejected ${task}</channel>` } }) + '\n';
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, FLEET_SEAT: 'team/host/seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    delete env.AUTOPILOT_FLEET_ADDRESS; delete env.FLEET_ADDRESS; delete env.FLEET_MEMBER;
    spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    fs.appendFileSync(transcript, row);
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(calls, 'utf8'), 'dispatch\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('queued fleet attachment dispatches once and ignores queue removal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-attachment-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"seat","state":"running"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, 'dispatch\\n'); console.log(JSON.stringify({pid:123}));\n");
    const prompt = `<channel source="fleet">result_rejected ${task}</channel>`;
    fs.writeFileSync(transcript, '');
    const row = [JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt } }), JSON.stringify({ type: 'queue-operation', operation: 'remove', content: prompt })].join('\n') + '\n';
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    fs.appendFileSync(transcript, row);
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(calls, 'utf8'), 'dispatch\n');
    const hash = crypto.createHash('sha256').update(transcript).digest('hex');
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    assert.equal(Number(fs.readFileSync(path.join(dir, `redo-on-reject-${hash}-${seatHash}.offset`), 'utf8')), fs.statSync(transcript).size);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('first stop records the transcript end and dispatches only a later reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-first-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    const row = JSON.stringify({ type: 'user', message: { content: `<channel source="fleet">reopen ${task}</channel>` } }) + '\n';
    fs.writeFileSync(transcript, row);
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"seat","state":"running"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').appendFileSync(process.env.CALLS, 'dispatch\\n');\n");
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    const run = () => assert.equal(spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' }).status, 0);
    run();
    const hash = crypto.createHash('sha256').update(transcript).digest('hex');
    const seatHash = crypto.createHash('sha256').update('seat').digest('hex').slice(0, 12);
    assert.equal(Number(fs.readFileSync(path.join(dir, `redo-on-reject-${hash}-${seatHash}.offset`), 'utf8')), fs.statSync(transcript).size);
    assert.equal(fs.existsSync(calls), false);
    fs.appendFileSync(transcript, row); run();
    assert.equal(fs.readFileSync(calls, 'utf8'), 'dispatch\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('done task is skipped and audited', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-done-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(transcript, '');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"seat","state":"done"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').writeFileSync(process.env.CALLS, 'dispatch');\n");
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    const run = () => assert.equal(spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' }).status, 0);
    run();
    fs.appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: `<channel source="fleet">reopen ${task}</channel>` } }) + '\n');
    run();
    assert.equal(fs.existsSync(calls), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'redo-on-reject-audit.jsonl'), 'utf8')).reason, 'not-open:done');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('negative control: the exact four-state whitelist keeps task_accepted/blocked_human and case variants out of the queue', () => {
  // 01M9SR06SA6PV9V5EFM8JR9RHA review fix: the gate is the ORIGINAL exact four states
  // (open/running/queued/waiting, no trim/lowercase normalization). task_accepted and
  // blocked_human were never admitted; widening them (or admitting case/whitespace variants)
  // must stay rejected — this test is red if either happens.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-neg-'));
  try {
    // Discriminating set: the two states the widening admitted, plus variants the old
    // normalization admitted that the exact-match baseline rejects. Every one of these was
    // already rejected before the widening; all must stay rejected after the fix.
    const states = ['task_accepted', 'blocked_human', 'RUNNING', ' running', 'running ', 'brand_new_state'];
    const transcript = path.join(dir, 'transcript');
    const fleet = path.join(dir, 'fleet');
    fs.writeFileSync(fleet, `#!/bin/sh\nprintf '{"task":{"assignee":"seat","state":"%s"}}\\n' "$STATE"\n`, { mode: 0o755 });
    fs.writeFileSync(transcript, '');
    // Both runs (real hook and reverted copy) go through the SAME stub dispatch target, set in
    // baseEnv: a regression in the guard run can never launch the real dispatcher, and the
    // dispatch assertions observe only this file.
    const calls = path.join(dir, 'calls');
    fs.writeFileSync(path.join(dir, 'redo.js'), "require('fs').appendFileSync(process.env.CALLS, 'dispatch\\n');\n");
    // An asynchronous stub (detached child writes after a delay) for the positive leg: proves
    // the bounded wait catches a record that is not yet on disk when the hook exits.
    fs.writeFileSync(path.join(dir, 'redo-async.js'), "require('child_process').spawn('/bin/sh', ['-c', 'sleep 0.2; printf dispatch >> ' + JSON.stringify(process.env.CALLS)], { detached: true, stdio: 'ignore' }).unref();\n");
    const baseEnv = { ...process.env, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, CALLS: calls, REDO_DISPATCH: path.join(dir, 'redo.js') };
    // One transcript row per state, one run per state: the hook processes one pending item per
    // run, so a fresh row is appended for each state and each run gets a fresh state dir.
    const runState = (state, hookPath) => {
      const t = `01M9QYW4XSG9YYVZ8RDM9Q79Y${states.indexOf(state)}`;
      fs.appendFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">reopen ${t}</channel>` } }) + '\n');
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-neg-state-'));
      try {
        const env = { ...baseEnv, STATE: state, AUTOPILOT_STATE_DIR: stateDir };
        const r = spawnSync(process.execPath, [hookPath], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
        assert.equal(r.status, 0);
        return stateDir;
      } catch (e) { fs.rmSync(stateDir, { recursive: true, force: true }); throw e; }
    };
    // Guard: the exact-match whitelist keeps every widened/variant state out of the queue and
    // audits it as not-open; the shared stub dispatch target is never touched.
    for (const state of states) {
      const stateDir = runState(state, hook);
      try {
        assert.equal(fs.existsSync(calls), false, `whitelist let a widened state dispatch: ${state}`);
        const audit = fs.readFileSync(path.join(stateDir, 'redo-on-reject-audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        assert.equal(audit.length, 1, `no audit row for state ${state}`);
        assert.equal(audit[0].reason, `not-open:${state}`);
      } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
    }
    // Negative control: revert the fix — restore the pre-widening gate (exact four states, no
    // normalization) in a copy. The real hook already IS that gate, so the control cannot be
    // "delete the check": it must show the reverted gate rejects what the widening admitted.
    // A copy that still passes this loop proves the reverted behavior, not the test.
    const src = fs.readFileSync(hook, 'utf8');
    const mutated = src
      .replace(
        "const REDO_STATES = ['open', 'running', 'queued', 'waiting'];",
        "const REDO_STATES = new Set(['open', 'task_accepted', 'running', 'queued', 'waiting', 'blocked_human']);",
      )
      .replace(
        "    if (!REDO_STATES.includes(task.state)) {",
        "    const taskState = String(task.state || '').trim().toLowerCase();\n    if (!REDO_STATES.has(taskState)) {",
      )
      .replace(
        "      skip(item, `not-open:${task.state}`);",
        "      skip(item, `not-open:${taskState || 'unknown'}`);",
      );
    assert.notEqual(mutated, src, 'REDO_STATES gate was not found to revert');
    const copy = path.join(path.dirname(hook), `.redo-on-reject-neg-${process.pid}.js`);
    fs.writeFileSync(copy, mutated);
    try {
      // Discriminating leg: the widened copy admits a state the exact-match baseline rejects.
      // A fresh transcript and state dir per run keeps every row a first scan.
      const admitState = 'task_accepted';
      const admitTask = '01M9QYW4XSG9YYVZ8RDM9Q79YX';
      const admitTranscript = path.join(dir, 'transcript-admit');
      const admitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-neg-admit-'));
      try {
        fs.writeFileSync(admitTranscript, '');
        fs.appendFileSync(admitTranscript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">reopen ${admitTask}</channel>` } }) + '\n');
        const env = { ...baseEnv, STATE: admitState, AUTOPILOT_STATE_DIR: admitDir };
        const r = spawnSync(process.execPath, [copy], { input: JSON.stringify({ transcript_path: admitTranscript, cwd: dir }), env, encoding: 'utf8' });
        assert.equal(r.status, 0);
        assert.equal(fs.existsSync(calls), true, `widened gate did not dispatch the admitted state: ${admitState} (test cannot discriminate)`);
      } finally { fs.rmSync(admitDir, { recursive: true, force: true }); }
      // Positive leg (race proof): the SAME dispatch through the async stub (detached child
      // writes after a delay) must be caught by the bounded wait instead of an immediate read.
      fs.writeFileSync(calls, '');
      const admit2Transcript = path.join(dir, 'transcript-admit2');
      const admit2Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-neg-admit2-'));
      try {
        fs.writeFileSync(admit2Transcript, '');
        fs.appendFileSync(admit2Transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">reopen ${admitTask}</channel>` } }) + '\n');
        const env = { ...baseEnv, STATE: admitState, AUTOPILOT_STATE_DIR: admit2Dir, REDO_DISPATCH: path.join(dir, 'redo-async.js') };
        const r = spawnSync(process.execPath, [copy], { input: JSON.stringify({ transcript_path: admit2Transcript, cwd: dir }), env, encoding: 'utf8' });
        assert.equal(r.status, 0);
        const sawDispatch = waitFor(() => fs.existsSync(calls), { timeoutMs: 3000 });
        assert.equal(sawDispatch, true, 'bounded wait did not catch the async dispatch record');
      } finally { fs.rmSync(admit2Dir, { recursive: true, force: true }); }
    } finally { fs.rmSync(copy, { force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('first stop dispatches a recent rejection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-recent-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'user', message: { content: `<channel source="fleet">result_rejected ${task}</channel>` } }) + '\n');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"seat","state":"running"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').writeFileSync(process.env.CALLS, 'dispatch');\n");
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(calls, 'utf8'), 'dispatch');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('first stop ignores a rejection from two hours ago', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-old-'));
  try {
    const transcript = path.join(dir, 'transcript');
    const calls = path.join(dir, 'calls');
    const fleet = path.join(dir, 'fleet');
    const redo = path.join(dir, 'redo.js');
    fs.writeFileSync(transcript, JSON.stringify({ timestamp: new Date(Date.now() - 7200000).toISOString(), type: 'user', message: { content: `<channel source="fleet">result_rejected ${task}</channel>` } }) + '\n');
    fs.writeFileSync(fleet, '#!/bin/sh\nprintf \'{"task":{"assignee":"seat","state":"running"}}\\n\'\n', { mode: 0o755 });
    fs.writeFileSync(redo, "require('fs').writeFileSync(process.env.CALLS, 'dispatch');\n");
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_ADDRESS: 'seat', FLEET_BIN: fleet, REDO_DISPATCH: redo, CALLS: calls };
    delete env.REDO_ON_REJECT_FIRST_WINDOW_S;
    const result = spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: transcript, cwd: dir }), env, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(fs.existsSync(calls), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
