'use strict';

/**
 * work-order-adopt.test.js — PostToolUse hook suite for hooks/work-order-adopt.js.
 *
 * Covers:
 *   - opt-in off -> no adopt call, marker untouched, stdout empty, exit 0 (negative control);
 *   - mcp__fleet__task_progress with new id -> one adopt call (single `fleet task show`), marker updated, stdout empty, exit 0;
 *   - mcp__fleet__task_progress with same id and non-empty `stage` -> no adopt call;
 *   - mcp__fleet__task_progress with same id when marker has NO `stage` (killed earlier run) -> retries adopt;
 *   - Bash `fleet task progress <id>` with new id -> one adopt call, marker updated, stdout empty, exit 0;
 *   - unresolved task (exit 2 inside work-order-adopt.js) -> hook still exits 0 with empty stdout;
 *   - hub outage during session-mode's class re-read -> unresolved + wo_hub_unreadable; once the hub answers,
 *     the next task_progress or a later Bash call re-judges it without anyone re-adopting by hand.
 */

require('../scripts/lib/test-git-env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const HOOK_SCRIPT = path.resolve(__dirname, 'work-order-adopt.js');

function makeHookSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-adopt-hook-test-'));
  const repo = path.join(root, 'repo');
  const markerDir = path.join(root, 'markers');
  const binDir = path.join(root, 'bin');
  const fleetLog = path.join(root, 'fleet-calls.jsonl');
  const tasksFile = path.join(root, 'tasks.json');
  const configPath = path.join(root, 'config.json');

  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(markerDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(configPath, '{}\n');
  fs.writeFileSync(tasksFile, '{}\n');

  execFileSync('git', ['-C', repo, 'init', '-b', 'develop'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 't'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', '<email>'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n');
  execFileSync('git', ['-C', repo, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'seed'], { stdio: 'ignore' });

  const fleetStub = path.join(binDir, 'fleet-stub');
  fs.writeFileSync(
    fleetStub,
    `#!${process.execPath}
'use strict';
const fs = require('fs');
const args = process.argv.slice(2);
if (process.env.TEST_FLEET_LOG) {
  fs.appendFileSync(process.env.TEST_FLEET_LOG, JSON.stringify(args) + '\\n');
}
if (args[0] === 'task' && args[1] === 'show') {
  if (process.env.TEST_FLEET_DOWN_FROM) {
    const n = (fs.existsSync(process.env.TEST_FLEET_COUNT) ? Number(fs.readFileSync(process.env.TEST_FLEET_COUNT, 'utf8')) : 0) + 1;
    fs.writeFileSync(process.env.TEST_FLEET_COUNT, String(n));
    if (n >= Number(process.env.TEST_FLEET_DOWN_FROM)) { process.stderr.write('hub ETIMEDOUT\\n'); process.exit(1); }
  }
  const db = JSON.parse(fs.readFileSync(process.env.TEST_FLEET_TASKS, 'utf8'));
  const item = db[args[2]];
  if (!item) process.exit(2);
  process.stdout.write(JSON.stringify(item) + '\\n');
  process.exit(0);
}
process.exit(0);
`,
    { mode: 0o755 },
  );

  function setTasks(map) {
    fs.writeFileSync(tasksFile, `${JSON.stringify(map, null, 2)}\n`);
  }

  function clearFleetLog() {
    fs.rmSync(fleetLog, { force: true });
  }

  function readFleetCalls() {
    if (!fs.existsSync(fleetLog)) return [];
    return fs
      .readFileSync(fleetLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  function readMarker(sid) {
    const p = path.join(markerDir, `${sid}.json`);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  }

  function runHook(payload, envExtra = {}) {
    const env = { ...process.env };
    delete env.AUTOPILOT_TOKEN_SEAT;
    delete env.AUTOPILOT_SESSION_ID;
    delete env.AUTOPILOT_PARENT_SESSION_ID;
    delete env.AUTOPILOT_HOOK_WORK_ORDER_ADOPT;
    delete env.CLAUDE_CODE_SESSION_ID;
    delete env.CLAUDE_SESSION_ID;
    delete env.CODEX_THREAD_ID;
    Object.assign(env, {
      FLEET_BIN: fleetStub,
      TEST_FLEET_LOG: fleetLog,
      TEST_FLEET_TASKS: tasksFile,
      TEST_FLEET_COUNT: path.join(root, 'show-count'),
      AUTOPILOT_SESSION_MODE_DIR: markerDir,
      AUTOPILOT_CONFIG_FILE: configPath,
      AUTOPILOT_RUNS_WATCH_AUTOSTART: '0',
      ...envExtra,
    });
    return spawnSync(process.execPath, [HOOK_SCRIPT], {
      cwd: repo,
      env,
      input: typeof payload === 'string' ? payload : JSON.stringify(payload),
      encoding: 'utf8',
    });
  }

  function cleanup() {
    fs.rmSync(root, { recursive: true, force: true });
  }

  return {
    repo,
    markerDir,
    configPath,
    setTasks,
    clearFleetLog,
    readFleetCalls,
    readMarker,
    runHook,
    cleanup,
  };
}

test('negative control: opt-in off does nothing and spawns zero fleet calls', () => {
  const sbx = makeHookSandbox();
  try {
    sbx.setTasks({
      '01M7HOOK000000000000000001': {
        id: '01M7HOOK000000000000000001',
        title: '[S] Hook task one',
      },
    });

    const res = sbx.runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'sid-opt-off',
      cwd: sbx.repo,
      tool_name: 'mcp__fleet__task_progress',
      tool_input: { task_id: '01M7HOOK000000000000000001', status: 'working' },
    });

    assert.equal(res.status, 0);
    assert.equal(res.stdout, '');
    assert.equal(sbx.readMarker('sid-opt-off'), null);
    assert.equal(sbx.readFleetCalls().length, 0);
  } finally {
    sbx.cleanup();
  }
});

test('mcp__fleet__task_progress: new id adopts once (adopt + class re-read show); same id with stage skips; same id without stage retries', () => {
  const sbx = makeHookSandbox();
  try {
    sbx.setTasks({
      '01M7HOOK000000000000000001': {
        id: '01M7HOOK000000000000000001',
        title: '[M] Implement stage adopt\nPlan: plan-first',
      },
      '01M7KILLED0000000000000002': {
        id: '01M7KILLED0000000000000002',
        title: '[S] Recover killed adopt run',
      },
    });

    // First progress on new id -> adopts once, calling `fleet task show` strictly once
    const r1 = sbx.runHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'sid-mcp',
        cwd: sbx.repo,
        tool_name: 'mcp__fleet__task_progress',
        tool_input: { task_id: '01M7HOOK000000000000000001', note: 'starting' },
      },
      { AUTOPILOT_HOOK_WORK_ORDER_ADOPT: '1' },
    );
    assert.equal(r1.status, 0);
    assert.equal(r1.stdout, '');
    const m1 = sbx.readMarker('sid-mcp');
    assert.ok(m1);
    assert.equal(m1.fleet_task_id, '01M7HOOK000000000000000001');
    assert.equal(m1.wo_size, 'M');
    assert.equal(m1.stage, 'plan');
    const showCalls1 = sbx.readFleetCalls().filter((c) => c[0] === 'task' && c[1] === 'show');
    // adopt reads once; session-mode re-reads once for class facts (a caller hint cannot vouch for non-escalation).
    assert.equal(showCalls1.length, 2, 'adopt + session-mode class re-read: fleet task show exactly twice');

    // Second progress with the SAME task id AND non-empty stage -> NO adopt call at all
    sbx.clearFleetLog();
    const r2 = sbx.runHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'sid-mcp',
        cwd: sbx.repo,
        tool_name: 'mcp__fleet__task_progress',
        tool_input: { task_id: '01M7HOOK000000000000000001', note: 'still working' },
      },
      { AUTOPILOT_HOOK_WORK_ORDER_ADOPT: '1' },
    );
    assert.equal(r2.status, 0);
    assert.equal(r2.stdout, '');
    assert.equal(sbx.readFleetCalls().length, 0, 'same task_id with stage set must not invoke work-order-adopt');

    // Killed earlier run: marker already has fleet_task_id === id, but NO stage -> MUST retry adoption
    const now = Date.now();
    fs.writeFileSync(
      path.join(sbx.markerDir, 'sid-killed.json'),
      `${JSON.stringify(
        {
          session_id: 'sid-killed',
          level: null,
          repo_root: sbx.repo,
          started_at: new Date(now - 5000).toISOString(),
          expires_at: new Date(now + 3600 * 1000).toISOString(),
          fleet_task_id: '01M7KILLED0000000000000002',
          wo_task: '01M7KILLED0000000000000002',
          wo_size: 'S',
          size: 'S',
          wo_state: 'resolved',
        },
        null,
        2,
      )}\n`,
    );
    sbx.clearFleetLog();
    const rRetry = sbx.runHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'sid-killed',
        cwd: sbx.repo,
        tool_name: 'mcp__fleet__task_progress',
        tool_input: { task_id: '01M7KILLED0000000000000002', note: 'resuming after killed adopt' },
      },
      { AUTOPILOT_HOOK_WORK_ORDER_ADOPT: '1' },
    );
    assert.equal(rRetry.status, 0);
    assert.equal(rRetry.stdout, '');
    const mRetried = sbx.readMarker('sid-killed');
    assert.equal(mRetried.stage, 'implement', 'killed earlier run without stage must retry and set entry stage');
    const retryShowCalls = sbx.readFleetCalls().filter((c) => c[0] === 'task' && c[1] === 'show');
    assert.equal(retryShowCalls.length, 2, 'retry: adopt + session-mode class re-read');
  } finally {
    sbx.cleanup();
  }
});

test('Bash `fleet task progress <id>` adopts a new task and never blocks even on unresolved tasks', () => {
  const sbx = makeHookSandbox();
  try {
    sbx.setTasks({
      '01M7BASH000000000000000001': {
        id: '01M7BASH000000000000000001',
        title: '[bug S] Fix bash progress match',
      },
      '01M7BASHNOSIZE000000000002': {
        id: '01M7BASHNOSIZE000000000002',
        title: 'Task without any bracketed size',
      },
    });
    fs.writeFileSync(sbx.configPath, JSON.stringify({ hooks: { 'work-order-adopt': true } }));

    const rBash = sbx.runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'sid-bash',
      cwd: sbx.repo,
      tool_name: 'Bash',
      tool_input: { command: 'cd /tmp && fleet task progress 01M7BASH000000000000000001 working "claiming"' },
    });
    assert.equal(rBash.status, 0);
    assert.equal(rBash.stdout, '');
    const m = sbx.readMarker('sid-bash');
    assert.ok(m);
    assert.equal(m.fleet_task_id, '01M7BASH000000000000000001');
    assert.equal(m.size, 'S');
    assert.equal(m.bug, true);
    assert.equal(m.stage, 'diagnose');

    // Unresolved task causes work-order-adopt.js to exit 2, yet hook MUST still exit 0 with empty stdout
    const rUnres = sbx.runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'sid-bash',
      cwd: sbx.repo,
      tool_name: 'Bash',
      tool_input: { command: 'fleet task progress 01M7BASHNOSIZE000000000002 working' },
    });
    assert.equal(rUnres.status, 0);
    assert.equal(rUnres.stdout, '');
    const mUnres = sbx.readMarker('sid-bash');
    assert.equal(mUnres.fleet_task_id, '01M7BASHNOSIZE000000000002');
    assert.equal(mUnres.wo_state, 'unresolved');
  } finally {
    sbx.cleanup();
  }
});

test('needsRun: payload-only gate — task id, tool class, hub-retry window, corrupt marker; pure read, no throws', () => {
  const hook = require('./work-order-adopt.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-adopt-needsrun-'));
  const markerDir = path.join(root, 'markers');
  fs.mkdirSync(markerDir, { recursive: true });

  const ENVS = [
    'AUTOPILOT_SESSION_MODE_DIR',
    'AUTOPILOT_PARENT_SESSION_ID',
    'AUTOPILOT_SESSION_ID',
    'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_SESSION_ID',
    'CODEX_THREAD_ID',
  ];
  const saved = {};
  const writeMarker = (sid, over = {}) => fs.writeFileSync(
    path.join(markerDir, `${sid}.json`),
    `${JSON.stringify({
      session_id: sid,
      level: null,
      repo_root: root,
      started_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      fleet_task_id: '01M7NEEDSRUN00000000000000001',
      wo_state: 'unresolved',
      wo_hub_unreadable: true,
      wo_fetched_at: new Date(Date.now() - 61 * 1000).toISOString(),
      ...over,
    }, null, 2)}\n`,
  );

  try {
    for (const k of ENVS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.AUTOPILOT_SESSION_MODE_DIR = markerDir;

    const bash = (sid, command) => ({
      hook_event_name: 'PostToolUse', session_id: sid, cwd: root, tool_name: 'Bash', tool_input: { command },
    });
    const mcp = (sid, taskId) => ({
      hook_event_name: 'PostToolUse', session_id: sid, cwd: root, tool_name: 'mcp__fleet__task_progress', tool_input: { task_id: taskId },
    });

    // No marker at all: an ordinary command is no work.
    assert.equal(hook.needsRun(bash('s1', 'git status')), false, 'ordinary Bash without a marker -> skip');
    // A task id in the payload always runs the hook (both spellings).
    assert.equal(hook.needsRun(bash('s1', 'fleet task progress 01M7NEEDSRUN0000000000000000001 working')), true, 'Bash fleet task progress -> run');
    assert.equal(hook.needsRun(mcp('s1', '01M7NEEDSRUN0000000000000000001')), true, 'mcp__fleet__task_progress -> run');
    // Any other tool never does.
    assert.equal(hook.needsRun({ hook_event_name: 'PostToolUse', session_id: 's1', cwd: root, tool_name: 'Read', tool_input: {} }), false, 'other tool -> skip');

    // Hub flag older than HUB_RETRY_MS: even an ordinary Bash call must run.
    writeMarker('s1');
    assert.equal(hook.needsRun(bash('s1', 'git status')), true, 'hub-unreadable marker past HUB_RETRY_MS -> run');
    // Inside the window: quiet.
    writeMarker('s1', { wo_fetched_at: new Date(Date.now() - 5 * 1000).toISOString() });
    assert.equal(hook.needsRun(bash('s1', 'git status')), false, 'inside HUB_RETRY_MS -> skip');
    // Unresolved WITHOUT the outage flag: left alone (mirrors the handle() negative control).
    writeMarker('s1', { wo_hub_unreadable: undefined });
    assert.equal(hook.needsRun(bash('s1', 'git status')), false, 'unresolved without the hub flag -> skip');
    // Corrupt marker file: fail open, no exception.
    fs.writeFileSync(path.join(markerDir, 's1.json'), 'not json at all');
    assert.equal(hook.needsRun(bash('s1', 'git status')), true, 'corrupt marker -> run, no throw');

    // The judgment is a pure read: nothing written, the corrupt marker stays corrupt, no new files.
    assert.deepEqual(fs.readdirSync(markerDir).sort(), ['s1.json']);
    assert.equal(fs.readFileSync(path.join(markerDir, 's1.json'), 'utf8'), 'not json at all');
  } finally {
    for (const k of ENVS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hub outage: the work order fails closed, then is re-judged automatically once the hub answers again', () => {
  const sbx = makeHookSandbox();
  const ID = '01M7HUBDOWN000000000000001';
  try {
    sbx.setTasks({ [ID]: { id: ID, title: '[S] Plain ticket during hub outage' } });
    const progress = (sid) => ({
      hook_event_name: 'PostToolUse',
      session_id: sid,
      cwd: sbx.repo,
      tool_name: 'mcp__fleet__task_progress',
      tool_input: { task_id: ID, note: 'working' },
    });
    const bash = (sid) => ({ hook_event_name: 'PostToolUse', session_id: sid, cwd: sbx.repo, tool_name: 'Bash', tool_input: { command: 'git status' } });
    const on = { AUTOPILOT_HOOK_WORK_ORDER_ADOPT: '1' };

    // adopt's own read succeeds, session-mode's class re-read hits the outage -> fail closed, flagged.
    sbx.runHook(progress('sid-down'), { ...on, TEST_FLEET_DOWN_FROM: '2' });
    const down = sbx.readMarker('sid-down');
    assert.equal(down.fleet_task_id, ID);
    assert.equal(down.wo_state, 'unresolved');
    assert.equal(down.wo_size, null);
    assert.equal(down.wo_hub_unreadable, true);

    // NEGATIVE CONTROL: a Bash call right after the outage (inside the retry window) does not hammer the hub.
    sbx.clearFleetLog();
    sbx.runHook(bash('sid-down'), on);
    assert.equal(sbx.readFleetCalls().length, 0, 'retry waits out HUB_RETRY_MS');

    // Hub back: the next task_progress on the SAME ticket re-judges it (stage already set does not skip it).
    sbx.runHook(progress('sid-down'), on);
    const up = sbx.readMarker('sid-down');
    assert.equal(up.wo_state, 'resolved');
    assert.equal(up.wo_size, 'S');
    assert.equal(up.wo_hub_unreadable, undefined, 'flag cleared once resolved');

    // Same outage, but recovery arrives through an ordinary Bash call after the retry window.
    // This time adopt's OWN hub read fails: it still records the ticket as unresolved + flagged.
    sbx.runHook(progress('sid-bash-recover'), { ...on, TEST_FLEET_DOWN_FROM: '1' });
    const flagged = sbx.readMarker('sid-bash-recover');
    assert.equal(flagged.fleet_task_id, ID);
    assert.equal(flagged.wo_state, 'unresolved');
    assert.equal(flagged.wo_hub_unreadable, true);
    flagged.wo_fetched_at = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    fs.writeFileSync(path.join(sbx.markerDir, 'sid-bash-recover.json'), `${JSON.stringify(flagged, null, 2)}\n`);
    sbx.runHook(bash('sid-bash-recover'), on);
    const healed = sbx.readMarker('sid-bash-recover');
    assert.equal(healed.wo_state, 'resolved');
    assert.equal(healed.wo_size, 'S');

    // NEGATIVE CONTROL: an unresolved marker WITHOUT the outage flag (e.g. a ticket with no Size) is left alone.
    sbx.setTasks({ [ID]: { id: ID, title: 'no size here' } });
    healed.wo_state = 'unresolved';
    healed.wo_fetched_at = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    delete healed.wo_hub_unreadable;
    fs.writeFileSync(path.join(sbx.markerDir, 'sid-bash-recover.json'), `${JSON.stringify(healed, null, 2)}\n`);
    sbx.clearFleetLog();
    sbx.runHook(bash('sid-bash-recover'), on);
    assert.equal(sbx.readFleetCalls().length, 0, 'no outage flag -> no automatic re-adopt');
  } finally {
    sbx.cleanup();
  }
});
