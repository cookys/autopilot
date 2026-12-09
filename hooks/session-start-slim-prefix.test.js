'use strict';
// Slim SessionStart prefix, member seat: the injected text stays a short fixed template that carries the required blocks,
// and never comes out empty (a const reassignment once threw in the slim path and the hook fell back to empty).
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
  assert.ok(r.ctx.length > 300, `context must not be empty, got ${r.ctx.length}`);
  assert.ok(!/session-start hook failed/.test(r.stderr), r.stderr);
  assert.ok(/Autopilot\*\* lifecycle skills/.test(r.ctx), 'skills header missing');
  assert.ok(/Token discipline:/.test(r.ctx), 'token-discipline pointer missing');
  assert.ok(/Agent brief first lines:/.test(r.ctx), 'agent brief block missing');
  assert.ok(/open-decision\.js open/.test(r.ctx), 'decision-card block missing');
});

test('negative control: slim off leaves the parked-blocks path unused', () => {
  const r = run('ns/c/worker--claude', { AUTOPILOT_SLIM_PREFIX: '0' });
  assert.strictEqual(r.hasPark, false);
  assert.ok(r.ctx.length > 300);
});
