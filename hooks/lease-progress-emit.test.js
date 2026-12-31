#!/usr/bin/env node
'use strict';

process.env.AUTOPILOT_WRITE_OUTBOX = '0'; // these suites assert the synchronous send; the outbox path is fleet-write-outbox.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('../scripts/lib/test-tmp');

const HOOK = path.join(__dirname, 'lease-progress-emit.js');
const TASK = '01M8YECCBY1D3TY3K26JRCZN6H';
const SID = 'sess-lease-emit-1';

function setup({ task = TASK, fleetExit = 0 } = {}) {
  const dir = mkTestTmp('lease-emit-');
  const log = path.join(dir, 'events.jsonl');
  const stub = path.join(dir, 'fleet');
  fs.writeFileSync(stub, `#!/usr/bin/env bash\nif [ "$1" = event ]; then cat >> "${log}"; exit ${fleetExit}; fi\nexit 1\n`, { mode: 0o755 });
  const tp = path.join(dir, `${SID}.jsonl`);
  fs.writeFileSync(tp, '');
  if (task) {
    const sub = path.join(dir, SID, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'),
      `${JSON.stringify({ type: 'user', message: { content: `Fleet-Task: ${task}\nwork` } })}\n`);
  }
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const g = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  g('init', '-q');
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  const head = g('rev-parse', 'HEAD').stdout.trim();
  return { dir, log, stub, tp, repo, head };
}

function run(ctx, { command, event = 'PostToolUse', sub = true, stdout = '', error, env = {} }) {
  const payload = {
    hook_event_name: event, tool_name: 'Bash', tool_input: { command }, session_id: SID,
    transcript_path: ctx.tp, cwd: ctx.repo, tool_response: { stdout },
  };
  if (error) payload.error = error;
  if (sub) payload.agent_id = 'a1';
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 8000,
    env: { ...process.env, FLEET_BIN: ctx.stub, FLEET_ADDRESS: 'ns/courier/seat', ...env },
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  return fs.existsSync(ctx.log) ? fs.readFileSync(ctx.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

test('git commit success emits progress:commit with a 16-char sha', () => {
  const ctx = setup();
  const ev = run(ctx, { command: 'git commit -m x', stdout: `[main ${ctx.head.slice(0, 7)}] x\n` });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].state, 'stage');
  assert.equal(ev[0].detail, `progress:commit ${ctx.head.slice(0, 16)}`);
  assert.equal(ev[0].task_id, TASK);
  assert.equal(ev[0].session_id, 'claude:a1');
  assert.ok(!/[0-9a-f]{17,}/.test(ev[0].detail));
});

test('git -C <repo> commit from another cwd resolves the repo', () => {
  const ctx = setup();
  const ev = run(ctx, { command: `git -C ${ctx.repo} commit -m x`, stdout: `[main ${ctx.head.slice(0, 7)}] x\n`, env: {} });
  assert.equal(ev[0].detail, `progress:commit ${ctx.head.slice(0, 16)}`);
});

test('failed git commit (PostToolUseFailure) emits nothing', () => {
  const ctx = setup();
  assert.deepEqual(run(ctx, { command: 'git commit -m x', event: 'PostToolUseFailure', error: 'Exit code 1\nnothing to commit' }), []);
});

test('git commit --dry-run emits nothing', () => {
  const ctx = setup();
  assert.deepEqual(run(ctx, { command: 'git commit --dry-run' }), []);
});

test('test command success emits progress:test rc=0', () => {
  const ctx = setup();
  const ev = run(ctx, { command: 'timeout 120 node --test hooks/foo.test.js' });
  assert.equal(ev.length, 1);
  assert.match(ev[0].detail, /^progress:test .*node --test hooks\/foo\.test\.js rc=0$/);
});

test('test command failure keeps its rc', () => {
  const ctx = setup();
  const ev = run(ctx, { command: 'nice -n 19 bash hooks/tests/x.test.sh', event: 'PostToolUseFailure', error: 'Exit code 3\nFAIL' });
  assert.equal(ev.length, 1);
  assert.match(ev[0].detail, /rc=3$/);
  assert.match(ev[0].detail, /^progress:test bash hooks\/tests\/x\.test\.sh rc=3$/);
});

test('the other test runners count: npm test, pytest, cargo test', () => {
  for (const c of ['npm test', 'pytest -q', 'cargo test --lib']) {
    const ctx = setup();
    const ev = run(ctx, { command: c });
    assert.equal(ev.length, 1, c);
    assert.match(ev[0].detail, /^progress:test /);
  }
});

test('a 40-hex string inside a test command is cut to 16', () => {
  const ctx = setup();
  const h = 'a'.repeat(40);
  const ev = run(ctx, { command: `node --test x.test.js --grep ${h}` });
  assert.ok(!ev[0].detail.includes(h));
  assert.ok(ev[0].detail.includes('a'.repeat(16)));
});

test('plain commands (ls, grep, a tool-call-only turn) emit nothing', () => {
  const ctx = setup();
  for (const c of ['ls -la', 'grep -rn test .', 'cat hooks/foo.test.js', 'echo npm test']) {
    assert.deepEqual(run(ctx, { command: c }), [], c);
  }
});

test('unbound subagent emits nothing', () => {
  const ctx = setup({ task: null });
  assert.deepEqual(run(ctx, { command: 'npm test' }), []);
});

test('non-subagent without a bound task emits nothing', () => {
  const ctx = setup({ task: null });
  assert.deepEqual(run(ctx, { command: 'npm test', sub: false }), []);
});

test('fleet failing or missing is fail-open (exit 0, no stdout)', () => {
  const ctx = setup({ fleetExit: 3 });
  run(ctx, { command: 'npm test' });
  const ctx2 = setup();
  run(ctx2, { command: 'npm test', env: { FLEET_BIN: '/nonexistent/fleet' } });
});

test('AUTOPILOT_LEASE_PROGRESS=off emits nothing', () => {
  const ctx = setup();
  assert.deepEqual(run(ctx, { command: 'npm test', env: { AUTOPILOT_LEASE_PROGRESS: 'off' } }), []);
});

test('garbage stdin is fail-open', () => {
  const r = spawnSync(process.execPath, [HOOK], { input: '{x', encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 0);
});

// ---- accepted event (PM ruling 01M8YF7DFSZCEE3FR0Z68BHQJH point 2) ----
function runAcc(ctx, { event = 'PreToolUse', sub = true, env = {}, agent = 'a1' } = {}) {
  const payload = { hook_event_name: event, tool_name: 'Read', tool_input: {}, session_id: SID, transcript_path: ctx.tp, cwd: ctx.repo };
  if (sub) payload.agent_id = agent;
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 8000,
    env: { ...process.env, FLEET_BIN: ctx.stub, FLEET_ADDRESS: 'ns/courier/seat', AUTOPILOT_FLEET_STATE_DIR: path.join(ctx.dir, 'state'), ...env },
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  return fs.existsSync(ctx.log) ? fs.readFileSync(ctx.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

test('accepted: first PreToolUse sends once with task_id and lease_due_ms = now + 20 min', () => {
  const ctx = setup();
  const before = Date.now();
  const ev = runAcc(ctx);
  const after = Date.now();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].state, 'accepted');
  assert.equal(ev[0].session_id, 'claude:a1');
  assert.equal(ev[0].task_id, TASK);
  assert.ok(ev[0].lease_due_ms >= before + 20 * 60000 && ev[0].lease_due_ms <= after + 20 * 60000);
  assert.equal(ev[0].lease_due_ms, ev[0].ts + 20 * 60000);
});

test('accepted: second call for the same agent does not send again', () => {
  const ctx = setup();
  runAcc(ctx);
  assert.equal(runAcc(ctx).length, 1);
  assert.equal(runAcc(ctx, { event: 'SubagentStart' }).length, 1);
});

test('accepted: a different agent_id sends its own event', () => {
  const ctx = setup();
  runAcc(ctx);
  assert.equal(runAcc(ctx, { agent: 'a2' }).length, 2);
});

test('accepted: unresolved task sends task_id=unbound on PreToolUse', () => {
  const ctx = setup({ task: null });
  const ev = runAcc(ctx);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].task_id, 'unbound');
  assert.equal(ev[0].state, 'accepted');
});

test('accepted: SubagentStart with unresolved task defers, then PreToolUse sends unbound once', () => {
  const ctx = setup({ task: null });
  assert.equal(runAcc(ctx, { event: 'SubagentStart' }).length, 0);
  assert.equal(runAcc(ctx).length, 1);
});

test('accepted: SubagentStart with a resolvable task sends it', () => {
  const ctx = setup();
  const ev = runAcc(ctx, { event: 'SubagentStart' });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].task_id, TASK);
});

test('accepted: AUTOPILOT_LEASE_DUE_MIN overrides the minutes', () => {
  const ctx = setup();
  const ev = runAcc(ctx, { env: { AUTOPILOT_LEASE_DUE_MIN: '3' } });
  assert.equal(ev[0].lease_due_ms, ev[0].ts + 3 * 60000);
});

test('accepted: fleet failure is fail-open (exit 0, silent)', () => {
  const ctx = setup({ fleetExit: 1 });
  runAcc(ctx); // assertions on status/stdout inside runAcc
});

test('accepted: non-subagent session sends nothing', () => {
  const ctx = setup();
  assert.equal(runAcc(ctx, { sub: false }).length, 0);
});

test('accepted: AUTOPILOT_LEASE_PROGRESS=off sends nothing', () => {
  const ctx = setup();
  assert.equal(runAcc(ctx, { env: { AUTOPILOT_LEASE_PROGRESS: 'off' } }).length, 0);
});

test('accepted: an existing flag does not open the subagent transcript', () => {
  const ctx = setup();
  const state = path.join(ctx.dir, 'state');
  const flag = path.join(state, 'lease-accepted', 'claude-a1');
  fs.mkdirSync(path.dirname(flag), { recursive: true });
  fs.writeFileSync(flag, '1\n');
  const sentinel = path.join(ctx.dir, 'SENTINEL-transcript.jsonl');
  fs.writeFileSync(sentinel, `${JSON.stringify({ type: 'user', message: { content: `Fleet-Task: ${TASK}\n` } })}\n`);
  const origStat = fs.statSync;
  const origOpen = fs.openSync;
  const origRead = fs.readFileSync;
  let hits = 0;
  const see = (p) => { if (String(p).includes('SENTINEL')) hits += 1; };
  fs.statSync = function (p, ...a) { see(p); return origStat.call(this, p, ...a); };
  fs.openSync = function (p, ...a) { see(p); return origOpen.call(this, p, ...a); };
  fs.readFileSync = function (p, ...a) { see(p); return origRead.call(this, p, ...a); };
  try {
    const emit = require('./lease-progress-emit');
    const payload = {
      hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, session_id: SID,
      agent_id: 'a1', agent_transcript_path: sentinel, transcript_path: sentinel, cwd: ctx.repo,
    };
    const env = {
      ...process.env, FLEET_BIN: ctx.stub, FLEET_ADDRESS: 'ns/courier/seat',
      AUTOPILOT_FLEET_STATE_DIR: state, AUTOPILOT_WRITE_OUTBOX: '0',
    };
    assert.equal(emit.handleAccepted(payload, env, 1700000000000), null);
    assert.equal(hits, 0);
    assert.equal(fs.existsSync(ctx.log) ? fs.readFileSync(ctx.log, 'utf8') : '', '');
  } finally {
    fs.statSync = origStat;
    fs.openSync = origOpen;
    fs.readFileSync = origRead;
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('accepted: unresolved SubagentStart writes no flag; the first tool call sends once; the second does not', () => {
  const ctx = setup({ task: null });
  const flag = path.join(ctx.dir, 'state', 'lease-accepted', 'claude-a1');
  assert.equal(runAcc(ctx, { event: 'SubagentStart' }).length, 0);
  assert.equal(fs.existsSync(flag), false);
  const ev = runAcc(ctx);
  assert.equal(ev.length, 1);
  assert.equal(fs.existsSync(flag), true);
  const rest = { ...ev[0] };
  for (const k of ['ts', 'seq', 'event_id', 'lease_due_ms']) delete rest[k];
  assert.deepEqual(rest, {
    schema: 'autopilot.agent-event/1',
    seat: 'ns/courier/seat',
    session_id: 'claude:a1',
    runner: 'claude',
    agent_kind: 'subagent',
    lane: 'autopilot',
    state: 'accepted',
    run_id: 'claude:a1',
    stage: 'accepted',
    task_id: 'unbound',
    detail: 'accepted',
  });
  assert.equal(ev[0].lease_due_ms, ev[0].ts + 20 * 60000);
  assert.equal(runAcc(ctx).length, 1);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

test('PostToolUse refreshes a live lease heartbeat and leaves a silent one', () => {
  const ctx = setup();
  const state = path.join(ctx.dir, 'state');
  const hb = path.join(state, 'lease-heartbeat');
  fs.mkdirSync(hb, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(hb, 'claude-a1'), `${now - 6 * 60 * 1000}\n`);
  fs.writeFileSync(path.join(hb, 'claude-other'), `${now - 6 * 60 * 1000}\n`);
  fs.writeFileSync(path.join(hb, 'claude-stale'), `${now - 16 * 60 * 1000}\n`);
  run(ctx, {
    command: 'npm test',
    env: { AUTOPILOT_SEAT_DISPATCH: 'on', AUTOPILOT_FLEET_STATE_DIR: state },
  });
  const fresh = Number(fs.readFileSync(path.join(hb, 'claude-a1'), 'utf8'));
  const other = Number(fs.readFileSync(path.join(hb, 'claude-other'), 'utf8'));
  const stale = Number(fs.readFileSync(path.join(hb, 'claude-stale'), 'utf8'));
  assert.ok(fresh >= now - 5000);
  assert.ok(other <= now - 6 * 60 * 1000 + 1000);
  assert.ok(other >= now - 6 * 60 * 1000 - 1000);
  assert.ok(stale <= now - 16 * 60 * 1000 + 1000);
  const prog = Number(fs.readFileSync(path.join(state, 'lease-progress', 'claude-a1'), 'utf8'));
  assert.ok(prog >= now - 5000);
});

test('silent agent A is reclaimable at 15 min after unrelated calls at 6, 12 and 18', () => {
  const emit = require('./lease-progress-emit');
  const sd = require('../scripts/lib/seat-dispatch');
  const ctx = setup();
  const state = path.join(ctx.dir, 'state');
  const t0 = 1700000000000;
  sd.writeHeartbeat(state, 'A', t0);
  const env = {
    AUTOPILOT_SEAT_DISPATCH: 'on',
    AUTOPILOT_FLEET_STATE_DIR: state,
    FLEET_BIN: ctx.stub,
    HOME: ctx.dir,
  };
  for (const min of [6, 12, 18]) {
    emit.handle({
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: {},
      session_id: SID,
      agent_id: 'B',
      transcript_path: ctx.tp,
      cwd: ctx.repo,
    }, env, t0 + min * 60 * 1000);
  }
  assert.equal(sd.readHeartbeat(state, 'A'), t0);
  assert.equal(sd.reclaimDue(sd.readHeartbeat(state, 'A'), sd.readProgress(state, 'A'), t0 + 15 * 60 * 1000), true);
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});
