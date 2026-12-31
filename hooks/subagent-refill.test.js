#!/usr/bin/env node
'use strict';
require('../scripts/lib/test-tmp').isolateTmp('sr-');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'subagent-refill.js');
const frc = require('../scripts/lib/fleet-read-cache.js');
const ADDRESS = 'ns/c/seat1';
const TASK = '01REFILLTASK00000000000001';

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-refill-'));
  const home = path.join(root, 'home');
  const live = path.join(root, 'live');
  const state = path.join(root, 'state');
  const accounts = path.join(root, 'accounts');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(live, { mode: 0o700 });
  fs.mkdirSync(state, { mode: 0o700 });
  fs.mkdirSync(accounts, { mode: 0o700 });
  const argvLog = path.join(root, 'argv.log');
  const consoleFile = path.join(root, 'console.json');
  const stub = path.join(root, 'fleet');
  fs.writeFileSync(stub, `#!/bin/bash
printf '%s\\n' "$*" >> ${JSON.stringify(argvLog)}
if [ "$1" = "patrol" ] || [ "$1" = "child" ]; then
  if [ -n "\${FLOOR_JSON:-}" ] && [ -f "\$FLOOR_JSON" ]; then cat "\$FLOOR_JSON"; fi
  exit "\${FLOOR_RC:-0}"
fi
if [ "$1" = "tasks" ]; then
  if [ -n "\${TASKS_JSON:-}" ] && [ -f "\$TASKS_JSON" ]; then cat "\$TASKS_JSON"; exit "\${TASKS_RC:-0}"; fi
  if [ -n "\${TASKS_RC:-}" ]; then exit "\$TASKS_RC"; fi
  printf '%s\n' '{"tasks":[]}'
  exit 0
fi
if [ "$1" = "task" ] && [ "$2" = "count" ]; then
  if [ -n "\${COUNT_RC:-}" ] && [ "\$COUNT_RC" != "0" ]; then exit "\$COUNT_RC"; fi
  printf '%s\\n' '{"total":5,"by_state":{"queued":1}}'
  exit 0
fi
if [ "$1" = "console" ]; then
  if [ -n "\${CONSOLE_FAIL:-}" ]; then exit "$CONSOLE_FAIL"; fi
  out="$(cat ${JSON.stringify(consoleFile)})"
  if [ -n "\${CONSOLE_HOLD:-}" ]; then
    : > "$CONSOLE_HOLD.reached"
    for _ in $(seq 1 60); do [ -e "$CONSOLE_HOLD.release" ] && break; sleep 0.05; done
  fi
  printf '%s' "$out"
  exit 0
fi
exit 99
`, { mode: 0o755 });
  return { root, home, live, state, accounts, argvLog, consoleFile, stub };
}

function envOf(sb, extra = {}) {
  return {
    PATH: process.env.PATH,
    AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT: '1',
    HOME: sb.home,
    TMPDIR: sb.root,
    AUTOPILOT_LIVE_DIR: sb.live,
    AUTOPILOT_STATE_DIR: sb.state,
    AUTOPILOT_FLEET_READ_CACHE: '0',
    AUTOPILOT_WAKE_DIGEST: 'off',
    AUTOPILOT_HUB_RETRY_MS: '200',
    AUTOPILOT_ACCOUNTS_DIR: sb.accounts,
    FLEET_BIN: sb.stub,
    AUTOPILOT_FLEET_BIN: sb.stub,
    FLEET_ADDRESS: ADDRESS,
    // child start/end are queued in the write outbox by default; the fake fleet's argv log needs the synchronous send.
    AUTOPILOT_WRITE_OUTBOX: '0',
    ...extra,
  };
}

function run(sb, payload, extra) {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 10000,
    env: envOf(sb, extra),
  });
}

function markStarted(sb, sid, agentId) {
  const dir = path.join(sb.live, 'subagent-refill', sid, 'agent-start');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, agentId), '0\n');
}

function consoleDoc(open, subagents, runningTasks = 0, ready = []) {
  return {
    lines: [{ line_id: 'seat1', tasks: { running: runningTasks }, open, ready }],
    seats: [{ seat: ADDRESS, subagents }],
  };
}

function writeConsole(sb, doc, opts = {}) {
  const body = opts.raw !== undefined ? opts.raw : JSON.stringify(doc);
  fs.writeFileSync(sb.consoleFile, body);
  const addr = opts.address !== undefined ? opts.address : ADDRESS;
  const env = { AUTOPILOT_LIVE_DIR: sb.live, HOME: sb.home, FLEET_ADDRESS: opts.envAddress !== undefined ? opts.envAddress : addr };
  const bin = opts.bin || sb.stub;
  const argv = opts.full ? ['console', '--json'] : ['console', '--json', '--seat-view'];
  const scope = opts.full ? undefined : (opts.scope !== undefined ? opts.scope : addr);
  frc.storeEntry(argv, { env, bin, scope }, { status: opts.status !== undefined ? opts.status : 0, stdout: body });
  if (Number.isFinite(opts.ageMs) && opts.ageMs > 0) {
    const dir = frc.cacheDir(env);
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const f = path.join(dir, name);
      try {
        const e = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (e && e.stdout === body && JSON.stringify(e.argv) === JSON.stringify(argv)) {
          e.at = Date.now() - opts.ageMs;
          fs.writeFileSync(f, JSON.stringify(e), { mode: 0o600 });
        }
      } catch { /* ignore */ }
    }
  }
}

// Hook-slim C3: SubagentStop delivers the pending record at once (a hint in the advisory queue), so pending.json is
// gone when the hook returns. The record it published is the last row of delivered.jsonl; an undelivered one is still
// in pending.json.
function published(sb, sid) {
  const dir = path.dirname(pendingFile(sb, sid));
  try { return JSON.parse(fs.readFileSync(pendingFile(sb, sid), 'utf8')); } catch { /* delivered */ }
  const rows = fs.readFileSync(path.join(dir, 'delivered.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return rows[rows.length - 1].pending;
}
function hints(sb, sid) {
  try {
    const dir = path.join(sb.live, 'advisory-queue');
    return fs.readdirSync(dir).filter((name) => name.startsWith(`${sid}.`) && /\.\d+\.[0-9a-f]{12}\.jsonl$/.test(name)).flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map(JSON.parse)).filter((r) => r.source === 'subagent-refill').map((r) => r.text);
  } catch { return []; }
}

function pendingFile(sb, sid) {
  return path.join(sb.live, 'subagent-refill', sid, 'pending.json');
}

test('no deficit writes nothing and emits nothing', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: '有人在跑', state: 'open' }],
    [
      { agent_id: 'child-3', state: 'running' },
      { agent_id: 'other', state: 'running' },
    ],
    0,
  ));
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-3', agent_id: 'child-3' });
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-3')) || hints(sb, 'sess-3').length > 0, false);
  const stop = run(sb, { hook_event_name: 'Stop', session_id: 'sess-3' });
  assert.equal(stop.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('all waiting: no candidates, no output', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: '在等', state: 'open', waiting_on: 'card' }, { task_id: '01OTHER', title: '堵住', state: 'queued', blocked_on: 'x' }],
    [{ agent_id: 'child-4', state: 'running' }],
    3,
  ));
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-4', agent_id: 'child-4' });
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-4')) || hints(sb, 'sess-4').length > 0, false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('console cache miss: one audit line, no stdout, stale pending dropped, the read left to a background refresh', async () => {
  const sb = sandbox();
  const dir = path.dirname(pendingFile(sb, 'sess-5'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const seeded = { task_id: TASK, title: '舊的', deficit: 1, at_ms: Date.now() };
  fs.writeFileSync(pendingFile(sb, 'sess-5'), `${JSON.stringify(seeded)}\n`);
  markStarted(sb, 'sess-5', 'child-5');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-5', agent_id: 'child-5' }, { AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-5')) || hints(sb, 'sess-5').length > 0, false);
  const audit = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
  assert.match(audit, /console cache_miss/);
  // Let the detached refresh finish before the sandbox goes away.
  await until(() => !fs.existsSync(path.join(dir, 'refill-due.json')));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

async function until(check, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

// ---- deferred refill (Fleet-Task 01MB64DSXWPB92JF5WJY3G85Y9): no console cache at stop time ----
const REAL_CACHE = { AUTOPILOT_FLEET_READ_CACHE: '1' };

function hintedBy(r) {
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}

function relay(sb, sid, extra) {
  return spawnSync(process.execPath, [path.join(__dirname, 'advisory-relay.js')], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: sid, prompt: 'next' }),
    encoding: 'utf8', timeout: 10000, env: envOf(sb, { AUTOPILOT_AWAITING_OWNER: 'off', AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', ...extra }),
  });
}

function stopWithoutCache(sb, sid, extra = {}) {
  fs.writeFileSync(sb.consoleFile, JSON.stringify(consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [], 0)));
  markStarted(sb, sid, 'child-d');
  return run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-d' }, { ...REAL_CACHE, ...extra });
}

const agentCall = (sid) => ({ hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Agent', tool_use_id: 'tu-next', tool_input: { prompt: 'x' } });
const sidDir = (sb, sid) => path.dirname(pendingFile(sb, sid));

test('deferred refill end to end: no cache -> stop returns without waiting -> background refresh -> next tool call is hinted exactly once', async () => {
  const sb = sandbox();
  const hold = path.join(sb.root, 'hold');
  const r = stopWithoutCache(sb, 'sess-d1', { CONSOLE_HOLD: hold });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(await until(() => fs.existsSync(`${hold}.reached`)), true, 'the background refresh reads the console');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-d1')), false, 'the stop returned while fleet was still answering');
  fs.writeFileSync(`${hold}.release`, '');
  assert.equal(await until(() => fs.existsSync(pendingFile(sb, 'sess-d1'))), true, 'the refresh publishes the refill');
  const first = run(sb, agentCall('sess-d1'), REAL_CACHE);
  assert.match(hintedBy(first), new RegExp(TASK));
  const second = run(sb, agentCall('sess-d1'), REAL_CACHE);
  assert.equal(hintedBy(second).includes(TASK), false);
  assert.equal(relay(sb, 'sess-d1').stdout.includes(TASK), false, 'the other delivery path does not repeat it');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('deferred refill: the next user prompt delivers it once through advisory-relay', async () => {
  const sb = sandbox();
  stopWithoutCache(sb, 'sess-d2');
  assert.equal(await until(() => fs.existsSync(pendingFile(sb, 'sess-d2'))), true);
  assert.match(relay(sb, 'sess-d2').stdout, new RegExp(TASK));
  assert.equal(relay(sb, 'sess-d2').stdout.includes(TASK), false);
  assert.equal(hintedBy(run(sb, agentCall('sess-d2'), REAL_CACHE)).includes(TASK), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('deferred refill: a failed refresh is retried at the next delivery opportunity', async () => {
  const sb = sandbox();
  const audit = () => { try { return fs.readFileSync(path.join(sidDir(sb, 'sess-d3'), 'audit.jsonl'), 'utf8'); } catch { return ''; } };
  stopWithoutCache(sb, 'sess-d3', { CONSOLE_FAIL: '1' });
  assert.equal(await until(() => audit().includes('refill refresh console failed')), true);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(sidDir(sb, 'sess-d3'), 'refresh.mark'), old, old);
  assert.equal(hintedBy(run(sb, agentCall('sess-d3'), REAL_CACHE)).includes(TASK), false);
  assert.equal(await until(() => fs.existsSync(pendingFile(sb, 'sess-d3'))), true);
  assert.match(hintedBy(run(sb, agentCall('sess-d3'), REAL_CACHE)), new RegExp(TASK));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('deferred refill: hint turned off leaves no marker and starts no refresh', () => {
  const sb = sandbox();
  stopWithoutCache(sb, 'sess-d4', { AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT: '0' });
  assert.equal(fs.existsSync(path.join(sidDir(sb, 'sess-d4'), 'refill-due.json')), false);
  assert.equal(fs.existsSync(path.join(sidDir(sb, 'sess-d4'), 'refresh.mark')), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('deferred refill: an address missing at stop time is looked up in the background', async () => {
  const sb = sandbox();
  const stub = fs.readFileSync(sb.stub, 'utf8').replace('if [ "$1" = "console" ]; then', `if [ "$1" = "whoami" ]; then echo ${ADDRESS}; exit 0; fi\nif [ "$1" = "console" ]; then`);
  fs.writeFileSync(sb.stub, stub);
  stopWithoutCache(sb, 'sess-d5', { FLEET_ADDRESS: '' });
  assert.equal(await until(() => fs.existsSync(pendingFile(sb, 'sess-d5'))), true);
  assert.match(hintedBy(run(sb, agentCall('sess-d5'), { ...REAL_CACHE, FLEET_ADDRESS: '' })), new RegExp(TASK));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a stop with own background work keeps the start record, so the final stop still hints', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [], 0));
  const transcript = path.join(sb.root, 'agent.jsonl');
  fs.writeFileSync(transcript, 'Command running in background with ID: bkeep1234\n');
  markStarted(sb, 'sess-k', 'child-k');
  const stop = { hook_event_name: 'SubagentStop', session_id: 'sess-k', agent_id: 'child-k', agent_transcript_path: transcript };
  run(sb, { ...stop, background_tasks: [{ id: 'bkeep1234', type: 'shell', status: 'running' }] });
  assert.equal(hints(sb, 'sess-k').length, 0);
  run(sb, { ...stop, background_tasks: [] });
  assert.equal(hints(sb, 'sess-k').length, 1);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('deferred refill: a refresh never takes the marker of a stop newer than its console read', async () => {
  const sb = sandbox();
  const hold = path.join(sb.root, 'hold');
  stopWithoutCache(sb, 'sess-g1', { CONSOLE_HOLD: hold });
  assert.equal(await until(() => fs.existsSync(`${hold}.reached`)), true);
  const dir = sidDir(sb, 'sess-g1');
  const newer = `${JSON.stringify({ at_ms: Date.now(), gen: 'newer-gen', agent_id: 'child-new' })}\n`;
  fs.writeFileSync(path.join(dir, 'stop-generation'), 'newer-gen');
  fs.writeFileSync(path.join(dir, 'refill-due.json'), newer);
  fs.writeFileSync(`${hold}.release`, '');
  assert.equal(await until(() => fs.existsSync(pendingFile(sb, 'sess-g1')), 1500), false, 'the stale read publishes nothing');
  assert.equal(fs.readFileSync(path.join(dir, 'refill-due.json'), 'utf8'), newer, 'the newer marker is left in place');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('deferred refill: a delayed older stop does not overwrite the newer marker', () => {
  const sb = sandbox();
  const dir = sidDir(sb, 'sess-g2');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'stop-generation'), 'newer-gen');
  fs.writeFileSync(path.join(dir, 'refill-due.json'), 'newer marker');
  const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(HOOK)}).deferRefill({ session_id: 'sess-g2', agent_id: 'old' }, 'older-gen', Date.now())`], { encoding: 'utf8', timeout: 10000, env: envOf(sb) });
  assert.equal(r.status, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'refill-due.json'), 'utf8'), 'newer marker');
  assert.equal(fs.existsSync(path.join(dir, 'refresh.mark')), false, 'no refresh is started for a superseded stop');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

function writeDelivered(sb, sid, rec) {
  const dir = path.dirname(pendingFile(sb, sid));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'delivered.json'), `${JSON.stringify(rec)}\n`);
  return dir;
}

test('SubagentStart consumes a fresh delivered record and records child-start', () => {
  const sb = sandbox();
  const at = Date.now() - 1000;
  const dir = writeDelivered(sb, 'sess-9', { task_id: TASK, at_ms: at });
  const r = run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-9', agent_id: 'child-9' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(args, new RegExp(`child start --seat ${ADDRESS} --session sess-9 --child child-9 --task ${TASK} --source in_process --engine claude --started-at [0-9]+`));
  assert.equal(fs.existsSync(path.join(dir, 'delivered.json')), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('no retired floor-event verb is ever called', () => {
  const sb = sandbox();
  writeDelivered(sb, 'sess-13', { task_id: TASK, at_ms: Date.now() });
  run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-13', agent_id: 'child-13' });
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-13', agent_id: 'child-13' });
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.doesNotMatch(args, /floor-event/);
  assert.match(args, /^child end /m);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('SubagentStart with no delivered record does not call child-start', () => {
  const sb = sandbox();
  const r = run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-10', agent_id: 'child-10' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(sb.argvLog), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('expired delivered record does not call child-start', () => {
  const sb = sandbox();
  writeDelivered(sb, 'sess-11', { task_id: TASK, at_ms: Date.now() - 121 * 1000 });
  const r = run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-11', agent_id: 'child-11' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(sb.argvLog), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('child-start rc 64 exits 0 with empty stdout and one audit line', () => {
  const sb = sandbox();
  const dir = writeDelivered(sb, 'sess-12', { task_id: TASK, at_ms: Date.now() });
  const r = run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-12', agent_id: 'child-12' }, { FLOOR_RC: '64' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  const audit = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split('\n');
  assert.deepEqual(audit.map((l) => JSON.parse(l).note), ['floor-event rc 64']);
  assert.ok(Number.isFinite(Date.parse(JSON.parse(audit[0]).ts)), 'a plain note carries its time');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a reservation held by a concurrent delivery blocks the second one', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'a', state: 'open' }], []));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-x', agent_id: 'c1' });
  // The other delivery has reserved but not yet written suggested.json.
  fs.writeFileSync(path.join(path.dirname(pendingFile(sb, 'sess-x')), `sent-${TASK}`), '');
  assert.equal(run(sb, { hook_event_name: 'Stop', session_id: 'sess-x' }).stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a stale leftover lock does not block publishing', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'a', state: 'open' }], []));
  const dir = path.dirname(pendingFile(sb, 'sess-stale'));
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'stop.lock.3');
  fs.mkdirSync(lock);
  const old = new Date(Date.now() - 11000);
  fs.utimesSync(lock, old, old);
  markStarted(sb, 'sess-stale', 'c1');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-stale', agent_id: 'c1' });
  assert.equal(r.status, 0);
  assert.equal(published(sb, 'sess-stale').task_id, TASK);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a fresh held lock makes SubagentStop exit 0 with no stdout and no pending.json', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'a', state: 'open' }], []));
  const dir = path.dirname(pendingFile(sb, 'sess-held'));
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'stop.lock.1'));
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-held', agent_id: 'c1' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-held')) || hints(sb, 'sess-held').length > 0, false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('an older SubagentStop generation cannot override a newer no-deficit result', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], []));
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-race', agent_id: 'c2' });
  assert.equal(r.status, 0);
  // A stale pending written by an older generation is fenced off by stop-generation and dropped without delivery.
  const dir = path.dirname(pendingFile(sb, 'sess-race'));
  fs.writeFileSync(pendingFile(sb, 'sess-race'), JSON.stringify({ task_id: TASK, title: '舊快照', deficit: 1, at_ms: Date.now(), gen: 'stale-gen' }));
  const pre = run(sb, { hook_event_name: 'PreToolUse', session_id: 'sess-race', tool_name: 'Agent', tool_use_id: 'tu-race', tool_input: { prompt: 'x' } });
  assert.equal(pre.stdout, '');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-race')) || hints(sb, 'sess-race').length > 0, false);
  assert.equal(fs.existsSync(path.join(dir, 'suggested.json')), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

function auditLines(sb, sid) {
  const file = path.join(sb.live, 'subagent-refill', sid, 'audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('seat shape: many running tasks with no subagent are candidates and get refilled', () => {
  const sb = sandbox();
  const rows = ['A', 'B', 'C'].map((c) => ({ task_id: `01RUNNING${c}`.padEnd(26, '0'), title: `跑中${c}`, state: 'running' }));
  writeConsole(sb, consoleDoc(rows, [{ agent_id: 'child-r', state: 'running' }], 3));
  markStarted(sb, 'sess-r', 'child-r');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-r', agent_id: 'child-r' });
  assert.equal(r.stdout, '');
  const pending = published(sb, 'sess-r');
  assert.equal(pending.task_id, rows[0].task_id);
  assert.equal(pending.deficit, 3);
  const [a] = auditLines(sb, 'sess-r');
  assert.equal(a.candidates, 3);
  assert.equal(a.decision, 'refill');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a task already named by a live subagent is not a candidate again', () => {
  const sb = sandbox();
  const covered = '01COVERED'.padEnd(26, '0');
  const free = '01FREE'.padEnd(26, '0');
  writeConsole(sb, consoleDoc(
    [{ task_id: covered, title: '有人做', state: 'running' }, { task_id: free, title: '沒人做', state: 'running' }],
    [{ agent_id: 'child-c', state: 'running' }, { agent_id: 'w', state: 'running', description: `Fleet-Task: ${covered} 實作` }],
  ));
  markStarted(sb, 'sess-c', 'child-c');
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-c', agent_id: 'child-c' });
  const [a] = auditLines(sb, 'sess-c');
  assert.equal(a.candidates, 1);
  assert.equal(published(sb, 'sess-c').task_id, free);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('backlog READY rows count as candidates alongside tasks', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: '單', state: 'open' }],
    [{ agent_id: 'child-b', state: 'running' }],
    0,
    [{ id: 'BL-0042', title: '待開工列', status: 'READY' }],
  ));
  markStarted(sb, 'sess-b', 'child-b');
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-b', agent_id: 'child-b' });
  const [a] = auditLines(sb, 'sess-b');
  assert.equal(a.candidates, 2);
  assert.equal(a.deficit, 2);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('every stop writes one audit line, including when there is no candidate (negative control)', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], [{ agent_id: 'a', state: 'running' }, { agent_id: 'x', state: 'running' }]));
  markStarted(sb, 'sess-n', 'a');
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-n', agent_id: 'a' });
  markStarted(sb, 'sess-n', 'a');
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-n', agent_id: 'a' });
  const lines = auditLines(sb, 'sess-n');
  assert.equal(lines.length, 2);
  for (const l of lines) {
    assert.deepEqual(Object.keys(l).sort(), ['alive', 'candidates', 'deficit', 'decision', 'reason', 'ts'].sort());
    assert.equal(l.alive, 1);
    assert.equal(l.candidates, 0);
    assert.equal(l.decision, 'skip');
    assert.equal(l.reason, 'no_candidates');
    assert.equal(typeof l.ts, 'string');
  }
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-n')) || hints(sb, 'sess-n').length > 0, false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('audit reasons: covered work is no_deficit; recently named is already_suggested', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'a', state: 'open' }], [{ agent_id: 'a', state: 'running' }, { agent_id: 'x', state: 'running' }]));
  markStarted(sb, 'sess-q', 'a');
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-q', agent_id: 'a' });
  assert.equal(auditLines(sb, 'sess-q')[0].reason, 'no_deficit');
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'a', state: 'open' }], [{ agent_id: 'a', state: 'running' }]));
  markStarted(sb, 'sess-q2', 'a');
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-q2', agent_id: 'a' });
  run(sb, { hook_event_name: 'Stop', session_id: 'sess-q2' });
  markStarted(sb, 'sess-q2', 'a');
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-q2', agent_id: 'a' });
  const l = auditLines(sb, 'sess-q2');
  assert.equal(l[0].decision, 'refill');
  assert.equal(l[1].reason, 'already_suggested');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// --- [fill] block on the wake brief (fleet task 01M8YECCBY1D3TY3K26JRCZN6H) ---
const F1 = '01M8YECCBY1D3TY3K26JRCZN6H';
const F2 = '01M8Y8GKCFXJHMBFXR7V7QAZR3';
const F3 = '01M8YFILLTHREE000000000003';

function transcriptWith(sb, text, ageMs = 60000) {
  const file = path.join(sb.root, 'transcript.jsonl');
  const row = { type: 'user', timestamp: new Date(Date.now() - ageMs).toISOString(), message: { role: 'user', content: text } };
  fs.writeFileSync(file, `${JSON.stringify(row)}\n`);
  return file;
}

const FILL_TEXT = `wake\n[fill] seat=seat1 startable=3 pool_reading=ok five_hour_pct=20\nfill: ${F1} 第一條\nfill: ${F2} 第二條\nfill: ${F3} 第三條\n`;

test('fill block: a listed task already named by a live subagent is skipped', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], [
    { agent_id: 'c1', state: 'running' },
    { agent_id: 'c2', state: 'running', description: `做 ${F1}` },
  ], 0));
  const tp = transcriptWith(sb, FILL_TEXT);
  markStarted(sb, 'sf2', 'c1');
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sf2', agent_id: 'c1', transcript_path: tp });
  const pending = published(sb, 'sf2');
  assert.deepEqual(pending.fill_ids, [F2, F3]);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('fill block: SubagentStart reports child-start once per listed task', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], [{ agent_id: 'c1', state: 'running' }], 0));
  const tp = transcriptWith(sb, FILL_TEXT);
  markStarted(sb, 'sf3', 'c1');
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sf3', agent_id: 'c1', transcript_path: tp });
  run(sb, { hook_event_name: 'Stop', session_id: 'sf3' });
  fs.writeFileSync(sb.argvLog, '');
  for (const child of ['n1', 'n2', 'n3', 'n4']) run(sb, { hook_event_name: 'SubagentStart', session_id: 'sf3', agent_id: child });
  const starts = fs.readFileSync(sb.argvLog, 'utf8').split('\n').filter((l) => l.startsWith('child start '));
  assert.equal(starts.length, 3);
  assert.match(starts[0], new RegExp(`--task ${F1}`));
  assert.match(starts[1], new RegExp(`--task ${F2}`));
  assert.match(starts[2], new RegExp(`--task ${F3}`));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('negative controls: braked, malformed-only, stale and absent block keep the console-driven single refill', () => {
  const cases = {
    braked: [`[fill] seat=seat1 startable=3 braked=pool_85\nfill: ${F1} x\n`, 60000],
    malformed: ['[fill] seat=seat1 startable=3\nfill: SHORT x\nfill:\n', 60000],
    stale: [FILL_TEXT, 3600000],
    absent: ['plain wake brief', 60000],
  };
  for (const [name, [text, age]] of Object.entries(cases)) {
    const sb = sandbox();
    writeConsole(sb, consoleDoc([{ task_id: TASK, title: '舊路徑', state: 'open' }], [{ agent_id: 'c1', state: 'running' }], 1));
    const tp = transcriptWith(sb, text, age);
    markStarted(sb, `sn-${name}`, 'c1');
    run(sb, { hook_event_name: 'SubagentStop', session_id: `sn-${name}`, agent_id: 'c1', transcript_path: tp });
    const pending = published(sb, `sn-${name}`);
    assert.equal(pending.task_id, TASK, name);
    assert.equal(pending.fill_ids, undefined, name);
    fs.rmSync(sb.root, { recursive: true, force: true });
  }
});

const BRIEF_TASK = '01AGENTCH1D000000000000001';

function preTool(sb, sid, prompt) {
  return run(sb, {
    hook_event_name: 'PreToolUse',
    tool_name: 'Agent',
    session_id: sid,
    tool_input: { prompt },
  });
}

test('plain brief: PreToolUse queues Fleet-Task; start and stop both report', () => {
  const sb = sandbox();
  const prompt = `Role: implementer\nFleet-Task: ${BRIEF_TASK}\nDo the work.\n`;
  assert.equal(preTool(sb, 'sess-brief', prompt).status, 0);
  const start = run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-brief', agent_id: 'child-brief' });
  assert.equal(start.status, 0);
  assert.equal(start.stdout, '');
  const stop = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-brief', agent_id: 'child-brief' });
  assert.equal(stop.status, 0);
  assert.equal(stop.stdout, '');
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(args, new RegExp(`child start --seat ${ADDRESS} --session sess-brief --child child-brief --task ${BRIEF_TASK} --source in_process --engine claude --started-at [0-9]+`));
  assert.match(args, new RegExp(`child end --seat ${ADDRESS} --session sess-brief --child child-brief --source in_process --engine claude --status ok --ended-at \\d+`));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('negative control: AUTOPILOT_AGENT_CHILD_REPORT=off does not report a brief-launched start', () => {
  const sb = sandbox();
  const extra = { AUTOPILOT_AGENT_CHILD_REPORT: 'off' };
  const prompt = `Fleet-Task: ${BRIEF_TASK}\n`;
  const queued = run(sb, {
    hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: 'sess-off', tool_input: { prompt },
  }, extra);
  assert.equal(queued.status, 0);
  const start = run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-off', agent_id: 'child-off' }, extra);
  assert.equal(start.stdout, '');
  assert.equal(fs.existsSync(sb.argvLog), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('brief without an id and no session marker skips child-start and logs', () => {
  const sb = sandbox();
  preTool(sb, 'sess-none', 'no fleet task line\n');
  const start = run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-none', agent_id: 'child-none' });
  assert.equal(start.stdout, '');
  assert.equal(fs.existsSync(sb.argvLog), false);
  const audit = fs.readFileSync(path.join(sb.live, 'subagent-refill', 'sess-none', 'audit.jsonl'), 'utf8');
  assert.match(audit, /child-start skipped no task/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('brief without an id falls back to the session marker fleet_task_id', () => {
  const sb = sandbox();
  const modes = path.join(sb.root, 'modes');
  fs.mkdirSync(modes, { mode: 0o700 });
  fs.writeFileSync(path.join(modes, 'sess-mark.json'), JSON.stringify({
    level: null,
    expires_at: new Date(Date.now() + 3600e3).toISOString(),
    fleet_task_id: BRIEF_TASK,
  }));
  preTool(sb, 'sess-mark', 'plain brief\n');
  run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-mark', agent_id: 'child-mark' }, { AUTOPILOT_SESSION_MODE_DIR: modes });
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(args, new RegExp(`--task ${BRIEF_TASK}`));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

function runAsync(sb, payload) {
  const child = spawn(process.execPath, [HOOK], { env: envOf(sb), stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end(JSON.stringify(payload));
  return child;
}

const OTHER_TASK = '01M8ZZZZZZZZZZZZZZZZZZZZZZ';

test('mixed launches: a delivered-record start consumes its own queued row, the next plain launch keeps its own task', () => {
  const sb = sandbox();
  const sid = 'sess-mixed';
  const dir = path.join(sb.live, 'subagent-refill', sid);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'delivered.json'), JSON.stringify({ task_id: OTHER_TASK, at_ms: Date.now() }));
  preTool(sb, sid, `Fleet-Task: ${OTHER_TASK}\n`);
  run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-a' });
  preTool(sb, sid, `Fleet-Task: ${BRIEF_TASK}\n`);
  run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-b' });
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(args, new RegExp(`--child child-a --task ${OTHER_TASK}`));
  assert.match(args, new RegExp(`--child child-b --task ${BRIEF_TASK}`));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('concurrent starts: each queued row is taken by exactly one SubagentStart', async () => {
  const sb = sandbox();
  const sid = 'sess-race';
  const ids = ['01M8Y1111111111111111111AA', '01M8Y2222222222222222222BB', '01M8Y3333333333333333333CC', '01M8Y4444444444444444444DD'];
  for (let i = 0; i < ids.length; i += 1) {
    run(sb, {
      hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: sid, tool_use_id: `tu-race-${i}`,
      tool_input: { prompt: `Fleet-Task: ${ids[i]}\n` },
    });
  }
  await Promise.all(ids.map((_, i) => new Promise((resolve) => {
    const child = runAsync(sb, {
      hook_event_name: 'SubagentStart', session_id: sid, agent_id: `race-${i}`, tool_use_id: `tu-race-${i}`,
    });
    child.on('close', resolve);
  })));
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  for (const id of ids) assert.equal(args.split(`--task ${id}`).length - 1, 1, `task ${id} reported once`);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('delivered start waiting on fleet cannot lose a concurrent plain launch row', () => {
  const sb = sandbox();
  const sid = 'sess-dq';
  const dir = path.join(sb.live, 'subagent-refill', sid);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'delivered.json'), JSON.stringify({ task_id: OTHER_TASK, at_ms: Date.now() }));
  run(sb, {
    hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: sid, tool_use_id: 'tu-dq-a',
    tool_input: { prompt: `Fleet-Task: ${OTHER_TASK}\n` },
  });
  run(sb, {
    hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: sid, tool_use_id: 'tu-dq-b',
    tool_input: { prompt: `Fleet-Task: ${BRIEF_TASK}\n` },
  });
  run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'dq-a', tool_use_id: 'tu-dq-a' });
  run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'dq-b', tool_use_id: 'tu-dq-b' });
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.equal(args.split(`--task ${OTHER_TASK}`).length - 1, 1);
  assert.equal(args.split(`--task ${BRIEF_TASK}`).length - 1, 1);
  assert.equal(fs.existsSync(path.join(dir, 'delivered.json')), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

const FILL_A = '01M8STOPFILL00000000000001';
const FILL_B = '01M8STOPFILL00000000000002';

function floorFile(sb, doc) {
  const file = path.join(sb.root, 'floor.json');
  fs.writeFileSync(file, JSON.stringify(doc));
  return file;
}

function tasksFile(sb, rows) {
  const file = path.join(sb.root, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify(rows));
  return file;
}

function stopTurn(sb, extra = {}) {
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 2, queued: 2, productive: 0 }] });
  const tasks = tasksFile(sb, [
    { task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null },
    { task_id: FILL_B, title: '第二張', state: 'running', waiting_on: '' },
  ]);
  return run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill', stop_hook_active: extra.stop_hook_active === true }, {
    FLOOR_JSON: floor, TASKS_JSON: tasks, ...extra,
  });
}

test('AUTOPILOT_STOP_FILL=off allows the Stop', () => {
  const sb = sandbox();
  const allowed = stopTurn(sb, { AUTOPILOT_STOP_FILL: 'off' });
  assert.equal(allowed.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

const CAP_A = '01M8STARTABLE0000000000001';
const CAP_B = '01M8STARTABLE0000000000002';
const CAP_C = '01M8STARTABLE0000000000003';

function seatFloor(sb, seat) {
  return floorFile(sb, { seats: [{ seat: 'seat1', productive: 0, queued: 0, startable: 0, ...seat }] });
}

function liveChild(sb, sid, agentId, extra) {
  const adir = path.join(sb.live, 'agents', sid);
  fs.mkdirSync(adir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(adir, `${agentId}.json`), JSON.stringify({
    schema: 'autopilot.agent-activity/1',
    session_id: sid,
    agent_id: agentId,
    last_tool_at: new Date().toISOString(),
    last_tool_name: 'Bash',
    ...extra,
  }));
}

test('negative control: putting --max-age back on HUB_TASKS_ARGV fails this contract', () => {
  const src = fs.readFileSync(HOOK, 'utf8');
  const needle = "const HUB_TASKS_ARGV = ['tasks', '--all', '--json'];";
  assert.ok(src.includes(needle));
  assert.equal(src.includes("--max-age', '30'"), false);
});

test('failed launch is retired, and a later start consumes its own row even if the other child starts first', () => {
  const sb = sandbox();
  const sid = 'sess-corr';
  const taskA = '01M8C0RR00000000000000000A';
  const taskB = '01M8C0RR00000000000000000B';
  const taskC = '01M8C0RR00000000000000000C';
  const taskD = '01M8C0RR00000000000000000D';
  const queued = path.join(sb.live, 'subagent-refill', sid, 'pending-start');
  run(sb, {
    hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: sid, tool_use_id: 'tu-a',
    tool_input: { prompt: `Fleet-Task: ${taskA}\n` },
  });
  run(sb, {
    hook_event_name: 'PostToolUseFailure', session_id: sid, tool_name: 'Agent', tool_use_id: 'tu-a',
    tool_input: { prompt: `Fleet-Task: ${taskA}\n` }, error: 'permission denied',
  });
  assert.equal(fs.existsSync(queued) ? fs.readdirSync(queued).filter((n) => n.endsWith('.json')).length : 0, 0);
  run(sb, {
    hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: sid, tool_use_id: 'tu-b',
    tool_input: { prompt: `Fleet-Task: ${taskB}\n` },
  });
  run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-b' });
  const afterB = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(afterB, new RegExp(`--child child-b --task ${taskB}`));
  assert.equal(afterB.includes(taskA), false);

  run(sb, {
    hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: sid, tool_use_id: 'tu-c',
    tool_input: { prompt: `Fleet-Task: ${taskC}\n` },
  });
  run(sb, {
    hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: sid, tool_use_id: 'tu-d',
    tool_input: { prompt: `Fleet-Task: ${taskD}\n` },
  });
  const tp = path.join(sb.root, 'transcripts', 'parent.jsonl');
  fs.mkdirSync(path.dirname(tp), { recursive: true });
  fs.writeFileSync(tp, '');
  const subDir = path.join(sb.root, 'transcripts', sid, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'agent-child-d.jsonl'), `${JSON.stringify({
    type: 'user', message: { role: 'user', content: `Fleet-Task: ${taskD}\n` },
  })}\n`);
  fs.writeFileSync(path.join(subDir, 'agent-child-c.jsonl'), `${JSON.stringify({
    type: 'user', message: { role: 'user', content: `Fleet-Task: ${taskC}\n` },
  })}\n`);
  run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-d', transcript_path: tp });
  run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-c', transcript_path: tp });
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(args, new RegExp(`--child child-d --task ${taskD}`));
  assert.match(args, new RegExp(`--child child-c --task ${taskC}`));
  assert.equal(args.includes(`--task ${taskC}`) && args.includes(`--child child-d --task ${taskC}`), false);
  assert.equal(fs.readdirSync(queued).filter((n) => n.endsWith('.json')).length, 0);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('concurrent SubagentStarts with child reporting off each consume one delivered task', async () => {
  const sb = sandbox();
  const sid = 'sess-claim';
  const dir = path.join(sb.live, 'subagent-refill', sid);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const idA = '01M8CLAIM0000000000000000A';
  const idB = '01M8CLAIM0000000000000000B';
  fs.writeFileSync(path.join(dir, 'delivered.json'), JSON.stringify({
    task_id: idA, task_ids: [idA, idB], at_ms: Date.now(),
  }));
  const extra = { AUTOPILOT_AGENT_CHILD_REPORT: 'off' };
  const tp = path.join(sb.root, 'transcripts', 'parent.jsonl');
  fs.mkdirSync(path.dirname(tp), { recursive: true });
  fs.writeFileSync(tp, '');
  const subDir = path.join(sb.root, 'transcripts', sid, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'agent-claim-a.jsonl'), `${JSON.stringify({
    type: 'user', message: { role: 'user', content: `Fleet-Task: ${idA}\n` },
  })}\n`);
  fs.writeFileSync(path.join(subDir, 'agent-claim-b.jsonl'), `${JSON.stringify({
    type: 'user', message: { role: 'user', content: `Fleet-Task: ${idB}\n` },
  })}\n`);
  await Promise.all(['claim-a', 'claim-b'].map((agentId) => new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], { env: envOf(sb, extra), stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({
      hook_event_name: 'SubagentStart', session_id: sid, agent_id: agentId, transcript_path: tp,
    }));
    child.on('close', resolve);
  })));
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.equal(args.split(`--task ${idA}`).length - 1, 1);
  assert.equal(args.split(`--task ${idB}`).length - 1, 1);
  assert.equal(fs.existsSync(path.join(dir, 'delivered.json')), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('two queue rows without a launch id are not claimed until the transcript names one', () => {
  const sb = sandbox();
  const sid = 'sess-ambig';
  const taskA = '01M8AMBG00000000000000000A';
  const taskB = '01M8AMBG00000000000000000B';
  const queued = path.join(sb.live, 'subagent-refill', sid, 'pending-start');
  preTool(sb, sid, `Fleet-Task: ${taskA}\n`);
  preTool(sb, sid, `Fleet-Task: ${taskB}\n`);
  const blind = run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-blind' });
  assert.equal(blind.stdout, '');
  assert.equal(fs.existsSync(sb.argvLog), false);
  assert.equal(fs.readdirSync(queued).filter((n) => n.endsWith('.json')).length, 2);
  const tp = path.join(sb.root, 'transcripts', 'parent.jsonl');
  fs.mkdirSync(path.dirname(tp), { recursive: true });
  fs.writeFileSync(tp, '');
  const subDir = path.join(sb.root, 'transcripts', sid, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'agent-child-b.jsonl'), `${JSON.stringify({
    type: 'user', message: { role: 'user', content: `Fleet-Task: ${taskB}\n` },
  })}\n`);
  run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-b', transcript_path: tp });
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(args, new RegExp(`--child child-b --task ${taskB}`));
  assert.equal(args.includes(taskA), false);
  const left = fs.readdirSync(queued).filter((n) => n.endsWith('.json'));
  assert.equal(left.length, 1);
  assert.match(fs.readFileSync(path.join(queued, left[0]), 'utf8'), new RegExp(taskA));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('report off: transcript picks B from delivered [A, B] and leaves A', () => {
  const sb = sandbox();
  const sid = 'sess-deliv-b';
  const dir = path.join(sb.live, 'subagent-refill', sid);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const idA = '01M8DEMV00000000000000000A';
  const idB = '01M8DEMV00000000000000000B';
  fs.writeFileSync(path.join(dir, 'delivered.json'), JSON.stringify({
    task_id: idA, task_ids: [idA, idB], at_ms: Date.now(),
  }));
  const tp = path.join(sb.root, 'transcripts', 'parent.jsonl');
  fs.mkdirSync(path.dirname(tp), { recursive: true });
  fs.writeFileSync(tp, '');
  const subDir = path.join(sb.root, 'transcripts', sid, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'agent-child-b.jsonl'), `${JSON.stringify({
    type: 'user', message: { role: 'user', content: `Fleet-Task: ${idB}\n` },
  })}\n`);
  run(sb, {
    hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-b', transcript_path: tp,
  }, { AUTOPILOT_AGENT_CHILD_REPORT: 'off' });
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(args, new RegExp(`--child child-b --task ${idB}`));
  assert.equal(args.includes(idA), false);
  const left = JSON.parse(fs.readFileSync(path.join(dir, 'delivered.json'), 'utf8'));
  assert.equal(left.task_id, idA);
  assert.deepEqual(left.task_ids, [idA]);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a running child whose description names Fleet-Task lets Stop through', () => {
  const sb = sandbox();
  const floor = seatFloor(sb, {
    startable: 1,
    startable_tasks: [{ task_id: CAP_A, title: '可開', budget_capped: false }],
  });
  const sid = 'sess-brief';
  liveChild(sb, sid, 'agent-brief', { description: `Fleet-Task: ${CAP_A}\n做這張` });
  const allowed = run(sb, { hook_event_name: 'Stop', session_id: sid }, { FLOOR_JSON: floor });
  assert.equal(allowed.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

function lowPressure(sb) {
  const dir = path.join(sb.root, 'psi');
  fs.mkdirSync(dir, { recursive: true });
  const line = 'some avg10=0.00 avg60=1.00 avg300=0.00 total=1\n';
  fs.writeFileSync(path.join(dir, 'cpu'), line);
  fs.writeFileSync(path.join(dir, 'memory'), line);
  return dir;
}

function highPressure(sb) {
  const dir = path.join(sb.root, 'psi');
  fs.mkdirSync(dir, { recursive: true });
  const line = 'some avg10=0.00 avg60=50.00 avg300=0.00 total=1\n';
  fs.writeFileSync(path.join(dir, 'cpu'), line);
  fs.writeFileSync(path.join(dir, 'memory'), 'some avg10=0.00 avg60=1.00 avg300=0.00 total=1\n');
  return dir;
}

function writeBudget(sb, sid, extra) {
  const dir = path.join(sb.live, 'context-budget');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify({ calls: 1, lastContext: 0, ...extra }));
}

function seatEnv(sb, extra) {
  return {
    AUTOPILOT_SEAT_DISPATCH: 'on',
    AUTOPILOT_SEAT_DISPATCH_PRESSURE_DIR: lowPressure(sb),
    ...extra,
  };
}

test('context gate at the hook: 180k skips a new non-P0 and still refills P0', () => {
  const sb = sandbox();
  const sid = 'sess-freeze';
  writeBudget(sb, sid, { lastContext: 180000 });
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: '非P0', state: 'open', priority: 'normal' }],
    [{ agent_id: 'child-1', state: 'running' }],
  ));
  markStarted(sb, sid, 'child-1');
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, seatEnv(sb));
  assert.equal(fs.existsSync(pendingFile(sb, sid)) || hints(sb, sid).length > 0, false);

  const sb2 = sandbox();
  writeBudget(sb2, sid, { lastContext: 180000 });
  writeConsole(sb2, consoleDoc(
    [{ task_id: TASK, title: 'P0', state: 'open', priority: 'P0' }],
    [{ agent_id: 'child-1', state: 'running' }],
  ));
  markStarted(sb2, sid, 'child-1');
  run(sb2, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, seatEnv(sb2));
  const pending = published(sb2, sid);
  assert.equal(pending.task_id, TASK);
  fs.rmSync(sb.root, { recursive: true, force: true });
  fs.rmSync(sb2.root, { recursive: true, force: true });
});

test('context gate at the hook: 250k with the line not ready still refills P0', () => {
  const sb = sandbox();
  const sid = 'sess-p0-hand';
  writeBudget(sb, sid, { lastContext: 250000 });
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: 'P0', state: 'open', priority: 'P0' }],
    [{ agent_id: 'child-1', state: 'running' }, { agent_id: 'live-1', state: 'running', task_id: 'T1' }],
  ));
  markStarted(sb, sid, 'child-1');
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1', cwd: sb.root }, seatEnv(sb));
  const pending = published(sb, sid);
  assert.equal(pending.task_id, TASK);
  assert.notEqual(pending.kind, 'handoff');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('clock reading is written on the context-budget state and does not rotate', () => {
  const sb = sandbox();
  const sid = 'sess-clock';
  const started = Date.now() - (4 * 60 * 60 * 1000);
  writeBudget(sb, sid, { lastContext: 1000, seatStartedAt: started, seatTaskCount: 1 });
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: '一', state: 'open' }],
    [{ agent_id: 'child-1', state: 'running' }],
  ));
  markStarted(sb, sid, 'child-1');
  const ran = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, seatEnv(sb));
  assert.equal(ran.status, 0);
  const st = JSON.parse(fs.readFileSync(path.join(sb.live, 'context-budget', `${sid}.json`), 'utf8'));
  assert.equal(st.seatClock.rotate, false);
  assert.equal(st.seatClock.reading.reason, 'age');
  assert.equal(st.lastContext, 1000);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('fill batch keeps one non-P0 slot and still admits each P0', () => {
  const sb = sandbox();
  const sid = 'sess-batch';
  const a = '01M8BATCH0000000000000000A';
  const b = '01M8BATCH0000000000000000B';
  const p0 = '01M8BATCH0000000000000000P';
  const running = [{ agent_id: 'child-1', state: 'running', priority: 'normal' }];
  for (let i = 0; i < 7; i += 1) running.push({ agent_id: `n${i}`, state: 'running', priority: 'normal' });
  writeConsole(sb, consoleDoc(
    [
      { task_id: a, title: 'a', state: 'open', priority: 'normal' },
      { task_id: b, title: 'b', state: 'open', priority: 'normal' },
      { task_id: p0, title: 'p', state: 'open', priority: 'P0' },
    ],
    running,
  ));
  const text = `wake\n[fill] seat=seat1 startable=3 pool_reading=ok five_hour_pct=10\nfill: ${a} 甲\nfill: ${b} 乙\nfill: ${p0} 急\n`;
  const tp = transcriptWith(sb, text);
  markStarted(sb, sid, 'child-1');
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1', transcript_path: tp }, seatEnv(sb));
  const pending = published(sb, sid);
  assert.deepEqual(pending.fill_ids, [a, p0]);
  assert.equal(pending.deficit, 2);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('win32 pressure at the hook uses the injected probe and fails open low', () => {
  const sid = 'sess-win';
  const fail = sandbox();
  const probeFail = path.join(fail.root, 'probe.sh');
  fs.writeFileSync(probeFail, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  writeConsole(fail, consoleDoc(
    [{ task_id: TASK, title: '可開', state: 'open' }],
    [{ agent_id: 'child-1', state: 'running' }],
  ));
  markStarted(fail, sid, 'child-1');
  const failed = run(fail, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, {
    AUTOPILOT_SEAT_DISPATCH: 'on',
    AUTOPILOT_SEAT_DISPATCH_PLATFORM: 'win32',
    AUTOPILOT_SEAT_DISPATCH_WIN_PROBE: probeFail,
  });
  assert.match(failed.stderr, /fail-open low/);
  assert.equal(published(fail, sid).task_id, TASK);

  const hot = sandbox();
  const probeHot = path.join(hot.root, 'probe.sh');
  fs.writeFileSync(probeHot, '#!/bin/sh\necho "96 50"\n', { mode: 0o755 });
  const running = [{ agent_id: 'child-1', state: 'running', priority: 'normal' }];
  for (let i = 0; i < 7; i += 1) running.push({ agent_id: `n${i}`, state: 'running', priority: 'normal', started_ms: i });
  writeConsole(hot, consoleDoc([{ task_id: TASK, title: '可開', state: 'open' }], running));
  markStarted(hot, sid, 'child-1');
  run(hot, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, {
    AUTOPILOT_SEAT_DISPATCH: 'on',
    AUTOPILOT_SEAT_DISPATCH_PLATFORM: 'win32',
    AUTOPILOT_SEAT_DISPATCH_WIN_PROBE: probeHot,
  });
  assert.equal(fs.existsSync(pendingFile(hot, sid)) || hints(hot, sid).length > 0, false);
  fs.rmSync(fail.root, { recursive: true, force: true });
  fs.rmSync(hot.root, { recursive: true, force: true });
});

test('unrelated SubagentStop does not refresh another agent heartbeat', () => {
  const sb = sandbox();
  const sid = 'sess-silent-lease';
  const state = path.join(sb.root, 'fleet-state');
  const t0 = Date.now() - 6 * 60 * 1000;
  fs.mkdirSync(path.join(state, 'lease-heartbeat'), { recursive: true });
  fs.writeFileSync(path.join(state, 'lease-heartbeat', 'claude-A'), `${t0}\n`);
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: 'x', state: 'open' }],
    [{ agent_id: 'child-1', state: 'running' }],
  ));
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, {
    ...seatEnv(sb),
    AUTOPILOT_FLEET_STATE_DIR: state,
  });
  assert.equal(Number(fs.readFileSync(path.join(state, 'lease-heartbeat', 'claude-A'), 'utf8')), t0);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

// 01M914XN50: hub slow (tasks --all fails) on UserPromptSubmit still names the floor list, marked unverified.
// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

// Review 01M9509FMS: the floor read stays live even with the read cache on, so a seat that just claimed or
// started a task never acts on the pre-write floor for the cache TTL.
// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

// Fill order for the tasks the refill line names: priority, then fan_in, then created_at (hub row fields).
const PRIO = (n) => `01M8PRIORDER${String(n).padStart(13, '0')}`;
function orderedNudge(rows) {
  const sb = sandbox();
  const floor = seatFloor(sb, {
    startable: rows.length,
    startable_tasks: rows.map((r) => ({ task_id: r.id, title: `t-${r.id.slice(-2)}`, budget_capped: false })),
  });
  const tasks = tasksFile(sb, rows.map((r) => ({
    task_id: r.id, title: 't', state: 'queued', waiting_on: null, priority: r.p, fan_in: r.f, created_at: r.c,
  })));
  const out = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-prio' }, { FLOOR_JSON: floor, TASKS_JSON: tasks });
  const stop = run(sb, { hook_event_name: 'Stop', session_id: 'sess-prio-stop' }, { FLOOR_JSON: floor, TASKS_JSON: tasks });
  fs.rmSync(sb.root, { recursive: true, force: true });
  const text = JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
  const reason = JSON.parse(stop.stdout).reason;
  const ids = (s) => [...s.matchAll(/01M8PRIORDER\d{13}/g)].map((m) => m[0]);
  return { text, reason, nudgeIds: ids(text), stopIds: ids(reason) };
}

// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

// 01M914XN50FWCKTWYMRAPPCP5D: fill paths cap at min(startable, 8), live hub key names, shrink advisory.
const CAPID = (n) => `01M8CAPFILL${String(n).padStart(15, '0')}`;
function capRows(count, extra = () => ({})) {
  return Array.from({ length: count }, (_, i) => ({ task_id: CAPID(i), title: `cap-${i}`, ...extra(i) }));
}
function capRun(count, runningN, sid, hubExtra) {
  const sb = sandbox();
  const floor = seatFloor(sb, { startable: count, startable_tasks: capRows(count, () => ({ budget_capped: false })) });
  const tasks = tasksFile(sb, capRows(count, (i) => ({ state: 'queued', waiting_on: null, ...(hubExtra ? hubExtra(i) : {}) })));
  for (let i = 0; i < runningN; i += 1) liveChild(sb, sid, `c${i}`);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  const prompt = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: sid }, env);
  const stop = run(sb, { hook_event_name: 'Stop', session_id: sid }, env);
  fs.rmSync(sb.root, { recursive: true, force: true });
  return { prompt, stop };
}

// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

// Review of a9cb6d5314: a holder carrying the session generation (addr@gen) is still this seat.
// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

// 01M955381X: floor-sourced list (hub read timed out) must drop tasks local records show terminal, and never block Stop.
// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

// Hook-slim: SubagentStop reads local console cache only (zero fleet processes), records suggested only after acceptance,
// and keeps child start/end outbox-ordered.
test('SubagentStop reads cached --seat-view without starting any fleet process', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-1', state: 'running' }], 1));
  markStarted(sb, 'sess-sv', 'child-1');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-sv', agent_id: 'child-1' }, { AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(sb.argvLog), false, 'SubagentStop must start no fleet process');
  assert.equal(published(sb, 'sess-sv').task_id, TASK);
  assert.equal(hints(sb, 'sess-sv').length, 1);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('SubagentStop falls back to cached plain console --json when --seat-view cache is absent (zero fleet processes)', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-1', state: 'running' }], 1), { full: true });
  markStarted(sb, 'sess-full', 'child-1');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-full', agent_id: 'child-1' }, { AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' });
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(sb.argvLog), false, 'fallback reads local cache only');
  assert.equal(published(sb, 'sess-full').task_id, TASK);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('SubagentStop local --seat-view cache is isolated per seat and ignores expired (>60s) entries', async () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 't', state: 'open' }], [{ agent_id: 'c1', state: 'running' }], 1));
  const quiet = { AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' };
  markStarted(sb, 'sess-other-seat', 'c1');
  const other = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-other-seat', agent_id: 'c1' }, { ...quiet, FLEET_ADDRESS: 'ns/c/seat2' });
  assert.equal(other.status, 0);
  assert.equal(hints(sb, 'sess-other-seat').length, 0);
  assert.match(fs.readFileSync(path.join(path.dirname(pendingFile(sb, 'sess-other-seat')), 'audit.jsonl'), 'utf8'), /console cache_miss/);

  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'stale', state: 'open' }], [{ agent_id: 'c2', state: 'running' }], 1), { ageMs: 65000 });
  markStarted(sb, 'sess-stale-cache', 'c2');
  const stale = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-stale-cache', agent_id: 'c2' }, quiet);
  assert.equal(stale.status, 0);
  assert.equal(hints(sb, 'sess-stale-cache').length, 0);
  assert.match(fs.readFileSync(path.join(path.dirname(pendingFile(sb, 'sess-stale-cache')), 'audit.jsonl'), 'utf8'), /console cache_miss/);
  // Both misses are left to the background refresh, which only ever reads the console.
  const due = (sid) => path.join(path.dirname(pendingFile(sb, sid)), 'refill-due.json');
  assert.equal(await until(() => !fs.existsSync(due('sess-other-seat')) && !fs.existsSync(due('sess-stale-cache'))), true);
  for (const line of fs.readFileSync(sb.argvLog, 'utf8').trim().split('\n')) assert.match(line, /^console /);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('SubagentStop without a cached seat address skips without spawning whoami', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 't', state: 'open' }], [{ agent_id: 'c1', state: 'running' }], 1));
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-no-addr', agent_id: 'c1' }, { FLEET_ADDRESS: '', CLAUDE_CODE_SESSION_ID: 'sess-no-addr', AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' });
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(sb.argvLog), false, 'no whoami or console spawn');
  assert.match(fs.readFileSync(path.join(path.dirname(pendingFile(sb, 'sess-no-addr')), 'audit.jsonl'), 'utf8'), /subagent-stop skipped address not cached/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('SubagentStop records a hint as suggested only after the advisory sink accepts it', () => {
  const sb = sandbox();
  const sid = 'sess-sink-reject';
  const dir = path.dirname(pendingFile(sb, sid));
  const quiet = { AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' };
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '被拒不該記成已提示', state: 'open' }], [{ agent_id: 'c1', state: 'running' }], 1));
  // Block advisory-queue directory creation with a regular file so tri-state.hint() returns 'skipped'.
  const blocker = path.join(sb.live, 'advisory-queue');
  fs.writeFileSync(blocker, 'not-a-dir');
  markStarted(sb, sid, 'c1');
  const rejected = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'c1' }, quiet);
  assert.equal(rejected.status, 0);
  const rows = fs.readFileSync(path.join(dir, 'delivered.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows[0].sent, false, 'sink rejected the hint');
  assert.equal(fs.existsSync(path.join(dir, 'suggested.json')), false, 'rejected hint must not be recorded in suggested.json');
  assert.equal(fs.existsSync(path.join(dir, `sent-${TASK}`)), false, 'rejected hint must release its reservation');
  assert.equal(fs.existsSync(path.join(dir, 'delivered.json')), false, 'rejected hint must not write delivered.json');
  // Once the sink is writable, the next SubagentStop delivers and records it.
  fs.unlinkSync(blocker);
  markStarted(sb, sid, 'c1');
  const accepted = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'c1' }, quiet);
  assert.equal(accepted.status, 0);
  assert.equal(hints(sb, sid).length, 1);
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'suggested.json'), 'utf8')).ids[TASK], 'accepted hint is recorded in suggested.json');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'delivered.json'), 'utf8')).task_id, TASK);
  assert.equal(fs.existsSync(sb.argvLog), false, 'still zero fleet processes');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('SubagentStop does not bypass the write outbox with a sync child end when enqueue fails', () => {
  const sb = sandbox();
  const sid = 'sess-ob-fail';
  writeConsole(sb, consoleDoc([], [{ agent_id: 'c1', state: 'running' }], 0));
  // Make outbox.jsonl a directory so enqueue fails (seat dir: stateDir/fleet-write-outbox/<seat>; no FLEET_SEAT -> _noseat).
  fs.mkdirSync(path.join(sb.state, 'fleet-write-outbox', '_noseat', 'outbox.jsonl'), { recursive: true });
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'c1' }, { AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' });
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(sb.argvLog), false, 'failed outbox enqueue must not sync-spawn child end and overtake child start');
  assert.match(fs.readFileSync(path.join(path.dirname(pendingFile(sb, sid)), 'audit.jsonl'), 'utf8'), /child-end not queued/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

function bgPayload(sb, sid, agentId, tasks, transcriptText) {
  const tr = path.join(sb.root, `${agentId}.jsonl`);
  fs.writeFileSync(tr, transcriptText);
  return { hook_event_name: 'SubagentStop', session_id: sid, agent_id: agentId, agent_transcript_path: tr, background_tasks: tasks };
}

test('own background work still running: no child end, no refill, audit skip background_alive', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [], 0));
  const tasks = [
    { id: 'child-bg', type: 'subagent', status: 'running', description: 'self' },
    { id: 'bvuzqc6ws', type: 'shell', status: 'running', description: 'sleep', command: 'sleep 40' },
  ];
  const r = run(sb, bgPayload(sb, 'sess-bg1', 'child-bg', tasks, '{"tool_result":"Command running in background with ID: bvuzqc6ws"}\n'));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  const argv = fs.existsSync(sb.argvLog) ? fs.readFileSync(sb.argvLog, 'utf8') : '';
  assert.doesNotMatch(argv, /child end/);
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-bg1')) || hints(sb, 'sess-bg1').length > 0, false);
  const audit = fs.readFileSync(path.join(path.dirname(pendingFile(sb, 'sess-bg1')), 'audit.jsonl'), 'utf8');
  assert.match(audit, /"decision":"skip","reason":"background_alive"/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('background task of someone else (id absent from this agent transcript): behaves as before', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-fin', state: 'running' }], 1));
  const tasks = [
    { id: 'child-fin', type: 'subagent', status: 'running', description: 'self' },
    { id: 'zzparentshell', type: 'shell', status: 'running', description: 'parent shell' },
  ];
  markStarted(sb, 'sess-bg2', 'child-fin');
  const r = run(sb, bgPayload(sb, 'sess-bg2', 'child-fin', tasks, '{"tool_result":"all done"}\n'));
  assert.equal(r.status, 0);
  assert.match(fs.readFileSync(sb.argvLog, 'utf8'), /child end .*--child child-fin .*--status ok/);
  assert.equal(published(sb, 'sess-bg2').task_id, TASK);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('own background id launched >8 MB before the transcript end is still found (01M96N3SFM)', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [], 0));
  const tasks = [
    { id: 'child-long', type: 'subagent', status: 'running', description: 'self' },
    { id: 'bgate9mb', type: 'shell', status: 'running', description: 'gate', command: 'gate' },
  ];
  const text = '{"tool_result":"Command running in background with ID: bgate9mb"}\n' + 'x'.repeat(9 * 1024 * 1024) + '\n';
  const r = run(sb, bgPayload(sb, 'sess-bg3', 'child-long', tasks, text));
  assert.equal(r.status, 0);
  const argv = fs.existsSync(sb.argvLog) ? fs.readFileSync(sb.argvLog, 'utf8') : '';
  assert.doesNotMatch(argv, /child end/);
  const audit = fs.readFileSync(path.join(path.dirname(pendingFile(sb, 'sess-bg3')), 'audit.jsonl'), 'utf8');
  assert.match(audit, /"reason":"background_alive"/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('own background task with a non-running, unfinished status (pending) counts as alive', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [], 0));
  const tasks = [
    { id: 'child-pend', type: 'subagent', status: 'running', description: 'self' },
    { id: 'mon7pend', type: 'monitor', status: 'pending', description: 'watch' },
  ];
  const r = run(sb, bgPayload(sb, 'sess-bg4', 'child-pend', tasks, '{"tool_result":"Monitor started: mon7pend"}\n'));
  assert.equal(r.status, 0);
  const argv = fs.existsSync(sb.argvLog) ? fs.readFileSync(sb.argvLog, 'utf8') : '';
  assert.doesNotMatch(argv, /child end/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('own background task already completed: child end is sent and recorded in child-end.jsonl', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-done', state: 'running' }], 1));
  const tasks = [
    { id: 'child-done', type: 'subagent', status: 'running', description: 'self' },
    { id: 'bdone1', type: 'shell', status: 'completed', description: 'gate' },
  ];
  const r = run(sb, bgPayload(sb, 'sess-bg5', 'child-done', tasks, '{"tool_result":"Command running in background with ID: bdone1"}\n'));
  assert.equal(r.status, 0);
  assert.match(fs.readFileSync(sb.argvLog, 'utf8'), /child end .*--child child-done/);
  const row = JSON.parse(fs.readFileSync(path.join(path.dirname(pendingFile(sb, 'sess-bg5')), 'child-end.jsonl'), 'utf8').trim());
  assert.deepEqual([row.agent_id, row.bg, row.transcript], ['child-done', [['bdone1', 'shell', 'completed']], true]);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// ---- subagent stop wake filter (Fleet-Task 01MAXF9Z2NBFTW2A8BVNQBMEDT) ----
// "Wakes" are counted as advisory-queue hints for the parent session: the only model-facing channel a
// SubagentStop hook can still drive after the stop (its stdout is subagent-scoped). Background-alive stops
// must queue 0; a [要處理] first line must queue 1.

function wakeRows(sb) {
  const f = path.join(sb.root, 'wake-log.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

function wakeStop(sb, sid, agentId, payload, extra) {
  return run(sb, {
    hook_event_name: 'SubagentStop',
    session_id: sid,
    agent_id: agentId,
    last_assistant_message: payload.last_assistant_message,
    background_tasks: payload.background_tasks,
    agent_transcript_path: payload.agent_transcript_path,
  }, { AUTOPILOT_WAKE_LOG: path.join(sb.root, 'wake-log.jsonl'), ...extra });
}

test('subagent stop with own background work still running wakes the main line 0 times', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-w0', state: 'running' }], 1));
  const tr = path.join(sb.root, 'child-w0.jsonl');
  fs.writeFileSync(tr, '{"tool_result":"Command running in background with ID: bgsleep1"}\n');
  markStarted(sb, 'sess-w0', 'child-w0');
  const r = wakeStop(sb, 'sess-w0', 'child-w0', {
    background_tasks: [
      { id: 'child-w0', type: 'subagent', status: 'running' },
      { id: 'bgsleep1', type: 'shell', status: 'running', description: 'sleep 40' },
    ],
    agent_transcript_path: tr,
    last_assistant_message: '背景任務還在跑。',
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(hints(sb, 'sess-w0').length, 0, 'no advisory hint queued for the parent session');
  assert.equal(wakeRows(sb).filter((row) => row.hook === 'subagent-refill' && row.kind === 'subagent_stop').length, 0);
  assert.equal(wakeRows(sb).filter((row) => row.hook === 'subagent-refill' && row.kind === 'subagent_stop_background_alive').length, 1);
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-w0')), false);
  const argv = fs.existsSync(sb.argvLog) ? fs.readFileSync(sb.argvLog, 'utf8') : '';
  assert.doesNotMatch(argv, /child end/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('subagent stop with [要處理] first line wakes the main line exactly once', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], [{ agent_id: 'child-w1', state: 'running' }], 1));
  markStarted(sb, 'sess-w1', 'child-w1');
  const r = wakeStop(sb, 'sess-w1', 'child-w1', {
    background_tasks: [],
    last_assistant_message: '[要處理] 需要主線決定是否合併。',
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  const hs = hints(sb, 'sess-w1');
  assert.equal(hs.length, 1);
  assert.match(hs[0], /\[要處理\]/);
  const rows = wakeRows(sb).filter((row) => row.hook === 'subagent-refill' && row.kind === 'subagent_stop');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].why, 'needs_action');
  // The wake is queued after the stop's bookkeeping: the child end still goes out.
  assert.match(fs.readFileSync(sb.argvLog, 'utf8'), /child end .*--child child-w1/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('subagent stop with [要處理] first line wakes even when the refill-hint opt-in is disabled', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], [{ agent_id: 'child-w1off', state: 'running' }], 1));
  markStarted(sb, 'sess-w1off', 'child-w1off');
  const r = wakeStop(sb, 'sess-w1off', 'child-w1off', {
    background_tasks: [],
    last_assistant_message: '[要處理] 需要主線決定是否合併。',
  }, { AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT: '' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  const hs = hints(sb, 'sess-w1off');
  assert.equal(hs.length, 1, 'the [要處理] wake is independent of the subagent-refill-hint opt-in');
  assert.match(hs[0], /\[要處理\]/);
  const rows = wakeRows(sb).filter((row) => row.hook === 'subagent-refill' && row.kind === 'subagent_stop');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].why, 'needs_action');
  // Bookkeeping still runs before the wake: the child end still goes out.
  assert.match(fs.readFileSync(sb.argvLog, 'utf8'), /child end .*--child child-w1off/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('subagent stop with [要處理] first line wakes the main line even without a cached owner address', () => {
  const sb = sandbox();
  markStarted(sb, 'sess-w1addr', 'child-w1addr');
  const r = wakeStop(sb, 'sess-w1addr', 'child-w1addr', {
    background_tasks: [],
    last_assistant_message: '[要處理] 需要主線決定是否合併。',
  }, { FLEET_ADDRESS: '' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  const hs = hints(sb, 'sess-w1addr');
  assert.equal(hs.length, 1, 'the [要處理] wake is independent of the owner-address cache');
  assert.match(hs[0], /\[要處理\]/);
  const rows = wakeRows(sb).filter((row) => row.hook === 'subagent-refill' && row.kind === 'subagent_stop');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].why, 'needs_action');
  assert.equal(fs.existsSync(sb.argvLog), false, 'no fleet process is spawned to look the address up');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('[要處理] stop with a pending refill and a queued pressure stop wakes the main line only with the action hint', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-w5', state: 'running' }], 1));
  markStarted(sb, 'sess-w5', 'child-w5');
  const dir = path.dirname(pendingFile(sb, 'sess-w5'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Leftovers of earlier stops: a pending refill and a queued pressure stop. Delivering either here would
  // queue a second wake for this stop — the [要處理] action hint is the only wake it may queue.
  fs.writeFileSync(path.join(dir, 'pending.json'), `${JSON.stringify({ task_id: TASK, at_ms: Date.now() })}\n`);
  fs.writeFileSync(path.join(dir, 'pressure-stop-queue.json'), JSON.stringify({ ids: ['child-old'], throughMinute: 7, at_ms: Date.now() }));
  const r = wakeStop(sb, 'sess-w5', 'child-w5', {
    background_tasks: [],
    last_assistant_message: '[要處理] 需要主線決定是否合併。',
  });
  assert.equal(r.status, 0);
  const hs = hints(sb, 'sess-w5');
  assert.equal(hs.length, 1, 'only the action hint wakes the parent for this stop');
  assert.match(hs[0], /\[要處理\]/);
  assert.ok(fs.existsSync(pendingFile(sb, 'sess-w5')), 'the pending refill stays for the parent\'s next Agent/Task launch');
  assert.ok(fs.existsSync(path.join(dir, 'pressure-stop-queue.json')), 'the queued pressure stop stays for the parent\'s next Agent/Task launch');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('subagent stop without [要處理] and no background work wakes the main line 0 times', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], [{ agent_id: 'child-w2', state: 'running' }], 1));
  markStarted(sb, 'sess-w2', 'child-w2');
  const r = wakeStop(sb, 'sess-w2', 'child-w2', {
    background_tasks: [],
    last_assistant_message: '交件完成，驗收已通過。',
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(hints(sb, 'sess-w2').length, 0);
  assert.equal(wakeRows(sb).filter((row) => row.hook === 'subagent-refill' && row.kind === 'subagent_stop').length, 0);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('[要處理] on a later line does not wake; background-alive overrides a [要處理] first line', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], [{ agent_id: 'child-w3', state: 'running' }], 1));
  markStarted(sb, 'sess-w3', 'child-w3');
  const r = wakeStop(sb, 'sess-w3', 'child-w3', {
    background_tasks: [],
    last_assistant_message: '先報告結果。\n[要處理] 後續需要決定。',
  });
  assert.equal(r.status, 0);
  assert.equal(hints(sb, 'sess-w3').length, 0);
  const tr = path.join(sb.root, 'child-w4.jsonl');
  fs.writeFileSync(tr, '{"tool_result":"Command running in background with ID: bgw4"}\n');
  markStarted(sb, 'sess-w4', 'child-w4');
  const r2 = wakeStop(sb, 'sess-w4', 'child-w4', {
    background_tasks: [
      { id: 'child-w4', type: 'subagent', status: 'running' },
      { id: 'bgw4', type: 'shell', status: 'running' },
    ],
    agent_transcript_path: tr,
    last_assistant_message: '[要處理] 還在跑背景任務。',
  });
  assert.equal(r2.status, 0);
  assert.equal(hints(sb, 'sess-w4').length, 0);
  assert.equal(wakeRows(sb).filter((row) => row.hook === 'subagent-refill' && row.kind === 'subagent_stop_background_alive').length, 1);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// ---- wake-digest: decision-free nudges merge into one per window (Fleet-Task 01M97S9202ZGTMHRS3VJWVZ209) ----

function digestTurn(sb, extra = {}, tasks) {
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 2, queued: 2, productive: 0 }] });
  const t = tasksFile(sb, tasks || [
    { task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null },
    { task_id: FILL_B, title: '第二張', state: 'running', waiting_on: '' },
  ]);
  return run(sb, { hook_event_name: 'Stop', session_id: 'sess-digest', stop_hook_active: false }, {
    FLOOR_JSON: floor, TASKS_JSON: t, AUTOPILOT_WAKE_DIGEST: '', AUTOPILOT_WAKE_LOG: path.join(sb.root, 'wake-log.jsonl'), ...extra,
  });
}

function wakeKinds(sb) {
  const f = path.join(sb.root, 'wake-log.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).kind) : [];
}

// (tests of the removed Stop / UserPromptSubmit / PostToolUse events were deleted here: hook-slim C3)

// ---- hub offline: digest, escalation, honest retry wording (fix/refill-hub-offline) ----
function hubDownSeat(sb) {
  return seatFloor(sb, {
    startable: 1,
    startable_tasks: [{ task_id: '01M8HUBDOWN00000000000001', title: '可開', budget_capped: false }],
  });
}

function hubDownEnv(sb, extra = {}) {
  return { FLOOR_JSON: hubDownSeat(sb), TASKS_RC: '2', AUTOPILOT_WAKE_DIGEST: 'on', AUTOPILOT_WAKE_LOG: 'off', ...extra };
}

function expireWindow(sb, sid) {
  const f = path.join(sb.live, 'subagent-refill', sid, 'wake-digest.json');
  const st = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const k of Object.keys(st)) st[k].at = 0;
  fs.writeFileSync(f, JSON.stringify(st));
  const u = path.join(sb.live, 'subagent-refill', sid, 'hub-unknown.json');
  if (fs.existsSync(u)) fs.writeFileSync(u, JSON.stringify({ ...JSON.parse(fs.readFileSync(u, 'utf8')), lastAt: 1 }));
}

function stopDown(sb, sid, extra) {
  return run(sb, { hook_event_name: 'Stop', session_id: sid }, hubDownEnv(sb, extra));
}

function promptDown(sb, sid, extra) {
  return run(sb, { hook_event_name: 'UserPromptSubmit', session_id: sid }, hubDownEnv(sb, extra));
}

function promptText(r) {
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}


// ---- hook-slim C3 (PM ruling 01M99DS50K): only PreToolUse(Agent|Task), SubagentStart and SubagentStop ----
test('C3 wiring: hooks.json registers subagent-refill directly (Tier A) on PreToolUse/SubagentStop, via subagent-start-chain on SubagentStart, and opt-in-manifest leaves subagent-refill-hint out of opt_in_sub_stems', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8')).hooks;
  const where = [];
  for (const [event, groups] of Object.entries(cfg)) {
    for (const g of groups) for (const h of g.hooks || []) if (/\/hooks\/subagent-refill\.js$/.test(h.command || '')) where.push(`${event}:${g.matcher || ''}`);
  }
  assert.deepEqual(where.sort(), ['PreToolUse:Task|Agent|mcp__fleet__dispatch', 'SubagentStop:'].sort());
  const startCmds = cfg.SubagentStart.flatMap((g) => g.hooks.map((h) => h.command || ''));
  assert.ok(startCmds.some((c) => c.includes('/hooks/subagent-start-chain.js')), 'SubagentStart runs through the folded chain');
  assert.deepEqual(require('./subagent-start-chain.js').MEMBERS.map((m) => m.stem), ['awaiting-owner', 'subagent-refill', 'lease-progress-emit', 'knowledge-start']);
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'opt-in-manifest.json'), 'utf8'));
  assert.equal(manifest.opt_in.includes('subagent-refill'), false, 'subagent-refill itself stays Tier A default-on');
  assert.equal('subagent-refill-hint' in (manifest.opt_in_sub_stems || {}), false, 'subagent-refill-hint is default-on and no longer an opt-in sub-stem');
});

test('C3: Stop, UserPromptSubmit and PostToolUse are no-ops: no fleet process, no output, a pending file is left alone', () => {
  const sb = sandbox();
  const dir = path.dirname(pendingFile(sb, 'sess-noop'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(pendingFile(sb, 'sess-noop'), JSON.stringify({ task_id: TASK, title: 't', deficit: 1, at_ms: Date.now() }));
  fs.writeFileSync(path.join(sb.root, 'floor.json'), JSON.stringify({ seats: [{ seat: ADDRESS, startable: 3, startable_tasks: [{ task_id: TASK, title: 't', budget_capped: false }] }] }));
  for (const ev of ['Stop', 'UserPromptSubmit', 'PostToolUse']) {
    const r = run(sb, { hook_event_name: ev, session_id: 'sess-noop', tool_name: 'Bash', prompt: 'x' }, { FLOOR_JSON: path.join(sb.root, 'floor.json') });
    assert.equal(r.status, 0, ev);
    assert.equal(r.stdout, '', `${ev} writes nothing (never a Stop block)`);
  }
  assert.equal(fs.existsSync(sb.argvLog), false, 'no fleet process was started');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-noop')), true);
  assert.deepEqual(hints(sb, 'sess-noop'), []);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('C3: SubagentStop delivers the refill at once as a hint in the parent session advisory queue, stdout stays empty', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-1', state: 'running' }], 1));
  markStarted(sb, 'sess-h', 'child-1');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-h', agent_id: 'child-1' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  const got = hints(sb, 'sess-h');
  assert.equal(got.length, 1);
  assert.match(got[0], new RegExp(`^\\[可開工提醒\\] 子代理上限 8，只為可開工的工作開，不補滿，沒有每回合補單閘。 候選單 ${TASK}（補下一條）。新子代理的 brief 開頭帶 Fleet-Task: ${TASK}。`));
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-h')), false, 'the pending record was consumed by the delivery');
  const dir = path.dirname(pendingFile(sb, 'sess-h'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'delivered.json'), 'utf8')).task_id, TASK);
  const row = JSON.parse(fs.readFileSync(path.join(dir, 'delivered.jsonl'), 'utf8').trim());
  assert.equal(row.event, 'SubagentStop');
  assert.equal(row.sent, true);
  // The same task is not named twice inside the 10-minute window.
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-2', state: 'running' }], 1));
  markStarted(sb, 'sess-h', 'child-2');
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-h', agent_id: 'child-2' });
  assert.equal(hints(sb, 'sess-h').length, 1);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('C3: PreToolUse(Agent) hands over a leftover pending refill and a queued pressure stop in one additionalContext', () => {
  const sb = sandbox();
  const dir = path.dirname(pendingFile(sb, 'sess-pre'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(pendingFile(sb, 'sess-pre'), JSON.stringify({ task_id: TASK, title: '留下的', deficit: 1, at_ms: Date.now() }));
  fs.writeFileSync(path.join(dir, 'pressure-stop-queue.json'), JSON.stringify({ ids: ['child-9'], throughMinute: 1, at_ms: Date.now() }));
  const r = run(sb, { hook_event_name: 'PreToolUse', session_id: 'sess-pre', tool_name: 'Agent', tool_use_id: 'tu-1', tool_input: { prompt: 'no id here' } });
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.decision, undefined);
  assert.match(out.hookSpecificOutput.additionalContext, new RegExp(`候選單 ${TASK}`));
  assert.match(out.hookSpecificOutput.additionalContext, /請停止 subagent child-9（最晚開工的非 P0）/);
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-pre')), false);
  assert.equal(fs.existsSync(path.join(dir, 'pressure-stop-queue.json')), false);
  assert.equal(fs.existsSync(sb.argvLog), false, 'delivery reads local files only');
  // A subagent's own PreToolUse, or another tool, delivers nothing.
  fs.writeFileSync(pendingFile(sb, 'sess-pre'), JSON.stringify({ task_id: '01REFILLTASK00000000000002', title: 'x', deficit: 1, at_ms: Date.now() }));
  assert.equal(run(sb, { hook_event_name: 'PreToolUse', session_id: 'sess-pre', tool_name: 'Agent', agent_id: 'child-3', tool_input: { prompt: 'p' } }).stdout, '');
  assert.equal(run(sb, { hook_event_name: 'PreToolUse', session_id: 'sess-pre', tool_name: 'Bash', tool_input: { command: 'ls' } }).stdout, '');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-pre')), true);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

function outboxRows(sb) {
  try {
    return fs.readFileSync(path.join(sb.state, 'fleet-write-outbox', '_noseat', 'outbox.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}
test('C3: SubagentStart starts no fleet process: child start is queued in the write outbox, child end follows it in order', () => {
  const sb = sandbox();
  const quiet = { AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' }; // queue only; no drainer in the test
  run(sb, { hook_event_name: 'PreToolUse', session_id: 'sess-ob', tool_name: 'Agent', tool_use_id: 'tu-ob', tool_input: { prompt: `Fleet-Task: ${BRIEF_TASK}\nwork` } }, quiet);
  const started = run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-ob', agent_id: 'child-ob', tool_use_id: 'tu-ob' }, quiet);
  assert.equal(started.status, 0);
  assert.equal(started.stdout, '');
  assert.equal(fs.existsSync(sb.argvLog), false, 'SubagentStart must not start a fleet process');
  let rows = outboxRows(sb);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].argv.slice(0, 8), ['child', 'start', '--seat', ADDRESS, '--session', 'sess-ob', '--child', 'child-ob']);
  assert.ok(rows[0].argv.includes(BRIEF_TASK));
  writeConsole(sb, consoleDoc([], [], 0));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-ob', agent_id: 'child-ob' }, quiet);
  rows = outboxRows(sb);
  assert.deepEqual(rows.map((r) => r.argv.slice(0, 2).join(' ')), ['child start', 'child end']);
  assert.equal(fs.existsSync(sb.argvLog), false, 'neither SubagentStart nor SubagentStop starts a fleet process');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('C3: SubagentStart without a cached seat address spawns nothing (no whoami) and writes one audit line', () => {
  const sb = sandbox();
  const noAddr = { FLEET_ADDRESS: '', AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0', CLAUDE_CODE_SESSION_ID: 'sess-na' };
  run(sb, { hook_event_name: 'PreToolUse', session_id: 'sess-na', tool_name: 'Agent', tool_use_id: 'tu-na', tool_input: { prompt: `Fleet-Task: ${BRIEF_TASK}\nwork` } }, noAddr);
  const r = run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-na', agent_id: 'child-na', tool_use_id: 'tu-na' }, noAddr);
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(sb.argvLog), false, 'no whoami, no child start');
  assert.equal(outboxRows(sb).length, 0);
  assert.match(fs.readFileSync(path.join(path.dirname(pendingFile(sb, 'sess-na')), 'audit.jsonl'), 'utf8'), /child-start skipped address not cached/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('subagent-refill-hint OFF (explicit): child start/end and Fleet-Task registration still run, but no refill hint or PreToolUse additionalContext is produced', () => {
  const sb = sandbox();
  const sid = 'sess-hint-off';
  const offEnv = { AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT: '0', AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' };
  const dir = path.dirname(pendingFile(sb, sid));
  fs.mkdirSync(dir, { recursive: true });
  // Pre-seed leftover pending refill and pressure stop queue; PreToolUse must NOT deliver them while hint is off.
  fs.writeFileSync(pendingFile(sb, sid), JSON.stringify({ task_id: TASK, title: '留下的', deficit: 1, at_ms: Date.now() }));
  fs.writeFileSync(path.join(dir, 'pressure-stop-queue.json'), JSON.stringify({ ids: ['child-9'], throughMinute: 1, at_ms: Date.now() }));
  const pre = run(sb, { hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Agent', tool_use_id: 'tu-off', tool_input: { prompt: `Fleet-Task: ${BRIEF_TASK}\nwork` } }, offEnv);
  assert.equal(pre.status, 0);
  assert.equal(pre.stdout, '', 'PreToolUse must not emit refill/pressure additionalContext when subagent-refill-hint is off');
  assert.equal(fs.existsSync(pendingFile(sb, sid)), true, 'leftover pending.json is untouched when hint is off');
  assert.equal(fs.existsSync(path.join(dir, 'pressure-stop-queue.json')), true, 'pressure-stop-queue.json is untouched when hint is off');

  const start = run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-off', tool_use_id: 'tu-off' }, offEnv);
  assert.equal(start.status, 0);
  assert.equal(start.stdout, '');

  // Remove pre-seeded files before SubagentStop so we can verify SubagentStop writes neither pending.json nor advisory hints.
  fs.unlinkSync(pendingFile(sb, sid));
  fs.unlinkSync(path.join(dir, 'pressure-stop-queue.json'));
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-off', state: 'running' }], 1));
  const stop = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-off' }, offEnv);
  assert.equal(stop.status, 0);
  assert.equal(stop.stdout, '');

  const rows = outboxRows(sb);
  assert.deepEqual(rows.map((r) => r.argv.slice(0, 2).join(' ')), ['child start', 'child end']);
  assert.ok(rows[0].argv.includes(BRIEF_TASK), 'child start carries Fleet-Task registered at PreToolUse');
  assert.ok(rows[1].argv.includes('child-off'), 'SubagentStop still queues fleet child end');
  assert.equal(fs.existsSync(pendingFile(sb, sid)), false, 'SubagentStop must not write pending.json when hint is off');
  assert.deepEqual(hints(sb, sid), [], 'SubagentStop must not queue any refill advisory hint when hint is off');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('subagent-refill-hint ON (default): an empty env value and no config file still deliver the refill hint; config hooks.subagent-refill-hint=false turns it off', () => {
  const sb = sandbox();
  const sid = 'sess-hint-default';
  const dfltEnv = { AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT: '', AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' };

  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '預設開', state: 'open' }], [{ agent_id: 'child-dflt', state: 'running' }], 1));
  markStarted(sb, sid, 'child-dflt');
  const stop = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-dflt' }, dfltEnv);
  assert.equal(stop.status, 0);
  assert.equal(stop.stdout, '');
  assert.deepEqual(outboxRows(sb).map((r) => r.argv.slice(0, 2).join(' ')), ['child end'], 'the child end still goes out on the default path');
  const got = hints(sb, sid);
  assert.equal(got.length, 1, 'no config file and an empty env value means the refill hint is ON');
  assert.match(got[0], new RegExp(`^\\[可開工提醒\\].*候選單 ${TASK}`));
  fs.rmSync(sb.root, { recursive: true, force: true });

  // The same sandbox shape with the config file writing false: SubagentStop keeps its bookkeeping and drops the hint.
  const sb2 = sandbox();
  const sid2 = 'sess-hint-cfg-off';
  fs.mkdirSync(path.join(sb2.home, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(sb2.home, '.autopilot/config.json'), JSON.stringify({ hooks: { 'subagent-refill-hint': false } }));
  writeConsole(sb2, consoleDoc([{ task_id: TASK, title: '設定關掉', state: 'open' }], [{ agent_id: 'child-cfg-off', state: 'running' }], 1));
  markStarted(sb2, sid2, 'child-cfg-off');
  const stop2 = run(sb2, { hook_event_name: 'SubagentStop', session_id: sid2, agent_id: 'child-cfg-off' }, dfltEnv);
  assert.equal(stop2.status, 0);
  assert.equal(stop2.stdout, '');
  assert.deepEqual(outboxRows(sb2).map((r) => r.argv.slice(0, 2).join(' ')), ['child end'], 'config false only drops the hint, not the child end');
  assert.equal(fs.existsSync(pendingFile(sb2, sid2)), false, 'SubagentStop must not write pending.json when the config turns the hint off');
  assert.deepEqual(hints(sb2, sid2), [], 'config hooks.subagent-refill-hint=false suppresses the refill hint');
  fs.rmSync(sb2.root, { recursive: true, force: true });
});

test('subagent-refill-hint ON (config or env): SubagentStop queues child end AND delivers refill hint; PreToolUse delivers leftover hint', () => {
  const sb = sandbox();
  const sid = 'sess-hint-on';
  fs.mkdirSync(path.join(sb.home, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(sb.home, '.autopilot/config.json'), JSON.stringify({ hooks: { 'subagent-refill-hint': true } }));
  const cfgEnv = { AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT: '', AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' };

  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-on', state: 'running' }], 1));
  markStarted(sb, sid, 'child-on');
  const stop = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-on' }, cfgEnv);
  assert.equal(stop.status, 0);
  assert.equal(stop.stdout, '');
  const rows = outboxRows(sb);
  assert.deepEqual(rows.map((r) => r.argv.slice(0, 2).join(' ')), ['child end']);
  const got = hints(sb, sid);
  assert.equal(got.length, 1, 'config hooks.subagent-refill-hint=true restores SubagentStop refill hint');
  assert.match(got[0], new RegExp(`^\\[可開工提醒\\].*候選單 ${TASK}`));

  const dir = path.dirname(pendingFile(sb, sid));
  const task2 = '01REFILLTASK00000000000002';
  fs.writeFileSync(pendingFile(sb, sid), JSON.stringify({ task_id: task2, title: '第二張', deficit: 1, at_ms: Date.now() }));
  fs.writeFileSync(path.join(dir, 'pressure-stop-queue.json'), JSON.stringify({ ids: ['child-9'], throughMinute: 1, at_ms: Date.now() }));
  const pre = run(sb, { hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Agent', tool_use_id: 'tu-on', tool_input: { prompt: 'no id' } }, cfgEnv);
  assert.equal(pre.status, 0);
  const out = JSON.parse(pre.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, new RegExp(`候選單 ${task2}`));
  assert.match(out.hookSpecificOutput.additionalContext, /請停止 subagent child-9（最晚開工的非 P0）/);
  fs.rmSync(sb.root, { recursive: true, force: true });

  // Also verify enabling via AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT=1 without config.json.
  const sb2 = sandbox();
  const sid2 = 'sess-hint-on-env';
  writeConsole(sb2, consoleDoc([{ task_id: TASK, title: '環境變數開', state: 'open' }], [{ agent_id: 'child-env', state: 'running' }], 1));
  markStarted(sb2, sid2, 'child-env');
  const stopEnv = run(sb2, { hook_event_name: 'SubagentStop', session_id: sid2, agent_id: 'child-env' },
    { AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT: '1', AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' });
  assert.equal(stopEnv.status, 0);
  assert.deepEqual(outboxRows(sb2).map((r) => r.argv.slice(0, 2).join(' ')), ['child end']);
  assert.equal(hints(sb2, sid2).length, 1, 'env AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT=1 restores SubagentStop refill hint');
  fs.rmSync(sb2.root, { recursive: true, force: true });
});

test('狀態未知 prints once per outage and again after the hub file is cleared', () => {
  const sb = sandbox();
  process.env.AUTOPILOT_LIVE_DIR = sb.live;
  const { unknownWindowText } = require(HOOK);
  const sid = 'sess-unknown-once';
  const plain = '狀態未知（hub timeout）：可開工清單未核對';
  const first = unknownWindowText(sid, plain, 'timeout');
  assert.equal(first, plain);
  assert.ok([...first].length <= 200);
  assert.equal(unknownWindowText(sid, plain, 'timeout'), null);
  const file = path.join(sb.live, 'subagent-refill', sid, 'hub-unknown.json');
  fs.unlinkSync(file);
  assert.equal(unknownWindowText(sid, plain, 'timeout'), plain);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('escalation prints once for the same outage window', () => {
  const sb = sandbox();
  process.env.AUTOPILOT_LIVE_DIR = sb.live;
  const { unknownWindowText } = require(HOOK);
  // liveBase() is memoized on the first call in this process, which may not be sb.live.
  const { liveBase } = require('./live-session-lib.js');
  const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
  const sid = 'sess-unknown-escalate';
  const plain = '狀態未知（hub timeout）：可開工清單未核對';
  const file = path.join(liveBase(), 'subagent-refill', sanitizeSessionId(sid), 'hub-unknown.json');
  const age = () => {
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    st.lastAt = Date.now() - 60 * 60 * 1000;
    fs.writeFileSync(file, JSON.stringify(st));
  };
  assert.equal(unknownWindowText(sid, plain, 'timeout'), plain);
  age();
  // The same sentence is not printed again; the window counter still advances.
  assert.equal(unknownWindowText(sid, plain, 'timeout'), null);
  age();
  assert.match(unknownWindowText(sid, plain, 'timeout'), /請回報 PM/);
  // Same outage window, different plain text (the other hook): still one escalation line.
  assert.equal(unknownWindowText(sid, '狀態未知（hub timeout）：另一句', 'timeout'), null);
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(st.escalated, true);
  assert.equal(st.count, 3);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

test('subagent-refill-hint ON: a pending.json from 2 hours ago is deleted and not delivered; one from 1 minute ago still is', () => {
  const sb = sandbox();
  const sid = 'sess-stale-pending';
  const dir = path.dirname(pendingFile(sb, sid));
  fs.mkdirSync(dir, { recursive: true });
  const staleTask = '01REFILLTASK0000000000000S';
  const freshTask = '01REFILLTASK0000000000000F';
  const twoHours = Date.now() - 2 * 60 * 60 * 1000;
  // at_ms stays fresh so the 10-minute field check alone would still deliver; mtime is the on-disk age.
  fs.writeFileSync(pendingFile(sb, sid), JSON.stringify({ task_id: staleTask, title: '過時', deficit: 1, at_ms: Date.now() }));
  fs.utimesSync(pendingFile(sb, sid), twoHours / 1000, twoHours / 1000);
  const stale = run(sb, {
    hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Agent', tool_use_id: 'tu-stale', tool_input: { prompt: 'no id' },
  });
  assert.equal(stale.status, 0);
  assert.equal(stale.stdout, '', 'a 2-hour-old pending.json is not delivered after the hint switch is on');
  assert.equal(fs.existsSync(pendingFile(sb, sid)), false, 'a 2-hour-old pending.json is deleted');
  assert.equal(hints(sb, sid).some((text) => text.includes(staleTask)), false);

  const oneMin = Date.now() - 60 * 1000;
  fs.writeFileSync(pendingFile(sb, sid), JSON.stringify({ task_id: freshTask, title: '仍新', deficit: 1, at_ms: oneMin }));
  fs.utimesSync(pendingFile(sb, sid), oneMin / 1000, oneMin / 1000);
  const fresh = run(sb, {
    hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Agent', tool_use_id: 'tu-fresh', tool_input: { prompt: 'no id' },
  });
  assert.equal(fresh.status, 0);
  const out = JSON.parse(fresh.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, new RegExp(`候選單 ${freshTask}`));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('subagent-refill-hint off -> on: a 1-minute-old pending.json from while hint was OFF is dropped; one created AFTER turning ON is delivered', () => {
  const sb = sandbox();
  const sid = 'sess-off-to-on';
  const dir = path.dirname(pendingFile(sb, sid));
  fs.mkdirSync(dir, { recursive: true });
  const preSwitchTask = '01REFILLTASK000000000000P1';
  const postSwitchTask = '01REFILLTASK000000000000P2';
  const offEnv = { AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT: '0', AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' };
  const onEnv = { AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT: '1', AUTOPILOT_WRITE_OUTBOX: '1', AUTOPILOT_WRITE_OUTBOX_KICK: '0' };

  // Step 1: Hook runs while subagent-refill-hint is OFF, recording enabled:false in hint-switch.json.
  const whileOff = run(sb, {
    hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Agent', tool_use_id: 'tu-off-1', tool_input: { prompt: 'no id' },
  }, offEnv);
  assert.equal(whileOff.status, 0);
  assert.equal(whileOff.stdout, '');

  // Step 2: A pending.json from 1 minute ago (well inside both 10-minute and 1-hour caps) sits on disk before switch turns ON.
  const oneMinAgo = Date.now() - 60 * 1000;
  fs.writeFileSync(pendingFile(sb, sid), JSON.stringify({ task_id: preSwitchTask, title: '關閉期間殘留', deficit: 1, at_ms: oneMinAgo }));
  fs.utimesSync(pendingFile(sb, sid), oneMinAgo / 1000, oneMinAgo / 1000);

  // Step 3: Turn subagent-refill-hint ON; the pre-switch pending.json must be deleted and NOT delivered.
  const onFirst = run(sb, {
    hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Agent', tool_use_id: 'tu-on-1', tool_input: { prompt: 'no id' },
  }, onEnv);
  assert.equal(onFirst.status, 0);
  assert.equal(onFirst.stdout, '', 'pending.json originating before off->on must not be delivered');
  assert.equal(fs.existsSync(pendingFile(sb, sid)), false, 'pre-switch pending.json must be deleted');
  assert.equal(hints(sb, sid).some((text) => text.includes(preSwitchTask)), false);

  // Step 4: A fresh pending.json created AFTER opened_at_ms must still be delivered with the current rule wording.
  const afterOpen = Date.now() + 5 * 1000;
  fs.writeFileSync(pendingFile(sb, sid), JSON.stringify({ task_id: postSwitchTask, title: '開啟後新單', deficit: 1, at_ms: afterOpen }));
  fs.utimesSync(pendingFile(sb, sid), afterOpen / 1000, afterOpen / 1000);
  const onSecond = run(sb, {
    hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Agent', tool_use_id: 'tu-on-2', tool_input: { prompt: 'no id' },
  }, onEnv);
  assert.equal(onSecond.status, 0);
  const out = JSON.parse(onSecond.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, new RegExp(`子代理上限 8，只為可開工的工作開，不補滿，沒有每回合補單閘。 候選單 ${postSwitchTask}`));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// ---- refilladdr1-1224 (Fleet-Task 01MAKJQ1K6MRMN5W46026M4FH0): same member name on two hosts, owner checks, start record ----

test('refilladdr1: same member on two hosts picks the line with this full address and skips the other seat task', () => {
  const sb = sandbox();
  const sid = 'sess-same-member';
  const hostA = 'ns/hostA/foo--claude';
  const hostB = 'ns/hostB/foo--claude';
  const taskA = '01SAMEHOST0000000000000A01';
  const taskB = '01SAMEHOST0000000000000B01';
  const doc = {
    lines: [
      { line_id: 'foo--claude', lead: hostB, open: [{ task_id: taskB, title: '別席的單', state: 'open' }], ready: [] },
      { line_id: 'foo--claude', lead: hostA, open: [{ task_id: taskA, title: '自己的單', state: 'open' }], ready: [] },
    ],
    seats: [
      { seat: hostA, subagents: [{ agent_id: 'child-a', state: 'running' }] },
      { seat: hostB, subagents: [{ agent_id: 'child-b', state: 'running' }] },
    ],
  };
  writeConsole(sb, doc, { address: hostA, envAddress: hostA });
  markStarted(sb, sid, 'child-a');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-a' }, { FLEET_ADDRESS: hostA });
  assert.equal(r.status, 0);
  const pending = published(sb, sid);
  assert.equal(pending.task_id, taskA);
  const got = hints(sb, sid);
  assert.equal(got.length, 1);
  assert.match(got[0], new RegExp(taskA));
  assert.equal(got.some((text) => text.includes(taskB)), false, 'the other host seat task is not named');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('refilladdr1: a short-only line with two same-member seats is ambiguous: no hint and one audit reason', () => {
  const sb = sandbox();
  const sid = 'sess-same-ambig';
  const hostA = 'ns/hostA/foo--claude';
  const hostB = 'ns/hostB/foo--claude';
  const doc = {
    lines: [{ line_id: 'foo--claude', open: [{ task_id: TASK, title: '同名線', state: 'open' }], ready: [] }],
    seats: [
      { seat: hostA, subagents: [{ agent_id: 'child-a', state: 'running' }] },
      { seat: hostB, subagents: [{ agent_id: 'child-b', state: 'running' }] },
    ],
  };
  writeConsole(sb, doc, { address: hostA, envAddress: hostA });
  markStarted(sb, sid, 'child-a');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-a' }, { FLEET_ADDRESS: hostA });
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(pendingFile(sb, sid)) || hints(sb, sid).length > 0, false);
  const audit = fs.readFileSync(path.join(path.dirname(pendingFile(sb, sid)), 'audit.jsonl'), 'utf8');
  assert.match(audit, /console line ambiguous/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('refilladdr1: open and ready rows owned by another seat are excluded from candidates and deficit', () => {
  const sb = sandbox();
  const sid = 'sess-foreign-rows';
  const other = 'ns/hostB/foo--claude';
  const otherOpen = '01OPENOTH00000000000000001';
  const otherReady = '01READYOTH0000000000000001';
  const ownReady = '01READYOWN000000000000001';
  writeConsole(sb, consoleDoc(
    [{ task_id: otherOpen, title: '別席的 open', state: 'open', assignee_addr: other }],
    [{ agent_id: 'child-r', state: 'running' }],
    0,
    [
      { id: otherReady, title: '別席的待開工', assignee_addr: other },
      { id: ownReady, title: '自己的待開工', assignee_addr: ADDRESS },
    ],
  ));
  markStarted(sb, sid, 'child-r');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-r' });
  assert.equal(r.status, 0);
  const pending = published(sb, sid);
  assert.equal(pending.task_id, ownReady);
  assert.equal(pending.deficit, 1);
  const got = hints(sb, sid);
  assert.equal(got.some((text) => text.includes(otherOpen) || text.includes(otherReady)), false);
  assert.equal(got.length, 1);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('refilladdr1: SubagentStop without its SubagentStart record gives no hint but still queues child end', () => {
  const sb = sandbox();
  const sid = 'sess-no-start';
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '不該提示', state: 'open' }], [{ agent_id: 'child-ns', state: 'running' }], 1));
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-ns' });
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(pendingFile(sb, sid)) || hints(sb, sid).length > 0, false);
  assert.match(fs.readFileSync(sb.argvLog, 'utf8'), /child end .*--child child-ns/);
  const audit = fs.readFileSync(path.join(path.dirname(pendingFile(sb, sid)), 'audit.jsonl'), 'utf8');
  assert.match(audit, /no SubagentStart record/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('refilladdr1: SubagentStop with a real SubagentStart record still hints', () => {
  const sb = sandbox();
  const sid = 'sess-started';
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '照舊提示', state: 'open' }], [{ agent_id: 'child-s', state: 'running' }], 1));
  const start = run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-s' });
  assert.equal(start.status, 0);
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-s' });
  assert.equal(r.status, 0);
  assert.equal(published(sb, sid).task_id, TASK);
  assert.equal(hints(sb, sid).length, 1);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('refilladdr1: unsafe agent id writes no start record and gets no hint', () => {
  const sb = sandbox();
  const sid = 'sess-unsafe-id';
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '不該提示', state: 'open' }], [{ agent_id: '../escape', state: 'running' }], 1));
  const start = run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: '../escape' });
  assert.equal(start.status, 0);
  assert.equal(fs.existsSync(path.join(sb.live, 'subagent-refill', 'escape')), false);
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: '../escape' });
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(pendingFile(sb, sid)) || hints(sb, sid).length > 0, false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// ---- refilladdr2-1224 (Fleet-Task 01MAKJQ1K6MRMN5W46026M4FH0): all-line foreign owners, single-use start record, atomic record write ----

test('refilladdr2: a ticket owned by another seat on another line is excluded from tasks even when this line lists the same id without an owner', () => {
  const sb = sandbox();
  const sid = 'sess-fx-tasks';
  const hostA = 'ns/hostA/foo--claude';
  const hostB = 'ns/hostB/foo--claude';
  const foreign = '01FXOTHERLINE0000000000001';
  const own = '01FXOWN0000000000000000001';
  const doc = {
    lines: [
      { line_id: 'foo--claude', lead: hostB, open: [{ task_id: foreign, title: '別席有主的單', state: 'open', assignee_addr: hostB }], ready: [] },
      { line_id: 'foo--claude', lead: hostA, open: [{ task_id: foreign, title: '同號無主的列', state: 'open' }, { task_id: own, title: '自己的單', state: 'open' }], ready: [] },
    ],
    seats: [
      { seat: hostA, subagents: [{ agent_id: 'child-a', state: 'running' }] },
      { seat: hostB, subagents: [] },
    ],
  };
  writeConsole(sb, doc, { address: hostA, envAddress: hostA });
  markStarted(sb, sid, 'child-a');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-a' }, { FLEET_ADDRESS: hostA });
  assert.equal(r.status, 0);
  const pending = published(sb, sid);
  assert.equal(pending.task_id, own);
  assert.equal(pending.deficit, 1);
  const [a] = auditLines(sb, sid);
  assert.equal(a.candidates, 1);
  assert.equal(a.deficit, 1);
  const got = hints(sb, sid);
  assert.equal(got.length, 1);
  assert.match(got[0], new RegExp(own));
  assert.equal(got.some((text) => text.includes(foreign)), false, 'the other-seat ticket is not named');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('refilladdr2: a ready id owned by another seat on another line is excluded from ready candidates', () => {
  const sb = sandbox();
  const sid = 'sess-fx-ready';
  const hostA = 'ns/hostA/foo--claude';
  const hostB = 'ns/hostB/foo--claude';
  const foreign = '01FXREADYOTH00000000000001';
  const own = '01FXREADYOWN00000000000001';
  const doc = {
    lines: [
      { line_id: 'foo--claude', lead: hostB, open: [], ready: [{ id: foreign, title: '別席待開工', assignee_addr: hostB }] },
      { line_id: 'foo--claude', lead: hostA, open: [], ready: [{ id: foreign, title: '同號無主的 ready', assignee_addr: hostA }, { id: own, title: '自己的待開工', assignee_addr: hostA }] },
    ],
    seats: [
      { seat: hostA, subagents: [{ agent_id: 'child-b', state: 'running' }] },
      { seat: hostB, subagents: [] },
    ],
  };
  writeConsole(sb, doc, { address: hostA, envAddress: hostA });
  markStarted(sb, sid, 'child-b');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-b' }, { FLEET_ADDRESS: hostA });
  assert.equal(r.status, 0);
  const pending = published(sb, sid);
  assert.equal(pending.task_id, own);
  const [a] = auditLines(sb, sid);
  assert.equal(a.candidates, 1);
  assert.equal(a.deficit, 1);
  const got = hints(sb, sid);
  assert.equal(got.length, 1);
  assert.equal(got.some((text) => text.includes(foreign)), false, 'the other-seat ready ticket is not named');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('refilladdr2: a [fill] task owned by another seat on another line is dropped from the fill list', () => {
  const sb = sandbox();
  const sid = 'sess-fx-fill';
  const hostA = 'ns/hostA/foo--claude';
  const hostB = 'ns/hostB/foo--claude';
  const foreign = '01FXFILLOTH000000000000001';
  const own = '01FXFILLOWN000000000000001';
  const doc = {
    lines: [
      { line_id: 'foo--claude', lead: hostB, open: [{ task_id: foreign, title: '別席有主的單', state: 'open', assignee_addr: hostB }], ready: [] },
      { line_id: 'foo--claude', lead: hostA, open: [], ready: [] },
    ],
    seats: [
      { seat: hostA, subagents: [{ agent_id: 'child-c', state: 'running' }] },
      { seat: hostB, subagents: [] },
    ],
  };
  writeConsole(sb, doc, { address: hostA, envAddress: hostA });
  const tp = transcriptWith(sb, `wake\n[fill] seat=seat1 startable=2 pool_reading=ok five_hour_pct=10\nfill: ${foreign} 別席的\nfill: ${own} 自己的\n`);
  markStarted(sb, sid, 'child-c');
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-c', transcript_path: tp }, { FLEET_ADDRESS: hostA });
  assert.equal(r.status, 0);
  const pending = published(sb, sid);
  assert.deepEqual(pending.fill_ids, [own]);
  assert.equal(pending.deficit, 1);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('refilladdr2: the same agent stopped twice is hinted once (the start record is single-use)', () => {
  const sb = sandbox();
  const sid = 'sess-once';
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-o', state: 'running' }], 1));
  markStarted(sb, sid, 'child-o');
  const first = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-o' });
  assert.equal(first.status, 0);
  assert.equal(hints(sb, sid).length, 1, 'first stop: record consumed, one hint');
  assert.equal(fs.existsSync(path.join(sb.live, 'subagent-refill', sid, 'agent-start', 'child-o')), false, 'the record was deleted');
  const second = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-o' });
  assert.equal(second.status, 0);
  assert.equal(hints(sb, sid).length, 1, 'second stop: record gone, no second hint');
  assert.match(fs.readFileSync(path.join(path.dirname(pendingFile(sb, sid)), 'audit.jsonl'), 'utf8'), /refill hint skipped no SubagentStart record/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('refilladdr2: an undeletable start record is not a launch: no hint on either stop, child end still sent', () => {
  // Red-on-old contrast: the old consume stat-checked the file and treated a failed delete as best-effort,
  // so an undeletable record still produced a hint on every stop. A read-only agent-start dir makes stat
  // succeed and the delete fail (EACCES) for any non-root user; root bypasses file modes, so skip there.
  if (typeof process.getuid === 'function' && process.getuid() === 0) return;
  const sb = sandbox();
  const sid = 'sess-undel';
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '不該提示', state: 'open' }], [{ agent_id: 'child-u', state: 'running' }], 1));
  markStarted(sb, sid, 'child-u');
  const adir = path.join(sb.live, 'subagent-refill', sid, 'agent-start');
  fs.chmodSync(adir, 0o500);
  const first = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-u' });
  assert.equal(first.status, 0);
  const second = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-u' });
  assert.equal(second.status, 0);
  assert.equal(hints(sb, sid).length, 0, 'an undeletable record is not a launch record: no hint on either stop');
  assert.equal(fs.existsSync(pendingFile(sb, sid)), false);
  assert.match(fs.readFileSync(path.join(path.dirname(pendingFile(sb, sid)), 'audit.jsonl'), 'utf8'), /refill hint skipped no SubagentStart record/);
  const ends = fs.readFileSync(sb.argvLog, 'utf8').split('child end').length - 1;
  assert.equal(ends, 2, 'the rest of the stop cleanup still ran: child end sent on both stops');
  fs.chmodSync(adir, 0o700);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('refilladdr2: a start-record write that cannot be renamed in leaves no record and no temp file', () => {
  const sb = sandbox();
  const sid = 'sess-atomic';
  const adir = path.join(sb.live, 'subagent-refill', sid, 'agent-start');
  // A non-empty directory at the record path: rename cannot replace it, so the write fails and must clean up.
  fs.mkdirSync(path.join(adir, 'child-t', 'inner'), { recursive: true });
  const start = run(sb, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-t' });
  assert.equal(start.status, 0);
  assert.deepEqual(fs.readdirSync(adir).sort(), ['child-t'], 'no temp file left behind');
  assert.ok(fs.statSync(path.join(adir, 'child-t')).isDirectory(), 'the record path was not turned into an empty file');
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '不該提示', state: 'open' }], [{ agent_id: 'child-t', state: 'running' }], 1));
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-t' });
  assert.equal(r.status, 0);
  assert.equal(fs.existsSync(pendingFile(sb, sid)) || hints(sb, sid).length > 0, false, 'a failed record write is not a start record');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('refilladdr2: the start record is written temp-then-renamed, never directly to the record path', () => {
  // Red-on-old contrast: the old code wrote the record file directly, so a failed write could leave an empty
  // record behind that a later stop would consume as a launch. The temp+rename pattern is pinned here.
  const src = fs.readFileSync(HOOK, 'utf8');
  const m = /function writeAgentStartRecord\([\s\S]*?\n\}/.exec(src);
  assert.ok(m, 'writeAgentStartRecord found');
  const body = m[0];
  assert.match(body, /writeFileSync\(tmp/, 'the record is written to a temp file first');
  assert.match(body, /renameSync\(tmp, file\)/, 'then renamed into place');
  assert.match(body, /unlinkSync\(tmp\)/, 'the temp file is cleaned up when the write fails');
  assert.doesNotMatch(body, /writeFileSync\(path\.join\(dir, agentId\)/, 'a direct write to the record path could leave an empty record');
});

test('config-keys.json: subagent-refill knob notes match current rules (no legacy stop-fill gate or seat-floor nudge claims)', () => {
  const keysPath = path.join(__dirname, '..', 'scripts', 'lib', 'config-keys.json');
  const codexKeysPath = path.join(__dirname, '..', 'platforms', 'codex', 'plugin', 'scripts', 'lib', 'config-keys.json');
  const raw = fs.readFileSync(keysPath, 'utf8');
  assert.equal(fs.readFileSync(codexKeysPath, 'utf8'), raw, 'codex mirror of config-keys.json must stay in sync');
  const doc = JSON.parse(raw);
  const byName = new Map((doc.keys || doc.entries || []).map((k) => [k.name, k]));
  const targets = [
    'AUTOPILOT_LIVE_CHILD_IDLE_MIN',
    'AUTOPILOT_AGENT_CHILD_REPORT',
    'AUTOPILOT_STOP_FILL',
    'AUTOPILOT_SUBAGENT_REFILL',
  ];
  for (const name of targets) {
    const entry = byName.get(name);
    assert.ok(entry, `config-keys.json must register ${name}`);
    const note = String(entry.note || '');
    assert.doesNotMatch(note, /\bin the refill gate\b/i, `${name} must not describe a legacy refill gate`);
    assert.doesNotMatch(note, /seat-floor nudge/i, `${name} must not describe a UserPromptSubmit seat-floor nudge`);
    assert.doesNotMatch(note, /stop-fill gate on/i, `${name} must not claim the stop-fill gate is on`);
    assert.doesNotMatch(note, /skips the subagent-stop refill hook/i, `${name} must distinguish Tier A reporting from default-off subagent-refill-hint`);
  }
  assert.match(byName.get('AUTOPILOT_SUBAGENT_REFILL').note, /subagent-refill-hint/);
  assert.match(byName.get('AUTOPILOT_STOP_FILL').note, /never blocks/i);
});

test('control host: courier from AUTOPILOT_PM_SEAT / config.json pm_seat / decisions.toml; another courier or no setting is not the control host', () => {
  const { onCtlHost } = require('./subagent-refill.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'refill-ctl-'));
  const toml = path.join(root, 'decisions.toml');
  const config = path.join(root, 'config.json');
  const saved = {
    AUTOPILOT_PM_SEAT_CONFIG: process.env.AUTOPILOT_PM_SEAT_CONFIG,
    AUTOPILOT_CONFIG_FILE: process.env.AUTOPILOT_CONFIG_FILE,
    AUTOPILOT_PM_SEAT: process.env.AUTOPILOT_PM_SEAT,
  };
  process.env.AUTOPILOT_PM_SEAT_CONFIG = toml;
  process.env.AUTOPILOT_CONFIG_FILE = config;
  delete process.env.AUTOPILOT_PM_SEAT;
  try {
    assert.equal(onCtlHost('ns/control/a--claude'), false, 'no setting anywhere');
    fs.writeFileSync(toml, 'decision_pm_seat = "ns/control/pm--claude"\n');
    assert.equal(onCtlHost('ns/control/a--claude'), true, 'decisions.toml fallback');
    assert.equal(onCtlHost('ns/other/a--claude'), false);
    assert.equal(onCtlHost(''), false);
    fs.writeFileSync(config, JSON.stringify({ pm_seat: 'ns/fromconfig/pm--claude' }));
    assert.equal(onCtlHost('ns/fromconfig/a--claude'), true, 'config.json pm_seat beats decisions.toml');
    assert.equal(onCtlHost('ns/control/a--claude'), false, 'config.json pm_seat replaced the toml courier');
    process.env.AUTOPILOT_PM_SEAT = 'ns/fromenv/pm--claude';
    assert.equal(onCtlHost('ns/fromenv/a--claude'), true, 'env wins over config.json');
    assert.equal(onCtlHost('ns/fromconfig/a--claude'), false, 'env replaced the config.json courier');
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Reverse verification for the pmAddress env narrowing (01MAFGY59A5PN4YHHWCEM4YNK7): onCtlHost hands pmAddress only
// the env keys it actually reads (AUTOPILOT_PM_SEAT, AUTOPILOT_CONFIG_FILE, AUTOPILOT_PM_SEAT_CONFIG, HOME), never the
// whole process.env. Each key must stay behaviorally required: with it set the control host is recognised, and with it
// removed the answer flips, so a fix that omits a key pmAddress reads goes red here.
test('pmAddress env narrowing: onCtlHost reads each of the four keys it is handed', () => {
  const { onCtlHost } = require('./subagent-refill.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'refill-narrow-'));
  const toml = path.join(root, 'decisions.toml');
  const config = path.join(root, 'config.json');
  const saved = {
    AUTOPILOT_PM_SEAT_CONFIG: process.env.AUTOPILOT_PM_SEAT_CONFIG,
    AUTOPILOT_CONFIG_FILE: process.env.AUTOPILOT_CONFIG_FILE,
    AUTOPILOT_PM_SEAT: process.env.AUTOPILOT_PM_SEAT,
    HOME: process.env.HOME,
  };
  try {
    // Isolate HOME first: pmAddress falls back to $HOME/.autopilot/config.json for pm_seat, so on a host whose real
    // home has one, it would override the test's fake settings below and flip the first assertion. finally restores it.
    process.env.HOME = path.join(root, 'isolated-home-nonexistent');
    fs.writeFileSync(toml, 'decision_pm_seat = "ns/toml/pm--claude"\n');
    fs.writeFileSync(config, JSON.stringify({ pm_seat: 'ns/config/pm--claude' }));
    // AUTOPILOT_PM_SEAT_CONFIG: the decisions.toml path.
    process.env.AUTOPILOT_PM_SEAT_CONFIG = toml;
    delete process.env.AUTOPILOT_CONFIG_FILE;
    delete process.env.AUTOPILOT_PM_SEAT;
    assert.equal(onCtlHost('ns/toml/a--claude'), true, 'AUTOPILOT_PM_SEAT_CONFIG is read');
    delete process.env.AUTOPILOT_PM_SEAT_CONFIG;
    assert.equal(onCtlHost('ns/toml/a--claude'), false, 'dropping AUTOPILOT_PM_SEAT_CONFIG flips the answer');
    // AUTOPILOT_CONFIG_FILE: the config.json path.
    process.env.AUTOPILOT_CONFIG_FILE = config;
    assert.equal(onCtlHost('ns/config/a--claude'), true, 'AUTOPILOT_CONFIG_FILE is read');
    delete process.env.AUTOPILOT_CONFIG_FILE;
    assert.equal(onCtlHost('ns/config/a--claude'), false, 'dropping AUTOPILOT_CONFIG_FILE flips the answer');
    // AUTOPILOT_PM_SEAT: the env seat wins over any file.
    process.env.AUTOPILOT_PM_SEAT = 'ns/env/pm--claude';
    assert.equal(onCtlHost('ns/env/a--claude'), true, 'AUTOPILOT_PM_SEAT is read');
    delete process.env.AUTOPILOT_PM_SEAT;
    assert.equal(onCtlHost('ns/env/a--claude'), false, 'dropping AUTOPILOT_PM_SEAT flips the answer');
    // HOME: the default config.json location under $HOME/.autopilot.
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
    fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify({ pm_seat: 'ns/home/pm--claude' }));
    process.env.HOME = home;
    assert.equal(onCtlHost('ns/home/a--claude'), true, 'HOME is read');
    process.env.HOME = path.join(root, 'nowhere');
    assert.equal(onCtlHost('ns/home/a--claude'), false, 'dropping HOME flips the answer');
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
