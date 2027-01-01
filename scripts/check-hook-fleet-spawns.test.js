'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const SCRIPT = path.join(__dirname, 'check-hook-fleet-spawns.js');
const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

function sandbox(files, allow) {
  const dir = mkTestTmp('hook-spawn-lint-');
  const hooks = path.join(dir, 'hooks');
  fs.mkdirSync(hooks);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(hooks, name), text);
  const allowFile = path.join(dir, 'allow.json');
  fs.writeFileSync(allowFile, JSON.stringify(allow));
  return { hooks, allowFile };
}

const SPAWNER = "const { spawnSync } = require('child_process');\nspawnSync('fleet', ['tasks', '--all'], {});\n";

test('real hooks/ tree is fully allowlisted', () => {
  const r = run([]);
  assert.strictEqual(r.status, 0, r.stderr);
});

test('negative control: an unlisted spawn site turns the lint red', () => {
  const sb = sandbox({ 'new-hook.js': SPAWNER }, []);
  const r = run(['--hooks-dir', sb.hooks, '--allowlist', sb.allowFile]);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /new-hook\.js: 1 unlisted/);
});

test('a listed site is green, a second site in the same file is red', () => {
  const allow = [{ file: 'new-hook.js', sites: 1, reason: 'test' }];
  const ok = sandbox({ 'new-hook.js': SPAWNER }, allow);
  assert.strictEqual(run(['--hooks-dir', ok.hooks, '--allowlist', ok.allowFile]).status, 0);
  const two = sandbox({ 'new-hook.js': `${SPAWNER}spawnSync('fleet', ['whoami']);\n` }, allow);
  const r = run(['--hooks-dir', two.hooks, '--allowlist', two.allowFile]);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /2 sites, allowlist says 1/);
});

test('comments, test files and non-fleet spawns are ignored', () => {
  const sb = sandbox({
    'a.js': "// spawnSync('fleet', ['x'])\nspawnSync('git', ['status']);\n",
    'a.test.js': SPAWNER,
  }, []);
  assert.strictEqual(run(['--hooks-dir', sb.hooks, '--allowlist', sb.allowFile]).status, 0);
});

test('cachedFleetRead and FLEET_BIN spawns count as sites', () => {
  const sb = sandbox({
    'c.js': "require('x').cachedFleetRead(['tasks'], {});\n",
    'd.js': "spawnSync(env.FLEET_BIN || 'fleet', ['task', 'show']);\n",
  }, []);
  const r = run(['--hooks-dir', sb.hooks, '--allowlist', sb.allowFile]);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /c\.js/);
  assert.match(r.stderr, /d\.js/);
});

test('an allowlist entry without a reason is rejected', () => {
  const sb = sandbox({ 'a.js': 'x' }, [{ file: 'a.js', sites: 1, reason: ' ' }]);
  const r = run(['--hooks-dir', sb.hooks, '--allowlist', sb.allowFile]);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /bad allowlist entry/);
});

test('negative control: a helper-call form (whoamiSession) is a site', () => {
  const sb = sandbox({ 'h.js': "const r = require('../scripts/lib/fleet-task.js').whoamiSession(sid);\n" }, []);
  const r = run(['--hooks-dir', sb.hooks, '--allowlist', sb.allowFile]);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /h\.js: 1 unlisted/);
});

test('negative control: any subcommand through a fleet bin variable is a site', () => {
  const sb = sandbox({ 'b.js': "const fleetBin = 'fleet';\nspawnSync(fleetBin, ['inbox', '--json']);\nspawnSync(binPath, ['x']);\n" }, []);
  const r = run(['--hooks-dir', sb.hooks, '--allowlist', sb.allowFile]);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /b\.js: 2 unlisted/);
});

test('a stale allowlist entry (fewer sites than listed, or none) turns red', () => {
  const few = sandbox({ 'a.js': SPAWNER }, [{ file: 'a.js', sites: 3, reason: 'x' }]);
  const r1 = run(['--hooks-dir', few.hooks, '--allowlist', few.allowFile]);
  assert.strictEqual(r1.status, 1);
  assert.match(r1.stderr, /1 sites, allowlist says 3/);
  const gone = sandbox({ 'a.js': 'x' }, [{ file: 'a.js', sites: 1, reason: 'x' }]);
  const r2 = run(['--hooks-dir', gone.hooks, '--allowlist', gone.allowFile]);
  assert.strictEqual(r2.status, 1);
  assert.match(r2.stderr, /stale entry/);
});

test('a function definition is not a call site', () => {
  const sb = sandbox({ 'd.js': 'function whoamiSession(sid) { return 1; }\n' }, []);
  assert.strictEqual(run(['--hooks-dir', sb.hooks, '--allowlist', sb.allowFile]).status, 0);
});
