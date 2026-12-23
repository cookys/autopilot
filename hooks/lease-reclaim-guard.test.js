#!/usr/bin/env node
'use strict';
process.env.AUTOPILOT_FLEET_READ_CACHE = '0'; // these fixtures rewrite their fake fleet between reads of one task

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'lease-reclaim-guard.js');
const FAKE_BIN = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lease-reclaim-fleet-')), 'fleet');
fs.writeFileSync(FAKE_BIN, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
if (process.env.ARGV_FILE) fs.writeFileSync(process.env.ARGV_FILE, JSON.stringify(process.argv.slice(2)));
const mode = process.env.FAKE_MODE || 'p1';
if (mode === 'hang') { setTimeout(() => {}, 10000); return; }
if (mode === 'exit1') process.exit(1);
if (mode === 'garbage') { process.stdout.write('not-json'); process.exit(0); }
if (mode === 'p0') { process.stdout.write(JSON.stringify({ priority: 'P0', ended_at_ms: null })); process.exit(0); }
if (mode === 'p0-ended') { process.stdout.write(JSON.stringify({ priority: 'P0', ended_at_ms: 1 })); process.exit(0); }
if (mode === 'p0-no-end-field') { process.stdout.write(JSON.stringify({ priority: 'P0' })); process.exit(0); }
if (mode === 'waiting-typed') { process.stdout.write(JSON.stringify({ priority: 'P1', ended_at_ms: null, state: 'waiting', waiting_on: 'external:gate lands' })); process.exit(0); }
if (mode === 'waiting-typed-obj') { process.stdout.write(JSON.stringify({ priority: 'P1', ended_at_ms: null, state: 'waiting', waiting_on: { raw: 'task:01ARZ3NDEKTSV4RRFFQ69G5FAV', kind: { kind: 'task' } } })); process.exit(0); }
if (mode === 'waiting-untyped-obj') { process.stdout.write(JSON.stringify({ priority: 'P1', ended_at_ms: null, state: 'waiting', waiting_on: { raw: 'free text' } })); process.exit(0); }
if (mode === 'waiting-untyped') { process.stdout.write(JSON.stringify({ priority: 'P1', ended_at_ms: null, state: 'waiting', waiting_on: 'free text' })); process.exit(0); }
if (mode === 'waiting-null') { process.stdout.write(JSON.stringify({ priority: 'P1', ended_at_ms: null, state: 'waiting', waiting_on: null })); process.exit(0); }
if (mode === 'running-typed') { process.stdout.write(JSON.stringify({ priority: 'P1', ended_at_ms: null, state: 'running', waiting_on: 'external:gate lands' })); process.exit(0); }
process.stdout.write(JSON.stringify({ priority: 'P1', ended_at_ms: null }));
`);
fs.chmodSync(FAKE_BIN, 0o755);
const TASK = '01M8YECCBY1D3TY3K26JRCZN6H';
const OTHER_TASK = '01M8YBCGKXCDNGZV5ZHHNPTC9E';
const SID = 'sess-lease-1';

function setup({ agentId = 'agent-a1', task = TASK, reclaimAs, reclaimBody } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-reclaim-'));
  const state = path.join(dir, 'fleet-state');
  const tp = path.join(dir, `${SID}.jsonl`);
  fs.writeFileSync(tp, '');
  if (task) {
    const sub = path.join(dir, SID, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, `agent-${agentId}.jsonl`),
      `${JSON.stringify({ type: 'user', message: { content: `Role: implementer\nFleet-Task: ${task}\nwork` } })}\n`);
  }
  if (reclaimAs !== undefined) {
    fs.mkdirSync(path.join(state, 'reclaim'), { recursive: true });
    fs.writeFileSync(path.join(state, 'reclaim', `${reclaimAs}.json`),
      typeof reclaimBody === 'string' ? reclaimBody
        : JSON.stringify({ task_id: TASK, reason: 'no_progress', at_ms: 2, last_progress_ms: 1, ...(reclaimBody || {}) }));
  }
  return { dir, state, tp, agentId };
}

let lastRun;
function run(ctx, { sub = true, env = {}, timeout = 5000 } = {}) {
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, session_id: SID, transcript_path: ctx.tp, cwd: ctx.dir };
  if (sub) payload.agent_id = ctx.agentId;
  // The deny cases get an explicit 'deny'. An ambient AUTOPILOT_LEASE_RECLAIM_GUARD in the caller's environment must
  // never drive these: force 'deny' AFTER the env copy, then let the per-test env object override it. A test that
  // wants the hook's real unset-default passes AUTOPILOT_LEASE_RECLAIM_GUARD: '' (the empty string is the hook's
  // unset reading; spawnSync drops undefined env values, which would silently inherit the caller's environment).
  const e = { ...process.env, AUTOPILOT_FLEET_STATE_DIR: ctx.state, FLEET_BIN: FAKE_BIN, FAKE_MODE: 'p1', AUTOPILOT_LEASE_RECLAIM_GUARD: 'deny', ...env };
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout, env: e,
  });
  assert.equal(r.status, 0);
  lastRun = r;
  return r.stdout.trim();
}

function guardLog(ctx) {
  const f = path.join(ctx.state, 'reclaim-guard.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function denied(out) {
  if (!out) return false;
  const j = JSON.parse(out);
  assert.equal(j.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(j.hookSpecificOutput.permissionDecisionReason, /回收：無進度，立刻結束並回報/);
  return true;
}

test('own reclaim file with matching bound task denies every tool', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(denied(run(ctx)), true);
});

test('reclaim file named by the claude:<id> event session id also denies', () => {
  const ctx = setup({ reclaimAs: 'claude:agent-a1' });
  assert.equal(denied(run(ctx)), true);
});

test('another session\'s reclaim file does not block this subagent', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-zzz' });
  assert.equal(run(ctx), '');
});

test('reclaim file for the same task id under the dispatch session name does not block', () => {
  const ctx = setup({ reclaimAs: `fleet-${TASK}` });
  assert.equal(run(ctx), '');
});

test('bad JSON does not block', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1', reclaimBody: '{not json' });
  assert.equal(run(ctx), '');
});

test('wrong shape does not block (array, wrong reason, missing task_id, non-string task_id)', () => {
  for (const body of ['[]', 'null', '"x"', JSON.stringify({ task_id: TASK, reason: 'other' }), JSON.stringify({ reason: 'no_progress' }), JSON.stringify({ task_id: 7, reason: 'no_progress' })]) {
    const ctx = setup({ reclaimAs: 'claude-agent-a1', reclaimBody: body });
    assert.equal(run(ctx), '', body);
  }
});

test('heartbeat reclaim uses a progress stamp and still reclaims a silent lease', () => {
  const now = Date.now();
  const silent = setup();
  const hb = path.join(silent.state, 'lease-heartbeat');
  fs.mkdirSync(hb, { recursive: true });
  fs.writeFileSync(path.join(hb, 'claude-agent-a1'), `${now - 16 * 60 * 1000}\n`);
  assert.equal(denied(run(silent, { env: { AUTOPILOT_SEAT_DISPATCH: 'on' } })), true);

  const alive = setup();
  const hb2 = path.join(alive.state, 'lease-heartbeat');
  const prog = path.join(alive.state, 'lease-progress');
  fs.mkdirSync(hb2, { recursive: true });
  fs.mkdirSync(prog, { recursive: true });
  fs.writeFileSync(path.join(hb2, 'claude-agent-a1'), `${now - 16 * 60 * 1000}\n`);
  fs.writeFileSync(path.join(prog, 'claude-agent-a1'), `${now - 60 * 1000}\n`);
  assert.equal(run(alive, { env: { AUTOPILOT_SEAT_DISPATCH: 'on' } }), '');

  const fourteen = setup();
  fs.mkdirSync(path.join(fourteen.state, 'lease-heartbeat'), { recursive: true });
  fs.writeFileSync(path.join(fourteen.state, 'lease-heartbeat', 'claude-agent-a1'), `${now - 14 * 60 * 1000}\n`);
  assert.equal(run(fourteen, { env: { AUTOPILOT_SEAT_DISPATCH: 'on' } }), '');
});

test('no reclaim file does not block', () => {
  assert.equal(run(setup()), '');
});

test('unreadable state dir does not block', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  fs.chmodSync(path.join(ctx.state, 'reclaim'), 0o000);
  try {
    assert.equal(run(ctx), '');
  } finally {
    fs.chmodSync(path.join(ctx.state, 'reclaim'), 0o755);
  }
});

test('non-subagent (no agent_id) does not block even with a matching file', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  fs.copyFileSync(path.join(ctx.state, 'reclaim', 'claude-agent-a1.json'), path.join(ctx.state, 'reclaim', 'claude-.json'));
  assert.equal(run(ctx, { sub: false }), '');
});

test('reclaim file naming another task than the one this subagent is bound to does not block', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1', reclaimBody: { task_id: OTHER_TASK } });
  assert.equal(run(ctx), '');
});

test('subagent bound to no task does not block', () => {
  const ctx = setup({ task: null, reclaimAs: 'claude-agent-a1' });
  assert.equal(run(ctx), '');
});

test('AUTOPILOT_LEASE_RECLAIM_GUARD=off disables the guard', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(run(ctx, { env: { AUTOPILOT_LEASE_RECLAIM_GUARD: 'off' } }), '');
});

test('garbage stdin does not block', () => {
  const r = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

// Negative control for the warn default (PM ruling msg 01MA58VTX6): the reclaim guard only logs, it never blocks.
// Anything that is not an explicit `deny` or `off` — unset, empty, a typo — falls back to `warn`. Reverting mode()
// to `v === 'warn' || v === 'off' ? v : 'deny'` turns this red.
test('unset, empty and legacy values all allow silently with a logged row; only explicit deny enforces, off is silent', () => {
  for (const v of ['', 'on', 'deny', 'DENY', 'warn', 'WARN', 'off', 'garbage']) {
    const ctx = setup({ reclaimAs: 'claude-agent-a1' });
    const out = run(ctx, { env: { AUTOPILOT_LEASE_RECLAIM_GUARD: v } });
    const norm = v.toLowerCase();
    if (norm === 'off') {
      assert.equal(out, '', `${v} should be silent`);
    } else if (norm === 'deny') {
      assert.equal(denied(out), true, `${JSON.stringify(v)} should deny`);
    } else {
      // warn: the call proceeds with no model-visible output at all, and the would-be reclaim is logged.
      assert.equal(out, '', `${JSON.stringify(v)} should allow silently, got ${JSON.stringify(out)}`);
      const rows = guardLog(ctx);
      assert.equal(rows.length, 1, `${v} should log one row`);
      assert.equal(rows[0].mode, 'warn');
    }
  }
});

test('default mode (env unset) allows silently and logs one jsonl row', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  const out = run(ctx, { env: { AUTOPILOT_LEASE_RECLAIM_GUARD: '' } });
  assert.equal(out, '', 'warn must not answer with any model-visible output');
  const rows = guardLog(ctx);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.runner_id, 'claude-agent-a1');
  assert.equal(row.task_id, TASK);
  assert.equal(row.mode, 'warn');
  assert.equal(row.last_progress_ms, 1); // the reclaim file's stamp
  // No bg-quiet receipts dir for this session under the default runtime dir and no background_tasks in the
  // payload: neither source is checkable -> null, never a guess.
  assert.equal(row.has_live_bg, null);
  assert.ok(Number.isFinite(Date.parse(row.at)));
});

test('warn logs has_live_bg null when the session id is unusable, never a guess', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  // Empty session_id -> neither bg source can be located -> null (the reclaim itself still fires).
  // The brief must stay findable: transcript_path points at the subagent file itself (the own-transcript form
  // `agent-<agent_id>.jsonl`), which resolveDir reads without the session dir name.
  const ownTp = path.join(ctx.dir, `agent-${ctx.agentId}.jsonl`);
  fs.copyFileSync(path.join(ctx.dir, SID, 'subagents', `agent-${ctx.agentId}.jsonl`), ownTp);
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, session_id: '', transcript_path: ownTp, cwd: ctx.dir, agent_id: ctx.agentId }),
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, AUTOPILOT_FLEET_STATE_DIR: ctx.state, AUTOPILOT_LEASE_RECLAIM_GUARD: 'warn', FLEET_BIN: FAKE_BIN, FAKE_MODE: 'p1' },
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '', `warn must stay silent on stdout, got ${JSON.stringify(r.stdout)} stderr ${JSON.stringify(r.stderr)}`);
  const rows = guardLog(ctx);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].has_live_bg, null);
});

test('the jsonl runner_id is one canonical id whether the reclaim file used the colon or the hyphen form', () => {
  // The two spellings name the same agent: `claude:agent-a1` (fleet-side session id) and `claude-agent-a1` (local
  // file-name key). Reclaim grouping counts runners, so both must log `claude-agent-a1` — otherwise reclaim-stats
  // reads one agent as two and inflates the reopen total. Negative control: dropping canonicalRunnerId() from the
  // file path makes the colon case log `claude:agent-a1` and this goes red.
  const colon = setup({ reclaimAs: 'claude:agent-a1' });
  assert.equal(denied(run(colon)), true);
  assert.equal(guardLog(colon)[0].runner_id, 'claude-agent-a1');

  const hyphen = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(denied(run(hyphen)), true);
  assert.equal(guardLog(hyphen)[0].runner_id, 'claude-agent-a1');
});

test('warn mode logs has_live_bg true for a live background_tasks row even when the session id is unusable', () => {
  // The payload carries the evidence, so a bad session id must not short-circuit the read: has_live_bg is true,
  // not null. Negative control: restoring the early `return null` on an unusable sid makes this red.
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  const ownTp = path.join(ctx.dir, `agent-${ctx.agentId}.jsonl`);
  fs.copyFileSync(path.join(ctx.dir, SID, 'subagents', `agent-${ctx.agentId}.jsonl`), ownTp);
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, session_id: 'has space',
      transcript_path: ownTp, cwd: ctx.dir, agent_id: ctx.agentId,
      background_tasks: [{ id: 'bg-1', status: 'running' }],
    }),
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, AUTOPILOT_FLEET_STATE_DIR: ctx.state, AUTOPILOT_LEASE_RECLAIM_GUARD: 'warn', FLEET_BIN: FAKE_BIN, FAKE_MODE: 'p1' },
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '', `warn must stay silent on stdout, got ${JSON.stringify(r.stdout)}`);
  const rows = guardLog(ctx);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].has_live_bg, true);
});

test('an ambient AUTOPILOT_LEASE_RECLAIM_GUARD in the caller environment cannot drive a deny case', () => {
  // Negative control for the harness: run() forces 'deny' after copying process.env. Reverting to the old
  // "only when absent" guard lets an ambient warn win and every deny assertion here goes red.
  const prev = process.env.AUTOPILOT_LEASE_RECLAIM_GUARD;
  process.env.AUTOPILOT_LEASE_RECLAIM_GUARD = 'warn';
  try {
    const ctx = setup({ reclaimAs: 'claude-agent-a1' });
    assert.equal(denied(run(ctx)), true);
  } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_LEASE_RECLAIM_GUARD;
    else process.env.AUTOPILOT_LEASE_RECLAIM_GUARD = prev;
  }
});

test('deny mode still denies (explicit opt-in)', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(denied(run(ctx, { env: { AUTOPILOT_LEASE_RECLAIM_GUARD: 'deny' } })), true);
  const rows = guardLog(ctx);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mode, 'deny'); // a deny also logs: the would-be reclaim is recorded either way
});

test('warn logs has_live_bg true for a live bg-quiet receipt of the session, false for a finished one', () => {
  // (a) a live bg-quiet receipt of this session: meta present, no .ok/.fail/.swept yet
  const ctxA = setup({ reclaimAs: 'claude-agent-a1' });
  const rtA = path.join(ctxA.dir, 'runtime');
  const qA = path.join(rtA, 'autopilot', 'bg-quiet', SID);
  fs.mkdirSync(qA, { recursive: true });
  fs.writeFileSync(path.join(qA, 'bg-1.json'), JSON.stringify({ id: 'bg-1', label: 'tests', started: new Date().toISOString() }));
  const outA = run(ctxA, { env: { AUTOPILOT_LEASE_RECLAIM_GUARD: 'warn', XDG_RUNTIME_DIR: rtA } });
  assert.equal(outA, '', 'warn must allow silently');
  const rowsA = guardLog(ctxA);
  assert.equal(rowsA.length, 1);
  assert.equal(rowsA[0].has_live_bg, true);

  // (b) the same receipt finished (.fail present): no live background work
  fs.writeFileSync(path.join(qA, 'bg-1.fail'), '{}\n');
  const ctxB = setup({ reclaimAs: 'claude-agent-a1' });
  const rtB = path.join(ctxB.dir, 'runtime');
  const qB = path.join(rtB, 'autopilot', 'bg-quiet', SID);
  fs.mkdirSync(qB, { recursive: true });
  fs.writeFileSync(path.join(qB, 'bg-1.json'), JSON.stringify({ id: 'bg-1', label: 'tests', started: new Date().toISOString() }));
  fs.writeFileSync(path.join(qB, 'bg-1.fail'), '{}\n');
  const outB = run(ctxB, { env: { AUTOPILOT_LEASE_RECLAIM_GUARD: 'warn', XDG_RUNTIME_DIR: rtB } });
  assert.equal(outB, '', 'warn must allow silently');
  const rowsB = guardLog(ctxB);
  assert.equal(rowsB.length, 1);
  assert.equal(rowsB[0].has_live_bg, false);
});

test('warn mode allows silently with no model-visible output and never denies', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  const out = run(ctx, { env: { AUTOPILOT_LEASE_RECLAIM_GUARD: 'warn' } });
  assert.equal(out, '');
  assert.equal(guardLog(ctx).length, 1);
});

// The incident this change fixes: a subagent that finished one round and was re-woken by the main line still
// carries the previous round's heartbeat and progress stamps, so every tool call would-be reclaims. Under the old
// warn output each call injected 「回收：無進度，立刻結束並回報」 as context and the subagent stopped working
// (119 hits in one day, all live subagents). Now: three calls in a row all pass, none mentions 立刻結束, and the
// log gains one row per call.
test('re-woken subagent with an hour-old heartbeat and progress: three tool calls in a row all allow silently and log three rows', () => {
  const now = Date.now();
  const ctx = setup();
  const hb = path.join(ctx.state, 'lease-heartbeat');
  const prog = path.join(ctx.state, 'lease-progress');
  fs.mkdirSync(hb, { recursive: true });
  fs.mkdirSync(prog, { recursive: true });
  fs.writeFileSync(path.join(hb, 'claude-agent-a1'), `${now - 60 * 60 * 1000}\n`);
  fs.writeFileSync(path.join(prog, 'claude-agent-a1'), `${now - 60 * 60 * 1000}\n`);
  for (let i = 1; i <= 3; i++) {
    const out = run(ctx, { env: { AUTOPILOT_LEASE_RECLAIM_GUARD: '', AUTOPILOT_SEAT_DISPATCH: 'on' } });
    assert.equal(out, '', `call ${i} must allow with no model-visible output`);
    assert.doesNotMatch(out, /立刻結束/, `call ${i} must not tell the subagent to stop`);
  }
  const rows = guardLog(ctx);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.mode, 'warn');
    assert.ok(row.last_progress_ms <= now - 60 * 60 * 1000, 'the logged stamp is the stale progress');
  }
});

test('active P0 is exempt and fleet is called as task show --json', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  const argvFile = path.join(ctx.dir, 'argv.json');
  const out = run(ctx, { env: { FAKE_MODE: 'p0', ARGV_FILE: argvFile } });
  assert.equal(out, '');
  assert.match(lastRun.stderr, new RegExp(`lease-reclaim-guard: P0 task ${TASK} exempt from reclaim`));
  assert.deepEqual(JSON.parse(fs.readFileSync(argvFile, 'utf8')), ['task', 'show', TASK, '--json']);
});

test('P1 on the same stalled reclaim is still denied', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(denied(run(ctx, { env: { FAKE_MODE: 'p1' } })), true);
});

test('ended P0 is still denied', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(denied(run(ctx, { env: { FAKE_MODE: 'p0-ended' } })), true);
});

test('P0 response missing ended_at_ms is still denied', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(denied(run(ctx, { env: { FAKE_MODE: 'p0-no-end-field' } })), true);
});

test('fleet lookup failure, garbage and hang stay denied', () => {
  const ctx1 = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(denied(run(ctx1, { env: { FAKE_MODE: 'exit1' } })), true);
  const ctx2 = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(denied(run(ctx2, { env: { FAKE_MODE: 'garbage' } })), true);
  const ctx3 = setup({ reclaimAs: 'claude-agent-a1' });
  const t0 = Date.now();
  assert.equal(denied(run(ctx3, { env: { FAKE_MODE: 'hang' }, timeout: 8000 })), true);
  const dt = Date.now() - t0;
  assert.ok(dt >= 2500 && dt < 7500, `hang runtime ${dt}ms`);
});

test('fresh subagent on an old task is not reclaimed: stale reclaim of the previous runner and a stale task last_progress do not carry over (fleet 11faf42ad alignment)', () => {
  const now = Date.now();
  const fresh = setup({ reclaimAs: 'claude-agent-previous', reclaimBody: { last_progress_ms: now - 6 * 3600 * 1000 } });
  fs.mkdirSync(path.join(fresh.state, 'lease-heartbeat'), { recursive: true });
  fs.writeFileSync(path.join(fresh.state, 'lease-heartbeat', 'claude-agent-a1'), `${now - 30 * 1000}\n`);
  assert.equal(run(fresh, { env: { AUTOPILOT_SEAT_DISPATCH: 'on' } }), '');
  // negative control: the same subagent with a 16 minute old heartbeat is reclaimed
  fs.writeFileSync(path.join(fresh.state, 'lease-heartbeat', 'claude-agent-a1'), `${now - 16 * 60 * 1000}\n`);
  assert.equal(denied(run(fresh, { env: { AUTOPILOT_SEAT_DISPATCH: 'on' } })), true);
});

test('parked (waiting with typed waiting_on) is exempt on reclaim-file and heartbeat paths; untyped/null/running stay denied', () => {
  for (const m of ['waiting-typed', 'waiting-typed-obj', 'waiting-untyped', 'waiting-untyped-obj', 'waiting-null', 'running-typed']) {
    const recCtx = setup({ reclaimAs: 'claude-agent-a1' });
    const recOut = run(recCtx, { env: { FAKE_MODE: m } });
    if (m === 'waiting-typed' || m === 'waiting-typed-obj') {
      assert.equal(recOut, '', `reclaim-file ${m} should allow`);
    } else {
      assert.equal(denied(recOut), true, `reclaim-file ${m} should deny`);
    }

    const hbCtx = setup();
    const hbDir = path.join(hbCtx.state, 'lease-heartbeat');
    fs.mkdirSync(hbDir, { recursive: true });
    fs.writeFileSync(path.join(hbDir, 'claude-agent-a1'), `${Date.now() - 16 * 60 * 1000}\n`);
    const hbOut = run(hbCtx, { env: { AUTOPILOT_SEAT_DISPATCH: 'on', FAKE_MODE: m } });
    if (m === 'waiting-typed' || m === 'waiting-typed-obj') {
      assert.equal(hbOut, '', `heartbeat ${m} should allow`);
    } else {
      assert.equal(denied(hbOut), true, `heartbeat ${m} should deny`);
    }
  }
});
