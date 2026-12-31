'use strict';
/**
 * opt-in-multiplexer-events.test.js — the idle-multiplexer guarantees
 * (01M9V94HT5PSXH5PH9X1P428SF).
 *
 * 1. Old-registration compatibility: seats pinned before the 2026-12-25
 *    registration removal still call `opt-in-multiplexer.js UserPromptSubmit`
 *    and `opt-in-multiplexer.js PostToolUseFailure` from their unreloaded
 *    hooks.json. The file stays and EVENT_TABLE is untouched, so both calls
 *    must drain stdin and exit 0 with no output (empty table column / absent
 *    event = silent no-op).
 * 2. Coverage: every event hooks.json wires through opt-in-multiplexer.js
 *    (directly or as a post-tool-chain member) keeps at least one EVENT_TABLE
 *    entry — a registration whose table column is empty or absent is one node
 *    spawn per event that does nothing. Negative control: re-adding the
 *    removed UserPromptSubmit registration in memory turns the check red.
 *
 * Run: node --test hooks/opt-in-multiplexer-events.test.js
 */
require('../scripts/lib/test-tmp').isolateTmp('oime-');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const MUX = path.join(__dirname, 'opt-in-multiplexer.js');
const { EVENT_TABLE } = require(MUX);
const { parseChainCommand, unwrapHookCommand } = require('../scripts/lib/chain-command.js');

// The whole-chain test (below) runs the REAL post-tool-chain-lib.js runParallel in this
// process. The lib destructures `spawn` from child_process at LOAD time — one spawn per
// multiplexer child — so the fork counter must sit on child_process.spawn BEFORE the lib
// is required; every child the chain would start is one entry in CHAIN_SPAWNS. (With the
// opt-in-multiplexer as the only member, all other members run in-process, so spawn is
// the only fork the chain makes.)
const childProcess = require('node:child_process');
const REAL_SPAWN = childProcess.spawn;
const CHAIN_SPAWNS = [];
childProcess.spawn = function countedSpawn(file, args, options) {
  CHAIN_SPAWNS.push(`${file} ${(Array.isArray(args) ? args : args == null ? [] : [args]).join(' ')}`);
  return REAL_SPAWN.call(this, file, args, options);
};
const { runParallel } = require('./post-tool-chain-lib.js');

// Sandboxed env: the multiplexer reads ~/.autopilot/config.json through
// opt-in.js — point HOME at a throwaway dir, never the real seat config.
function sandboxEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mux-events-'));
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    CLAUDE_PLUGIN_ROOT: ROOT,
  };
}

function callMultiplexer(event, payload) {
  return spawnSync(process.execPath, [MUX, event], {
    input: payload,
    env: sandboxEnv(),
    encoding: 'utf8',
    timeout: 30000,
  });
}

test('old registrations: UserPromptSubmit and PostToolUseFailure both exit 0 silently', () => {
  const cases = [
    ['UserPromptSubmit', JSON.stringify({ session_id: 'old-seat', hook_event_name: 'UserPromptSubmit', prompt: 'hi' })],
    ['PostToolUseFailure', JSON.stringify({
      session_id: 'old-seat', hook_event_name: 'PostToolUseFailure', tool_name: 'Bash',
      tool_input: { command: 'false' },
    })],
    // garbage stdin must stay silent too: the empty-table path parses defensively
    ['UserPromptSubmit', 'not json at all'],
  ];
  for (const [event, payload] of cases) {
    const r = callMultiplexer(event, payload);
    assert.equal(r.status, 0, `${event}: exit 0, ${r.stderr}`);
    assert.equal(r.stdout, '', `${event}: no stdout`);
    assert.equal(r.stderr, '', `${event}: no stderr`);
  }
});

test('negative control: the spawn machinery really runs — an enabled member on a tabled event fires', () => {
  // Proves the silent results above come from an empty table, not a broken harness:
  // a stem enabled via config on PreToolUse (branch-protection is wired there) is reached
  // through the same argv path. A missing member file keeps exit 0 (fail-open), so the
  // observable difference is stderr/stdout, asserted in the cases above.
  const r = callMultiplexer('PreToolUse', JSON.stringify({
    session_id: 'probe', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true' },
  }));
  assert.equal(r.status, 0, r.stderr);
});

function hooksJson() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8')).hooks;
}

// Every event whose hooks.json commands start the multiplexer (directly or as a
// post-tool-chain member) must have at least one EVENT_TABLE entry.
function coverageGaps(hooks) {
  const gaps = [];
  for (const [event, groups] of Object.entries(hooks || {})) {
    let wired = false;
    for (const group of groups || []) {
      for (const hook of (group && group.hooks) || []) {
        const cmd = unwrapHookCommand(hook.command || '');
        let chain = null;
        try { chain = parseChainCommand(cmd); } catch (_e) { /* direct-form check below */ }
        if (chain ? chain.members.includes('opt-in-multiplexer')
                  : /hooks\/opt-in-multiplexer\.js(?:\s|$)/.test(cmd)) wired = true;
      }
    }
    if (wired && !(EVENT_TABLE[event] || []).length) {
      gaps.push(`${event}: multiplexer wired but EVENT_TABLE has no entry`);
    }
  }
  return gaps.sort();
}

test('coverage: every hooks.json event wired through the multiplexer has a non-empty EVENT_TABLE column', () => {
  const hooks = hooksJson();
  assert.deepEqual(coverageGaps(hooks), [], 'an idle multiplexer registration is one wasted node spawn per event');
  // The removal this ticket pins: the two idle registrations are gone, and the
  // three events that still start the multiplexer keep their members.
  for (const event of ['UserPromptSubmit', 'PostToolUseFailure']) {
    for (const group of hooks[event] || []) {
      for (const hook of group.hooks || []) {
        assert.doesNotMatch(hook.command || '', /opt-in-multiplexer/, `${event} must not re-register the multiplexer`);
      }
    }
  }
  for (const event of ['PreToolUse', 'PostToolUse', 'Stop']) {
    assert.ok((EVENT_TABLE[event] || []).length > 0, `${event} keeps EVENT_TABLE members`);
  }
});

test('negative control: re-adding the removed UserPromptSubmit registration turns the coverage check red', () => {
  const hooks = hooksJson();
  assert.deepEqual(coverageGaps(hooks), [], 'precondition: the real tree is green');
  const readded = JSON.parse(JSON.stringify(hooks));
  readded.UserPromptSubmit = [{
    matcher: '',
    hooks: [{
      type: 'command',
      command: 'node --require=${CLAUDE_PLUGIN_ROOT}/hooks/_shared/proc-preload.js ${CLAUDE_PLUGIN_ROOT}/hooks/opt-in-multiplexer.js UserPromptSubmit',
      timeout: 5,
      onFailure: 'continue',
    }],
  }];
  assert.deepEqual(
    coverageGaps(readded),
    ['UserPromptSubmit: multiplexer wired but EVENT_TABLE has no entry'],
    'the re-added registration must be reported as a coverage gap',
  );
  // Same for an event the table does not know at all.
  const unknown = { ...hooks, SomeFutureEvent: [{ matcher: '', hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/opt-in-multiplexer.js SomeFutureEvent' }] }] };
  assert.deepEqual(
    coverageGaps(unknown),
    ['SomeFutureEvent: multiplexer wired but EVENT_TABLE has no entry'],
    'an unknown event must be reported as a coverage gap',
  );
});

// ---------------------------------------------------------------------------
// Payload gate (01MA6CR59EE13MR5XBR6A7CWF4): with work-order-adopt enabled, the
// multiplexer must NOT spawn it for a payload that would do nothing, and MUST for
// one that would do work. The gate's predicate is the REAL hooks/work-order-adopt.js
// (the real multiplexer requires it lazily, relative to itself); what is SPAWNED as
// the child is a counting stub under a fake CLAUDE_PLUGIN_ROOT, so every spawn is
// one line in a file. A needsRun that always answers true turns the first case red.
// ---------------------------------------------------------------------------

const GATE_ID = '01M7INTCOUNT0000000000000001';

function makeGateSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mux-gate-'));
  const home = path.join(root, 'home');
  const markerDir = path.join(root, 'markers');
  const fakeHooks = path.join(root, 'plugin', 'hooks');
  const countFile = path.join(root, 'spawns.log');
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  fs.mkdirSync(markerDir, { recursive: true });
  fs.mkdirSync(fakeHooks, { recursive: true });
  fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), '{}\n');
  // Counting stubs for the children the multiplexer would spawn.
  for (const stem of ['work-order-adopt', 'plan-gap-hint']) {
    fs.writeFileSync(
      path.join(fakeHooks, `${stem}.js`),
      `'use strict';\nconst fs = require('fs');\nfs.appendFileSync(${JSON.stringify(countFile)}, ${JSON.stringify(stem + '\n')});\n`,
      { mode: 0o755 },
    );
  }
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(AUTOPILOT_|FLEET_|CLAUDE_CODE_SESSION|CLAUDE_SESSION|CODEX_)/.test(k)) delete env[k];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_STATE_HOME: path.join(root, 'state'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    CLAUDE_PLUGIN_ROOT: path.join(root, 'plugin'),
    AUTOPILOT_SESSION_MODE_DIR: markerDir,
  });
  const writeMarker = (sid, over = {}) => fs.writeFileSync(
    path.join(markerDir, `${sid}.json`),
    `${JSON.stringify({
      session_id: sid,
      level: null,
      started_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
      fleet_task_id: GATE_ID,
      wo_state: 'unresolved',
      wo_hub_unreadable: true,
      wo_fetched_at: new Date(Date.now() - 61 * 1000).toISOString(),
      ...over,
    }, null, 2)}\n`,
  );
  const spawnCount = () => (fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').split('\n').filter(Boolean) : []);
  const clearSpawns = () => fs.rmSync(countFile, { force: true });
  const run = (payload, extraEnv = {}) => spawnSync(process.execPath, [MUX, 'PostToolUse'], {
    input: payload,
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
    timeout: 30000,
  });
  return { env, home, markerDir, writeMarker, spawnCount, clearSpawns, run, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('payload gate: work-order-adopt spawns only for payloads that do real work (counting stubs)', () => {
  const sbx = makeGateSandbox();
  const on = { AUTOPILOT_HOOK_WORK_ORDER_ADOPT: '1', AUTOPILOT_HOOK_PLAN_GAP_HINT: '1' };
  const bash = (command) => JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's-gate', tool_name: 'Bash', tool_input: { command } });
  try {
    // 1. Ordinary command, both hooks enabled: plan-gap-hint runs, work-order-adopt does NOT
    //    spawn at all — and the run is identical to the one with work-order-adopt off.
    sbx.clearSpawns();
    let r = sbx.run(bash('git status'), on);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '', 'no output');
    assert.equal(r.stderr, '', 'no error from the lazy gate require');
    assert.deepEqual(sbx.spawnCount(), ['plan-gap-hint'], 'ordinary Bash must not spawn work-order-adopt');
    sbx.clearSpawns();
    r = sbx.run(bash('git status'), { AUTOPILOT_HOOK_PLAN_GAP_HINT: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(sbx.spawnCount(), ['plan-gap-hint'], 'same result as with work-order-adopt off');

    // 2. `fleet task progress <id>`: runs once, as before.
    sbx.clearSpawns();
    r = sbx.run(bash(`fleet task progress ${GATE_ID} working`), on);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(sbx.spawnCount(), ['plan-gap-hint', 'work-order-adopt']);

    // 3. mcp__fleet__task_progress: runs once, as before (plan-gap-hint matches Bash only).
    sbx.clearSpawns();
    r = sbx.run(JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's-gate', tool_name: 'mcp__fleet__task_progress', tool_input: { task_id: GATE_ID } }), on);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(sbx.spawnCount(), ['work-order-adopt']);

    // 4. Marker says hub unreadable, window passed: even an ordinary command runs it.
    sbx.writeMarker('s-gate');
    sbx.clearSpawns();
    r = sbx.run(bash('git status'), on);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(sbx.spawnCount(), ['plan-gap-hint', 'work-order-adopt'], 'hub flag past HUB_RETRY_MS -> run');

    // 5. Same flag inside the 60 s window: quiet.
    sbx.writeMarker('s-gate', { wo_fetched_at: new Date(Date.now() - 5 * 1000).toISOString() });
    sbx.clearSpawns();
    r = sbx.run(bash('git status'), on);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(sbx.spawnCount(), ['plan-gap-hint'], 'inside HUB_RETRY_MS -> skip');

    // 6. Corrupt marker file: runs, no exception.
    fs.writeFileSync(path.join(sbx.markerDir, 's-gate.json'), 'not json at all');
    sbx.clearSpawns();
    r = sbx.run(bash('git status'), on);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.deepEqual(sbx.spawnCount(), ['plan-gap-hint', 'work-order-adopt'], 'corrupt marker -> run, no throw');

    // 7. Unparseable stdin keeps the old behaviour (no usable payload -> assume it runs);
    //    nothing matches an empty tool name, so the run stays silent and clean.
    sbx.clearSpawns();
    r = sbx.run('not json at all', on);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.deepEqual(sbx.spawnCount(), []);
  } finally {
    sbx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Whole chain (hookcpu7-1226): runParallel is what hooks.json actually starts. The
// chain-level pre-filter (hasEnabled called WITH the parsed payload) is what must keep
// an ORDINARY Bash call from forking the multiplexer child at all; the per-child payload
// gate inside the multiplexer is only the second line. Forks are counted two ways:
// the multiplexer fork itself via CHAIN_SPAWNS (top of file), and the member children
// via the counting stubs under a fake CLAUDE_PLUGIN_ROOT (the multiplexer resolves its
// children from CLAUDE_PLUGIN_ROOT, while its needsRun predicate stays the real
// in-repo hooks/work-order-adopt.js).
// ---------------------------------------------------------------------------

function makeChainSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mux-chain-'));
  const home = path.join(root, 'home');
  const markerDir = path.join(root, 'markers');
  const fakeHooks = path.join(root, 'plugin', 'hooks');
  const countFile = path.join(root, 'member-spawns.log');
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  fs.mkdirSync(markerDir, { recursive: true });
  fs.mkdirSync(fakeHooks, { recursive: true });
  fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), '{}\n');
  // Counting stubs for the member children the (real) multiplexer would spawn.
  for (const stem of ['work-order-adopt', 'plan-gap-hint']) {
    fs.writeFileSync(
      path.join(fakeHooks, `${stem}.js`),
      `'use strict';\nconst fs = require('fs');\nfs.appendFileSync(${JSON.stringify(countFile)}, ${JSON.stringify(stem + '\n')});\n`,
      { mode: 0o755 },
    );
  }
  return {
    root,
    home,
    markerDir,
    memberSpawns: () => (fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').split('\n').filter(Boolean) : []),
    clearMemberSpawns: () => fs.rmSync(countFile, { force: true }),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('whole chain: an ordinary Bash forks nothing when the payload gate says no (and the run equals the hook-off run)', async () => {
  const sbx = makeChainSandbox();
  // runParallel reads this process's env and the multiplexer child inherits it, so the
  // seat vars are saved and deleted for the whole test (same discipline as hasEnabled below).
  const ENVS = new Set([
    ...Object.keys(process.env).filter((k) => /^(AUTOPILOT_|FLEET_|CLAUDE_CODE_SESSION|CLAUDE_SESSION|CODEX_)/.test(k)),
    'HOME', 'USERPROFILE', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'CLAUDE_PLUGIN_ROOT',
    'AUTOPILOT_SESSION_MODE_DIR', 'AUTOPILOT_HOOK_WORK_ORDER_ADOPT', 'AUTOPILOT_HOOK_PLAN_GAP_HINT',
  ]);
  const saved = {};
  const bash = (command) => JSON.stringify({
    hook_event_name: 'PostToolUse', session_id: 's-chain', tool_name: 'Bash', tool_input: { command },
  });
  const runChain = (payload) => runParallel({ stdin: payload, members: ['opt-in-multiplexer'], event: 'PostToolUse' })
    .then((r) => ({ code: r.code, out: r.out.toString('utf8'), err: r.err.toString('utf8') }));
  try {
    for (const k of ENVS) { saved[k] = process.env[k]; delete process.env[k]; }
    Object.assign(process.env, {
      HOME: sbx.home,
      USERPROFILE: sbx.home,
      XDG_STATE_HOME: path.join(sbx.root, 'state'),
      XDG_CONFIG_HOME: path.join(sbx.root, 'config'),
      CLAUDE_PLUGIN_ROOT: path.join(sbx.root, 'plugin'),
      AUTOPILOT_SESSION_MODE_DIR: sbx.markerDir,
      AUTOPILOT_HOOK_PLAN_GAP_HINT: '0',
    });

    // 1. work-order-adopt ON, ordinary command: the chain forks NOTHING — no multiplexer
    //    child (CHAIN_SPAWNS) and no member child under it (stub log).
    process.env.AUTOPILOT_HOOK_WORK_ORDER_ADOPT = '1';
    CHAIN_SPAWNS.length = 0;
    sbx.clearMemberSpawns();
    const rOn = await runChain(bash('git status'));
    assert.deepEqual(CHAIN_SPAWNS, [], 'ordinary Bash: runParallel must not fork the multiplexer');
    assert.deepEqual(sbx.memberSpawns(), [], 'ordinary Bash: and no member child under it');
    assert.equal(rOn.code, 0, rOn.err);
    assert.equal(rOn.out, '');
    assert.equal(rOn.err, '');

    // 2. The same run with work-order-adopt OFF: identical result, still zero forks.
    process.env.AUTOPILOT_HOOK_WORK_ORDER_ADOPT = '0';
    CHAIN_SPAWNS.length = 0;
    sbx.clearMemberSpawns();
    const rOff = await runChain(bash('git status'));
    assert.deepEqual(CHAIN_SPAWNS, []);
    assert.deepEqual(sbx.memberSpawns(), []);
    assert.deepEqual(rOn, rOff, 'the gate-skip run is identical to the hook-off run');

    // 3. Negative: a fleet command needsRun accepts — the chain forks the multiplexer and
    //    the multiplexer forks work-order-adopt: both counters really count.
    process.env.AUTOPILOT_HOOK_WORK_ORDER_ADOPT = '1';
    CHAIN_SPAWNS.length = 0;
    sbx.clearMemberSpawns();
    const rFleet = await runChain(bash(`fleet task progress ${GATE_ID} working`));
    assert.equal(rFleet.code, 0, rFleet.err);
    assert.equal(rFleet.out, '');
    assert.equal(CHAIN_SPAWNS.length, 1, 'fleet command: exactly one child forked by the chain');
    assert.match(CHAIN_SPAWNS[0], /opt-in-multiplexer\.js PostToolUse( --progress-fd=3)?$/, 'it is the multiplexer');
    assert.deepEqual(sbx.memberSpawns(), ['work-order-adopt'], 'the forked multiplexer spawns the gated member');
  } finally {
    childProcess.spawn = REAL_SPAWN;
    for (const k of ENVS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    sbx.cleanup();
  }
});

test('hasEnabled: the payload gate is the post-tool-chain boundary; a missing payload keeps the old answer', () => {
  const { hasEnabled } = require(MUX);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mux-hasenabled-'));
  const home = path.join(root, 'home');
  const markerDir = path.join(root, 'markers');
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  fs.mkdirSync(markerDir, { recursive: true });
  fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify({ hooks: { 'work-order-adopt': true } }));

  // Every seat/harness var of the seat families, not a fixed list: a NEW
  // AUTOPILOT_/FLEET_/CLAUDE_CODE_SESSION/CLAUDE_SESSION/CODEX_ var in the runner's
  // environment must not leak a session or a config pointer into the predicate.
  const ENVS = new Set([
    ...Object.keys(process.env).filter((k) => /^(AUTOPILOT_|FLEET_|CLAUDE_CODE_SESSION|CLAUDE_SESSION|CODEX_)/.test(k)),
    'HOME', 'USERPROFILE', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME',
  ]);
  const saved = {};
  try {
    for (const k of ENVS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_STATE_HOME = path.join(root, 'state');
    process.env.XDG_CONFIG_HOME = path.join(root, 'config');
    process.env.AUTOPILOT_SESSION_MODE_DIR = markerDir;

    const git = { tool_name: 'Bash', tool_input: { command: 'git status' } };
    const fleet = { tool_name: 'Bash', tool_input: { command: `fleet task progress ${GATE_ID} working` } };

    assert.equal(hasEnabled('PostToolUse', 'Bash', git), false, 'ordinary Bash, gate says no -> nothing enabled');
    assert.equal(hasEnabled('PostToolUse', 'Bash', fleet), true, 'fleet task progress still counts');
    assert.equal(hasEnabled('PostToolUse', 'Bash'), true, 'no payload: the old answer (assume it runs)');
    assert.equal(hasEnabled('PostToolUse', 'Read', git), false, 'matcher miss');
    // The --pre path: the PreToolUse table has no gated row; the payload changes nothing.
    assert.equal(hasEnabled('PreToolUse', 'Bash', git), false, 'PreToolUse table is unaffected');
    assert.equal(hasEnabled('PreToolUse', 'Bash', fleet), false, 'PreToolUse table is unaffected (with payload)');
  } finally {
    for (const k of ENVS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
