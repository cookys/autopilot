'use strict';
// 01M9KSDJETM — subagent child ticket lifecycle. PreToolUse(Agent) opens a fleet child ticket under the launch's
// parent ticket; SubagentStart persists the id per agent; SubagentStop closes the ticket and drops the record;
// closeSession (SessionEnd / resume) comments the ticket open (never closes) and drops the record.
// Every fleet call in here hits a fake fleet binary that records argv — the real hub is never reached.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'subagent-refill.js');
const PARENT_ID = '01M9JRP5TH85W6NATP2DBSAT2N';
const CHILD_ID = '01M9KSDJETMXDJGYWF3062W9AT';
const ADDRESS = 'acct/user/seat';

// Writable root for the per-test sandboxes. The acceptance run may strip TMPDIR and the seat container may mount
// /tmp read-only, so probe in order: TMPDIR, XDG_RUNTIME_DIR, the per-user runtime dir, os.tmpdir(), HOME cache.
let tmpRootMemo = null;
function tmpRoot() {
  if (tmpRootMemo !== null) return tmpRootMemo;
  const cands = [];
  if (process.env.TMPDIR) cands.push(process.env.TMPDIR);
  if (process.env.XDG_RUNTIME_DIR) cands.push(process.env.XDG_RUNTIME_DIR);
  if (process.platform === 'linux' && process.getuid) cands.push(path.join('/run/user', String(process.getuid())));
  cands.push(os.tmpdir());
  if (process.env.HOME) cands.push(path.join(process.env.HOME, '.cache', 'autopilot-hook-tests'));
  for (const c of cands) {
    try {
      fs.mkdirSync(c, { recursive: true });
      const probe = path.join(c, `.probe-${process.pid}`);
      fs.writeFileSync(probe, '');
      fs.unlinkSync(probe);
      tmpRootMemo = c;
      return c;
    } catch { /* try the next candidate */ }
  }
  throw new Error('no writable temp dir (TMPDIR, XDG_RUNTIME_DIR, /run/user/<uid>, os.tmpdir(), $HOME/.cache all refused)');
}

// Sandbox HOME + live dir + fake fleet that appends every argv to a log and prints CHILD_ID for `task open`.
function sandbox(tag, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(tmpRoot(), `child-task-${tag}-`));
  const home = path.join(root, 'home');
  const live = path.join(root, 'live');
  const xdg = path.join(root, 'xdg');
  const log = path.join(root, 'fleet.log');
  const fake = path.join(root, 'fake-fleet');
  for (const d of [home, live, xdg]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(fake, [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "$FAKE_FLEET_LOG"`,
    'if [ "$1" = "task" ] && [ "$2" = "open" ]; then printf "opened %s\\n" "$FAKE_CHILD_ID"; fi',
    'exit 0',
  ].join('\n'), { mode: 0o755 });
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    XDG_RUNTIME_DIR: xdg,
    AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_FLEET_BIN: fake,
    FLEET_ADDRESS: ADDRESS,
    FAKE_FLEET_LOG: log,
    FAKE_CHILD_ID: CHILD_ID,
    // Outbox off: writes send synchronously into the fake fleet, so the log is complete when the hook returns.
    AUTOPILOT_WRITE_OUTBOX: '0',
    ...extraEnv,
  };
  return { root, home, live, xdg, log, fake, env };
}

// Run the hook the way the harness does: JSON payload on stdin, isolated env, always exit 0 by contract.
function runHook(sbx, payload) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 60000,
    env: sbx.env,
  });
  if (r.error) throw r.error;
  assert.strictEqual(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
}

function fleetCalls(sbx) {
  try { return fs.readFileSync(sbx.log, 'utf8').split('\n').filter(Boolean); } catch { return []; }
}

function clean(sbx) { fs.rmSync(sbx.root, { recursive: true, force: true }); }

test('child ticket: PreToolUse opens it, SubagentStart records it, SubagentStop closes it and drops the record', () => {
  const sbx = sandbox('a', { AUTOPILOT_SUBAGENT_CHILD_TASK: '1' });
  const sid = 'sessA';
  const agent = 'subA';
  const tu = 'tuA';
  try {
    runHook(sbx, {
      hook_event_name: 'PreToolUse',
      session_id: sid,
      tool_name: 'Agent',
      tool_input: { prompt: `Fleet-Task: ${PARENT_ID}\n\nDo the thing`, description: '實作\n子任務' },
      tool_use_id: tu,
    });
    const open = fleetCalls(sbx).filter((l) => l.startsWith('task open '));
    assert.strictEqual(open.length, 1, `expected one task open, got: ${fleetCalls(sbx).join(' | ')}`);
    assert.ok(open[0].includes(`--parent ${PARENT_ID}`), open[0]);
    assert.ok(open[0].includes('[子代理] 實作 子任務'), open[0]);
    assert.ok(open[0].includes('--kind probe'), open[0]);

    runHook(sbx, { hook_event_name: 'SubagentStart', session_id: sid, agent_id: agent, tool_use_id: tu });
    const rec = path.join(sbx.live, 'subagent-refill', sid, 'child-task', agent);
    assert.strictEqual(fs.readFileSync(rec, 'utf8').trim(), CHILD_ID);

    runHook(sbx, { hook_event_name: 'SubagentStop', session_id: sid, agent_id: agent });
    const calls = fleetCalls(sbx);
    const close = calls.filter((l) => l.startsWith(`task close ${CHILD_ID} `));
    assert.strictEqual(close.length, 1, `expected one task close, got: ${calls.join(' | ')}`);
    assert.ok(close[0].includes(`--note 子代理結束 agent=${agent}`), close[0]);
    assert.ok(!fs.existsSync(rec), 'record file must be dropped after the close');
  } finally {
    clean(sbx);
  }
});

for (const [label, extra] of [['unset (default off)', {}], ['=0', { AUTOPILOT_SUBAGENT_CHILD_TASK: '0' }]]) test(`AUTOPILOT_SUBAGENT_CHILD_TASK ${label}: no child ticket is opened`, () => {
  const sbx = sandbox('b', extra);
  const sid = 'sessB';
  try {
    runHook(sbx, {
      hook_event_name: 'PreToolUse',
      session_id: sid,
      tool_name: 'Agent',
      tool_input: { prompt: `Fleet-Task: ${PARENT_ID}\n\nDo the thing`, description: '實作 子任務' },
      tool_use_id: 'tuB',
    });
    assert.ok(!fleetCalls(sbx).some((l) => l.startsWith('task open ')),
      `switch off must not open a child ticket: ${fleetCalls(sbx).join(' | ')}`);
    assert.ok(!fs.existsSync(path.join(sbx.live, 'subagent-refill', sid, 'child-task')));
  } finally {
    clean(sbx);
  }
});

test('closeSession comments (never closes) each child ticket and drops the record', () => {
  const sbx = sandbox('c', { AUTOPILOT_SUBAGENT_CHILD_TASK: '1' });
  const sid = 'sessC';
  const agent = 'subC';
  const rec = path.join(sbx.live, 'subagent-refill', sid, 'child-task', agent);
  fs.mkdirSync(path.dirname(rec), { recursive: true, mode: 0o700 });
  fs.writeFileSync(rec, CHILD_ID, { mode: 0o600 });
  // transcript dir without a subagents/ subdir: zero registry rows, so only the child-ticket path runs.
  const tp = path.join(sbx.root, 'transcripts', `${sid}.jsonl`);
  const keys = ['HOME', 'XDG_RUNTIME_DIR', 'AUTOPILOT_LIVE_DIR', 'FLEET_ADDRESS', 'FAKE_FLEET_LOG', 'FAKE_CHILD_ID', 'AUTOPILOT_WRITE_OUTBOX'];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  try {
    process.env.HOME = sbx.home;
    process.env.XDG_RUNTIME_DIR = sbx.xdg;
    process.env.AUTOPILOT_LIVE_DIR = sbx.live;
    process.env.FLEET_ADDRESS = ADDRESS;
    process.env.FAKE_FLEET_LOG = sbx.log;
    process.env.FAKE_CHILD_ID = CHILD_ID;
    process.env.AUTOPILOT_WRITE_OUTBOX = '0';
    const { closeSession } = require('../lib/child-close.js');
    const n = closeSession({ session_id: sid, transcript_path: tp }, { bin: sbx.fake, address: ADDRESS, result: 'session_end' });
    assert.strictEqual(n, 1);
    const calls = fleetCalls(sbx);
    const comment = calls.filter((l) => l.startsWith(`task comment ${CHILD_ID} `));
    assert.strictEqual(comment.length, 1, `expected one task comment, got: ${calls.join(' | ')}`);
    assert.ok(comment[0].includes('子代理中斷（session 結束或重開），請重派或 fleet task close'), comment[0]);
    assert.ok(!calls.some((l) => l.startsWith('task close')), 'an interrupt must never close the child ticket');
    assert.ok(!fs.existsSync(rec), 'record file must be dropped after the comment');
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    clean(sbx);
  }
});
