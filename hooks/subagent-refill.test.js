#!/usr/bin/env node
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'subagent-refill.js');
const ADDRESS = 'ns/c/seat1';
const TASK = '01REFILLTASK00000000000001';

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-refill-'));
  const home = path.join(root, 'home');
  const live = path.join(root, 'live');
  const accounts = path.join(root, 'accounts');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(live, { mode: 0o700 });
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
  return { root, home, live, accounts, argvLog, consoleFile, stub };
}

function envOf(sb, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: sb.home,
    TMPDIR: sb.root,
    AUTOPILOT_LIVE_DIR: sb.live,
    AUTOPILOT_FLEET_READ_CACHE: '0',
    AUTOPILOT_WAKE_DIGEST: 'off',
    AUTOPILOT_HUB_RETRY_MS: '200',
    AUTOPILOT_ACCOUNTS_DIR: sb.accounts,
    FLEET_BIN: sb.stub,
    AUTOPILOT_FLEET_BIN: sb.stub,
    FLEET_ADDRESS: ADDRESS,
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

function consoleDoc(open, subagents, runningTasks = 0, ready = []) {
  return {
    lines: [{ line_id: 'seat1', tasks: { running: runningTasks }, open, ready }],
    seats: [{ seat: ADDRESS, subagents }],
  };
}

function writeConsole(sb, doc) {
  fs.writeFileSync(sb.consoleFile, JSON.stringify(doc));
}

function pendingFile(sb, sid) {
  return path.join(sb.live, 'subagent-refill', sid, 'pending.json');
}

test('deficit: Stop names the task once; SubagentStop stdout stays empty; floor-event args recorded', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: '補下一條', state: 'open' }],
    [{ agent_id: 'child-1', state: 'running' }],
    1,
  ));
  const stopPayload = { hook_event_name: 'SubagentStop', session_id: 'sess-1', agent_id: 'child-1' };
  const wrote = run(sb, stopPayload, { FLOOR_RC: '3' });
  assert.equal(wrote.status, 0);
  assert.equal(wrote.stdout, '');
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(args, new RegExp(`child end --seat ${ADDRESS} --session sess-1 --child child-1 --source in_process --engine claude --status ok --ended-at \\d+`));
  const pending = JSON.parse(fs.readFileSync(pendingFile(sb, 'sess-1'), 'utf8'));
  assert.equal(pending.task_id, TASK);
  assert.equal(pending.deficit, 1);

  const delivered = run(sb, { hook_event_name: 'Stop', session_id: 'sess-1' });
  assert.equal(delivered.status, 0);
  const body = JSON.parse(delivered.stdout);
  assert.equal(body.decision, 'block');
  assert.match(body.reason, new RegExp(`缺額 1。請立刻開下一條子代理處理單 ${TASK}（補下一條）。新子代理的 brief 開頭帶 Fleet-Task: ${TASK}。`));
  const remembered = JSON.parse(fs.readFileSync(path.join(path.dirname(pendingFile(sb, 'sess-1')), 'delivered.json'), 'utf8'));
  assert.equal(remembered.task_id, TASK);
  assert.equal(typeof remembered.at_ms, 'number');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-1')), false);

  const again = run(sb, { hook_event_name: 'Stop', session_id: 'sess-1' });
  assert.equal(again.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('PostToolUse on the root delivers the pending file', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: '根行程補件', state: 'queued' }],
    [{ agent_id: 'child-2', state: 'running' }],
    0,
  ));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-2', agent_id: 'child-2' });
  const r = run(sb, { hook_event_name: 'PostToolUse', session_id: 'sess-2', tool_name: 'Bash' });
  const body = JSON.parse(r.stdout);
  assert.equal(body.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(body.hookSpecificOutput.additionalContext, new RegExp(TASK));
  assert.match(body.hookSpecificOutput.additionalContext, /根行程補件/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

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
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-3')), false);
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
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-4')), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('console failure: one audit line, no stdout, stale pending dropped', () => {
  const sb = sandbox();
  const dir = path.dirname(pendingFile(sb, 'sess-5'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const seeded = { task_id: TASK, title: '舊的', deficit: 1, at_ms: Date.now() };
  fs.writeFileSync(pendingFile(sb, 'sess-5'), `${JSON.stringify(seeded)}\n`);
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-5', agent_id: 'child-5' }, { CONSOLE_FAIL: '2' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-5')), false);
  const audit = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
  assert.match(audit, /console rc 2/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a subagent PostToolUse does not consume the pending file', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: '留給父層', state: 'open' }],
    [{ agent_id: 'child-6', state: 'running' }],
    0,
  ));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-6', agent_id: 'child-6' });
  const child = run(sb, { hook_event_name: 'PostToolUse', session_id: 'sess-6', agent_id: 'child-6', tool_name: 'Bash' });
  assert.equal(child.stdout, '');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-6')), true);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('expired pending is deleted and not delivered', () => {
  const sb = sandbox();
  const dir = path.dirname(pendingFile(sb, 'sess-7'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(pendingFile(sb, 'sess-7'), `${JSON.stringify({
    task_id: TASK, title: '過期', deficit: 1, at_ms: Date.now() - 11 * 60 * 1000,
  })}\n`);
  const r = run(sb, { hook_event_name: 'Stop', session_id: 'sess-7' });
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-7')), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('the same task id is not named again within 10 minutes', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: '只點一次', state: 'open' }],
    [{ agent_id: 'child-8', state: 'running' }],
    0,
  ));
  const payload = { hook_event_name: 'SubagentStop', session_id: 'sess-8', agent_id: 'child-8' };
  run(sb, payload);
  const first = run(sb, { hook_event_name: 'Stop', session_id: 'sess-8' });
  assert.match(first.stdout, new RegExp(TASK));
  run(sb, payload);
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-8')), false);
  const second = run(sb, { hook_event_name: 'Stop', session_id: 'sess-8' });
  assert.equal(second.stdout, '');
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
  assert.deepEqual(audit, ['floor-event rc 64']);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a recently named task still counts toward the deficit; the other one is named', () => {
  const sb = sandbox();
  const OTHER = '01REFILLTASK00000000000002';
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'a', state: 'open' }], []));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-d', agent_id: 'c1' });
  run(sb, { hook_event_name: 'Stop', session_id: 'sess-d' });
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: 'a', state: 'open' }, { task_id: OTHER, title: 'b', state: 'open' }],
    [{ agent_id: 'busy', state: 'running' }],
  ));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-d', agent_id: 'c2' });
  assert.equal(JSON.parse(fs.readFileSync(pendingFile(sb, 'sess-d'), 'utf8')).task_id, OTHER);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a pending file rewritten for an already delivered task is not named twice', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'a', state: 'open' }], []));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-r', agent_id: 'c1' });
  const copy = fs.readFileSync(pendingFile(sb, 'sess-r'), 'utf8');
  run(sb, { hook_event_name: 'Stop', session_id: 'sess-r' });
  fs.writeFileSync(pendingFile(sb, 'sess-r'), copy);
  assert.equal(run(sb, { hook_event_name: 'Stop', session_id: 'sess-r' }).stdout, '');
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
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-stale', agent_id: 'c1' });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(pendingFile(sb, 'sess-stale'), 'utf8')).task_id, TASK);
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
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-held')), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('an older SubagentStop finishing late does not override a newer no-deficit result', async () => {
  const sb = sandbox();
  const hold = path.join(sb.root, 'hold');
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '舊快照', state: 'open' }], []));
  const older = spawn(process.execPath, [HOOK], {
    env: envOf(sb, { CONSOLE_HOLD: hold }),
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 10000,
  });
  const done = new Promise((resolve) => older.on('exit', resolve));
  older.stdin.end(JSON.stringify({ hook_event_name: 'SubagentStop', session_id: 'sess-race', agent_id: 'c1' }));
  for (let i = 0; i < 200 && !fs.existsSync(`${hold}.reached`); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(fs.existsSync(`${hold}.reached`), true);
  writeConsole(sb, consoleDoc([], []));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-race', agent_id: 'c2' });
  fs.writeFileSync(`${hold}.release`, '');
  assert.equal(await done, 0);
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-race')), false);
  assert.equal(run(sb, { hook_event_name: 'Stop', session_id: 'sess-race' }).stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a pending file from a superseded generation is not delivered', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'a', state: 'open' }], []));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-g', agent_id: 'c1' });
  const stale = fs.readFileSync(pendingFile(sb, 'sess-g'), 'utf8');
  writeConsole(sb, consoleDoc([], []));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-g', agent_id: 'c2' });
  fs.writeFileSync(pendingFile(sb, 'sess-g'), stale);
  assert.equal(run(sb, { hook_event_name: 'Stop', session_id: 'sess-g' }).stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

function auditLines(sb, sid) {
  const file = path.join(sb.live, 'subagent-refill', sid, 'audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('seat shape: many running tasks with no subagent are candidates and get refilled', () => {
  const sb = sandbox();
  const rows = ['A', 'B', 'C'].map((c) => ({ task_id: `01RUNNING${c}`.padEnd(26, '0'), title: `跑中${c}`, state: 'running' }));
  writeConsole(sb, consoleDoc(rows, [{ agent_id: 'child-r', state: 'running' }], 3));
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-r', agent_id: 'child-r' });
  assert.equal(r.stdout, '');
  const pending = JSON.parse(fs.readFileSync(pendingFile(sb, 'sess-r'), 'utf8'));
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
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-c', agent_id: 'child-c' });
  const [a] = auditLines(sb, 'sess-c');
  assert.equal(a.candidates, 1);
  assert.equal(JSON.parse(fs.readFileSync(pendingFile(sb, 'sess-c'), 'utf8')).task_id, free);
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
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-b', agent_id: 'child-b' });
  const [a] = auditLines(sb, 'sess-b');
  assert.equal(a.candidates, 2);
  assert.equal(a.deficit, 2);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('every stop writes one audit line, including when there is no candidate (negative control)', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], [{ agent_id: 'a', state: 'running' }, { agent_id: 'x', state: 'running' }]));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-n', agent_id: 'a' });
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
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-n')), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('audit reasons: covered work is no_deficit; recently named is already_suggested', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'a', state: 'open' }], [{ agent_id: 'a', state: 'running' }, { agent_id: 'x', state: 'running' }]));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-q', agent_id: 'a' });
  assert.equal(auditLines(sb, 'sess-q')[0].reason, 'no_deficit');
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'a', state: 'open' }], [{ agent_id: 'a', state: 'running' }]));
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-q2', agent_id: 'a' });
  run(sb, { hook_event_name: 'Stop', session_id: 'sess-q2' });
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

test('fill block: one pending names every uncovered listed task; Stop text asks for one worker each', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], [{ agent_id: 'c1', state: 'running' }], 0));
  const tp = transcriptWith(sb, FILL_TEXT);
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sf1', agent_id: 'c1', transcript_path: tp });
  const pending = JSON.parse(fs.readFileSync(pendingFile(sb, 'sf1'), 'utf8'));
  assert.deepEqual(pending.fill_ids, [F1, F2, F3]);
  assert.equal(pending.deficit, 3);
  const r = run(sb, { hook_event_name: 'Stop', session_id: 'sf1' });
  const reason = JSON.parse(r.stdout).reason;
  for (const id of [F1, F2, F3]) {
    assert.match(reason, new RegExp(`${id}`));
    assert.match(reason, new RegExp(`Fleet-Task: ${id}`));
  }
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('fill block: a listed task already named by a live subagent is skipped', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], [
    { agent_id: 'c1', state: 'running' },
    { agent_id: 'c2', state: 'running', description: `做 ${F1}` },
  ], 0));
  const tp = transcriptWith(sb, FILL_TEXT);
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sf2', agent_id: 'c1', transcript_path: tp });
  const pending = JSON.parse(fs.readFileSync(pendingFile(sb, 'sf2'), 'utf8'));
  assert.deepEqual(pending.fill_ids, [F2, F3]);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('fill block: SubagentStart reports child-start once per listed task', () => {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([], [{ agent_id: 'c1', state: 'running' }], 0));
  const tp = transcriptWith(sb, FILL_TEXT);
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
    run(sb, { hook_event_name: 'SubagentStop', session_id: `sn-${name}`, agent_id: 'c1', transcript_path: tp });
    const pending = JSON.parse(fs.readFileSync(pendingFile(sb, `sn-${name}`), 'utf8'));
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

test('UserPromptSubmit names startable work when this seat has no running children', () => {
  const sb = sandbox();
  const floorFile = path.join(sb.root, 'floor.json');
  fs.writeFileSync(floorFile, JSON.stringify({
    couriers: [{ courier: 'c', seats: [{ seat: 'seat1', startable: 4, productive: 0 }] }],
  }));
  const r = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-wake' }, { FLOOR_JSON: floorFile });
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.additionalContext, '本席有 4 張可開工、在跑 0 條，缺 4 條,請當回合開 subagent');
  const quiet = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-wake' }, { FLOOR_JSON: floorFile, AUTOPILOT_AGENT_CHILD_REPORT: 'off' });
  assert.equal(quiet.stdout, '');
  fs.writeFileSync(floorFile, JSON.stringify({ couriers: [{ seats: [{ seat: 'seat1', startable: 4, productive: 2 }] }] }));
  const busy = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-wake' }, { FLOOR_JSON: floorFile });
  assert.match(busy.stdout, /缺 4 條/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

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

test('UserPromptSubmit stays quiet only when live children cover startable', () => {
  const sb = sandbox();
  const sid = 'sess-livechild';
  const floorFile = path.join(sb.root, 'floor.json');
  fs.writeFileSync(floorFile, JSON.stringify({ couriers: [{ seats: [{ seat: 'seat1', startable: 2, productive: 0 }] }] }));
  const adir = path.join(sb.live, 'agents', sid);
  fs.mkdirSync(adir, { recursive: true, mode: 0o700 });
  const stamp = { schema: 'autopilot.agent-activity/1', session_id: sid, last_tool_at: new Date().toISOString(), last_tool_name: null };
  fs.writeFileSync(path.join(adir, 'a1.json'), JSON.stringify({ ...stamp, agent_id: 'a1' }));
  const short = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: sid }, { FLOOR_JSON: floorFile });
  assert.match(short.stdout, /缺 1 條/);
  fs.writeFileSync(path.join(adir, 'a2.json'), JSON.stringify({ ...stamp, agent_id: 'a2' }));
  const covered = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: sid }, { FLOOR_JSON: floorFile });
  assert.equal(covered.stdout, '');
  fs.rmSync(path.join(adir, 'a2.json'));
  const again = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: sid }, { FLOOR_JSON: floorFile });
  assert.match(again.stdout, /缺 1 條/);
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

test('Stop blocks when this seat has startable work and no Fleet-Task launch this turn', () => {
  const sb = sandbox();
  const blocked = stopTurn(sb);
  assert.equal(blocked.status, 0);
  const body = JSON.parse(blocked.stdout);
  assert.equal(body.decision, 'block');
  assert.match(body.reason, new RegExp(FILL_A));
  assert.match(body.reason, /先補這張/);
  assert.match(body.reason, /Fleet-Task/);
  assert.doesNotMatch(body.reason, /waiting_on/);
  assert.match(body.reason, new RegExp(FILL_B));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a Fleet-Task launch this turn lets the same Stop through only when a live child covers startable', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 1, queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-fill' }, env);
  run(sb, {
    hook_event_name: 'PreToolUse', session_id: 'sess-fill', tool_name: 'Agent',
    tool_input: { prompt: `Fleet-Task: 01M8STQPFH2Y00000000000001\n做這張` },
  }, env);
  // The PreToolUse call alone is not a launch: a denied or failed Agent call never starts a child.
  const early = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(JSON.parse(early.stdout).decision, 'block');
  run(sb, { hook_event_name: 'SubagentStart', session_id: 'sess-fill', agent_id: 'agent-fill-1' }, env);
  const bare = run(sb, { hook_event_name: 'Stop', session_id: 'sess-bare' }, env);
  assert.equal(JSON.parse(bare.stdout).decision, 'block');
  liveChild(sb, 'sess-fill', 'agent-fill-1');
  const allowed = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(allowed.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('reading the dispatcher script is not a launch', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 1, queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  run(sb, {
    hook_event_name: 'PreToolUse', session_id: 'sess-fill', tool_name: 'Bash',
    tool_input: { command: 'cat scripts/dispatch-hetero.sh | head' },
  }, env);
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(JSON.parse(blocked.stdout).decision, 'block');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('two Stop blocks then the third is allowed, including stop_hook_active', () => {
  const sb = sandbox();
  const first = stopTurn(sb);
  const second = stopTurn(sb, { stop_hook_active: true });
  const third = stopTurn(sb, { stop_hook_active: true });
  assert.equal(JSON.parse(first.stdout).decision, 'block');
  assert.equal(JSON.parse(second.stdout).decision, 'block');
  assert.equal(third.stdout, '');
  const state = JSON.parse(fs.readFileSync(path.join(sb.live, 'subagent-refill', 'sess-fill', 'stop-fill.json'), 'utf8'));
  assert.equal(state.blocks, 2);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a task: waiting_on with no live foreign target stays startable and the Stop blocks', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '在等', state: 'queued', waiting_on: 'task:01M8OTHER0000000000000001' }]);
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, { FLOOR_JSON: floor, TASKS_JSON: tasks });
  assert.equal(JSON.parse(blocked.stdout).decision, 'block');
  const explicit = run(sb, { hook_event_name: 'Stop', session_id: 'sess-zero' }, {
    FLOOR_JSON: floorFile(sb, { seats: [{ seat: 'seat1', startable: 0, queued: 1, productive: 0 }] }),
    TASKS_JSON: tasks,
  });
  assert.equal(explicit.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a fleet failure allows the Stop and writes one advisory line', () => {
  const sb = sandbox();
  const failed = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, { FLOOR_RC: '2' });
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /stop-fill 放行/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('AUTOPILOT_STOP_FILL=off allows the Stop', () => {
  const sb = sandbox();
  const allowed = stopTurn(sb, { AUTOPILOT_STOP_FILL: 'off' });
  assert.equal(allowed.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('an agent_kind=dispatch event counts as launched', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 1, queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-fill' }, env);
  run(sb, { hook_event_name: 'PostToolUse', session_id: 'sess-fill', agent_kind: 'dispatch', tool_name: 'Bash' }, env);
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(JSON.parse(blocked.stdout).decision, 'block');
  liveChild(sb, 'sess-fill', 'dispatch-child');
  const allowed = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(allowed.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a Bash dispatch-hetero.sh call counts as launched', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 1, queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  run(sb, {
    hook_event_name: 'PostToolUse', session_id: 'sess-fill', tool_name: 'Bash',
    tool_input: { command: 'bash scripts/dispatch-hetero.sh --role implementer' },
  }, env);
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(JSON.parse(blocked.stdout).decision, 'block');
  liveChild(sb, 'sess-fill', 'bash-child');
  const allowed = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(allowed.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a dispatcher mention in quoted text, or a call that never ran, is not a launch', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 1, queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  run(sb, {
    hook_event_name: 'PostToolUse', session_id: 'sess-fill', tool_name: 'Bash',
    tool_input: { command: "echo 'bash scripts/dispatch-hetero.sh --role implementer'" },
  }, env);
  run(sb, {
    hook_event_name: 'PreToolUse', session_id: 'sess-fill', tool_name: 'Bash',
    tool_input: { command: 'bash scripts/dispatch-hetero.sh --role implementer' },
  }, env);
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(JSON.parse(blocked.stdout).decision, 'block');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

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

test('external/person/train until stays startable; result_reported and ball-other do not', () => {
  // result_reported is handed in. A future external/person/train until is not a release.
  const sb = sandbox();
  const held = [
    ['01M8TCFX1T', 'waiting', 'external:hangar until 2099-01-01T00:00:00Z'],
    ['01M8TSTG8C', 'waiting', 'person:ops until 2099-01-01T00:00:00Z'],
    ['01M8TSTR05', 'running', 'train:pool until 2099-06-01T00:00:00Z'],
    ['01M8TVAXR6', 'queued', 'external:vendor until 2099-01-01T00:00:00Z'],
    ['01M8TWMTGB', 'result_reported', null],
  ];
  const expired = '01M8UNTILPASSED00000000001';
  const garbled = '01M8GARBLEDUNTIL00000000001';
  const openId = '01M8STILLSTARTABLE000000001';
  const ballOther = '01M8BALLOTHER0000000000001';
  const ballSelf = '01M8BALLSELF00000000000001';
  const floor = seatFloor(sb, {
    startable: 9,
    startable_tasks: [
      ...held.map(([id]) => ({ task_id: id, title: id, budget_capped: false })),
      { task_id: expired, title: 'until 已過', budget_capped: false },
      { task_id: garbled, title: 'until 無法解析', budget_capped: false },
      { task_id: openId, title: '真的可開', budget_capped: false },
      { task_id: ballOther, title: '球在別人', budget_capped: false },
      { task_id: ballSelf, title: '球在自己', budget_capped: false },
    ],
  });
  const tasks = tasksFile(sb, [
    ...held.map(([task_id, state, waiting_on]) => ({ task_id, title: task_id, state, waiting_on })),
    { task_id: expired, title: 'until 已過', state: 'waiting', waiting_on: 'external:hangar until 2020-01-01T00:00:00Z' },
    { task_id: garbled, title: 'until 無法解析', state: 'waiting', waiting_on: 'external:vendor until next-week' },
    { task_id: openId, title: '真的可開', state: 'queued', waiting_on: null },
    { task_id: ballOther, title: '球在別人', state: 'queued', waiting_on: null, ball: 'other' },
    { task_id: ballSelf, title: '球在自己', state: 'waiting', waiting_on: 'external:hangar until 2099-01-01T00:00:00Z', ball: 'self' },
  ]);
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-held' }, { FLOOR_JSON: floor, TASKS_JSON: tasks });
  const body = JSON.parse(blocked.stdout);
  assert.equal(body.decision, 'block');
  assert.match(body.reason, new RegExp(openId));
  assert.match(body.reason, new RegExp(expired));
  assert.match(body.reason, new RegExp(garbled));
  assert.match(body.reason, new RegExp(ballSelf));
  assert.match(body.reason, /01M8TCFX1T/);
  assert.match(body.reason, /01M8TSTG8C/);
  assert.match(body.reason, /01M8TSTR05/);
  assert.match(body.reason, /01M8TVAXR6/);
  assert.doesNotMatch(body.reason, /01M8TWMTGB/);
  assert.doesNotMatch(body.reason, new RegExp(ballOther));
  const onlyReported = seatFloor(sb, {
    startable: 1,
    startable_tasks: [{ task_id: '01M8TWMTGB', title: '已交', budget_capped: false }],
  });
  const allowed = run(sb, { hook_event_name: 'Stop', session_id: 'sess-held-only' }, { FLOOR_JSON: onlyReported, TASKS_JSON: tasks });
  assert.equal(allowed.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('startable_tasks names the same ids on refill and blocks Stop', () => {
  const sb = sandbox();
  const floor = seatFloor(sb, {
    startable: 2,
    startable_tasks: [
      { task_id: CAP_A, title: '較舊', budget_capped: false },
      { task_id: CAP_B, title: '較新', budget_capped: false },
    ],
  });
  const prompt = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-st' }, { FLOOR_JSON: floor });
  const text = JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /本席有 2 張可開工/);
  assert.match(text, new RegExp(CAP_A));
  assert.match(text, new RegExp(CAP_B));
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(args, /patrol floor --all --json/);
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-st' }, { FLOOR_JSON: floor });
  const body = JSON.parse(blocked.stdout);
  assert.equal(body.decision, 'block');
  assert.match(body.reason, new RegExp(CAP_A));
  assert.match(body.reason, new RegExp(CAP_B));
  const taskArgs = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(taskArgs, /^tasks --all --json$/m);
  assert.doesNotMatch(taskArgs, /--max-age/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('negative control: putting --max-age back on HUB_TASKS_ARGV fails this contract', () => {
  const src = fs.readFileSync(HOOK, 'utf8');
  const needle = "const HUB_TASKS_ARGV = ['tasks', '--all', '--json'];";
  assert.ok(src.includes(needle));
  assert.equal(src.includes("--max-age', '30'"), false);
});

test('refill names exactly the startable_tasks ids, a live subagent mention does not hide one', () => {
  const sb = sandbox();
  const sid = 'sess-parity';
  const floor = seatFloor(sb, {
    startable: 3,
    startable_tasks: [
      { task_id: CAP_A, title: '甲', budget_capped: false },
      { task_id: CAP_B, title: '乙', budget_capped: false },
      { task_id: CAP_C, title: '丙', budget_capped: false },
    ],
  });
  liveChild(sb, sid, 'child-cover', { description: `正在做 ${CAP_B}` });
  const prompt = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: sid }, { FLOOR_JSON: floor });
  const text = JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /本席有 3 張可開工/);
  assert.match(text, new RegExp(CAP_A));
  assert.match(text, new RegExp(CAP_B));
  assert.match(text, new RegExp(CAP_C));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('stale floor entry allows the Stop', () => {
  const sb = sandbox();
  const floor = seatFloor(sb, {
    stale: true,
    startable: 1,
    startable_tasks: [{ task_id: CAP_A, title: '過期快照', budget_capped: false }],
  });
  const allowed = run(sb, { hook_event_name: 'Stop', session_id: 'sess-stale' }, { FLOOR_JSON: floor });
  assert.equal(allowed.stdout, '');
  assert.match(allowed.stderr, /stop-fill 放行（stale）/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('every budget_capped startable row allows the Stop', () => {
  const sb = sandbox();
  const floor = seatFloor(sb, {
    startable: 1,
    capped: null,
    startable_tasks: [{ task_id: CAP_A, title: '超預算', budget_capped: true }],
  });
  const allowed = run(sb, { hook_event_name: 'Stop', session_id: 'sess-cap' }, { FLOOR_JSON: floor });
  assert.equal(allowed.stdout, '');
  assert.match(allowed.stderr, /stop-fill 放行（budget）/);
  const prompt = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-cap' }, { FLOOR_JSON: floor });
  assert.equal(prompt.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('seat capped budget allows the Stop', () => {
  const sb = sandbox();
  const floor = seatFloor(sb, {
    startable: 1,
    capped: 'budget',
    startable_tasks: [{ task_id: CAP_A, title: '席位頂額', budget_capped: false }],
  });
  const allowed = run(sb, { hook_event_name: 'Stop', session_id: 'sess-cb' }, { FLOOR_JSON: floor });
  assert.equal(allowed.stdout, '');
  assert.match(allowed.stderr, /stop-fill 放行（budget）/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('mixed budget cap blocks Stop and names only the uncapped row', () => {
  const sb = sandbox();
  const floor = seatFloor(sb, {
    startable: 2,
    capped: 'disk',
    startable_tasks: [
      { task_id: CAP_A, title: '可開', budget_capped: false },
      { task_id: CAP_B, title: '頂額', budget_capped: true },
    ],
  });
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-mix' }, { FLOOR_JSON: floor });
  const body = JSON.parse(blocked.stdout);
  assert.equal(body.decision, 'block');
  assert.match(body.reason, new RegExp(CAP_A));
  assert.match(body.reason, /可開/);
  assert.doesNotMatch(body.reason, new RegExp(CAP_B));
  const prompt = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-mix2' }, { FLOOR_JSON: floor });
  const text = JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /本席有 1 張可開工/);
  assert.match(text, new RegExp(CAP_A));
  assert.doesNotMatch(text, new RegExp(CAP_B));
  fs.rmSync(sb.root, { recursive: true, force: true });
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

test('true || scripts/dispatch-author.sh does not count as a dispatcher launch', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 1, queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  run(sb, {
    hook_event_name: 'PostToolUse', session_id: 'sess-fill', tool_name: 'Bash',
    tool_input: { command: 'true || scripts/dispatch-author.sh' },
  }, env);
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(JSON.parse(blocked.stdout).decision, 'block');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('true || (scripts/dispatch-author.sh) does not count as a dispatcher launch', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 1, queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  run(sb, {
    hook_event_name: 'PostToolUse', session_id: 'sess-fill', tool_name: 'Bash',
    tool_input: { command: 'true || (scripts/dispatch-author.sh)' },
  }, env);
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(JSON.parse(blocked.stdout).decision, 'block');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('true || newline scripts/dispatch-author.sh does not count as a dispatcher launch', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 1, queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  run(sb, {
    hook_event_name: 'PostToolUse', session_id: 'sess-fill', tool_name: 'Bash',
    tool_input: { command: 'true ||\n scripts/dispatch-author.sh' },
  }, env);
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(JSON.parse(blocked.stdout).decision, 'block');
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

test('Stop does not deliver a fresh pending.json when the current floor seat is stale or the named task is budget_capped', () => {
  const sb = sandbox();
  function plant(sid, floorSeat) {
    const dir = path.join(sb.live, 'subagent-refill', sid);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'pending.json'), JSON.stringify({
      task_id: TASK, title: '過期建議', deficit: 1, at_ms: Date.now(),
    }));
    const floor = floorFile(sb, { seats: [{ seat: 'seat1', productive: 0, queued: 0, startable: 1, ...floorSeat }] });
    return floor;
  }
  const staleFloor = plant('sess-pend-stale', {
    stale: true,
    startable_tasks: [{ task_id: TASK, title: '過期建議', budget_capped: false }],
  });
  const stale = run(sb, { hook_event_name: 'Stop', session_id: 'sess-pend-stale' }, { FLOOR_JSON: staleFloor });
  assert.equal(stale.stdout, '');
  assert.match(stale.stderr, /stop-fill 放行（stale）/);
  assert.doesNotMatch(`${stale.stdout}${stale.stderr}`, new RegExp(TASK));

  const capFloor = plant('sess-pend-cap', {
    capped: null,
    startable_tasks: [{ task_id: TASK, title: '過期建議', budget_capped: true }],
  });
  const capped = run(sb, { hook_event_name: 'Stop', session_id: 'sess-pend-cap' }, { FLOOR_JSON: capFloor });
  assert.equal(capped.stdout, '');
  assert.match(capped.stderr, /stop-fill 放行（budget）/);
  assert.doesNotMatch(`${capped.stdout}${capped.stderr}`, new RegExp(TASK));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('full seat address wins over an earlier short name from another courier', () => {
  const sb = sandbox();
  const own = 'ns/alpha/lead';
  const other = '01M8OTHERSEAT0000000000001';
  const floor = floorFile(sb, {
    seats: [
      { seat: 'lead', stale: true, startable: 1, productive: 0, startable_tasks: [{ task_id: other, title: '別席', budget_capped: false }] },
      { seat: own, stale: false, startable: 1, productive: 0, startable_tasks: [{ task_id: CAP_A, title: '本席', budget_capped: false }] },
    ],
  });
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-seat' }, { FLOOR_JSON: floor, FLEET_ADDRESS: own });
  const body = JSON.parse(blocked.stdout);
  assert.equal(body.decision, 'block');
  assert.match(body.reason, new RegExp(CAP_A));
  assert.doesNotMatch(body.reason, new RegExp(other));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('false && scripts/dispatch-author.sh; true does not count as a dispatcher launch', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 1, queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  run(sb, {
    hook_event_name: 'PostToolUse', session_id: 'sess-fill', tool_name: 'Bash',
    tool_input: { command: 'false && scripts/dispatch-author.sh; true' },
  }, env);
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-fill' }, env);
  assert.equal(JSON.parse(blocked.stdout).decision, 'block');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('Stop delivery of a fresh pending.json obeys the stop-fill knob and the two-block budget', () => {
  const sb = sandbox();
  function plant(sid) {
    const dir = path.join(sb.live, 'subagent-refill', sid);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'pending.json'), JSON.stringify({
      task_id: TASK, title: '待送', deficit: 1, at_ms: Date.now(),
    }));
    return dir;
  }
  const offDir = plant('sess-off-deliver');
  const off = run(sb, { hook_event_name: 'Stop', session_id: 'sess-off-deliver' }, { AUTOPILOT_STOP_FILL: 'off' });
  assert.equal(off.stdout, '');
  assert.equal(fs.existsSync(path.join(offDir, 'pending.json')), true);

  const capDir = plant('sess-cap-deliver');
  fs.writeFileSync(path.join(capDir, 'stop-fill.json'), `${JSON.stringify({ launched: false, blocks: 2 })}\n`);
  const capped = run(sb, { hook_event_name: 'Stop', session_id: 'sess-cap-deliver' });
  assert.equal(capped.stdout, '');
  assert.equal(fs.existsSync(path.join(capDir, 'pending.json')), true);

  const openDir = plant('sess-open-deliver');
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-open-deliver' });
  assert.equal(JSON.parse(blocked.stdout).decision, 'block');
  const state = JSON.parse(fs.readFileSync(path.join(openDir, 'stop-fill.json'), 'utf8'));
  assert.equal(state.blocks, 1);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('fresh pending.json is not a Stop block when the floor query fails or returns illegal JSON', () => {
  const sb = sandbox();
  function plant(sid) {
    const dir = path.join(sb.live, 'subagent-refill', sid);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'pending.json'), JSON.stringify({
      task_id: TASK, title: '待送', deficit: 1, at_ms: Date.now(),
    }));
  }
  plant('sess-floor-rc');
  const rc = run(sb, { hook_event_name: 'Stop', session_id: 'sess-floor-rc' }, { FLOOR_RC: '2' });
  assert.equal(rc.stdout, '');
  assert.match(rc.stderr, /stop-fill 放行/);
  assert.doesNotMatch(rc.stdout, new RegExp(TASK));

  plant('sess-floor-bad');
  const badFloor = path.join(sb.root, 'floor-bad.txt');
  fs.writeFileSync(badFloor, 'not-json');
  const parsed = run(sb, { hook_event_name: 'Stop', session_id: 'sess-floor-bad' }, { FLOOR_JSON: badFloor });
  assert.equal(parsed.stdout, '');
  assert.match(parsed.stderr, /stop-fill 放行/);
  assert.doesNotMatch(parsed.stdout, new RegExp(TASK));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('fill delivery names only uncapped startable tasks', () => {
  const sb = sandbox();
  const sid = 'sess-fill-mix';
  const dir = path.join(sb.live, 'subagent-refill', sid);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'pending.json'), JSON.stringify({
    task_id: CAP_A,
    title: '頂額',
    kind: 'fill',
    fill_ids: [CAP_A, CAP_B],
    fill_titles: ['頂額', '可開'],
    deficit: 2,
    at_ms: Date.now(),
  }));
  const floor = seatFloor(sb, {
    startable: 2,
    startable_tasks: [
      { task_id: CAP_A, title: '頂額', budget_capped: true },
      { task_id: CAP_B, title: '可開', budget_capped: false },
    ],
  });
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: sid }, { FLOOR_JSON: floor });
  const body = JSON.parse(blocked.stdout);
  assert.equal(body.decision, 'block');
  assert.match(body.reason, new RegExp(CAP_B));
  assert.doesNotMatch(body.reason, new RegExp(CAP_A));

  const allSid = 'sess-fill-allcap';
  const allDir = path.join(sb.live, 'subagent-refill', allSid);
  fs.mkdirSync(allDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(allDir, 'pending.json'), JSON.stringify({
    task_id: CAP_A,
    title: '頂額',
    kind: 'fill',
    fill_ids: [CAP_A, CAP_B],
    fill_titles: ['頂額甲', '頂額乙'],
    deficit: 2,
    at_ms: Date.now(),
  }));
  const allFloor = seatFloor(sb, {
    startable: 2,
    startable_tasks: [
      { task_id: CAP_A, title: '頂額甲', budget_capped: true },
      { task_id: CAP_B, title: '頂額乙', budget_capped: true },
    ],
  });
  const allowed = run(sb, { hook_event_name: 'Stop', session_id: allSid }, { FLOOR_JSON: allFloor });
  assert.equal(allowed.stdout, '');
  assert.match(allowed.stderr, /stop-fill 放行（budget）/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a Bash dispatcher PostToolUse with is_error is not a launch', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 1, queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  run(sb, {
    hook_event_name: 'PostToolUse', session_id: 'sess-bash-err', tool_name: 'Bash', is_error: true,
    tool_input: { command: 'bash scripts/dispatch-hetero.sh --role implementer' },
  }, env);
  const top = run(sb, { hook_event_name: 'Stop', session_id: 'sess-bash-err' }, env);
  assert.equal(JSON.parse(top.stdout).decision, 'block');

  run(sb, {
    hook_event_name: 'PostToolUse', session_id: 'sess-bash-res', tool_name: 'Bash',
    tool_input: { command: 'bash scripts/dispatch-author.sh --role implementer' },
    tool_response: { is_error: true },
  }, env);
  const nested = run(sb, { hook_event_name: 'Stop', session_id: 'sess-bash-res' }, env);
  assert.equal(JSON.parse(nested.stdout).decision, 'block');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('marker fallback task counts as launched so Stop does not block on another startable task', () => {
  const sb = sandbox();
  const sid = 'sess-mark-launch';
  const taskB = '01M8MARKERB00000000000000B';
  const modes = path.join(sb.root, 'modes');
  fs.mkdirSync(modes, { mode: 0o700 });
  fs.writeFileSync(path.join(modes, `${sid}.json`), JSON.stringify({
    level: null,
    expires_at: new Date(Date.now() + 3600e3).toISOString(),
    fleet_task_id: BRIEF_TASK,
  }));
  preTool(sb, sid, 'plain brief\n');
  const start = run(sb, {
    hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'child-mark-launch',
  }, { AUTOPILOT_SESSION_MODE_DIR: modes });
  assert.equal(start.stdout, '');
  const args = fs.readFileSync(sb.argvLog, 'utf8');
  assert.match(args, new RegExp(`--child child-mark-launch --task ${BRIEF_TASK}`));
  const floor = seatFloor(sb, {
    startable: 1,
    startable_tasks: [{ task_id: taskB, title: '另一張可開', budget_capped: false }],
  });
  const stop = run(sb, { hook_event_name: 'Stop', session_id: sid }, { FLOOR_JSON: floor });
  assert.equal(JSON.parse(stop.stdout).decision, 'block');
  assert.match(JSON.parse(stop.stdout).reason, new RegExp(taskB));
  liveChild(sb, sid, 'child-mark-launch');
  const covered = run(sb, { hook_event_name: 'Stop', session_id: sid }, { FLOOR_JSON: floor });
  assert.equal(covered.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a control keyword in argument position does not hide a dispatcher', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 1, queued: 1, productive: 0 }] });
  const tasks = tasksFile(sb, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks };
  run(sb, {
    hook_event_name: 'PostToolUse', session_id: 'sess-echo-for', tool_name: 'Bash',
    tool_input: { command: 'echo for; ./scripts/dispatch-author.sh --role implementer' },
  }, env);
  const echoState = JSON.parse(fs.readFileSync(path.join(sb.live, 'subagent-refill', 'sess-echo-for', 'stop-fill.json'), 'utf8'));
  assert.equal(echoState.launched, true);
  const echoed = run(sb, { hook_event_name: 'Stop', session_id: 'sess-echo-for' }, env);
  assert.equal(JSON.parse(echoed.stdout).decision, 'block');
  liveChild(sb, 'sess-echo-for', 'echo-child');
  const echoedCovered = run(sb, { hook_event_name: 'Stop', session_id: 'sess-echo-for' }, env);
  assert.equal(echoedCovered.stdout, '');

  run(sb, {
    hook_event_name: 'PostToolUse', session_id: 'sess-arg-do', tool_name: 'Bash',
    tool_input: { command: 'scripts/dispatch-author.sh do' },
  }, env);
  const doState = JSON.parse(fs.readFileSync(path.join(sb.live, 'subagent-refill', 'sess-arg-do', 'stop-fill.json'), 'utf8'));
  assert.equal(doState.launched, true);
  const argDo = run(sb, { hook_event_name: 'Stop', session_id: 'sess-arg-do' }, env);
  assert.equal(JSON.parse(argDo.stdout).decision, 'block');
  liveChild(sb, 'sess-arg-do', 'do-child');
  const argCovered = run(sb, { hook_event_name: 'Stop', session_id: 'sess-arg-do' }, env);
  assert.equal(argCovered.stdout, '');

  run(sb, {
    hook_event_name: 'PostToolUse', session_id: 'sess-real-for', tool_name: 'Bash',
    tool_input: { command: 'for s in a; do scripts/dispatch-author.sh "$s"; done' },
  }, env);
  assert.equal(fs.existsSync(path.join(sb.live, 'subagent-refill', 'sess-real-for', 'stop-fill.json')), false);
  const realFor = run(sb, { hook_event_name: 'Stop', session_id: 'sess-real-for' }, env);
  assert.equal(JSON.parse(realFor.stdout).decision, 'block');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('UserPromptSubmit does not count an unended child idle for 45 minutes as running', () => {
  const sb = sandbox();
  const sid = 'sess-oldchild';
  const floorFile = path.join(sb.root, 'floor.json');
  fs.writeFileSync(floorFile, JSON.stringify({ couriers: [{ seats: [{ seat: 'seat1', startable: 4, productive: 0 }] }] }));
  const adir = path.join(sb.live, 'agents', sid);
  fs.mkdirSync(adir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(adir, 'old.json'), JSON.stringify({
    schema: 'autopilot.agent-activity/1', session_id: sid, agent_id: 'old', last_tool_at: new Date(Date.now() - 45 * 60e3).toISOString(), last_tool_name: 'Bash',
  }));
  const r = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: sid }, { FLOOR_JSON: floorFile });
  assert.match(r.stdout, /在跑 0 條，缺 4 條/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('UserPromptSubmit still counts an unended child whose last tool call was 5 minutes ago', () => {
  const sb = sandbox();
  const sid = 'sess-oldchild';
  const floorFile = path.join(sb.root, 'floor.json');
  fs.writeFileSync(floorFile, JSON.stringify({ couriers: [{ seats: [{ seat: 'seat1', startable: 4, productive: 0 }] }] }));
  const adir = path.join(sb.live, 'agents', sid);
  fs.mkdirSync(adir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(adir, 'old.json'), JSON.stringify({
    schema: 'autopilot.agent-activity/1', session_id: sid, agent_id: 'old', last_tool_at: new Date(Date.now() - 5 * 60e3).toISOString(), last_tool_name: 'Bash',
  }));
  const r = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: sid }, { FLOOR_JSON: floorFile });
  assert.match(r.stdout, /在跑 1 條，缺 3 條/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('gap above zero blocks and names the tasks; gap zero allows (reverse drops one child)', () => {
  const sb = sandbox();
  const sid = 'sess-gap';
  const floor = seatFloor(sb, {
    startable: 2,
    startable_tasks: [
      { task_id: CAP_A, title: '甲', budget_capped: false },
      { task_id: CAP_B, title: '乙', budget_capped: false },
    ],
  });
  const env = { FLOOR_JSON: floor };
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: sid }, env);
  const body = JSON.parse(blocked.stdout);
  assert.equal(body.decision, 'block');
  assert.match(body.reason, /缺 2 條/);
  assert.match(body.reason, new RegExp(CAP_A));
  assert.match(body.reason, new RegExp(CAP_B));
  liveChild(sb, sid, 'c1');
  liveChild(sb, sid, 'c2');
  const covered = run(sb, { hook_event_name: 'Stop', session_id: sid }, env);
  assert.equal(covered.stdout, '');
  fs.rmSync(path.join(sb.live, 'agents', sid, 'c2.json'));
  const short = run(sb, { hook_event_name: 'Stop', session_id: sid }, env);
  const again = JSON.parse(short.stdout);
  assert.equal(again.decision, 'block');
  assert.match(again.reason, /缺 1 條/);
  assert.match(again.reason, new RegExp(CAP_A));
  assert.match(again.reason, new RegExp(CAP_B));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a budget cap allows Stop; the same gap without the cap blocks', () => {
  const sb = sandbox();
  const capped = seatFloor(sb, {
    capped: 'budget',
    startable: 1,
    startable_tasks: [{ task_id: CAP_A, title: '頂額', budget_capped: false }],
  });
  const allow = run(sb, { hook_event_name: 'Stop', session_id: 'sess-cap-allow' }, { FLOOR_JSON: capped });
  assert.equal(allow.stdout, '');
  assert.match(allow.stderr, /stop-fill 放行（budget）/);
  const open = seatFloor(sb, {
    startable: 1,
    startable_tasks: [{ task_id: CAP_A, title: '頂額', budget_capped: false }],
  });
  const block = run(sb, { hook_event_name: 'Stop', session_id: 'sess-cap-block' }, { FLOOR_JSON: open });
  assert.equal(JSON.parse(block.stdout).decision, 'block');
  assert.match(JSON.parse(block.stdout).reason, /缺 1 條/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('build/test rows on the ctl courier allow Stop; off ctl, or a non-build row, blocks', () => {
  const sb = sandbox();
  const build = seatFloor(sb, {
    startable: 1,
    startable_tasks: [{ task_id: CAP_A, title: '建置', budget_capped: false, kind: 'build' }],
  });
  const allow = run(sb, { hook_event_name: 'Stop', session_id: 'sess-ctl-allow' }, {
    FLOOR_JSON: build, FLEET_ADDRESS: 'ns/cookys-ctl/seat1',
  });
  assert.equal(allow.stdout, '');
  assert.match(allow.stderr, /stop-fill 放行（ctl-build）/);
  const off = run(sb, { hook_event_name: 'Stop', session_id: 'sess-ctl-off' }, { FLOOR_JSON: build });
  assert.equal(JSON.parse(off.stdout).decision, 'block');
  const impl = seatFloor(sb, {
    startable: 1,
    startable_tasks: [{ task_id: CAP_B, title: '實作', budget_capped: false, kind: 'impl' }],
  });
  const still = run(sb, { hook_event_name: 'Stop', session_id: 'sess-ctl-impl' }, {
    FLOOR_JSON: impl, FLEET_ADDRESS: 'ns/cookys-ctl/seat1',
  });
  assert.equal(JSON.parse(still.stdout).decision, 'block');
  assert.match(JSON.parse(still.stdout).reason, new RegExp(CAP_B));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('two Stops whose gap did not shrink then the third is allowed', () => {
  const sb = sandbox();
  const sid = 'sess-stall';
  const floor = seatFloor(sb, {
    startable: 2,
    startable_tasks: [
      { task_id: CAP_A, title: '甲', budget_capped: false },
      { task_id: CAP_B, title: '乙', budget_capped: false },
    ],
  });
  const env = { FLOOR_JSON: floor };
  const first = run(sb, { hook_event_name: 'Stop', session_id: sid }, env);
  const second = run(sb, { hook_event_name: 'Stop', session_id: sid, stop_hook_active: true }, env);
  const third = run(sb, { hook_event_name: 'Stop', session_id: sid, stop_hook_active: true }, env);
  assert.equal(JSON.parse(first.stdout).decision, 'block');
  assert.equal(JSON.parse(second.stdout).decision, 'block');
  assert.equal(third.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a smaller gap keeps blocking past two Stops', () => {
  const sb = sandbox();
  const sid = 'sess-shrink';
  const floor = seatFloor(sb, {
    startable: 3,
    startable_tasks: [
      { task_id: CAP_A, title: '甲', budget_capped: false },
      { task_id: CAP_B, title: '乙', budget_capped: false },
      { task_id: CAP_C, title: '丙', budget_capped: false },
    ],
  });
  const env = { FLOOR_JSON: floor };
  assert.equal(JSON.parse(run(sb, { hook_event_name: 'Stop', session_id: sid }, env).stdout).decision, 'block');
  liveChild(sb, sid, 'c1');
  assert.match(JSON.parse(run(sb, { hook_event_name: 'Stop', session_id: sid }, env).stdout).reason, /缺 2 條/);
  liveChild(sb, sid, 'c2');
  const third = JSON.parse(run(sb, { hook_event_name: 'Stop', session_id: sid }, env).stdout);
  assert.equal(third.decision, 'block');
  assert.match(third.reason, /缺 1 條/);
  const held = JSON.parse(run(sb, { hook_event_name: 'Stop', session_id: sid }, env).stdout);
  assert.equal(held.decision, 'block');
  assert.equal(run(sb, { hook_event_name: 'Stop', session_id: sid }, env).stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('two Stops with the same running count allow the third and write one patrol audit line', () => {
  const sb = sandbox();
  const sid = 'sess-stall';
  const floor = seatFloor(sb, {
    startable: 1,
    startable_tasks: [{ task_id: CAP_A, title: '甲', budget_capped: false }],
  });
  const env = { FLOOR_JSON: floor };
  assert.equal(JSON.parse(run(sb, { hook_event_name: 'Stop', session_id: sid }, env).stdout).decision, 'block');
  assert.equal(JSON.parse(run(sb, { hook_event_name: 'Stop', session_id: sid }, env).stdout).decision, 'block');
  const third = run(sb, { hook_event_name: 'Stop', session_id: sid }, env);
  assert.equal(third.stdout, '');
  const audit = fs.readFileSync(path.join(sb.live, 'subagent-refill', sid, 'audit.jsonl'), 'utf8');
  assert.match(audit, /"reason":"stall"/);
  const fourth = run(sb, { hook_event_name: 'Stop', session_id: sid }, env);
  assert.equal(fourth.stdout, '');
  const again = fs.readFileSync(path.join(sb.live, 'subagent-refill', sid, 'audit.jsonl'), 'utf8');
  assert.equal(again.split('"reason":"stall"').length - 1, 1);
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

test('only a live other-seat task: wait releases; fleet-internal external, self, waiting, other types, missing and ended stay startable', () => {
  const sb = sandbox();
  const mine = '01M8MINEWAIT000000000000001';
  const other = '01M8OTHERSEAT0000000000001';
  const selfTarget = '01M8SELFTARGET000000000001';
  const waitingTarget = '01M8WAITTARGET000000000001';
  const endedTarget = '01M8ENDEDTARGET00000000001';
  const missing = '01M8MISSINGTARGET0000000001';
  const rows = [
    { task_id: mine, title: '別席活單', state: 'queued', owner: ADDRESS, waiting_on: `task:${other}` },
    { task_id: other, title: '對方在做', state: 'running', owner: 'ns/c/seat2', waiting_on: null },
    { task_id: selfTarget, title: '自己的單', state: 'running', owner: ADDRESS, waiting_on: null },
    { task_id: waitingTarget, title: '對方也在等', state: 'waiting', owner: 'ns/c/seat2', waiting_on: 'task:01M8SOMEOTHER00000000000001' },
    { task_id: endedTarget, title: '已結束', state: 'done', owner: 'ns/c/seat2', waiting_on: null },
  ];
  let seq = 0;
  const park = (id, waiting_on) => {
    const floor = seatFloor(sb, {
      startable: 1,
      startable_tasks: [{ task_id: id, title: id, budget_capped: false }],
    });
    const tasks = tasksFile(sb, [
      ...rows.filter((row) => row.task_id !== id),
      { task_id: id, title: id, state: 'queued', owner: ADDRESS, waiting_on },
    ]);
    seq += 1;
    return run(sb, { hook_event_name: 'Stop', session_id: `sess-park-${seq}` }, { FLOOR_JSON: floor, TASKS_JSON: tasks });
  };
  const released = park(mine, `task:${other}@merged`);
  assert.equal(released.stdout, '', 'task:<id>@merged on a live other seat');
  const plain = park(mine, `task:${other}`);
  assert.equal(plain.stdout, '');
  for (const [id, waiting_on] of [
    [mine, `external:ns/c/seat2 task:${other}`],
    [mine, `external:card:d-abcdef01`],
    [mine, `task:${selfTarget}`],
    [mine, `task:${waitingTarget}`],
    [mine, `task:${endedTarget}`],
    [mine, `task:${missing}`],
    [mine, 'person:pm--claude'],
    [mine, 'card:d-abcdef01'],
    [mine, 'resource:gpu-slot'],
  ]) {
    const blocked = park(id, waiting_on);
    const body = JSON.parse(blocked.stdout);
    assert.equal(body.decision, 'block', waiting_on);
    assert.match(body.reason, new RegExp(id));
    assert.doesNotMatch(body.reason, /waiting_on/);
  }
  const unread = run(sb, { hook_event_name: 'Stop', session_id: 'sess-hub-down' }, {
    FLOOR_JSON: seatFloor(sb, {
      startable: 1,
      startable_tasks: [{ task_id: mine, title: '在等', budget_capped: false }],
    }),
    TASKS_RC: '2',
  });
  const unreadBody = JSON.parse(unread.stdout);
  assert.equal(unreadBody.decision, undefined, 'floor-only list never blocks Stop');
  // wake-digest: hub unreadable keeps the state unknown; the floor list is not shown as fact.
  assert.match(unreadBody.systemMessage, /狀態未知/);
  assert.doesNotMatch(unreadBody.systemMessage, new RegExp(mine));
  const unreadAudit = fs.readFileSync(path.join(sb.live, 'subagent-refill', 'sess-hub-down', 'audit.jsonl'), 'utf8');
  assert.match(unreadAudit, /"decision":"degraded"/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a 2MB hub table is read, and exit 3 records degraded and names the floor list as unverified', () => {
  const sb = sandbox();
  const id = '01M8TWOMEG000000000000001';
  const floor = seatFloor(sb, {
    startable: 1,
    startable_tasks: [{ task_id: id, title: '可開', budget_capped: false }],
  });
  const big = JSON.stringify({ tasks: [{ task_id: id, title: 'x'.repeat(2 * 1024 * 1024), state: 'queued', owner: ADDRESS }] });
  const bigFile = path.join(sb.root, 'tasks-2mb.json');
  fs.writeFileSync(bigFile, big);
  const okRead = run(sb, { hook_event_name: 'Stop', session_id: 'sess-2mb' }, { FLOOR_JSON: floor, TASKS_JSON: bigFile });
  assert.equal(okRead.status, 0, okRead.stderr);
  assert.doesNotMatch(`${okRead.stderr}\n${okRead.stdout}`, /ENOBUFS/);
  assert.equal(JSON.parse(okRead.stdout).decision, 'block');
  const trunc = run(sb, { hook_event_name: 'Stop', session_id: 'sess-trunc' }, {
    FLOOR_JSON: floor,
    TASKS_JSON: bigFile,
    TASKS_RC: '3',
    COUNT_RC: '4',
  });
  const body = JSON.parse(trunc.stdout);
  assert.equal(body.decision, undefined);
  assert.match(body.systemMessage, /狀態未知/);
  assert.doesNotMatch(body.systemMessage, new RegExp(id));
  const audit = fs.readFileSync(path.join(sb.live, 'subagent-refill', 'sess-trunc', 'audit.jsonl'), 'utf8');
  assert.match(audit, /"decision":"degraded"/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('hub rc 3 with readable counts judges by counts and says the list is incomplete; rc 4 and rc 0 unchanged', () => {
  const id = '01M8TRUNCCOUNTS00000000001';
  const sb = sandbox();
  const bigFile = path.join(sb.root, 'tasks-trunc.json');
  fs.writeFileSync(bigFile, JSON.stringify({ tasks: [] }));
  // rc 3 + counts readable + nothing startable: pass, marked incomplete
  const none = seatFloor(sb, { startable: 0, startable_tasks: [] });
  const pass = run(sb, { hook_event_name: 'Stop', session_id: 'sess-rc3-pass' }, { FLOOR_JSON: none, TASKS_JSON: bigFile, TASKS_RC: '3' });
  assert.equal(pass.status, 0, pass.stderr);
  assert.doesNotMatch(pass.stdout, /block/);
  assert.match(pass.stderr, /清單不完整，以 counts 為準/);
  // rc 3 + counts readable + startable work: blocks on the real list, not on 狀態未知
  const some = path.join(sb.root, 'floor-some.json');
  fs.writeFileSync(some, fs.readFileSync(seatFloor(sb, { startable: 1, startable_tasks: [{ task_id: id, title: '可開', budget_capped: false }] })));
  const blk = JSON.parse(run(sb, { hook_event_name: 'Stop', session_id: 'sess-rc3-blk' }, { FLOOR_JSON: some, TASKS_JSON: bigFile, TASKS_RC: '3' }).stdout);
  assert.equal(blk.decision, 'block');
  assert.doesNotMatch(blk.reason, /狀態未知/);
  assert.match(blk.reason, new RegExp(id));
  // rc 3 + counts unreadable: no block, advisory naming the floor list as unverified (01M914XN50)
  const closed = JSON.parse(run(sb, { hook_event_name: 'Stop', session_id: 'sess-rc3-nocount' }, { FLOOR_JSON: some, TASKS_JSON: bigFile, TASKS_RC: '3', COUNT_RC: '4' }).stdout);
  assert.equal(closed.decision, undefined);
  assert.match(closed.systemMessage, /狀態未知/);
  // rc 4 on the list: advisory the same way even though counts are readable
  const rc4 = JSON.parse(run(sb, { hook_event_name: 'Stop', session_id: 'sess-rc4' }, { FLOOR_JSON: some, TASKS_JSON: bigFile, TASKS_RC: '4' }).stdout);
  assert.equal(rc4.decision, undefined);
  assert.match(rc4.systemMessage, /狀態未知/);
  // rc 0: unchanged, no incomplete marker
  const ok = run(sb, { hook_event_name: 'Stop', session_id: 'sess-rc0' }, { FLOOR_JSON: none, TASKS_JSON: bigFile });
  assert.equal(ok.status, 0);
  assert.doesNotMatch(ok.stderr, /清單不完整/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('legacy Stop branch (no startable_tasks): hub rc 3 with readable counts is incomplete, not 狀態未知; counts unreadable passes with one advisory line', () => {
  const sb = sandbox();
  const floor = seatFloor(sb, { queued: 0, startable: undefined });
  const bigFile = path.join(sb.root, 'tasks-legacy-trunc.json');
  fs.writeFileSync(bigFile, JSON.stringify({ tasks: [] }));
  const pass = run(sb, { hook_event_name: 'Stop', session_id: 'sess-legacy-rc3' }, { FLOOR_JSON: floor, TASKS_JSON: bigFile, TASKS_RC: '3' });
  assert.equal(pass.status, 0, pass.stderr);
  assert.doesNotMatch(pass.stdout, /狀態未知/);
  assert.match(pass.stderr, /清單不完整，以 counts 為準/);
  const open = run(sb, { hook_event_name: 'Stop', session_id: 'sess-legacy-nocount' }, { FLOOR_JSON: floor, TASKS_JSON: bigFile, TASKS_RC: '3', COUNT_RC: '4' });
  assert.equal(open.stdout.trim(), '', 'an unreadable hub never blocks the Stop');
  assert.match(open.stderr, /stop-fill 放行（狀態未知/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('legacy count ignores other seats: a foreign queued row released by a live wait never cancels this seat\'s runnable task', () => {
  const sb = sandbox();
  const floor = seatFloor(sb, { queued: 1, startable: undefined });
  const tasks = tasksFile(sb, [
    { task_id: '01M8MINERUNNABLE0000000001', title: '我的', state: 'queued', owner: ADDRESS, waiting_on: null },
    { task_id: '01M8FOREIGNQUEUED0000000001', title: '別席的', state: 'queued', owner: 'ns/c/seat2', waiting_on: 'task:01M8THIRDLIVE000000000001' },
    { task_id: '01M8THIRDLIVE000000000001', title: '第三席', state: 'running', owner: 'ns/c/seat3', waiting_on: null },
  ]);
  const res = run(sb, { hook_event_name: 'Stop', session_id: 'sess-legacy-owner' }, { FLOOR_JSON: floor, TASKS_JSON: tasks });
  assert.equal(JSON.parse(res.stdout).decision, 'block');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('Stop with 21 startable names only the capped 8 and omits the 9th', () => {
  const sb = sandbox();
  const rows = [];
  for (let i = 1; i <= 21; i += 1) {
    rows.push({ task_id: `01M8LIST${String(i).padStart(20, '0')}`, title: `t${i}`, budget_capped: false });
  }
  const floor = seatFloor(sb, { startable: 21, startable_tasks: rows });
  const blocked = run(sb, { hook_event_name: 'Stop', session_id: 'sess-list' }, { FLOOR_JSON: floor });
  const body = JSON.parse(blocked.stdout);
  assert.match(body.reason, /可開工 21 張（目標 8 條，上限 8）/);
  assert.match(body.reason, /缺 8 條/);
  assert.match(body.reason, /前 8 張/);
  assert.match(body.reason, new RegExp(rows[0].task_id));
  assert.match(body.reason, new RegExp(rows[7].task_id));
  assert.doesNotMatch(body.reason, new RegExp(rows[8].task_id));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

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
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, seatEnv(sb));
  assert.equal(fs.existsSync(pendingFile(sb, sid)), false);

  const sb2 = sandbox();
  writeBudget(sb2, sid, { lastContext: 180000 });
  writeConsole(sb2, consoleDoc(
    [{ task_id: TASK, title: 'P0', state: 'open', priority: 'P0' }],
    [{ agent_id: 'child-1', state: 'running' }],
  ));
  run(sb2, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, seatEnv(sb2));
  const pending = JSON.parse(fs.readFileSync(pendingFile(sb2, sid), 'utf8'));
  assert.equal(pending.task_id, TASK);
  fs.rmSync(sb.root, { recursive: true, force: true });
  fs.rmSync(sb2.root, { recursive: true, force: true });
});

test('context gate at the hook: 250k hands off only on a clean line and resumes task ids', () => {
  const sid = 'sess-hand';
  const inflight = {
    agent_id: 'live-1', state: 'running', task_id: '01HANDOFF0000000000000001', worktree: 'wt', progress: 'half',
  };
  const dirty = sandbox();
  writeBudget(dirty, sid, { lastContext: 250000 });
  fs.writeFileSync(path.join(dirty.root, 'untracked.txt'), 'x');
  const repo = path.join(dirty.root, 'repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['-C', repo, 'init', '-q']);
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x');
  writeConsole(dirty, consoleDoc(
    [{ task_id: TASK, title: '新單', state: 'open' }],
    [{ agent_id: 'child-1', state: 'running' }, inflight],
  ));
  run(dirty, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1', cwd: repo }, seatEnv(dirty));
  assert.equal(fs.existsSync(pendingFile(dirty, sid)), false);

  const clean = sandbox();
  writeBudget(clean, sid, { lastContext: 250000 });
  const repo2 = path.join(clean.root, 'repo');
  fs.mkdirSync(repo2);
  const g = (...a) => spawnSync('git', ['-C', repo2, ...a], { encoding: 'utf8' });
  g('init', '-q');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
  writeConsole(clean, consoleDoc([], [{ agent_id: 'child-1', state: 'running' }, inflight]));
  run(clean, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1', cwd: repo2 }, seatEnv(clean));
  const pending = JSON.parse(fs.readFileSync(pendingFile(clean, sid), 'utf8'));
  assert.equal(pending.kind, 'handoff');
  assert.deepEqual(pending.resume_task_ids, ['01HANDOFF0000000000000001']);
  const delivered = run(clean, { hook_event_name: 'Stop', session_id: sid }, seatEnv(clean));
  assert.match(JSON.parse(delivered.stdout).reason, /handoff-note\.js/);
  assert.match(JSON.parse(delivered.stdout).reason, /01HANDOFF0000000000000001/);
  fs.rmSync(dirty.root, { recursive: true, force: true });
  fs.rmSync(clean.root, { recursive: true, force: true });
});

test('context gate at the hook: 250k with the line not ready still refills P0', () => {
  const sb = sandbox();
  const sid = 'sess-p0-hand';
  writeBudget(sb, sid, { lastContext: 250000 });
  writeConsole(sb, consoleDoc(
    [{ task_id: TASK, title: 'P0', state: 'open', priority: 'P0' }],
    [{ agent_id: 'child-1', state: 'running' }, { agent_id: 'live-1', state: 'running', task_id: 'T1' }],
  ));
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1', cwd: sb.root }, seatEnv(sb));
  const pending = JSON.parse(fs.readFileSync(pendingFile(sb, sid), 'utf8'));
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
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1', transcript_path: tp }, seatEnv(sb));
  const pending = JSON.parse(fs.readFileSync(pendingFile(sb, sid), 'utf8'));
  assert.deepEqual(pending.fill_ids, [a, p0]);
  assert.equal(pending.deficit, 2);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('pressure-stop-delivery: SubagentStop queues the stop and parent PostToolUse emits it once per minute', () => {
  const sb = sandbox();
  const sid = 'sess-shrink';
  const running = [
    { agent_id: 'child-1', state: 'running' },
    { agent_id: 'early', state: 'running', priority: 'normal', started_ms: 1 },
    { agent_id: 'late', state: 'running', priority: 'normal', started_ms: 5 },
    { agent_id: 'p0', state: 'running', priority: 'P0', started_ms: 9 },
  ];
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'x', state: 'open' }], running));
  const dir = path.join(sb.live, 'subagent-refill', sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pressure-high.json'), JSON.stringify({ since: Date.now() - 60000, appliedMinutes: 0, stopped: [] }));
  const env = { AUTOPILOT_SEAT_DISPATCH: 'on', AUTOPILOT_SEAT_DISPATCH_PRESSURE_DIR: highPressure(sb) };
  const stopped = run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, env);
  assert.doesNotMatch(stopped.stdout, /hookEventName/);
  const queued = JSON.parse(fs.readFileSync(path.join(dir, 'pressure-stop-queue.json'), 'utf8'));
  assert.deepEqual(queued.ids, ['late']);
  const before = JSON.parse(fs.readFileSync(path.join(dir, 'pressure-high.json'), 'utf8'));
  assert.equal(before.appliedMinutes, 0);
  assert.deepEqual(before.stopped, []);
  assert.equal(fs.existsSync(path.join(dir, 'pressure-stops.jsonl')), false);
  const childTool = run(sb, { hook_event_name: 'PostToolUse', session_id: sid, agent_id: 'child-1', tool_name: 'Read' }, env);
  assert.doesNotMatch(childTool.stdout, /請停止 subagent/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'pressure-high.json'), 'utf8')).appliedMinutes, 0);
  const delivered = run(sb, { hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Read' }, env);
  assert.match(delivered.stdout, /"hookEventName":"PostToolUse"/);
  assert.match(delivered.stdout, /請停止 subagent late（最晚開工的非 P0）/);
  const lines = fs.readFileSync(path.join(dir, 'pressure-stops.jsonl'), 'utf8').trim().split('\n');
  assert.deepEqual(lines.map((line) => JSON.parse(line).agent_id), ['late']);
  const stamp = JSON.parse(fs.readFileSync(path.join(dir, 'pressure-high.json'), 'utf8'));
  assert.equal(stamp.appliedMinutes, 1);
  assert.deepEqual(stamp.stopped, ['late']);
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, env);
  const again = fs.readFileSync(path.join(dir, 'pressure-stops.jsonl'), 'utf8').trim().split('\n');
  assert.equal(again.length, 1);
  fs.writeFileSync(path.join(dir, 'pressure-high.json'), JSON.stringify({ ...stamp, since: Date.now() - 120000 }));
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, env);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'pressure-high.json'), 'utf8')).appliedMinutes, 1);
  run(sb, { hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Read' }, env);
  const third = fs.readFileSync(path.join(dir, 'pressure-stops.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).agent_id);
  assert.deepEqual(third, ['late', 'early']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'pressure-high.json'), 'utf8')).appliedMinutes, 2);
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
  const failed = run(fail, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, {
    AUTOPILOT_SEAT_DISPATCH: 'on',
    AUTOPILOT_SEAT_DISPATCH_PLATFORM: 'win32',
    AUTOPILOT_SEAT_DISPATCH_WIN_PROBE: probeFail,
  });
  assert.match(failed.stderr, /fail-open low/);
  assert.equal(JSON.parse(fs.readFileSync(pendingFile(fail, sid), 'utf8')).task_id, TASK);

  const hot = sandbox();
  const probeHot = path.join(hot.root, 'probe.sh');
  fs.writeFileSync(probeHot, '#!/bin/sh\necho "96 50"\n', { mode: 0o755 });
  const running = [{ agent_id: 'child-1', state: 'running', priority: 'normal' }];
  for (let i = 0; i < 7; i += 1) running.push({ agent_id: `n${i}`, state: 'running', priority: 'normal', started_ms: i });
  writeConsole(hot, consoleDoc([{ task_id: TASK, title: '可開', state: 'open' }], running));
  run(hot, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, {
    AUTOPILOT_SEAT_DISPATCH: 'on',
    AUTOPILOT_SEAT_DISPATCH_PLATFORM: 'win32',
    AUTOPILOT_SEAT_DISPATCH_WIN_PROBE: probeHot,
  });
  assert.equal(fs.existsSync(pendingFile(hot, sid)), false);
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

test('handoff-after-new-p0: a ready P0 is admitted alone; handoff waits until that P0 has a checkpoint', () => {
  const sb = sandbox();
  const sid = 'sess-hand-p0';
  const p0 = '01M8HANDOFFP0000000000000P';
  const normal = '01M8HANDOFFN0000000000000N';
  const running = [];
  for (let i = 0; i < 8; i += 1) {
    running.push({
      agent_id: `n${i}`, state: 'running', priority: 'normal',
      task_id: `01RUN${String(i).padStart(22, '0')}`, worktree: 'wt', progress: 'half',
    });
  }
  const repo = path.join(sb.root, 'repo');
  fs.mkdirSync(repo);
  const g = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  g('init', '-q');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
  writeBudget(sb, sid, { lastContext: 250000 });
  writeConsole(sb, consoleDoc(
    [
      { task_id: p0, title: '急', state: 'open', priority: 'P0' },
      { task_id: normal, title: '普通', state: 'open', priority: 'normal' },
    ],
    [{ agent_id: 'child-1', state: 'running' }, ...running],
  ));
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1', cwd: repo }, seatEnv(sb));
  const pending = JSON.parse(fs.readFileSync(pendingFile(sb, sid), 'utf8'));
  assert.notEqual(pending.kind, 'handoff');
  assert.equal(pending.task_id, p0);
  const delivered = run(sb, { hook_event_name: 'Stop', session_id: sid, cwd: repo }, seatEnv(sb));
  const reason = JSON.parse(delivered.stdout).reason;
  assert.doesNotMatch(reason, /交接/);
  assert.match(reason, new RegExp(p0));
  writeConsole(sb, consoleDoc(
    [],
    [
      { agent_id: 'child-1', state: 'running' },
      ...running,
      { agent_id: 'p0a', state: 'running', priority: 'P0', task_id: p0, worktree: 'wt', progress: 'in' },
    ],
  ));
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1', cwd: repo }, seatEnv(sb));
  const later = JSON.parse(fs.readFileSync(pendingFile(sb, sid), 'utf8'));
  assert.equal(later.kind, 'handoff');
  assert.ok(later.resume_task_ids.includes(p0));
  for (const row of running) assert.ok(later.resume_task_ids.includes(row.task_id));
  const handed = run(sb, { hook_event_name: 'Stop', session_id: sid, cwd: repo }, seatEnv(sb));
  const handReason = JSON.parse(handed.stdout).reason;
  assert.match(handReason, /handoff-note\.js/);
  assert.match(handReason, new RegExp(p0));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('pressure-stop-delivery: two SubagentStop before delivery queue exactly one stop per elapsed minute', () => {
  const sb = sandbox();
  const sid = 'sess-shrink2';
  const running = [
    { agent_id: 'child-1', state: 'running' },
    { agent_id: 'early', state: 'running', priority: 'normal', started_ms: 1 },
    { agent_id: 'late', state: 'running', priority: 'normal', started_ms: 5 },
  ];
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'x', state: 'open' }], running));
  const dir = path.join(sb.live, 'subagent-refill', sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pressure-high.json'), JSON.stringify({ since: Date.now() - 60000, appliedMinutes: 0, stopped: [] }));
  const env = { AUTOPILOT_SEAT_DISPATCH: 'on', AUTOPILOT_SEAT_DISPATCH_PRESSURE_DIR: highPressure(sb) };
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, env);
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, env);
  const queued = JSON.parse(fs.readFileSync(path.join(dir, 'pressure-stop-queue.json'), 'utf8'));
  assert.deepEqual(queued.ids, ['late']);
  const delivered = run(sb, { hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Read' }, env);
  assert.match(delivered.stdout, /請停止 subagent late/);
  assert.doesNotMatch(delivered.stdout, /subagent early/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// 01M914XN50: hub slow (tasks --all fails) on UserPromptSubmit still names the floor list, marked unverified.
test('UserPromptSubmit with the hub down names the floor list as unverified instead of a bare 狀態未知', () => {
  const sb = sandbox();
  const id = '01M914XN50HUBDOWNPROMPT0001';
  const floor = seatFloor(sb, {
    startable: 1,
    startable_tasks: [{ task_id: id, title: '可開', budget_capped: false }],
  });
  const prompt = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-prompt-hub-down' }, { FLOOR_JSON: floor, TASKS_RC: '2' });
  const text = JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /狀態未知/);
  assert.doesNotMatch(text, new RegExp(id));
  const audit = fs.readFileSync(path.join(sb.live, 'subagent-refill', 'sess-prompt-hub-down', 'audit.jsonl'), 'utf8');
  assert.match(audit, /"decision":"degraded"/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// Review 01M9509FMS: the floor read stays live even with the read cache on, so a seat that just claimed or
// started a task never acts on the pre-write floor for the cache TTL.
test('floor is read live on every prompt even with the read cache on', () => {
  const sb = sandbox();
  const floorFile = path.join(sb.root, 'floor.json');
  fs.writeFileSync(floorFile, JSON.stringify({
    couriers: [{ courier: 'c', seats: [{ seat: 'seat1', startable: 4, productive: 0 }] }],
  }));
  const on = { FLOOR_JSON: floorFile, AUTOPILOT_FLEET_READ_CACHE: '' };
  run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-live' }, on);
  run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-live' }, on);
  const floors = fs.readFileSync(sb.argvLog, 'utf8').split('\n').filter((l) => /^patrol floor --all --json/.test(l));
  assert.equal(floors.length, 2, `floor must be read twice, argv log:\n${floors.join('\n')}`);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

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

test('fill order: P0 > P1 > P2 > P3 > unset, with the priority label on each id', () => {
  const r = orderedNudge([
    { id: PRIO(1), c: '2026-01-01T00:00:00Z' },
    { id: PRIO(2), p: 'P3', c: '2026-01-01T00:00:00Z' },
    { id: PRIO(3), p: 'P2', c: '2026-01-01T00:00:00Z' },
    { id: PRIO(4), p: 'P1', c: '2026-01-01T00:00:00Z' },
    { id: PRIO(5), p: 'P0', c: '2026-01-01T00:00:00Z' },
  ]);
  const want = [PRIO(5), PRIO(4), PRIO(3), PRIO(2), PRIO(1)];
  assert.deepEqual(r.nudgeIds, want);
  assert.deepEqual(r.stopIds, want);
  assert.match(r.text, new RegExp(`${PRIO(5)}\\(P0\\)（`));
  assert.match(r.text, new RegExp(`${PRIO(4)}\\(P1\\)（`));
  assert.match(r.text, new RegExp(`${PRIO(1)}\\(未設\\)（`));
  assert.match(r.reason, new RegExp(`- ${PRIO(4)}\\(P1\\): `));
});

test('fill order: same priority, higher fan_in first', () => {
  const r = orderedNudge([
    { id: PRIO(1), p: 'P1', f: 1, c: '2026-01-01T00:00:00Z' },
    { id: PRIO(2), p: 'P1', f: 5, c: '2026-02-01T00:00:00Z' },
    { id: PRIO(3), p: 'P1', c: '2026-01-01T00:00:00Z' },
  ]);
  assert.deepEqual(r.nudgeIds, [PRIO(2), PRIO(1), PRIO(3)]);
  assert.deepEqual(r.stopIds, [PRIO(2), PRIO(1), PRIO(3)]);
});

test('fill order: same priority and fan_in, older created_at first; no created_at last', () => {
  const r = orderedNudge([
    { id: PRIO(1), p: 'P2', f: 2, c: '2026-03-01T00:00:00Z' },
    { id: PRIO(2), p: 'P2', f: 2 },
    { id: PRIO(3), p: 'P2', f: 2, c: '2026-01-01T00:00:00Z' },
  ]);
  assert.deepEqual(r.nudgeIds, [PRIO(3), PRIO(1), PRIO(2)]);
  assert.deepEqual(r.stopIds, [PRIO(3), PRIO(1), PRIO(2)]);
});

test('shrink order: lowest priority first (unset before P3 before P1), then latest-started; P0 never', () => {
  const sb = sandbox();
  const sid = 'sess-shrink-prio';
  const running = [
    { agent_id: 'child-1', state: 'running' },
    { agent_id: 'p1late', state: 'running', priority: 'P1', started_ms: 9 },
    { agent_id: 'unsetearly', state: 'running', started_ms: 1 },
    { agent_id: 'p3mid', state: 'running', priority: 'P3', started_ms: 5 },
    { agent_id: 'p3late', state: 'running', priority: 'P3', started_ms: 8 },
    { agent_id: 'p0', state: 'running', priority: 'P0', started_ms: 99 },
  ];
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 'x', state: 'open' }], running));
  const dir = path.join(sb.live, 'subagent-refill', sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pressure-high.json'), JSON.stringify({ since: Date.now() - 4 * 60000, appliedMinutes: 0, stopped: [] }));
  const env = { AUTOPILOT_SEAT_DISPATCH: 'on', AUTOPILOT_SEAT_DISPATCH_PRESSURE_DIR: highPressure(sb) };
  run(sb, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: 'child-1' }, env);
  const queued = JSON.parse(fs.readFileSync(path.join(dir, 'pressure-stop-queue.json'), 'utf8'));
  assert.deepEqual(queued.ids.slice(0, 4), ['unsetearly', 'p3late', 'p3mid', 'p1late']);
  assert.equal(queued.ids.includes('p0'), false);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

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

test('fill cap: 16 startable names at most 8 on prompt and Stop, cap factor stated', () => {
  const { prompt, stop } = capRun(16, 0, 'sess-cap16');
  const text = JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /目標 8 條，上限 8/);
  assert.match(text, /缺 8 條/);
  assert.equal((text.match(/01M8CAPFILL/g) || []).length, 8);
  const reason = JSON.parse(stop.stdout).reason;
  assert.match(reason, /目標 8 條，上限 8/);
  assert.match(reason, /缺 8 條/);
  assert.equal((reason.match(/01M8CAPFILL/g) || []).length, 8);
});

test('fill cap: under the cap the wording is unchanged', () => {
  const { prompt } = capRun(3, 0, 'sess-cap3');
  const text = JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(text, /目標/);
  assert.match(text, /缺 3 條/);
});

test('shrink advisory: running above target gives a count advisory; Stop never blocks', () => {
  const { prompt, stop } = capRun(3, 5, 'sess-shrink');
  const text = JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, /本席在跑 5 條、目標 3 條（可開工 3、上限 8），超出 2 條：先收掉沒綁單的或最低優先的/);
  assert.equal(stop.status, 0);
  const body = JSON.parse(stop.stdout);
  assert.notEqual(body.decision, 'block');
  assert.match(body.systemMessage, /超出 2 條/);
});

test('live hub row shape: ball_holder of another seat and assignee_addr are honoured', () => {
  const sb = sandbox();
  const mine = CAPID(1);
  const theirs = CAPID(2);
  const timer = CAPID(3);
  const dep = CAPID(4);
  const blocker = CAPID(5);
  const floor = seatFloor(sb, {
    startable: 4,
    startable_tasks: [mine, theirs, timer, dep].map((id) => ({ task_id: id, title: id, budget_capped: false })),
  });
  const tasks = tasksFile(sb, [
    { task_id: mine, title: mine, state: 'queued', waiting_on: null, ball_holder: ADDRESS, assignee_addr: ADDRESS },
    { task_id: theirs, title: theirs, state: 'queued', waiting_on: null, ball_holder: 'ns/c/other', assignee_addr: ADDRESS },
    { task_id: timer, title: timer, state: 'queued', waiting_on: null, ball_holder: 'timer:2026-12-06T10:00:00.000Z', assignee_addr: ADDRESS },
    { task_id: dep, title: dep, state: 'queued', waiting_on: `task:${blocker}`, ball_holder: '', assignee_addr: ADDRESS },
    { task_id: blocker, title: blocker, state: 'running', waiting_on: null, ball_holder: 'ns/c/other', assignee_addr: 'ns/c/other' },
  ]);
  const out = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-live-shape' }, { FLOOR_JSON: floor, TASKS_JSON: tasks });
  const text = JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, new RegExp(mine));
  assert.match(text, new RegExp(timer));
  assert.doesNotMatch(text, new RegExp(theirs));
  assert.doesNotMatch(text, new RegExp(dep));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// Review of a9cb6d5314: a holder carrying the session generation (addr@gen) is still this seat.
test('live hub row shape: ball_holder with @generation is still my own row', () => {
  const sb = sandbox();
  const mine = CAPID(1);
  const floor = seatFloor(sb, { startable: 1, startable_tasks: [{ task_id: mine, title: mine, budget_capped: false }] });
  const tasks = tasksFile(sb, [
    { task_id: mine, title: mine, state: 'queued', waiting_on: null, ball_holder: `${ADDRESS}@3f2a`, assignee_addr: ADDRESS },
  ]);
  const out = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-live-gen' }, { FLOOR_JSON: floor, TASKS_JSON: tasks });
  assert.match(JSON.parse(out.stdout).hookSpecificOutput.additionalContext, new RegExp(mine));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('live hub row shape: fan_in is derived from waiting_on task: references', () => {
  const sb = sandbox();
  const a = CAPID(1);
  const b = CAPID(2);
  const w1 = CAPID(3);
  const w2 = CAPID(4);
  const floor = seatFloor(sb, { startable: 2, startable_tasks: [a, b].map((id) => ({ task_id: id, title: id, budget_capped: false })) });
  const tasks = tasksFile(sb, [
    { task_id: a, title: a, state: 'queued', waiting_on: null, priority: 'P1', created_at: '2026-01-01T00:00:00Z' },
    { task_id: b, title: b, state: 'queued', waiting_on: null, priority: 'P1', created_at: '2026-02-01T00:00:00Z' },
    { task_id: w1, title: w1, state: 'waiting', waiting_on: `task:${b}`, ball_holder: 'ns/c/other' },
    { task_id: w2, title: w2, state: 'waiting', waiting_on: `task:${b}@merged`, ball_holder: 'ns/c/other' },
  ]);
  const out = run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-fanin' }, { FLOOR_JSON: floor, TASKS_JSON: tasks });
  const text = JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
  assert.ok(text.indexOf(b) < text.indexOf(a), text);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// 01M955381X: floor-sourced list (hub read timed out) must drop tasks local records show terminal, and never block Stop.
test('hub down: floor list drops a locally-terminal task, names the live one, Stop is not blocked', () => {
  const sb = sandbox();
  const dead = '01M955381XTERMINAL0000001';
  const live = '01M955381XLIVETASK00000001';
  const stateDir = path.join(sb.root, 'fleet-state');
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(stateDir, 'tasks.json'), JSON.stringify({ tasks: [
    { task: { task_id: dead, state: 'done' }, local: {} },
    { task: { task_id: live, state: 'running' }, local: {} },
  ] }));
  const floor = seatFloor(sb, {
    startable: 2,
    startable_tasks: [
      { task_id: dead, title: '已結案', budget_capped: false },
      { task_id: live, title: '還活著', budget_capped: false },
    ],
  });
  const res = run(sb, { hook_event_name: 'Stop', session_id: 'sess-floor-term' }, { FLOOR_JSON: floor, TASKS_RC: '2', FLEET_STATE_DIR: stateDir });
  const body = JSON.parse(res.stdout);
  assert.equal(body.decision, undefined, 'floor-only list must not block Stop');
  assert.doesNotMatch(body.systemMessage, new RegExp(dead));
  assert.doesNotMatch(body.systemMessage, new RegExp(live), 'floor list is not presented as fact');
  assert.match(body.systemMessage, /狀態未知/);
  assert.equal(res.stdout.trim().split('\n').length, 1, 'one advisory line');
  // outbox record of this seat's own task result also drops a task
  const ob = path.join(sb.live, 'fleet-write-outbox');
  fs.mkdirSync(ob, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(ob, 'outbox.jsonl'), `${JSON.stringify({ id: 'a', argv: ['task', 'result', live, 'done'] })}\n`);
  const res2 = run(sb, { hook_event_name: 'Stop', session_id: 'sess-floor-term2' }, { FLOOR_JSON: floor, TASKS_RC: '2', FLEET_STATE_DIR: stateDir });
  assert.equal(res2.stdout, '', 'every floor task terminal: nothing named, nothing blocked');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// fleet 7af5e28e: console --json --seat-view, with one fast-rejection fallback for an older fleet.
function seatViewStub(sb, mode) {
  const body = {
    new: 'printf "%s" "$(cat CONSOLE)"; exit 0',
    old: 'case " $* " in *" --seat-view "*) echo "error: unexpected argument \'--seat-view\' found" >&2; echo "Usage: fleet console [OPTIONS]" >&2; exit 2;; esac; printf "%s" "$(cat CONSOLE)"; exit 0',
    hang: 'sleep 30; exit 0',
  }[mode].replace('CONSOLE', JSON.stringify(sb.consoleFile));
  fs.writeFileSync(sb.stub, `#!/bin/bash
printf '%s\\n' "$*" >> ${JSON.stringify(sb.argvLog)}
if [ "$1" = "patrol" ]; then exit 3; fi
if [ "$1" = "console" ]; then ${body}; fi
exit 99
`, { mode: 0o755 });
}

function consoleCalls(sb) {
  return fs.readFileSync(sb.argvLog, 'utf8').split('\n').filter((l) => l.startsWith('console'));
}

function seatViewRun(mode, extra) {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: '補下一條', state: 'open' }], [{ agent_id: 'child-1', state: 'running' }], 1));
  seatViewStub(sb, mode);
  const t0 = Date.now();
  const r = run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-sv', agent_id: 'child-1' }, extra);
  return { sb, r, ms: Date.now() - t0 };
}

test('seat-view (a): new fleet gets one console call with --seat-view and the result is used', () => {
  const { sb } = seatViewRun('new');
  assert.deepEqual(consoleCalls(sb), ['console --json --seat-view']);
  assert.equal(JSON.parse(fs.readFileSync(pendingFile(sb, 'sess-sv'), 'utf8')).task_id, TASK);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('seat-view (b): old fleet rejects the flag once, falls back to the plain form, later calls skip the flag', () => {
  const { sb } = seatViewRun('old');
  assert.deepEqual(consoleCalls(sb), ['console --json --seat-view', 'console --json']);
  assert.equal(JSON.parse(fs.readFileSync(pendingFile(sb, 'sess-sv'), 'utf8')).task_id, TASK);
  run(sb, { hook_event_name: 'SubagentStop', session_id: 'sess-sv2', agent_id: 'child-1' });
  assert.deepEqual(consoleCalls(sb).slice(2), ['console --json']);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('seat-view (c): a hanging fleet gets no fallback read and stays within the cap', () => {
  const { sb, ms } = seatViewRun('hang');
  assert.deepEqual(consoleCalls(sb), ['console --json --seat-view']);
  assert.ok(ms < 6000, `took ${ms} ms`);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// One seat's repeated SubagentStop runs share the console read: two runs inside the TTL spawn `fleet console` once.
// `--seat-view` answers for the calling seat, so two seats of one account (same uid) must not share it: each spawns.
// Negative control: with the cache bypassed (AUTOPILOT_FLEET_READ_CACHE=0) the same seat's two runs spawn it twice.
function consoleCacheRuns(cacheEnv, seats = [ADDRESS, ADDRESS]) {
  const sb = sandbox();
  writeConsole(sb, consoleDoc([{ task_id: TASK, title: 't', state: 'open' }], [{ agent_id: 'c1', state: 'running' }], 1));
  seats.forEach((seat, i) => {
    run(sb, { hook_event_name: 'SubagentStop', session_id: `sess-cc-${i}`, agent_id: 'c1' }, { FLOOR_RC: '3', AUTOPILOT_FLEET_READ_CACHE: cacheEnv, FLEET_ADDRESS: seat });
  });
  const n = fs.readFileSync(sb.argvLog, 'utf8').split('\n').filter((l) => l.startsWith('console --json')).length;
  fs.rmSync(sb.root, { recursive: true, force: true });
  return n;
}

test('console read is cached: two runs of one seat within the TTL run the fleet binary once', () => {
  assert.equal(consoleCacheRuns(''), 1);
});

test('seat-view read is per seat: two seats of one account each run the fleet binary', () => {
  assert.equal(consoleCacheRuns('', [ADDRESS, 'ns/c/seat2']), 2);
});

test('negative control: cache bypassed -> console runs twice', () => {
  assert.equal(consoleCacheRuns('0'), 2);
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
  assert.equal(fs.existsSync(pendingFile(sb, 'sess-bg1')), false);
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
  const r = run(sb, bgPayload(sb, 'sess-bg2', 'child-fin', tasks, '{"tool_result":"all done"}\n'));
  assert.equal(r.status, 0);
  assert.match(fs.readFileSync(sb.argvLog, 'utf8'), /child end .*--child child-fin .*--status ok/);
  assert.equal(JSON.parse(fs.readFileSync(pendingFile(sb, 'sess-bg2'), 'utf8')).task_id, TASK);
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

test('wake-digest: the same list inside the window blocks once; the repeat is absorbed and logged', () => {
  const sb = sandbox();
  assert.equal(JSON.parse(digestTurn(sb).stdout).decision, 'block');
  // resetStopFill runs on every prompt, so the old path would block again here; the digest absorbs it
  run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-digest' }, { AUTOPILOT_WAKE_DIGEST: '' });
  const again = digestTurn(sb);
  assert.equal(again.stdout.includes('"decision":"block"'), false);
  assert.deepEqual(wakeKinds(sb).filter((k) => k.endsWith('_stop') || k === 'stop_block'), ['stop_block', 'digested_stop']);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('wake-digest: re-emits when the window expired (bounded reconcile) or the list changed', () => {
  const sb = sandbox();
  digestTurn(sb);
  const stateFile = path.join(sb.live, 'subagent-refill', 'sess-digest', 'wake-digest.json');
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  st.stop.at -= 16 * 60 * 1000;
  fs.writeFileSync(stateFile, JSON.stringify(st));
  run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-digest' }, { AUTOPILOT_WAKE_DIGEST: '' });
  assert.equal(JSON.parse(digestTurn(sb).stdout).decision, 'block', 'window expired');
  run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-digest' }, { AUTOPILOT_WAKE_DIGEST: '' });
  const changed = digestTurn(sb, {}, [{ task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null }]);
  assert.equal(JSON.parse(changed.stdout).decision, 'block', 'changed list');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('wake-digest: a P0 row is never absorbed', () => {
  const sb = sandbox();
  const p0 = [{ task_id: FILL_A, title: '急件', state: 'queued', waiting_on: null, priority: 'P0' }];
  assert.equal(JSON.parse(digestTurn(sb, {}, p0).stdout).decision, 'block');
  run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-digest' }, { AUTOPILOT_WAKE_DIGEST: '' });
  assert.equal(JSON.parse(digestTurn(sb, {}, p0).stdout).decision, 'block');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('wake-digest: AUTOPILOT_WAKE_DIGEST=off keeps the old behaviour (negative control: repeat blocks again)', () => {
  const sb = sandbox();
  assert.equal(JSON.parse(digestTurn(sb, { AUTOPILOT_WAKE_DIGEST: 'off' }).stdout).decision, 'block');
  run(sb, { hook_event_name: 'UserPromptSubmit', session_id: 'sess-digest' }, { AUTOPILOT_WAKE_DIGEST: 'off' });
  assert.equal(JSON.parse(digestTurn(sb, { AUTOPILOT_WAKE_DIGEST: 'off' }).stdout).decision, 'block');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('wake-digest: the per-prompt nudge is injected once per window', () => {
  const sb = sandbox();
  const floor = floorFile(sb, { seats: [{ seat: 'seat1', startable: 2, queued: 2, productive: 0 }] });
  const tasks = tasksFile(sb, [
    { task_id: FILL_A, title: '先補這張', state: 'queued', waiting_on: null },
    { task_id: FILL_B, title: '第二張', state: 'queued', waiting_on: null },
  ]);
  const env = { FLOOR_JSON: floor, TASKS_JSON: tasks, AUTOPILOT_WAKE_DIGEST: '', AUTOPILOT_WAKE_LOG: path.join(sb.root, 'wake-log.jsonl') };
  const p = { hook_event_name: 'UserPromptSubmit', session_id: 'sess-digest-prompt' };
  assert.match(run(sb, p, env).stdout, /subagent/);
  assert.equal(run(sb, p, env).stdout.trim(), '');
  assert.deepEqual(wakeKinds(sb), ['notice', 'digested_notice']);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('wake-digest: hub timeout on Stop stays unknown, shows no floor list, and schedules one background retry', () => {
  const sb = sandbox();
  const floor = seatFloor(sb, { startable: 1, startable_tasks: [{ task_id: FILL_A, title: '在等', budget_capped: false }] });
  const res = run(sb, { hook_event_name: 'Stop', session_id: 'sess-digest-hub' }, { FLOOR_JSON: floor, TASKS_RC: '2', AUTOPILOT_WAKE_DIGEST: '' });
  const body = JSON.parse(res.stdout);
  assert.equal(body.decision, undefined);
  assert.match(body.systemMessage, /狀態未知/);
  assert.doesNotMatch(body.systemMessage, new RegExp(FILL_A));
  const dir = path.join(sb.live, 'subagent-refill', 'sess-digest-hub');
  assert.match(fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8'), /"decision":"hub-retry"/);
  assert.ok(fs.existsSync(path.join(dir, 'hub-retry.mark')));
  fs.rmSync(sb.root, { recursive: true, force: true });
});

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

test('hub down: two Stops in one window print 狀態未知 once; second prints nothing', () => {
  const sb = sandbox();
  const a = stopDown(sb, 'sess-hd-1');
  assert.match(JSON.parse(a.stdout).systemMessage, /狀態未知/);
  const b = stopDown(sb, 'sess-hd-1');
  assert.equal(b.stdout, '');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('hub down: escalates on the 3rd window only (2 windows plain, 3rd escalates, 4th does not repeat, hub recovery resets)', () => {
  const sb = sandbox();
  const sid = 'sess-hd-2';
  const ESC = /連續 3 個窗口讀不到/;
  const msgs = [];
  for (let i = 0; i < 4; i++) {
    if (i > 0) expireWindow(sb, sid);
    // mix Stop and UserPromptSubmit: they share one count
    if (i % 2 === 0) msgs.push(JSON.parse(stopDown(sb, sid).stdout).systemMessage);
    else msgs.push(promptText(promptDown(sb, sid)));
  }
  assert.doesNotMatch(msgs[0], ESC);
  assert.doesNotMatch(msgs[1], ESC);
  assert.match(msgs[1], /狀態未知/);
  assert.match(msgs[2], ESC);
  assert.match(msgs[2], /請回報 PM/);
  assert.doesNotMatch(msgs[3], ESC);
  assert.match(msgs[3], /狀態未知/);
  // hub reads fine again: count resets, the next failure run escalates afresh only on its 3rd window
  const okTasks = tasksFile(sb, [{ task_id: '01M8HUBDOWN00000000000001', title: '可開', state: 'queued', owner: ADDRESS }]);
  run(sb, { hook_event_name: 'UserPromptSubmit', session_id: sid }, { FLOOR_JSON: hubDownSeat(sb), TASKS_JSON: okTasks, AUTOPILOT_WAKE_DIGEST: 'on', AUTOPILOT_WAKE_LOG: 'off' });
  assert.equal(fs.existsSync(path.join(sb.live, 'subagent-refill', sid, 'hub-unknown.json')), false);
  expireWindow(sb, sid);
  assert.doesNotMatch(JSON.parse(stopDown(sb, sid).stdout).systemMessage, ESC);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('hub down: a prompt and a Stop in the same window count as one window (no early escalation)', () => {
  const sb = sandbox();
  const sid = 'sess-hd-4';
  const ESC = /連續 3 個窗口讀不到/;
  const unknownFile = path.join(sb.live, 'subagent-refill', sid, 'hub-unknown.json');
  const seen = [];
  for (let w = 0; w < 3; w++) {
    if (w > 0) expireWindow(sb, sid);
    seen.push(promptText(promptDown(sb, sid)));
    seen.push(JSON.parse(stopDown(sb, sid).stdout).systemMessage);
    assert.equal(JSON.parse(fs.readFileSync(unknownFile, 'utf8')).count, w + 1);
  }
  // windows 1-2 (4 emits) stay plain; only the 3rd window escalates, once
  for (const m of seen.slice(0, 4)) assert.doesNotMatch(m, ESC);
  assert.equal(seen.slice(4).filter((m) => ESC.test(m)).length, 1);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('hub down: a retry suppressed inside the 60 s mark never claims 已排', () => {
  const sb = sandbox();
  const off = { AUTOPILOT_WAKE_DIGEST: 'off' };
  const first = JSON.parse(stopDown(sb, 'sess-hd-3', off).stdout);
  assert.match(first.systemMessage, /已排一次背景重試/);
  const second = JSON.parse(stopDown(sb, 'sess-hd-3', off).stdout);
  assert.doesNotMatch(second.systemMessage, /已排/);
  assert.match(second.systemMessage, /未滿 60 秒/);
  assert.doesNotMatch(promptText(promptDown(sb, 'sess-hd-3', off)), /已排/);
  fs.rmSync(sb.root, { recursive: true, force: true });
});
