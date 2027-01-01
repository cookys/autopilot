'use strict';
// resolve-dispatch route-table integration. Hermetic: XDG_STATE_HOME/HOME are
// fresh temp dirs, fleet/quota binaries point nowhere, local-first and pool
// routing are off, operator config is an empty {}.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const RESOLVE = path.join(ROOT, 'scripts', 'resolve-dispatch.sh');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-dispatch-route-table-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const emptyCfg = path.join(TMP, 'cfg.json');
fs.writeFileSync(emptyCfg, '{}\n');
const emptyMd = path.join(TMP, 'empty.md');
fs.writeFileSync(emptyMd, '| Role | Model | Mode |\n|------|-------|------|\n');

function stateHome() {
  const d = fs.mkdtempSync(path.join(TMP, 'state-'));
  fs.mkdirSync(path.join(d, 'fleet'));
  return d;
}
function writeTable(d, obj) {
  fs.writeFileSync(path.join(d, 'fleet', 'route-table.json'), JSON.stringify(obj));
}
const now = Date.now();
const row = (over) => ({
  id: 'ov1', role: 'impl-S', seats: ['*'],
  engines: [{ runner: 'agy', model: 'gemini-4-neon-high', class: 'K' }],
  reason: 'test reroute', from: now - 60000, until: now + 3600000, at: 1, ...over,
});
const table = (defaults = {}, overrides = []) => ({ schema: 'route.v1', defaults, overrides });

function run(args, d, extraEnv = {}) {
  const env = { ...process.env, PATH: process.env.PATH };
  for (const k of ['AUTOPILOT_LANE', 'AUTOPILOT_ACCOUNT', 'CLAUDE_CONFIG_DIR', 'FLEET_ADDRESS',
    'AUTOPILOT_FLEET_ADDRESS', 'FLEET_MEMBER', 'FLEET_SEAT']) delete env[k];
  const r = spawnSync('bash', [RESOLVE, ...args], {
    cwd: ROOT, encoding: 'utf8',
    env: {
      ...env,
      HOME: d, XDG_STATE_HOME: d,
      AUTOPILOT_CONFIG_FILE: emptyCfg,
      MODEL_ROUTING_CONFIG_OVERRIDE: emptyMd,
      AUTOPILOT_LOCAL_FIRST: '0', AUTOPILOT_POOL_MECH_ROUTE: '0',
      AUTOPILOT_FLEET_BIN: '/nonexistent-fleet', AUTOPILOT_FLEET_QUOTA_CMD: '/nonexistent-fleet',
      ...extraEnv,
    },
  });
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
function lastJson(text) {
  const line = text.trim().split(/\n/).reverse().find((l) => l.trim().startsWith('{'));
  return line ? JSON.parse(line) : null;
}

test('implementer override wins (impl-S via default --size)', () => {
  const d = stateHome();
  writeTable(d, table({}, [row({ id: 'ov-impl', role: 'impl-S' })]));
  const r = run(['--role', 'implementer'], d);
  assert.equal(r.rc, 0, r.stderr);
  const j = lastJson(r.stdout);
  assert.equal(j.model, 'gemini-4-neon-high');
  assert.equal(j.runner, 'agy');
  assert.equal(j.source, 'route-override');
  assert.equal(j.route_id, 'ov-impl');
  assert.match(r.stderr, /模型來源=表（暫時改派 ov-impl/);
});

test('foreman override wins', () => {
  const d = stateHome();
  writeTable(d, table({}, [row({ id: 'ov-fm', role: 'foreman', engines: [{ runner: 'codex', model: 'gpt-6.1-terra', class: 'K' }] })]));
  const r = run(['--role', 'foreman'], d);
  assert.equal(r.rc, 0, r.stderr);
  const j = lastJson(r.stdout);
  assert.equal(j.source, 'route-override');
  assert.equal(j.route_id, 'ov-fm');
  assert.equal(j.model, 'gpt-6.1-terra');
});

test('no file: stdout equals a table naming only another role', () => {
  const bare = stateHome();
  const a = run(['--role', 'reviewer'], bare);
  const other = stateHome();
  writeTable(other, table({}, [row({ id: 'ov-planner', role: 'design' })]));
  const b = run(['--role', 'reviewer'], other);
  assert.equal(a.rc, 0, a.stderr);
  assert.equal(b.rc, 0, b.stderr);
  assert.equal(b.stdout, a.stdout);
  assert.notEqual(lastJson(a.stdout).source, 'route-override');
});

// Published (cache-sourced) pool that lists only a codex implementer seat, so
// agy/gemini-4-neon-high fails `model-pool consult` for implementer.
function publishPoolExcludingAgy(d) {
  const home = path.join(d, 'ap');
  fs.mkdirSync(home, { recursive: true });
  const pool = require('./lib/model-pool');
  const doc = pool.builtinDoc();
  doc.role_pools = { implementer: { cloud: [{ runner: 'codex', model: 'gpt-6.1-terra', hint: 't' }], local: [] } };
  fs.writeFileSync(pool.cachePath({ AUTOPILOT_HOME: home }), JSON.stringify(doc));
  return home;
}

test('override engine not in the role pool still wins (consult skipped)', () => {
  const d = stateHome();
  writeTable(d, table({}, [row({ id: 'ov-not-in-pool', role: 'impl-S' })]));
  const home = publishPoolExcludingAgy(d);
  const r = run(['--role', 'implementer'], d, { AUTOPILOT_HOME: home });
  assert.equal(r.rc, 0, r.stderr);
  const j = lastJson(r.stdout);
  assert.equal(j.model, 'gemini-4-neon-high');
  assert.equal(j.runner, 'agy');
  assert.equal(j.source, 'route-override');
  assert.match(r.stderr, /模型來源=表（暫時改派 ov-not-in-pool/);
});

test('default engine not in the role pool is still blocked', () => {
  const d = stateHome();
  writeTable(d, table({ 'impl-S': [{ runner: 'agy', model: 'gemini-4-neon-high', class: 'K' }] }));
  const home = publishPoolExcludingAgy(d);
  const r = run(['--role', 'implementer'], d, { AUTOPILOT_HOME: home });
  assert.match(r.stderr, /不在角色池/);
  const j = lastJson(r.stdout);
  assert.notEqual(j && j.source, 'route-default');
  assert.notEqual(j && j.model, 'gemini-4-neon-high');
});

test('expired override falls back to current logic', () => {
  const d = stateHome();
  writeTable(d, table({}, [row({ id: 'ov-old', role: 'foreman', until: now - 1000 })]));
  const r = run(['--role', 'foreman'], d);
  assert.equal(r.rc, 0, r.stderr);
  assert.notEqual(lastJson(r.stdout).source, 'route-override');
  assert.match(r.stderr, /模型來源=備援/);
});

test('--data-class blocks first table engine, second engine is used', () => {
  const d = stateHome();
  writeTable(d, table({}, [row({
    id: 'ov-dc', role: 'review',
    engines: [
      { runner: 'codex', model: 'gpt-6.1-terra', class: 'K' },
      { runner: 'claude-native', model: 'claude-sonnet-5-6', class: 'K' },
    ],
  })]));
  const r = run(['--role', 'reviewer', '--data-class', 'transcript'], d);
  assert.equal(r.rc, 0, r.stderr);
  const j = lastJson(r.stdout);
  assert.equal(j.model, 'claude-sonnet-5-6');
  assert.equal(j.source, 'route-override');
});

test('stopped engine (kimi, no roster) is never emitted', () => {
  const d = stateHome();
  writeTable(d, table({}, [row({
    id: 'ov-kimi', role: 'foreman',
    engines: [{ runner: 'kimi', model: 'kimi-code/kimi-for-coding', class: 'K' }],
  })]));
  const r = run(['--role', 'foreman'], d);
  assert.equal(r.rc, 0, r.stderr);
  assert.ok(!r.stdout.includes('kimi'), r.stdout);
  assert.match(r.stderr, /模型來源=備援（改派全被擋/);
});

test('a local table engine carries its roster endpoint', () => {
  const d = stateHome();
  writeTable(d, table({}, [row({ id: 'ov-local', engines: [{ runner: 'local', model: 'glimmer-1.5', class: 'private' }] })]));
  const home = path.join(d, 'ap');
  fs.mkdirSync(home);
  const pool = require('./lib/model-pool');
  const doc = pool.builtinDoc();
  doc.local_engines = [{ id: 'glimmer', model: 'glimmer-1.5', state: 'serving', max_concurrency: 2, free: 2, in_use: 0, queue_depth: 0,
    dispatch: { endpoint: 'llmgw', base_url: 'http://127.0.0.1:8780', rank: 1, family: 'meta', aliases: ['glimmer-1.5'], roles: ['implementer'] } }];
  doc.role_pools = { implementer: { cloud: [], local: [{ runner: 'local', model: 'glimmer-1.5', hint: 't' }] } };
  fs.writeFileSync(pool.cachePath({ AUTOPILOT_HOME: home }), JSON.stringify(doc));
  const r = run(['--role', 'implementer'], d, { AUTOPILOT_HOME: home });
  assert.equal(r.rc, 0, r.stderr);
  const j = lastJson(r.stdout);
  assert.deepEqual([j.runner, j.model, j.endpoint, j.source], ['local', 'glimmer-1.5', 'llmgw', 'route-override'], r.stderr);
});
