#!/usr/bin/env node
'use strict';
require('../hooks/tests/isolate-self.js');
// fast-gate: full-only (runs every registered hook for real, ~35 s; covered by the full suite)
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');
const path = require('node:path');

const EVENTS = ['Stop', 'UserPromptSubmit', 'Stop x2', 'UserPromptSubmit challenge x2'];
// The candidate and mirror runs measure the checkout the script resolves itself: an inherited
// AUTOPILOT_SPAWN_COUNT_ROOT (e.g. left pointing at a develop baseline) must not leak in.
const cleanEnv = () => { const env = { ...process.env }; delete env.AUTOPILOT_SPAWN_COUNT_ROOT; return env; };
const run = (script) => execFileSync(process.execPath, [script, '--json'], { encoding: 'utf8', timeout: 60000, env: cleanEnv() })
  .trim().split('\n').map(line => JSON.parse(line));
const row = (rows, seat, event) => rows.find(r => r.seat === seat && r.event === event);

test('measurement reports every workload for both seats with the recorded argv', () => {
  const rows = run(path.join(__dirname, 'hook-fleet-spawn-count.js'));
  assert.deepEqual(rows.map(r => [r.seat, r.event]), ['pm--claude', 'autopilot--claude'].flatMap(seat =>
    EVENTS.map(event => [seat, event])));
  for (const r of rows) {
    assert.equal(r.spawns, r.argv.length);
    assert.equal(r.spawns, r.fleet + r.inbox, 'every recorded call is fleet or inbox-cli');
  }
  const pmStop = row(rows, 'pm--claude', 'Stop');
  assert.equal(pmStop.fleet, 2, 'PM Stop keeps both baseline fleet reads');
  assert.equal(pmStop.inbox, 1, 'PM Stop reads the inbox through inbox-cli once');
  assert.equal(row(rows, 'autopilot--claude', 'Stop').spawns, 0, 'non-PM Stop calls neither PM gate fleet reader');
  assert.equal(row(rows, 'pm--claude', 'Stop x2').inbox, 1, 'two PM Stops inside the TTL share one inbox-cli read');
  for (const seat of ['pm--claude', 'autopilot--claude']) {
    assert.equal(row(rows, seat, 'UserPromptSubmit challenge x2').fleet, 1, 'two challenges for one task share one task show');
  }
});

test('the Codex mirror resolves the source checkout hooks and reports the same rows', () => {
  const rows = run(path.join(__dirname, '../platforms/codex/plugin/scripts/hook-fleet-spawn-count.js'));
  assert.deepEqual(rows.map(r => [r.seat, r.event, r.fleet, r.inbox]),
    run(path.join(__dirname, 'hook-fleet-spawn-count.js')).map(r => [r.seat, r.event, r.fleet, r.inbox]));
});

test('an explicit root override is resolved to an absolute path and must hold the hooks', () => {
  const script = path.join(__dirname, 'hook-fleet-spawn-count.js');
  const bad = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 30000,
    env: { ...cleanEnv(), AUTOPILOT_SPAWN_COUNT_ROOT: path.join(__dirname, 'no-such-checkout') } });
  assert.notEqual(bad.status, 0, 'an invalid override fails instead of measuring this checkout');
  assert.match(bad.stderr, /AUTOPILOT_SPAWN_COUNT_ROOT=.*no-such-checkout/);
  const rel = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 60000, cwd: path.join(__dirname, '..', '..'),
    env: { ...cleanEnv(), AUTOPILOT_SPAWN_COUNT_ROOT: path.basename(path.join(__dirname, '..')) } });
  assert.equal(rel.status, 0, rel.stderr);
  assert.equal(rel.stdout.trim().split('\n').length, 8, 'a relative override measures that checkout');
});

// A throwaway checkout: real cache libraries, a hooks.json under test, and an empty aggregator.
function fixtureCheckout(registered) {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-fleet-count-fixture-'));
  fs.mkdirSync(path.join(dir, 'hooks'));
  fs.symlinkSync(path.join(__dirname), path.join(dir, 'scripts'));
  fs.writeFileSync(path.join(dir, 'hooks/stop-aggregator.js'), '');
  const group = (cmds) => [{ matcher: '', hooks: cmds.map(command => ({ type: 'command', command })) }];
  fs.writeFileSync(path.join(dir, 'hooks/hooks.json'), JSON.stringify({ hooks: {
    Stop: group(registered.Stop), UserPromptSubmit: group(registered.UserPromptSubmit) } }));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const countWith = (root) => spawnSync(process.execPath, [path.join(__dirname, 'hook-fleet-spawn-count.js')],
  { encoding: 'utf8', timeout: 120000, env: { ...cleanEnv(), AUTOPILOT_SPAWN_COUNT_ROOT: root } });

test('a registered hook that fails to run aborts the sample and names the command', () => {
  const fx = fixtureCheckout({ Stop: ['node ${CLAUDE_PLUGIN_ROOT}/hooks/missing-hook.js'], UserPromptSubmit: ['true'] });
  try {
    const r = countWith(fx.dir);
    assert.notEqual(r.status, 0, 'a missing hook script must not read as zero spawns');
    assert.match(r.stderr, /Stop hook failed \(exit \d+\): node \$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/missing-hook\.js/);
  } finally { fx.cleanup(); }
});

test('a blocking hook (exit 2) is a valid sample', () => {
  const fx = fixtureCheckout({ Stop: ['exit 2'], UserPromptSubmit: ['true'] });
  try {
    const r = countWith(fx.dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split('\n').length, 8);
  } finally { fx.cleanup(); }
});

test('a warm row that outlasts its cache TTL fails instead of reporting a count', () => {
  const fx = fixtureCheckout({ Stop: ['true'], UserPromptSubmit: ['sleep 2.6'] });
  try {
    const r = countWith(fx.dir);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /UserPromptSubmit challenge x2 took \d+ ms, over the 5000 ms cache TTL in 3 tries/);
  } finally { fx.cleanup(); }
});

test('hooks of one event start together: two 1.3 s prompt hooks keep the two-prompt row inside the 5 s TTL', () => {
  const fx = fixtureCheckout({ Stop: ['true'], UserPromptSubmit: ['sleep 1.3', 'sleep 1.3'] });
  try {
    const r = countWith(fx.dir);
    assert.equal(r.status, 0, r.stderr);
    const challenge = r.stdout.trim().split('\n').map(l => JSON.parse(l)).find(x => x.event === 'UserPromptSubmit challenge x2');
    assert.ok(challenge.window_ms < 5000, `window ${challenge.window_ms} ms`);
  } finally { fx.cleanup(); }
});

test('a hook timeout kills the whole hook process group, not only sh', () => {
  const fs = require('node:fs');
  const fx = fixtureCheckout({ Stop: [], UserPromptSubmit: [] });
  const pidFile = path.join(fx.dir, 'child.pid');
  fs.writeFileSync(path.join(fx.dir, 'hooks/hooks.json'), JSON.stringify({ hooks: {
    Stop: [{ matcher: '', hooks: [{ type: 'command', command: `sh -c 'sleep 60 & echo $! > ${pidFile}; wait'` }] }],
    UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: 'true' }] }] } }));
  try {
    const r = spawnSync(process.execPath, [path.join(__dirname, 'hook-fleet-spawn-count.js')], { encoding: 'utf8', timeout: 60000,
      env: { ...cleanEnv(), AUTOPILOT_SPAWN_COUNT_ROOT: fx.dir, AUTOPILOT_SPAWN_COUNT_HOOK_TIMEOUT_MS: '1500' } });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Stop hook failed \(signal SIGKILL\)/);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `grandchild ${pid} outlived the hook timeout`);
  } finally { fx.cleanup(); }
});

test('a failing hook waits for its siblings before the sample HOME is removed', () => {
  const fs = require('node:fs');
  const fx = fixtureCheckout({ Stop: [], UserPromptSubmit: [] });
  const mark = path.join(fx.dir, 'sibling');
  fs.writeFileSync(path.join(fx.dir, 'hooks/hooks.json'), JSON.stringify({ hooks: {
    Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'exit 1' },
      { type: 'command', command: `sleep 1; if [ -d "$HOME" ]; then echo home > ${mark}; else echo gone > ${mark}; fi` }] }],
    UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: 'true' }] }] } }));
  try {
    const r = countWith(fx.dir);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Stop hook failed \(exit 1\): exit 1/);
    assert.equal(fs.readFileSync(mark, 'utf8').trim(), 'home', 'HOME was removed while a sibling hook still ran');
  } finally { fx.cleanup(); }
});

test('one recorded call keeps arguments holding a newline or 0x1f intact', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { recorder, parseLog } = require('./hook-fleet-spawn-count.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-fleet-count-fixture-'));
  try {
    const bin = path.join(dir, 'fleet');
    const log = path.join(dir, 'argv');
    fs.writeFileSync(bin, recorder('fleet', 'true'), { mode: 0o755 });
    const args = ['task', 'a\nb', 'c\x1fd', ''];
    execFileSync(bin, args, { env: { PATH: '/usr/bin:/bin', SPAWN_LOG: log } });
    execFileSync(bin, [], { env: { PATH: '/usr/bin:/bin', SPAWN_LOG: log } });
    assert.deepEqual(parseLog(fs.readFileSync(log, 'utf8')), [['fleet', ...args], ['fleet']]);
    assert.throws(() => parseLog('2\0fleet\0x\0'), /malformed/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
