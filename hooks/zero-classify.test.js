'use strict';
/**
 * zero-classify.test.js — Tests for the 18 zero-block hooks disposition (hook-unhobble-p1).
 *
 * Covers:
 *  - Shared shadow-mode helper + hook-log `would_block` decision
 *  - All 6 shadow-mode guards: default allows (no deny) + records `would_block` in hook-log;
 *    switching to `enforce` via config (`<stem>.mode=enforce` / `no_op_rerun.mode=enforce`) blocks
 *  - All 5 opt-in hooks: default off does not run / emits nothing (direct + dispatch layer);
 *    enabling via config (`hooks.<stem>=true`) or `AUTOPILOT_HOOK_<STEM>=1` restores prior behavior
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
    assert.equal(shadowMode.resolveMode('class-close-guard', sbx.env), 'shadow');

    sbx.writeConfig({ 'class-close-guard': { mode: 'enforce' } });
    assert.equal(shadowMode.resolveMode('class-close-guard', sbx.env), 'enforce');

    assert.equal(
      shadowMode.resolveMode('class-close-guard', { ...sbx.env, AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD: 'off' }),
      'off',
    );
    assert.equal(
      shadowMode.resolveMode('class-close-guard', { ...sbx.env, AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD: 'block' }),
      'enforce',
    );

    shadowMode.recordWouldBlock('class-close-guard', 'class_close', { tool_name: 'Bash' }, 'test reason', sbx.env);
    const rows = sbx.readHookLog();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hook, 'class-close-guard');
    assert.equal(rows[0].decision, 'would_block');
    assert.equal(rows[0].intercepted, false);
    assert.equal(rows[0].tool, 'Bash');
  } finally {
    sbx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Shadow guards (6): default shadow (no deny + would_block), enforce blocks
// ---------------------------------------------------------------------------
test('shadow: agent-dispatch-shed allows & logs would_block by default, denies in enforce', () => {
  const sbx = makeSandbox('ads');
  try {
    const bmFile = path.join(sbx.root, 'burn_more.v1.json');
    fs.writeFileSync(bmFile, JSON.stringify({
      schema: 'capacity.burn_more/1',
      run_id: 'bm-shadow-001',
      generated_at: new Date(Date.now() - 60000).toISOString(),
      shed: { pools: [], rules: { mechanical_classes: ['inventory'], targets_in_order: ['grok'], undispatchable: [] } },
    }));
    const lanesFile = path.join(sbx.root, 'lanes.json');
    fs.writeFileSync(lanesFile, JSON.stringify({ lanes: { alpha: { data_class: 'internal', origin: 'manual' } } }));

    const payload = {
      hook_event_name: 'PreToolUse',
      tool_name: 'Task',
      tool_input: {
        description: 'run inventory',
        prompt: 'Engine: sonnet\nRole: inventory\nSize: S\nLane: alpha\nInventory files.',
        subagent_type: 'general-purpose',
      },
    };
    const env = {
      ...sbx.env,
      AUTOPILOT_BURN_MORE: bmFile,
      AUTOPILOT_DATA_CLASS_LANES_PATH: lanesFile,
      AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce',
    };

    const rShadow = runHook('agent-dispatch-shed', payload, env);
    assert.equal(rShadow.status, 0, rShadow.stderr);
    assert.ok(!rShadow.stdout.includes('"deny"'), `shadow must not deny: ${rShadow.stdout}`);
    const rows = sbx.readHookLog();
    assert.equal(rows.length, 1, 'shadow must write one would_block row');
    assert.equal(rows[0].hook, 'agent-dispatch-shed');
    assert.equal(rows[0].decision, 'would_block');
    assert.equal(rows[0].intercepted, false);

    sbx.writeConfig({ 'agent-dispatch-shed': { mode: 'enforce' } });
    const rEnforce = runHook('agent-dispatch-shed', payload, env);
    assert.equal(rEnforce.status, 0, rEnforce.stderr);
    const out = JSON.parse(rEnforce.stdout);
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    sbx.cleanup();
  }
});

test('shadow: class-close-guard allows & logs would_block by default, blocks in enforce', () => {
  const sbx = makeSandbox('ccg');
  try {
    const ID = '01M9C1ASSC0SECHECK00000099';
    const task = { task_id: ID, escalation: { level: 'class_ticket' } };
    const frc = require('../scripts/lib/fleet-read-cache.js');
    frc.storeEntry(['task', 'show', ID, '--json'], { env: sbx.env, bin: 'fleet' }, { status: 0, stdout: JSON.stringify(task) });

    const payload = {
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__fleet__task_result',
      tool_input: { message_id: ID, result: 'done', content: 'done without class' },
    };

    const rShadow = runHook('class-close-guard', payload, sbx.env);
    assert.equal(rShadow.status, 0, `shadow must exit 0: ${rShadow.stderr}`);
    assert.ok(!rShadow.stderr.includes('BLOCKED:'), `shadow must not print BLOCKED: ${rShadow.stderr}`);
    const rows = sbx.readHookLog();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hook, 'class-close-guard');
    assert.equal(rows[0].decision, 'would_block');
    assert.equal(rows[0].intercepted, false);

    sbx.writeConfig({ 'class-close-guard': { mode: 'enforce' } });
    const rEnforce = runHook('class-close-guard', payload, sbx.env);
    assert.equal(rEnforce.status, 2);
    assert.match(rEnforce.stderr, /BLOCKED:/);
  } finally {
    sbx.cleanup();
  }
});

test('shadow: decision-gate-guard allows & logs would_block by default, blocks in enforce', () => {
  const sbx = makeSandbox('dgg');
  try {
    const fakeScript = path.join(sbx.root, 'fake_gate.py');
    fs.writeFileSync(fakeScript, "import sys\nprint('unbound decision d-1', file=sys.stderr)\nsys.exit(3)\n");
    sbx.writeConfig({ decision_gate_guard: true, decision_gate_script: fakeScript });

    const payload = {
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'a/b/c', content: 'REJECT this' },
    };

    const rShadow = runHook('decision-gate-guard', payload, sbx.env);
    assert.equal(rShadow.status, 0, rShadow.stderr);
    assert.ok(!rShadow.stderr.includes('BLOCKED:'));
    const rows = sbx.readHookLog();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hook, 'decision-gate-guard');
    assert.equal(rows[0].decision, 'would_block');
    assert.equal(rows[0].intercepted, false);

    sbx.writeConfig({ decision_gate_guard: true, decision_gate_script: fakeScript, 'decision-gate-guard': { mode: 'enforce' } });
    const rEnforce = runHook('decision-gate-guard', payload, sbx.env);
    assert.equal(rEnforce.status, 2);
    assert.match(rEnforce.stderr, /BLOCKED:/);
  } finally {
    sbx.cleanup();
  }
});

test('shadow: decision-unbound-stop allows & logs would_block by default, blocks in enforce', () => {
  const sbx = makeSandbox('dus');
  try {
    const fakeScript = path.join(sbx.root, 'fake_unbound.py');
    fs.writeFileSync(fakeScript, "import sys\nprint('UNBOUND\\t2026-12-09T00:00:00Z\\texcerpt 1', file=sys.stderr)\nsys.exit(3)\n");
    const transcript = path.join(sbx.root, 't.jsonl');
    fs.writeFileSync(transcript, 'UNBOUND\n');
    sbx.writeConfig({ decision_unbound_stop: true, decision_unbound_script: fakeScript });

    const payload = { hook_event_name: 'Stop', transcript_path: transcript };

    const rShadow = runHook('decision-unbound-stop', payload, sbx.env);
    assert.equal(rShadow.status, 0, rShadow.stderr);
    assert.equal(rShadow.stdout.trim(), '', 'shadow Stop must not emit block JSON');
    const rows = sbx.readHookLog();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hook, 'decision-unbound-stop');
    assert.equal(rows[0].decision, 'would_block');
    assert.equal(rows[0].intercepted, false);

    sbx.writeConfig({ decision_unbound_stop: true, decision_unbound_script: fakeScript, 'decision-unbound-stop': { mode: 'enforce' } });
    const rEnforce = runHook('decision-unbound-stop', payload, sbx.env);
    assert.equal(rEnforce.status, 2);
    assert.equal(JSON.parse(rEnforce.stdout).decision, 'block');
  } finally {
    sbx.cleanup();
  }
});

test('shadow: patrol-retire-guard allows & logs would_block by default, blocks in enforce', () => {
  const sbx = makeSandbox('prg');
  try {
    const reg = path.join(sbx.root, 'reg.json');
    const hb = path.join(sbx.root, 'hb.json');
    fs.writeFileSync(reg, JSON.stringify({ jobs: [{ id: 'OLD', kind: 'cron', covers: 'S-events', period_s: 600, retired_by_operator: false }] }));
    fs.writeFileSync(hb, JSON.stringify({ _runs: {} }));
    sbx.writeConfig({ patrol_retire_guard: true, patrol_registry: reg, patrol_heartbeat_state: hb });

    const payload = { hook_event_name: 'PreToolUse', tool_name: 'CronDelete', tool_input: { id: 'OLD' } };

    const rShadow = runHook('patrol-retire-guard', payload, sbx.env);
    assert.equal(rShadow.status, 0, rShadow.stderr);
    assert.ok(!rShadow.stderr.includes('BLOCKED:'));
    const rows = sbx.readHookLog();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hook, 'patrol-retire-guard');
    assert.equal(rows[0].decision, 'would_block');
    assert.equal(rows[0].intercepted, false);

    sbx.writeConfig({ patrol_retire_guard: true, patrol_registry: reg, patrol_heartbeat_state: hb, 'patrol-retire-guard': { mode: 'enforce' } });
    const rEnforce = runHook('patrol-retire-guard', payload, sbx.env);
    assert.equal(rEnforce.status, 2);
    assert.match(rEnforce.stderr, /BLOCKED:/);
  } finally {
    sbx.cleanup();
  }
});

test('shadow: no-op-rerun-guard allows & logs would_block by default, blocks in enforce', () => {
  const sbx = makeSandbox('nor');
  try {
    const cmd = 'npm test -- src/zero-cls.test.js';
    const pre = { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO, tool_input: { command: cmd } };
    const post = { hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: REPO, tool_input: { command: cmd }, tool_response: { exit_code: 0 } };

    // Seed green receipt (default shadow mode still records receipts)
    assert.equal(runHook('no-op-rerun-guard', pre, sbx.env).status, 0);
    assert.equal(runHook('no-op-rerun-guard', post, sbx.env).status, 0);

    // Repeat in default shadow mode: allows, logs would_block, no deny/exit 2
    const rShadow = runHook('no-op-rerun-guard', pre, sbx.env);
    assert.equal(rShadow.status, 0, rShadow.stderr);
    assert.equal(rShadow.stdout.trim(), '');
    const rows = sbx.readHookLog();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hook, 'no-op-rerun-guard');
    assert.equal(rows[0].decision, 'would_block');
    assert.equal(rows[0].intercepted, false);

    // Switch to enforce via config
    sbx.writeConfig({ no_op_rerun: { mode: 'enforce' } });
    const rEnforce = runHook('no-op-rerun-guard', pre, sbx.env);
    assert.equal(rEnforce.status, 2);
    assert.match(rEnforce.stderr, /BLOCKED:/);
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

test('opt-in: lane-misroute-guard is off by default (direct + opt-in-multiplexer UserPromptSubmit), works when enabled', () => {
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

    sbx.writeConfig({ hooks: { 'lane-misroute-guard': true } });
    const mOn = runHook('opt-in-multiplexer', payload, env, ['UserPromptSubmit']);
    assert.equal(mOn.status, 0, mOn.stderr);
    assert.match(JSON.parse(mOn.stdout).hookSpecificOutput.additionalContext, /codeforge.*misroute/s);
  } finally {
    sbx.cleanup();
  }
});

test('opt-in: scheduled-wakeup-guard is off by default (UserPromptSubmit + PreToolUse), works when enabled', () => {
  const sbx = makeSandbox('opt-swg');
  try {
    const upsPayload = { hook_event_name: 'UserPromptSubmit', turnOrigin: 'scheduled', prompt: 'PM go switch pool' };
    const prePayload = { hook_event_name: 'PreToolUse', tool_name: 'ScheduleWakeup', tool_input: { prompt: 'PM go switch pool' } };

    assert.equal(runHook('scheduled-wakeup-guard', upsPayload, sbx.env).stdout.trim(), '');
    assert.equal(runHook('opt-in-multiplexer', upsPayload, sbx.env, ['UserPromptSubmit']).stdout.trim(), '');
    assert.equal(runHook('opt-in-multiplexer', prePayload, sbx.env, ['PreToolUse']).stdout.trim(), '');

    sbx.writeConfig({ hooks: { 'scheduled-wakeup-guard': true } });
    const mUps = runHook('opt-in-multiplexer', upsPayload, sbx.env, ['UserPromptSubmit']);
    assert.equal(mUps.status, 0, mUps.stderr);
    assert.match(JSON.parse(mUps.stdout).hookSpecificOutput.additionalContext, /喚醒/);

    const mPre = runHook('opt-in-multiplexer', prePayload, sbx.env, ['PreToolUse']);
    assert.equal(mPre.status, 0, mPre.stderr);
    assert.match(JSON.parse(mPre.stdout).hookSpecificOutput.additionalContext, /排程/);
  } finally {
    sbx.cleanup();
  }
});

test('opt-in: run-approval-gate is off by default (direct + opt-in-multiplexer), asks when enabled with ask-once', () => {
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

    sbx.writeConfig({ hooks: { 'run-approval-gate': true }, run_approval: { mode: 'ask-once' } });
    const mOn = runHook('opt-in-multiplexer', pre, env, ['PreToolUse']);
    assert.equal(mOn.status, 0, mOn.stderr);
    assert.equal(JSON.parse(mOn.stdout).hookSpecificOutput.permissionDecision, 'ask');
  } finally {
    sbx.cleanup();
  }
});
