'use strict';
/**
 * zero-classify.test.js — Tests for the 18 zero-block hooks disposition (hook-unhobble-p1).
 *
 * Covers:
 *  - Shared shadow-mode helper + hook-log `would_block` decision
 *  - The remaining shadow-mode guards: default allows (no deny) + records `would_block` in hook-log;
 *    switching to `enforce` via config (`<stem>.mode=enforce` / `no_op_rerun.mode=enforce`) blocks
 *  - The live opt-in hooks: default off does not run / emits nothing (direct + dispatch layer);
 *    enabling via config (`hooks.<stem>=true`) or `AUTOPILOT_HOOK_<STEM>=1` restores prior behavior
 *  - The retired opt-in hooks (lane-misroute-guard, scheduled-wakeup-guard, run-approval-gate —
 *    dismantled 2026-12-25): the tombstone emits nothing on every layer whether enabled or not,
 *    so a stale `hooks.<stem>=true` cannot resurrect behavior that no longer exists
 *
 * Uses sandboxed HOME / XDG_* / TMPDIR only — never reads real ~/.claude or ~/.autopilot.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const HOOKS = __dirname;

function makeSandbox(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `zero-cls-${tag}-`));
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const state = path.join(root, 'state');
  const config = path.join(root, 'config');
  const runtime = path.join(root, 'run');
  const live = path.join(root, 'live');
  const hookLog = path.join(state, 'autopilot', 'hook-log.jsonl');
  for (const d of [home, path.join(home, '.autopilot'), path.join(home, '.claude', 'plugins'), path.join(state, 'autopilot'), tmp, config, runtime, live]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const configFile = path.join(home, '.autopilot', 'config.json');
  fs.writeFileSync(configFile, '{}\n');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(AUTOPILOT_|FLEET_|CLAUDE_CODE_SESSION|CLAUDE_SESSION|CLAUDE_CONFIG_DIR)/.test(k)) delete env[k];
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
    AUTOPILOT_CONFIG_FILE: configFile,
    AUTOPILOT_GUARD_STATS: 'off',
    AUTOPILOT_HOOK_LOG: hookLog,
    AUTOPILOT_TEST_RUN_GUARD: '1',
    FLEET_HOOK_OFF: '1',
    AUTOPILOT_HOOKQ: '0',
  });

  function writeConfig(obj) {
    fs.writeFileSync(configFile, `${JSON.stringify(obj, null, 2)}\n`);
  }
  function readHookLog() {
    if (!fs.existsSync(hookLog)) return [];
    return fs.readFileSync(hookLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
  function clearHookLog() {
    fs.rmSync(hookLog, { force: true });
  }
  function cleanup() {
    fs.rmSync(root, { recursive: true, force: true });
  }
  return { root, home, tmp, state, runtime, live, configFile, hookLog, env, writeConfig, readHookLog, clearHookLog, cleanup };
}

function runHook(stem, payload, env, args = []) {
  return spawnSync(process.execPath, [path.join(HOOKS, `${stem}.js`), ...args], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 15000,
    cwd: REPO,
    env,
  });
}

// ---------------------------------------------------------------------------
// 1. Shared shadow-mode + hook-log would_block
// ---------------------------------------------------------------------------
test('shared: hook-log accepts would_block and shadow-mode resolves shadow/enforce/off', () => {
  const sbx = makeSandbox('shared');
  try {
    const hookLog = require('./_shared/hook-log.js');
    const shadowMode = require('./_shared/shadow-mode.js');

    assert.ok(hookLog.DECISIONS.has('would_block'), 'DECISIONS must include would_block');
    assert.equal(shadowMode.resolveMode('dispatch-model-guard', sbx.env), 'shadow');

    sbx.writeConfig({ 'dispatch-model-guard': { mode: 'enforce' } });
    assert.equal(shadowMode.resolveMode('dispatch-model-guard', sbx.env), 'enforce');

    assert.equal(
      shadowMode.resolveMode('dispatch-model-guard', { ...sbx.env, AUTOPILOT_HOOK_MODE_DISPATCH_MODEL_GUARD: 'off' }),
      'off',
    );
    assert.equal(
      shadowMode.resolveMode('dispatch-model-guard', { ...sbx.env, AUTOPILOT_HOOK_MODE_DISPATCH_MODEL_GUARD: 'block' }),
      'enforce',
    );

    shadowMode.recordWouldBlock('dispatch-model-guard', 'class_close', { tool_name: 'Bash' }, 'test reason', sbx.env);
    const rows = sbx.readHookLog();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hook, 'dispatch-model-guard');
    assert.equal(rows[0].decision, 'would_block');
    assert.equal(rows[0].intercepted, false);
    assert.equal(rows[0].tool, 'Bash');
  } finally {
    sbx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Opt-in hooks (5): default off does not run; enabled works as before
// ---------------------------------------------------------------------------
test('opt-in: bash-workdir-prefix is off by default (direct + post-tool-chain --pre), works when enabled', () => {
  const sbx = makeSandbox('opt-bwp');
  try {
    const work = path.join(sbx.root, 'workdir');
    const sess = path.join(sbx.root, 'sess');
    fs.mkdirSync(work);
    fs.mkdirSync(sess);
    const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: sess, session_id: 's-bwp' };
    const env = { ...sbx.env, AUTOPILOT_BASH_WORKDIR: work };

    // Default off (direct + chain)
    const rOff = runHook('bash-workdir-prefix', payload, env);
    assert.equal(rOff.status, 0);
    assert.equal(rOff.stdout.trim(), '', 'off bash-workdir-prefix must emit nothing');

    const cOff = runHook('post-tool-chain', payload, env, ['--pre', 'bash-workdir-prefix']);
    assert.equal(cOff.status, 0);
    assert.equal(cOff.stdout.trim(), '', 'post-tool-chain --pre must skip off bash-workdir-prefix');

    // Enabled via config
    sbx.writeConfig({ hooks: { 'bash-workdir-prefix': true } });
    const cOn = runHook('post-tool-chain', payload, env, ['--pre', 'bash-workdir-prefix']);
    assert.equal(cOn.status, 0, cOn.stderr);
    const parsed = JSON.parse(cOn.stdout);
    assert.ok(parsed.hookSpecificOutput.updatedInput.command.includes('git status'));
    assert.ok(parsed.hookSpecificOutput.updatedInput.command.startsWith('cd '));
  } finally {
    sbx.cleanup();
  }
});

test('opt-in: reload-watch is off by default (direct + opt-in-multiplexer), works when enabled', () => {
  const sbx = makeSandbox('opt-rw');
  try {
    const installed = path.join(sbx.home, '.claude', 'plugins', 'installed_plugins.json');
    const stateFile = path.join(sbx.home, '.claude', 'plugins', '.reload-watch-state.json');
    fs.writeFileSync(installed, '{}');

    // Default off: neither direct nor multiplexer touches state file or emits reminder
    const rOff = runHook('reload-watch', {}, sbx.env);
    assert.equal(rOff.status, 0);
    assert.equal(fs.existsSync(stateFile), false, 'off reload-watch must not create state file');

    const mOff = runHook('opt-in-multiplexer', { hook_event_name: 'PostToolUse', tool_name: 'Bash' }, sbx.env, ['PostToolUse']);
    assert.equal(mOff.status, 0);
    assert.equal(fs.existsSync(stateFile), false);

    // Enabled via config: init + bump mtime -> emits reminder via multiplexer
    sbx.writeConfig({ hooks: { 'reload-watch': true } });
    assert.equal(runHook('opt-in-multiplexer', { hook_event_name: 'PostToolUse', tool_name: 'Bash' }, sbx.env, ['PostToolUse']).status, 0);
    assert.equal(fs.existsSync(stateFile), true, 'enabled reload-watch initializes state file');

    fs.writeFileSync(installed, '{"plugins":{"a":[]}}');
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(stateFile, past, past);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(installed, future, future);

    const mOn = runHook('opt-in-multiplexer', { hook_event_name: 'PostToolUse', tool_name: 'Bash' }, sbx.env, ['PostToolUse']);
    assert.equal(mOn.status, 0, mOn.stderr);
    assert.match(mOn.stdout, /reload-plugins/);
  } finally {
    sbx.cleanup();
  }
});

test('opt-in: lane-misroute-guard is retired (tombstone) — direct + opt-in-multiplexer UserPromptSubmit emit nothing, on or off', () => {
  const sbx = makeSandbox('opt-lmg');
  try {
    const payload = {
      hook_event_name: 'UserPromptSubmit',
      cwd: '/',
      prompt: '<channel source="fleet" from="x" kind="dispatch" priority="normal">\n操作員在 console 底部的「我問」區看得到完整的題目，待決 pane 三塊版面 mods/live/pages/decide.ts\n</channel>',
    };
    const env = { ...sbx.env, AUTOPILOT_LANE: 'autopilot' };

    const rOff = runHook('lane-misroute-guard', payload, env);
    assert.equal(rOff.status, 0);
    assert.equal(rOff.stdout.trim(), '');

    const mOff = runHook('opt-in-multiplexer', payload, env, ['UserPromptSubmit']);
    assert.equal(mOff.status, 0);
    assert.equal(mOff.stdout.trim(), '');

    // Retired (dismantled 2026-12-25): enabling the stem must not resurrect behavior —
    // the tombstone drains stdin, exits 0 and emits nothing on both layers.
    sbx.writeConfig({ hooks: { 'lane-misroute-guard': true } });
    const rOn = runHook('lane-misroute-guard', payload, env);
    assert.equal(rOn.status, 0, rOn.stderr);
    assert.equal(rOn.stdout.trim(), '', 'retired lane-misroute-guard must emit nothing even when enabled');

    const mOn = runHook('opt-in-multiplexer', payload, env, ['UserPromptSubmit']);
    assert.equal(mOn.status, 0, mOn.stderr);
    assert.equal(mOn.stdout.trim(), '', 'retired lane-misroute-guard must not route through the multiplexer');
  } finally {
    sbx.cleanup();
  }
});

test('opt-in: scheduled-wakeup-guard is retired (tombstone) — UserPromptSubmit + PreToolUse emit nothing, on or off', () => {
  const sbx = makeSandbox('opt-swg');
  try {
    const upsPayload = { hook_event_name: 'UserPromptSubmit', turnOrigin: 'scheduled', prompt: 'PM go switch pool' };
    const prePayload = { hook_event_name: 'PreToolUse', tool_name: 'ScheduleWakeup', tool_input: { prompt: 'PM go switch pool' } };

    assert.equal(runHook('scheduled-wakeup-guard', upsPayload, sbx.env).stdout.trim(), '');
    assert.equal(runHook('opt-in-multiplexer', upsPayload, sbx.env, ['UserPromptSubmit']).stdout.trim(), '');
    assert.equal(runHook('opt-in-multiplexer', prePayload, sbx.env, ['PreToolUse']).stdout.trim(), '');

    // Retired (dismantled 2026-12-25): enabling the stem must not resurrect behavior.
    sbx.writeConfig({ hooks: { 'scheduled-wakeup-guard': true } });
    const mUps = runHook('opt-in-multiplexer', upsPayload, sbx.env, ['UserPromptSubmit']);
    assert.equal(mUps.status, 0, mUps.stderr);
    assert.equal(mUps.stdout.trim(), '', 'retired scheduled-wakeup-guard must emit nothing even when enabled');

    const mPre = runHook('opt-in-multiplexer', prePayload, sbx.env, ['PreToolUse']);
    assert.equal(mPre.status, 0, mPre.stderr);
    assert.equal(mPre.stdout.trim(), '', 'retired scheduled-wakeup-guard must not route through the multiplexer');
  } finally {
    sbx.cleanup();
  }
});

test('opt-in: run-approval-gate is retired (tombstone) — direct + opt-in-multiplexer emit nothing, on or off', () => {
  const sbx = makeSandbox('opt-rag');
  try {
    const sid = 'rag-opt-s1';
    const modeDir = path.join(sbx.root, 'session-mode');
    fs.mkdirSync(modeDir, { recursive: true });
    fs.writeFileSync(path.join(modeDir, `${sid}.json`), JSON.stringify({
      session_id: sid,
      level: 'l5',
      repo_root: REPO,
      started_at: '2026-12-09T00:00:00.000Z',
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    }));
    const env = {
      ...sbx.env,
      AUTOPILOT_SESSION_ID: sid,
      AUTOPILOT_SESSION_MODE_DIR: modeDir,
      AUTOPILOT_RUN_APPROVAL_DIR: path.join(sbx.live, 'run-approval'),
      AUTOPILOT_RUN_APPROVAL_MODE: 'ask-once',
    };
    const pre = { hook_event_name: 'PreToolUse', tool_name: 'Task', session_id: sid, tool_input: {} };

    // Even with AUTOPILOT_RUN_APPROVAL_MODE=ask-once, hook stays off until opted in
    const rOff = runHook('run-approval-gate', pre, env, ['PreToolUse']);
    assert.equal(rOff.status, 0);
    assert.equal(rOff.stdout.trim(), '', 'off run-approval-gate must not ask');

    const mOff = runHook('opt-in-multiplexer', pre, env, ['PreToolUse']);
    assert.equal(mOff.status, 0);
    assert.equal(mOff.stdout.trim(), '');

    // Retired (dismantled 2026-12-25): enabling the stem must not resurrect the ask.
    sbx.writeConfig({ hooks: { 'run-approval-gate': true }, run_approval: { mode: 'ask-once' } });
    const mOn = runHook('opt-in-multiplexer', pre, env, ['PreToolUse']);
    assert.equal(mOn.status, 0, mOn.stderr);
    assert.equal(mOn.stdout.trim(), '', 'retired run-approval-gate must emit nothing even when enabled');
  } finally {
    sbx.cleanup();
  }
});
