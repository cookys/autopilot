// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
/**
 * Tests for depth0-delegate-gate.js (PreToolUse Bash, default-on). Black-box: spawns the
 * real hook. The gate is the Bash-launch guard only (read counter, foreground-wait
 * advisory and zsh rules removed 2026-12-23); the rule-level cases live in
 * hooks/bash-launch-guard.test.js — this file covers the hook envelope.
 *
 * Run: node --test hooks/depth0-delegate-gate.test.js
 */
'use strict';
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';

// Tests never write the real state dir: the decision log is off unless a test sets its own path.
process.env.AUTOPILOT_HOOK_LOG = process.env.AUTOPILOT_HOOK_LOG || 'off';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Every temp dir this file makes is registered here and removed when the test process exits
// (also after failed assertions); BL-0140.
const madeDirs = [];
process.on('exit', () => {
  for (const d of madeDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
});
function mkTmp(base, prefix) {
  const d = fs.mkdtempSync(path.join(base, prefix));
  madeDirs.push(d);
  return d;
}


const HOOK = path.join(__dirname, 'depth0-delegate-gate.js');

function shmTmp(prefix) {
  const base = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
  return mkTmp(base, prefix);
}

function runHook(stdinObj, env) {
  return spawnSync('node', [HOOK], {
    input: typeof stdinObj === 'string' ? stdinObj : JSON.stringify(stdinObj),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

const freshDirs = [];
process.on('exit', () => {
  for (const d of freshDirs) fs.rmSync(d, { recursive: true, force: true });
});

function freshEnv(extra = {}) {
  const home = mkTmp(os.tmpdir(), 'd0gate-home-');
  const liveDir = shmTmp('d0gate-live-');
  freshDirs.push(home, liveDir);
  return {
    HOME: home,
    AUTOPILOT_CONFIG_FILE: path.join(home, '.autopilot', 'config.json'),
    AUTOPILOT_LIVE_DIR: liveDir,
    ...extra,
  };
}

function payload(tool, extra = {}) {
  return { tool_name: tool, session_id: 'd0-test-session', tool_input: {}, hook_event_name: 'PreToolUse', ...extra };
}

function bashPayload(cmd, extra = {}) {
  return payload('Bash', { tool_input: { command: cmd }, ...extra });
}

// ---- basic no-op behavior ----

test('garbage stdin ⇒ fail-open exit 0', () => {
  const r = runHook('not json{{{', freshEnv());
  assert.strictEqual(r.status, 0);
});

test('non-Bash tools are a silent no-op (matcher shrank to Bash)', () => {
  const env = freshEnv();
  for (const tool of ['Read', 'Edit', 'Agent', 'Task', 'Skill']) {
    const r = runHook(payload(tool, { tool_input: { command: 'tmux kill-server' } }), env);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stdout.trim(), '');
    assert.strictEqual(r.stderr.trim(), '');
  }
});

// ---- PM-seat advisory dedupe (kept-rule warn: rm-var-target in warn mode) ----

test('PM advisory dedupe: second identical warn keeps the envelope and drops the context text', () => {
  const xdg = shmTmp('d0gate-xdg-');
  const env = {
    ...freshEnv(),
    XDG_RUNTIME_DIR: xdg,
    FLEET_ADDRESS: 'test/courier/pm--claude',
    AUTOPILOT_FLEET_ADDRESS: '',
    FLEET_BIN: '',
    CLAUDE_CODE_SESSION_ID: '',
    AUTOPILOT_ADVISORY_DEDUPE: '',
    AUTOPILOT_BASH_GUARD_RMVAR_MODE: 'warn',
  };
  const body = bashPayload('rm -rf "$D"', { session_id: 'pm-dedupe-sess', cwd: env.HOME });
  const a = runHook(body, env);
  assert.equal(a.status, 0, a.stderr);
  const aj = JSON.parse(a.stdout);
  assert.match(aj.hookSpecificOutput.additionalContext, /rm-var-target/);
  assert.match(a.stderr, /rm-var-target/);
  const b = runHook(body, env);
  assert.equal(b.status, 0, b.stderr);
  const bj = JSON.parse(b.stdout);
  assert.equal(bj.hookSpecificOutput.additionalContext, undefined);
  assert.match(b.stderr, /rm-var-target/);
});
