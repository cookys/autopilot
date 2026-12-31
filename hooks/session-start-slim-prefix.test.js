'use strict';
// Slim SessionStart prefix, member seat: the injected text stays a short fixed template that carries the required blocks,
// and never comes out empty (a const reassignment once threw in the slim path and the hook fell back to empty).
require('../scripts/lib/test-tmp').isolateTmp('sssp-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

function run(addr, extraEnv) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-slim-'));
  const xdg = path.join(home, 'xdg');
  fs.mkdirSync(xdg, { mode: 0o700 });
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: xdg, CLAUDE_PLUGIN_ROOT: ROOT,
    FLEET_ADDRESS: addr, AUTOPILOT_FLEET_ADDRESS: addr, ...extraEnv,
  };
  const payload = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'slim-t1', cwd: home });
  const r = spawnSync('node', [path.join(ROOT, 'hooks/session-start.js')], { input: payload, env, encoding: 'utf8', timeout: 20000 });
  const out = JSON.parse(r.stdout);
  const ctx = (out.hookSpecificOutput || {}).additionalContext || '';
  const parked = path.join(xdg, 'autopilot', 'slim-prefix', 'slim-t1.txt');
  const hasPark = fs.existsSync(parked);
  fs.rmSync(home, { recursive: true, force: true });
  return { ctx, stderr: r.stderr, hasPark };
}

test('slim on, member seat: non-empty fixed template carrying the required blocks, no hook failure', () => {
  const r = run('ns/c/worker--claude', { AUTOPILOT_SLIM_PREFIX: '1' });
  assert.ok(r.ctx.length > 120, `context must not be empty, got ${r.ctx.length}`);
  assert.ok(!/session-start hook failed/.test(r.stderr), r.stderr);
  assert.ok(/Autopilot\*\* lifecycle skills/.test(r.ctx), 'skills header missing');
  // Fleet-Task 01M9JGGC86QZG68P7YXQS9DZ87: the Token discipline pointer and the Agent brief first-line template are
  // no longer injected at startup (dispatch-model-guard enforces the brief first line at dispatch time); a member
  // seat asks via request-decision, not open-decision.
  assert.ok(!/Token discipline:/.test(r.ctx), 'token-discipline pointer must not be injected at startup');
  assert.ok(!/Agent brief first lines:/.test(r.ctx), 'agent brief block must not be injected at startup');
  assert.ok(/request-decision\.js send/.test(r.ctx), 'decision-request block missing');
  assert.ok(/待決回覆/.test(r.ctx), 'pending-reply line missing');
});

test('negative control: slim off leaves the parked-blocks path unused', () => {
  const r = run('ns/c/worker--claude', { AUTOPILOT_SLIM_PREFIX: '0' });
  assert.strictEqual(r.hasPark, false);
  assert.ok(r.ctx.length > 300);
});
