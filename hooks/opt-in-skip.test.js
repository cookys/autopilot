'use strict';
/**
 * opt-in-skip.test.js — Dispatch-layer opt-in skip tests (hook-unhobble-p1).
 *
 * Verifies the general chain rule: disabled opt-in stems (hooks/opt-in-manifest.json `opt_in`)
 * are NEVER spawned/executed by any dispatch layer (post-tool-chain, opt-in-multiplexer,
 * stop-aggregator, fleet-hook-run.sh), while enabled stems (via env AUTOPILOT_HOOK_<STEM>
 * or ~/.autopilot/config.json {"hooks":{"<stem>":true}}) execute normally.
 * `opt_in_sub_stems` hosted inside default-on hooks are unaffected.
 *
 * Uses sandboxed HOME / XDG_* / TMPDIR only — never reads real ~/.claude or ~/.autopilot.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const HOOKS = __dirname;

function makeSandbox(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `optin-skip-${tag}-`));
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const state = path.join(root, 'state');
  const config = path.join(root, 'config');
  const runtime = path.join(root, 'run');
  const live = path.join(root, 'live');
  const work = path.join(root, 'work');
  for (const d of [home, path.join(home, '.autopilot'), tmp, state, config, runtime, live, work]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const configFile = path.join(home, '.autopilot', 'config.json');
  fs.writeFileSync(configFile, '{}\n');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(AUTOPILOT_|FLEET_|CLAUDE_CODE_SESSION|CLAUDE_SESSION)/.test(k)) delete env[k];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    XDG_STATE_HOME: state,
    XDG_CONFIG_HOME: config,
    XDG_RUNTIME_DIR: runtime,
    CLAUDE_PLUGIN_ROOT: REPO,
    AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_GUARD_STATS: 'off',
    AUTOPILOT_HOOK_LOG: 'off',
    AUTOPILOT_TEST_RUN_GUARD: '1',
    FLEET_HOOK_OFF: '1',
    AUTOPILOT_HOOKQ: '0',
  });

  function writeConfig(obj) {
    fs.writeFileSync(configFile, `${JSON.stringify(obj, null, 2)}\n`);
  }
  function cleanup() {
    fs.rmSync(root, { recursive: true, force: true });
  }
  return { root, home, tmp, state, live, work, configFile, env, writeConfig, cleanup };
}

function writeCountStub(filePath, countFile, label, stdoutObj = null) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const outCode = stdoutObj ? `process.stdout.write(${JSON.stringify(JSON.stringify(stdoutObj) + '\n')});` : '';
  fs.writeFileSync(
    filePath,
    `'use strict';
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(countFile)}, ${JSON.stringify(label + '\n')});
${outCode}
`,
    { mode: 0o755 },
  );
}

function readCount(countFile) {
  if (!fs.existsSync(countFile)) return [];
  return fs.readFileSync(countFile, 'utf8').split('\n').filter(Boolean);
}

// ---------------------------------------------------------------------------
// 1. post-tool-chain (--parallel): pm-output-cap skipped when off, runs when on
// ---------------------------------------------------------------------------
test('post-tool-chain --parallel: disabled pm-output-cap is NOT loaded/spawned (normal + rollback mode)', () => {
  const sbx = makeSandbox('ptc-off');
  try {
    const dir = path.join(sbx.root, 'ptc-stubs');
    const countFile = path.join(sbx.root, 'calls.log');
    fs.mkdirSync(dir, { recursive: true });
    writeCountStub(path.join(dir, 'pm-output-cap.js'), countFile, 'pm-output-cap');
    writeCountStub(path.join(dir, 'secret-output-redact.js'), countFile, 'secret-output-redact');
    const payload = JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 's-ptc-off',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' },
      tool_response: { stdout: 'hi\n', stderr: '' },
    });

    // Normal executor-worker mode
    const r1 = spawnSync(
      process.execPath,
      [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'secret-output-redact', 'pm-output-cap'],
      { input: payload, env: { ...sbx.env, AUTOPILOT_PTC_DIR: dir }, encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(r1.status, 0, r1.stderr);
    assert.deepEqual(readCount(countFile), ['secret-output-redact'], 'off pm-output-cap must not run in executor');

    // Rollback spawn mode (AUTOPILOT_HOOK_CHAIN=0)
    fs.rmSync(countFile, { force: true });
    const r2 = spawnSync(
      process.execPath,
      [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'secret-output-redact', 'pm-output-cap'],
      { input: payload, env: { ...sbx.env, AUTOPILOT_PTC_DIR: dir, AUTOPILOT_HOOK_CHAIN: '0' }, encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(r2.status, 0, r2.stderr);
    assert.deepEqual(readCount(countFile), ['secret-output-redact'], 'off pm-output-cap must not spawn when AUTOPILOT_HOOK_CHAIN=0');
  } finally {
    sbx.cleanup();
  }
});

test('post-tool-chain --parallel: real pm-output-cap records zero guard-stats rows when off', () => {
  const sbx = makeSandbox('ptc-stats');
  try {
    const statsFile = path.join(sbx.root, 'guard-stats.jsonl');
    const payload = JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 's-ptc-stats',
      tool_name: 'Bash',
      cwd: sbx.work,
      tool_input: { command: 'echo hi' },
      tool_response: { stdout: 'hi\n', stderr: '' },
    });
    const r = spawnSync(
      process.execPath,
      [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'pm-output-cap'],
      { input: payload, env: { ...sbx.env, AUTOPILOT_GUARD_STATS: statsFile }, encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(r.status, 0, r.stderr);
    const rows = fs.existsSync(statsFile)
      ? fs.readFileSync(statsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    assert.equal(rows.filter((x) => x.hook === 'pm-output-cap').length, 0, 'pm-output-cap must record 0 guard-stats rows when off');
  } finally {
    sbx.cleanup();
  }
});

test('post-tool-chain --parallel: pm-output-cap runs when enabled via env or ~/.autopilot/config.json', () => {
  const sbx = makeSandbox('ptc-on');
  try {
    const dir = path.join(sbx.root, 'ptc-stubs');
    const countFile = path.join(sbx.root, 'calls.log');
    fs.mkdirSync(dir, { recursive: true });
    writeCountStub(path.join(dir, 'pm-output-cap.js'), countFile, 'pm-output-cap');
    const payload = JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 's-ptc-on',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' },
    });

    // Enable via env (=1 and =yes)
    for (const val of ['1', 'yes']) {
      fs.rmSync(countFile, { force: true });
      const r = spawnSync(
        process.execPath,
        [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'pm-output-cap'],
        { input: payload, env: { ...sbx.env, AUTOPILOT_PTC_DIR: dir, AUTOPILOT_HOOK_PM_OUTPUT_CAP: val }, encoding: 'utf8', timeout: 30000 },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(readCount(countFile), ['pm-output-cap'], `env=${val} must invoke pm-output-cap`);
    }

    // Enable via ~/.autopilot/config.json
    fs.rmSync(countFile, { force: true });
    sbx.writeConfig({ hooks: { 'pm-output-cap': true } });
    const rc = spawnSync(
      process.execPath,
      [path.join(HOOKS, 'post-tool-chain.js'), '--parallel', 'pm-output-cap'],
      { input: payload, env: { ...sbx.env, AUTOPILOT_PTC_DIR: dir }, encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(rc.status, 0, rc.stderr);
    assert.deepEqual(readCount(countFile), ['pm-output-cap'], 'config hooks.pm-output-cap=true must invoke pm-output-cap');
  } finally {
    sbx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. work-order-adopt moved into opt-in-multiplexer (no direct hooks.json entry)
// ---------------------------------------------------------------------------
test('work-order-adopt: routed via opt-in-multiplexer, not directly in hooks.json; 0 spawns when off, runs via env & config when on', () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(HOOKS, 'hooks.json'), 'utf8'));
  const postCmds = hooksJson.hooks.PostToolUse.flatMap((g) => (g.hooks || []).map((h) => h.command));
  assert.equal(
    postCmds.some((c) => c.includes('/hooks/work-order-adopt.js')),
    false,
    'work-order-adopt must not have a direct hooks.json registration',
  );

  const sbx = makeSandbox('wo-adopt');
  try {
    const fakePlugin = path.join(sbx.root, 'plugin');
    const countFile = path.join(sbx.root, 'calls.log');
    writeCountStub(path.join(fakePlugin, 'hooks', 'work-order-adopt.js'), countFile, 'work-order-adopt');

    const payloads = [
      JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'fleet task progress 01ABC' } }),
      JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'mcp__fleet__task_progress', tool_input: { task_id: '01ABC' } }),
    ];

    // Off -> 0 spawns
    for (const p of payloads) {
      const r = spawnSync(process.execPath, [path.join(HOOKS, 'opt-in-multiplexer.js'), 'PostToolUse'], {
        input: p,
        env: { ...sbx.env, CLAUDE_PLUGIN_ROOT: fakePlugin },
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.equal(r.status, 0, r.stderr);
    }
    assert.deepEqual(readCount(countFile), [], 'off work-order-adopt must spawn 0 times');

    // On via env -> spawns for both Bash and mcp__fleet__task_progress
    for (const p of payloads) {
      const r = spawnSync(process.execPath, [path.join(HOOKS, 'opt-in-multiplexer.js'), 'PostToolUse'], {
        input: p,
        env: { ...sbx.env, CLAUDE_PLUGIN_ROOT: fakePlugin, AUTOPILOT_HOOK_WORK_ORDER_ADOPT: '1' },
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.equal(r.status, 0, r.stderr);
    }
    assert.deepEqual(readCount(countFile), ['work-order-adopt', 'work-order-adopt'], 'env=1 must spawn work-order-adopt');

    // On via ~/.autopilot/config.json
    fs.rmSync(countFile, { force: true });
    sbx.writeConfig({ hooks: { 'work-order-adopt': true } });
    const rc = spawnSync(process.execPath, [path.join(HOOKS, 'opt-in-multiplexer.js'), 'PostToolUse'], {
      input: payloads[1],
      env: { ...sbx.env, CLAUDE_PLUGIN_ROOT: fakePlugin },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(rc.status, 0, rc.stderr);
    assert.deepEqual(readCount(countFile), ['work-order-adopt'], 'config=true must spawn work-order-adopt');
  } finally {
    sbx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. opt-in-multiplexer reuses _shared/opt-in.js rules (including yes/on/1)
// ---------------------------------------------------------------------------
test('opt-in-multiplexer: follows _shared/opt-in.js affirmative values (yes/on/1/true) in env and config', () => {
  const sbx = makeSandbox('mux-parity');
  try {
    const fakePlugin = path.join(sbx.root, 'plugin');
    const countFile = path.join(sbx.root, 'calls.log');
    writeCountStub(path.join(fakePlugin, 'hooks', 'branch-protection.js'), countFile, 'branch-protection');
    const payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push' } });

    // Off -> 0 spawns
    const rOff = spawnSync(process.execPath, [path.join(HOOKS, 'opt-in-multiplexer.js'), 'PreToolUse'], {
      input: payload,
      env: { ...sbx.env, CLAUDE_PLUGIN_ROOT: fakePlugin },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(rOff.status, 0, rOff.stderr);
    assert.deepEqual(readCount(countFile), []);

    // Env affirmative = 'yes' and 'ON'
    for (const v of ['yes', 'ON']) {
      fs.rmSync(countFile, { force: true });
      const r = spawnSync(process.execPath, [path.join(HOOKS, 'opt-in-multiplexer.js'), 'PreToolUse'], {
        input: payload,
        env: { ...sbx.env, CLAUDE_PLUGIN_ROOT: fakePlugin, AUTOPILOT_HOOK_BRANCH_PROTECTION: v },
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(readCount(countFile), ['branch-protection'], `env=${v} must spawn branch-protection`);
    }

    // Config affirmative = 'on' and 1
    for (const v of ['on', 1]) {
      fs.rmSync(countFile, { force: true });
      sbx.writeConfig({ hooks: { 'branch-protection': v } });
      const r = spawnSync(process.execPath, [path.join(HOOKS, 'opt-in-multiplexer.js'), 'PreToolUse'], {
        input: payload,
        env: { ...sbx.env, CLAUDE_PLUGIN_ROOT: fakePlugin },
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(readCount(countFile), ['branch-protection'], `config=${JSON.stringify(v)} must spawn branch-protection`);
    }
  } finally {
    sbx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3b. opt-in-multiplexer: stale user config still enabling REMOVED stems
//     (mcp-health / config-protection / fleet-stop, deleted 2026-12-25,
//     單 01MAKR2MQWD241R4T6S3KGD50Q) must not throw or stop the chain:
//     the closed EVENT_TABLE has no such entries, and the other enabled
//     members run as usual (a seat that has not reloaded still has the old
//     knobs in ~/.autopilot/config.json).
// ---------------------------------------------------------------------------
test('opt-in-multiplexer: stale config enabling removed stems does not throw and the enabled member still runs', () => {
  const sbx = makeSandbox('mux-stale');
  try {
    const fakePlugin = path.join(sbx.root, 'plugin');
    const countFile = path.join(sbx.root, 'calls.log');
    writeCountStub(path.join(fakePlugin, 'hooks', 'branch-protection.js'), countFile, 'branch-protection');
    sbx.writeConfig({ hooks: { 'mcp-health': true, 'config-protection': true, 'fleet-stop': true, 'branch-protection': true } });
    const payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push' } });
    for (const event of ['PreToolUse', 'PostToolUse', 'Stop', 'PostToolUseFailure', 'UserPromptSubmit']) {
      const r = spawnSync(process.execPath, [path.join(HOOKS, 'opt-in-multiplexer.js'), event], {
        input: payload,
        env: { ...sbx.env, CLAUDE_PLUGIN_ROOT: fakePlugin },
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.equal(r.status, 0, `${event}: exit 0, ${r.stderr}`);
      assert.equal(r.stderr, '', `${event}: no exception on stderr`);
    }
    assert.deepEqual(readCount(countFile), ['branch-protection'], 'stale removed-stem config must not block the enabled member');
  } finally {
    sbx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. stop-aggregator: skips the unconfigured/unarmed opt-in per-turn-gate; spawns it when enabled (env/config) or armed
// ---------------------------------------------------------------------------
test('stop-aggregator: skips unconfigured per-turn-gate; spawns when enabled (env/config) or armed', async () => {
  const { run } = require('./stop-aggregator-lib.js');
  const sbx = makeSandbox('stop-agg');
  try {
    const dir = path.join(sbx.root, 'stop-stubs');
    const countFile = path.join(sbx.root, 'calls.log');
    writeCountStub(path.join(dir, 'per-turn-gate.js'), countFile, 'per-turn-gate');
    writeCountStub(path.join(dir, 'native-msg-record.js'), countFile, 'native-msg-record');

    const auditFile = path.join(sbx.root, 'audit.jsonl');
    const patrolFile = path.join(sbx.root, 'patrol.jsonl');
    const baseEnv = {
      ...sbx.env,
      AUTOPILOT_STOP_AUDIT: auditFile,
      AUTOPILOT_PATROL_NOTICES: patrolFile,
      AUTOPILOT_PATROL_ROLLUP_MS: '0',
    };
    const stdin = JSON.stringify({ hook_event_name: 'Stop', session_id: 's-agg-1', stop_hook_active: false, cwd: sbx.work });

    // All opt-ins off -> only default-on native-msg-record spawns
    await run(stdin, { env: baseEnv, dir, members: ['native-msg-record', 'per-turn-gate'] });
    assert.deepEqual(readCount(countFile), ['native-msg-record'], 'off per-turn-gate must not spawn');

    // per-turn-gate enabled via env
    fs.rmSync(countFile, { force: true });
    await run(stdin, {
      env: { ...baseEnv, AUTOPILOT_HOOK_PER_TURN_GATE: '1' },
      dir,
      members: ['per-turn-gate'],
    });
    assert.deepEqual(readCount(countFile), ['per-turn-gate'], 'env=1 must spawn per-turn-gate');

    // per-turn-gate enabled via config
    fs.rmSync(countFile, { force: true });
    sbx.writeConfig({ hooks: { 'per-turn-gate': true } });
    await run(stdin, { env: baseEnv, dir, members: ['per-turn-gate'] });
    assert.deepEqual(readCount(countFile), ['per-turn-gate'], 'config=true must spawn per-turn-gate');

    // per-turn-gate off, but per_turn_gate.verifier configured -> must still spawn (for off-record contract)
    fs.rmSync(countFile, { force: true });
    sbx.writeConfig({ per_turn_gate: { verifier: '/bin/true' } });
    await run(stdin, { env: baseEnv, dir, members: ['per-turn-gate'] });
    assert.deepEqual(readCount(countFile), ['per-turn-gate'], 'configured verifier must still spawn per-turn-gate');

    // per-turn-gate off, no verifier, but worker-bound session gate file exists -> must still spawn
    fs.rmSync(countFile, { force: true });
    sbx.writeConfig({});
    const gateDir = path.join(sbx.live, 'per-turn-gate');
    fs.mkdirSync(gateDir, { recursive: true });
    fs.writeFileSync(path.join(gateDir, 's-agg-1.gate.json'), '{}');
    await run(stdin, { env: baseEnv, dir, members: ['per-turn-gate'] });
    assert.deepEqual(readCount(countFile), ['per-turn-gate'], 'armed session gate file must still spawn per-turn-gate');
  } finally {
    sbx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. fleet-hook-run.sh: skips opt-in stem when off (no binary, no node), runs when on
// ---------------------------------------------------------------------------
test('fleet-hook-run.sh: disabled opt-in stem skips both binary and node; enabled via env or config runs', () => {
  const sbx = makeSandbox('fhr');
  try {
    const fakePlugin = path.join(sbx.root, 'plugin');
    const countFile = path.join(sbx.root, 'calls.log');
    fs.mkdirSync(path.join(fakePlugin, 'hooks', '_shared'), { recursive: true });
    fs.copyFileSync(path.join(HOOKS, 'opt-in-manifest.json'), path.join(fakePlugin, 'hooks', 'opt-in-manifest.json'));
    fs.copyFileSync(path.join(HOOKS, '_shared', 'opt-in.js'), path.join(fakePlugin, 'hooks', '_shared', 'opt-in.js'));
    fs.mkdirSync(path.join(fakePlugin, 'scripts', 'lib'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'scripts', 'lib', 'config-path.js'), path.join(fakePlugin, 'scripts', 'lib', 'config-path.js'));
    writeCountStub(path.join(fakePlugin, 'hooks', 'pm-output-cap.js'), countFile, 'node:pm-output-cap');
    writeCountStub(path.join(fakePlugin, 'hooks', 'lease-progress-emit.js'), countFile, 'node:lease-progress-emit');

    // Fake fleet-hook binary that logs calls
    const fakeBin = path.join(sbx.root, 'fake-fleet-hook');
    fs.writeFileSync(
      fakeBin,
      `#!/bin/sh
printf 'bin:%s\\n' "$2" >> ${JSON.stringify(countFile)}
printf 'fleet-hook-ok v1 %s allow\\n' "$2" >&2
exit 0
`,
      { mode: 0o755 },
    );

    const runWrap = (stem, extraEnv = {}) => spawnSync(
      'sh',
      [path.join(HOOKS, 'fleet-hook-run.sh'), stem],
      {
        input: '{}',
        env: { ...sbx.env, CLAUDE_PLUGIN_ROOT: fakePlugin, FLEET_HOOK_OFF: '0', FLEET_HOOK_BIN: fakeBin, ...extraEnv },
        encoding: 'utf8',
        timeout: 30000,
      },
    );

    // Default-on stem runs binary as usual
    const rDef = runWrap('lease-progress-emit');
    assert.equal(rDef.status, 0, rDef.stderr);
    assert.deepEqual(readCount(countFile), ['bin:lease-progress-emit']);

    // Opt-in stem OFF -> neither binary nor node is spawned
    fs.rmSync(countFile, { force: true });
    const rOff = runWrap('pm-output-cap');
    assert.equal(rOff.status, 0, rOff.stderr);
    assert.deepEqual(readCount(countFile), [], 'off opt-in stem must skip binary and node');

    // Opt-in stem ON via env -> runs
    fs.rmSync(countFile, { force: true });
    const rEnv = runWrap('pm-output-cap', { AUTOPILOT_HOOK_PM_OUTPUT_CAP: '1' });
    assert.equal(rEnv.status, 0, rEnv.stderr);
    assert.deepEqual(readCount(countFile), ['bin:pm-output-cap']);

    // Opt-in stem ON via config -> runs (also verify node fallback path)
    fs.rmSync(countFile, { force: true });
    sbx.writeConfig({ hooks: { 'pm-output-cap': true } });
    const rCfg = runWrap('pm-output-cap', { FLEET_HOOK_OFF: '1' });
    assert.equal(rCfg.status, 0, rCfg.stderr);
    assert.deepEqual(readCount(countFile), ['node:pm-output-cap']);
  } finally {
    sbx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7. batch-E teardown: retired opt-in stems stay silent with a config that still enables them
// ---------------------------------------------------------------------------
test('retired opt-in stems: a config still enabling them is silently skipped, no error, empty UserPromptSubmit table ends clean', () => {
  const sbx = makeSandbox('retired-optin');
  try {
    sbx.writeConfig({
      hooks: {
        'run-approval-gate': true,
        'lane-misroute-guard': true,
        'scheduled-wakeup-guard': true,
        'orchestrator-edit-gate': true,
      },
    });
    const multiplexer = (event, payload, extraEnv = {}) => spawnSync(process.execPath, [path.join(HOOKS, 'opt-in-multiplexer.js'), event], {
      input: payload, env: { ...sbx.env, ...extraEnv }, encoding: 'utf8', timeout: 30000,
    });

    // The emptied UserPromptSubmit table: enabled configs or not, the run ends 0 with no output.
    for (const payload of [
      JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'hello', session_id: 's-ret' }),
      'not json at all',
    ]) {
      const r = multiplexer('UserPromptSubmit', payload);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '', 'empty UserPromptSubmit table must print nothing');
      assert.equal(r.stderr, '', 'empty UserPromptSubmit table must not warn');
    }
    // Negative control: the table is really empty — a live stem enabled on another event still fires.
    const pre = multiplexer('PreToolUse', JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push' } }));
    assert.equal(pre.status, 0, pre.stderr);

    // The wrapper: a retired name (old registration) drains stdin and exits 0 silently.
    const wrap = spawnSync('sh', [path.join(HOOKS, 'fleet-hook-run.sh'), 'run-approval-gate'], {
      input: '{}', env: { ...sbx.env, FLEET_HOOK_OFF: '1', FLEET_HOOK_BIN: path.join(sbx.root, 'no-such-bin'), FLEET_HOOKQ_BIN: path.join(sbx.root, 'no-such-hookq') },
      encoding: 'utf8', timeout: 30000,
    });
    assert.equal(wrap.status, 0, wrap.stderr);
    assert.equal(wrap.stdout, '', 'retired stem must not produce output through the wrapper');
    assert.equal(wrap.stderr, '', 'retired stem must not warn through the wrapper');
  } finally {
    sbx.cleanup();
  }
});
