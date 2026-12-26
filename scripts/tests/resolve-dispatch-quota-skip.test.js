'use strict';

/**
 * Tests for the resolve-dispatch.sh quota-skip wiring and the time-limited role
 * order (scripts/lib/role-order-temp.json, fleet 01MAHKD57QE2GQD5DT809D976X).
 * Run: node --test scripts/tests/resolve-dispatch-quota-skip.test.js
 *
 * Red baseline: every case was run against the tree WITHOUT the wiring (no
 * quota-skip.js, no role-order-temp.json, unmodified resolve-dispatch.sh) and was
 * red there — the foreman never skipped an exhausted rung, the reviewer never
 * switched to the review-loop seat, and no temp order existed. See delivery notes.
 *
 * Hermetic: AUTOPILOT_CONFIG_FILE pins the operator config (never the host's),
 * AUTOPILOT_ROLE_ORDER_TEMP_FILE pins the temp order file, ENGINE_CAPABILITY_FILE
 * pins the capability store, AUTOPILOT_FLEET_QUOTA_JSON_FILE / _CMD pin the quota
 * source, the local-first probe and pool routes are off, and the fleet.model-pool
 * roster source is pinned too — AUTOPILOT_FLEET_BIN missing + an empty AUTOPILOT_HOME
 * (builtin), or the FAKE_ROSTER_STUB feed (never the host's real roster or cache).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const RESOLVE = path.join(ROOT, 'scripts', 'resolve-dispatch.sh');
const SHIPPED_TEMP_ORDER = path.join(ROOT, 'scripts', 'lib', 'role-order-temp.json');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-quota-skip-test-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function write(name, body) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, body);
  return p;
}

const NO_ROW_CONFIG = write('override-empty.md', '| Role | Model | Mode |\n|------|-------|------|\n');
const EMPTY_CFG = write('cfg-empty.json', '{}\n');
const cfgExcluding = (name, engines) => write(name,
  `${JSON.stringify({ dispatch: { engine_exclude: engines } })}\n`);
const CLAUDE_NATIVE_EXCLUDED = cfgExcluding('cfg-no-claude-native.json', ['claude-native']);
const GROK_EXCLUDED = cfgExcluding('cfg-no-grok.json', ['grok']);
const AGY_EXCLUDED = cfgExcluding('cfg-no-agy.json', ['agy']);
const CODEX_EXCLUDED = cfgExcluding('cfg-no-codex.json', ['codex']);
const GROK_CODEX_EXCLUDED = cfgExcluding('cfg-no-grok-codex.json', ['grok', 'codex']);
const ALL_REVIEWER_EXCLUDED = cfgExcluding('cfg-no-reviewer-seat.json', ['grok', 'codex', 'agy', 'cc-shim']);

// Roster-source pins (fleet 01MAHKD57QE2GQD5DT809D976X round 2): every case runs against a
// pinned fleet.model-pool source — builtin (no fleet binary, empty cache home) or the
// FAKE_ROSTER_STUB feed — never the host's real roster or cache.
const HOME_EMPTY = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-quota-skip-home-'));
test.after(() => fs.rmSync(HOME_EMPTY, { recursive: true, force: true }));
const FLEET_MISSING = path.join(TMP, 'no-such-fleet-bin');
const FAKE_ROSTER_STUB = write('fleet-stub', `#!/usr/bin/env bash
cat <<'JSON'
{"entries":[{"name":"fleet.model-pool","state":"ok","payload":{
  "schema":"fleet.model-pool/1",
  "role_pools":{
    "foreman":{"cloud":[
      {"runner":"grok","model":"grok-4.7","hint":"first rung"},
      {"runner":"cursor","model":"grok-4.7-low","hint":"cursor rung"},
      {"runner":"codex","model":"gpt-6.1-terra","hint":"table default"},
      {"runner":"claude-native","model":"sonnet","hint":"claude foreman"},
      {"runner":"claude-native","model":"opus","hint":"claude foreman"},
      {"runner":"claude-native","model":"haiku","hint":"claude foreman"}],
     "local":[]},
    "reviewer":{"cloud":[
      {"runner":"grok","model":"grok-4.7","hint":"default reviewer"},
      {"runner":"agy","model":"gemini-helium-low","hint":"agy reviewer"},
      {"runner":"codex","model":"gpt-6.1-terra","hint":"codex reviewer"},
      {"runner":"claude-native","model":"sonnet","hint":"claude reviewer"},
      {"runner":"claude-native","model":"opus","hint":"claude reviewer"},
      {"runner":"claude-native","model":"haiku","hint":"claude reviewer"}],
     "local":[
      {"runner":"cc-shim","model":"glm-5.3-flash","hint":"local GLM reviewer"}]}
  },
  "local_engines":[
    {"id":"glm-review-local","model":"glm-5.3-flash","state":"ok",
     "dispatch":{"endpoint":"glm_local","base_url":"http://127.0.0.1:8302","rank":1,"roles":["reviewer"]}}
  ]
}}]}
JSON
`);
fs.chmodSync(FAKE_ROSTER_STUB, 0o755);

// New-default reviewer order (PM ruling, Fleet 01MAHKD57QE2GQD5DT809D976X): the
// fake roster pins the walk start explicitly — agy neon, codex terra, grok, then
// local GLM — so these cases never rely on the shipped default.
const FAKE_ROSTER_STUB2 = write('fleet-stub2', `#!/usr/bin/env bash
cat <<'JSON'
{"entries":[{"name":"fleet.model-pool","state":"ok","payload":{
  "schema":"fleet.model-pool/1",
  "role_pools":{
    "reviewer":{"cloud":[
      {"runner":"agy","model":"gemini-4-neon-high","hint":"default reviewer"},
      {"runner":"codex","model":"gpt-6.1-terra","hint":"codex reviewer"},
      {"runner":"grok","model":"grok-4.7","hint":"reviewer"},
      {"runner":"claude-native","model":"sonnet","hint":"claude reviewer"},
      {"runner":"claude-native","model":"opus","hint":"claude reviewer"},
      {"runner":"claude-native","model":"haiku","hint":"claude reviewer"}],
     "local":[
      {"runner":"cc-shim","model":"glm-5.3-flash","hint":"local GLM reviewer"}]}
  },
  "local_engines":[
    {"id":"glm-review-local","model":"glm-5.3-flash","state":"ok",
     "dispatch":{"endpoint":"glm_local","base_url":"http://127.0.0.1:8302","rank":1,"roles":["reviewer"]}}
  ]
}}]}
JSON
`);
fs.chmodSync(FAKE_ROSTER_STUB2, 0o755);

const future = new Date(Date.now() + 86400000).toISOString();
const past = new Date(Date.now() - 86400000).toISOString();

const FLEET_GROK_100 = write('fleet-grok-100.json',
  JSON.stringify([{ engine: 'grok', used_7d: 100, reset_at: future }]));
const futureMs = Date.now() + 86400000;
const AGY_GEMINI_100 = write('fleet-agy-gemini-100.json', JSON.stringify([
  { kind: 'harness', harness: 'agy', courier: 'build', pool: 'gemini',
    seven_day_pct: 100, five_hour_pct: 20, stale: false, seen_at_ms: Date.now(),
    windows: [{ used_pct: 100, resets_at_ms: futureMs }] },
  { kind: 'harness', harness: 'agy', courier: 'build', pool: 'claude_gpt',
    seven_day_pct: 10, five_hour_pct: 10, stale: false, seen_at_ms: Date.now(),
    windows: [{ used_pct: 10, resets_at_ms: futureMs }] },
]));
const AGY_GEMINI_OK = write('fleet-agy-gemini-ok.json', JSON.stringify([
  { kind: 'harness', harness: 'agy', courier: 'build', pool: 'gemini',
    seven_day_pct: 54, five_hour_pct: 20, stale: false, seen_at_ms: Date.now(),
    windows: [{ used_pct: 54, resets_at_ms: futureMs }] },
]));
const CODEX_OWN_OK = write('fleet-codex-own-ok.json', JSON.stringify([
  { kind: 'harness', harness: 'codex', courier: 'other-host',
    seven_day_pct: 100, five_hour_pct: 100, stale: false, seen_at_ms: Date.now(),
    windows: [{ used_pct: 100, resets_at_ms: futureMs }] },
  { kind: 'harness', harness: 'codex', courier: 'build',
    seven_day_pct: 43, five_hour_pct: 10, stale: false, seen_at_ms: Date.now(),
    windows: [{ used_pct: 43, resets_at_ms: futureMs }] },
]));
const CAP_MISSING = path.join(TMP, 'no-such-capability.jsonl');
const FLEET_CMD_MISSING = path.join(TMP, 'no-such-fleet-cmd');
const CAP_AGY_EXHAUSTED = write('cap-agy-exhausted.jsonl',
  `${JSON.stringify({ event_id: 1, runner: 'agy', role: 'reviewer', observed_at: new Date().toISOString(),
    capability: { quota: { status: 'exhausted', confidence: 'high', ttl_seconds: 3600 } } })}\n`);

const TEMP_ORDER_SONNET = write('temp-order-valid.json', JSON.stringify({
  schema: 1,
  entries: [{
    role: 'foreman',
    until: '2099-01-01T00:00:00Z',
    seat: { model: 'claude-sonnet-5-5', mode: 'default', agent: '', runner: 'claude-native', effort: 'medium' },
    on_unavailable: 'stop',
    source: 'test',
  }],
}));
const TEMP_ORDER_EXPIRED = write('temp-order-expired.json', JSON.stringify({
  schema: 1,
  entries: [{
    role: 'foreman',
    until: '2020-01-01T00:00:00Z',
    seat: { model: 'claude-sonnet-5-5', mode: 'default', agent: '', runner: 'claude-native', effort: 'medium' },
    on_unavailable: 'stop',
    source: 'test',
  }],
}));

// Env shared by the foreman-ladder tests: both rungs installed, quota source pinned.
const GROK_BIN = write('grok', '#!/bin/sh\n');
const CURSOR_BIN = write('cursor-agent', '#!/bin/sh\n');
fs.chmodSync(GROK_BIN, 0o755);
fs.chmodSync(CURSOR_BIN, 0o755);

function baseEnv(extra = {}) {
  return {
    MODEL_ROUTING_CONFIG_OVERRIDE: NO_ROW_CONFIG,
    AUTOPILOT_CONFIG_FILE: EMPTY_CFG,
    AUTOPILOT_LOCAL_FIRST: '0',
    AUTOPILOT_POOL_MECH_ROUTE: '0',
    AUTOPILOT_FOREMAN_SKIP: '',
    AUTOPILOT_ROLE_ORDER_TEMP_FILE: TEMP_ORDER_EXPIRED,
    AUTOPILOT_FLEET_QUOTA_JSON_FILE: '',
    AUTOPILOT_FLEET_QUOTA_CMD: FLEET_CMD_MISSING,
    ENGINE_CAPABILITY_FILE: CAP_MISSING,
    AUTOPILOT_FLEET_BIN: FLEET_MISSING,
    AUTOPILOT_HOME: HOME_EMPTY,
    GROK_BIN,
    CURSOR_AGENT_BIN: CURSOR_BIN,
    ...extra,
  };
}

// Pinned fake-roster feed: the reviewer role carries grok / agy / codex /
// claude-native x3 / cc-shim (local) and no Qwen3.8-27B-QUASAR-NVFP4 — the
// review-loop seat is off-roster by construction. Each feed case gets its own
// AUTOPILOT_HOME: a successful feed read writes the model-pool cache, and the
// builtin cases must never see a roster cache.
const FEED_HOMES = [];
test.after(() => { for (const d of FEED_HOMES) fs.rmSync(d, { recursive: true, force: true }); });
function feedEnv(extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-quota-skip-feed-'));
  FEED_HOMES.push(home);
  return baseEnv({
    AUTOPILOT_FLEET_BIN: FAKE_ROSTER_STUB,
    AUTOPILOT_MODEL_POOL_FEED_TIMEOUT_MS: '2000',
    AUTOPILOT_HOME: home,
    ...extra,
  });
}

function feedEnv2(extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-quota-skip-feed2-'));
  FEED_HOMES.push(home);
  return baseEnv({
    AUTOPILOT_FLEET_BIN: FAKE_ROSTER_STUB2,
    AUTOPILOT_MODEL_POOL_FEED_TIMEOUT_MS: '2000',
    AUTOPILOT_HOME: home,
    FLEET_ADDRESS: 'ns/build/lane--claude',
    ...extra,
  });
}

function consultPool(args) {
  return spawnSync(process.execPath,
    [path.join(ROOT, 'scripts', 'model-pool.js'), 'consult', ...args],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...feedEnv({}) } });
}

function run(args, env) {
  return spawnSync('bash', [RESOLVE, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function jsonOut(r) {
  const line = r.stdout.trim().split('\n').reverse().find((l) => l.trim().startsWith('{'));
  return JSON.parse(line);
}

test('red-baseline helpers: the fixtures themselves are sound', () => {
  assert.equal(JSON.parse(fs.readFileSync(TEMP_ORDER_SONNET, 'utf8')).schema, 1);
});

test('within validity the foreman seat is the temp-order Sonnet 5.5', () => {
  const r = run(['--role', 'foreman'], baseEnv({ AUTOPILOT_ROLE_ORDER_TEMP_FILE: TEMP_ORDER_SONNET }));
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.model, 'claude-sonnet-5-5');
  assert.equal(seat.runner, 'claude-native');
  assert.equal(seat.effort, 'medium');
  assert.equal(seat.source, 'temp-order');
});

test('the shipped role-order-temp.json keeps its contract shape', () => {
  const doc = JSON.parse(fs.readFileSync(SHIPPED_TEMP_ORDER, 'utf8'));
  assert.equal(doc.schema, 1);
  const entry = doc.entries.find((e) => e.role === 'foreman');
  assert.ok(entry, 'foreman entry present');
  assert.equal(entry.seat.model, 'claude-sonnet-5-5');
  assert.equal(entry.seat.runner, 'claude-native');
  assert.equal(entry.on_unavailable, 'stop');
  assert.ok(entry.until, 'until present');
  assert.ok(entry.source, 'source present');
});

test('after the until instant the original ladder is restored (grok rung, effort low)', () => {
  const r = run(['--role', 'foreman'], baseEnv({}));
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.runner, 'grok');
  assert.equal(seat.model, 'grok-4.7');
  assert.equal(seat.effort, 'low');
  assert.equal(seat.source, 'default');
});

test('a foreman rung at 100% quota is skipped with a stderr line, next rung taken', () => {
  const r = run(['--role', 'foreman'], baseEnv({ AUTOPILOT_FLEET_QUOTA_JSON_FILE: FLEET_GROK_100 }));
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.runner, 'cursor');
  assert.match(r.stderr, /quota-skip: 工頭跳過 grok（/);
});

test('an excluded temp-order seat stops with exit 3 and does not fall through', () => {
  const r = run(['--role', 'foreman'],
    baseEnv({ AUTOPILOT_ROLE_ORDER_TEMP_FILE: TEMP_ORDER_SONNET, AUTOPILOT_CONFIG_FILE: CLAUDE_NATIVE_EXCLUDED }));
  assert.equal(r.status, 3);
  assert.match(r.stderr, /temp-order seat for foreman is on the operator exclusion list/);
  assert.equal(r.stdout.trim(), '');
});

test('reviewer default (agy neon) excluded → the review-loop roster seat takes over', () => {
  const env = baseEnv({});
  env.AUTOPILOT_CONFIG_FILE = AGY_EXCLUDED;
  const r = run(['--role', 'reviewer'], env);
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.source, 'review-loop');
  assert.notEqual(seat.model, 'gemini-4-neon-high');
  assert.ok(seat.model, 'alternative engine present');
  assert.match(r.stderr, /原引擎 gemini-4-neon-high（.*）→ 換成 review-loop 審查席/);
});

test('reviewer default (agy neon) at 100% quota → same alternative, quota reason on stderr', () => {
  const env = baseEnv({ AUTOPILOT_FLEET_QUOTA_JSON_FILE: AGY_GEMINI_100 });
  const r = run(['--role', 'reviewer'], env);
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.source, 'review-loop');
  assert.match(r.stderr, /原引擎 gemini-4-neon-high（agy 7 日額度 100%.*）→ 換成 review-loop 審查席/);
});

test('an unreadable quota source never blocks the ladder', () => {
  const r = run(['--role', 'foreman'], baseEnv({ AUTOPILOT_FLEET_QUOTA_CMD: FLEET_CMD_MISSING }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(jsonOut(r).runner, 'grok');
});

// ── Fleet-roster tests (round 2): the fake roster is pinned via FAKE_ROSTER_STUB ──

test('fake roster: within validity the temp-order Sonnet 5.5 seat consults clean (exit 0)', () => {
  const r = run(['--role', 'foreman'], feedEnv({ AUTOPILOT_ROLE_ORDER_TEMP_FILE: TEMP_ORDER_SONNET }));
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.model, 'claude-sonnet-5-5');
  assert.equal(seat.runner, 'claude-native');
  assert.equal(seat.effort, 'medium');
  assert.equal(seat.source, 'temp-order');
});

test('fake roster: after the until instant the original grok rung is restored', () => {
  const r = run(['--role', 'foreman'], feedEnv({}));
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.runner, 'grok');
  assert.equal(seat.model, 'grok-4.7');
  assert.equal(seat.source, 'default');
});

test('fake roster: sonnet-5-5 with runner codex and claude-foo-1 stay refused', () => {
  assert.equal(consultPool(['--role', 'foreman', '--model', 'claude-sonnet-5-5', '--runner', 'codex']).status, 1);
  assert.equal(consultPool(['--role', 'foreman', '--model', 'claude-foo-1', '--runner', 'claude-native']).status, 1);
  assert.equal(consultPool(['--role', 'foreman', '--model', 'claude-sonnet-5-5', '--runner', 'claude-native']).status, 0);
});

test('fake roster: neon excluded, review-loop seat off-roster → next roster reviewer seat (grok)', () => {
  const env = feedEnv({});
  env.AUTOPILOT_CONFIG_FILE = AGY_EXCLUDED;
  const r = run(['--role', 'reviewer'], env);
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.model, 'grok-4.7');
  assert.equal(seat.runner, 'grok');
  assert.equal(seat.source, 'review-pool');
  assert.match(r.stderr,
    /原引擎 gemini-4-neon-high（.*）→ review-loop 席 [^ ]+ 不可用（.*）→ 換成機隊名單 reviewer 席 grok-4\.7\/grok/);
});

test('fake roster: exhausted agy and excluded codex are skipped → local cc-shim seat carries its endpoint', () => {
  const env = feedEnv({ ENGINE_CAPABILITY_FILE: CAP_AGY_EXHAUSTED });
  env.AUTOPILOT_CONFIG_FILE = GROK_CODEX_EXCLUDED;
  const r = run(['--role', 'reviewer'], env);
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.model, 'glm-5.3-flash');
  assert.equal(seat.runner, 'cc-shim');
  assert.equal(seat.endpoint, 'glm_local');
  assert.equal(seat.source, 'review-pool');
});

test('fake roster: neon at 100% quota, review-loop seat off-roster → next roster reviewer seat (codex terra)', () => {
  const r = run(['--role', 'reviewer'], feedEnv2({
    AUTOPILOT_FLEET_QUOTA_JSON_FILE: AGY_GEMINI_100,
  }));
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.model, 'gpt-6.1-terra');
  assert.equal(seat.runner, 'codex');
  assert.equal(seat.source, 'review-pool');
  assert.match(r.stderr,
    /原引擎 gemini-4-neon-high（.*）→ review-loop 席 [^ ]+ 不可用（.*）→ 換成機隊名單 reviewer 席 gpt-6\.1-terra\/codex/);
});

test('fake roster: neon at 100% and terra disabled → grok', () => {
  const env = feedEnv2({ AUTOPILOT_FLEET_QUOTA_JSON_FILE: AGY_GEMINI_100 });
  env.AUTOPILOT_CONFIG_FILE = CODEX_EXCLUDED;
  const r = run(['--role', 'reviewer'], env);
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.model, 'grok-4.7');
  assert.equal(seat.runner, 'grok');
  assert.equal(seat.source, 'review-pool');
});

test('fake roster: neon at 100% and grok + terra disabled → local GLM', () => {
  const env = feedEnv2({ AUTOPILOT_FLEET_QUOTA_JSON_FILE: AGY_GEMINI_100 });
  env.AUTOPILOT_CONFIG_FILE = GROK_CODEX_EXCLUDED;
  const r = run(['--role', 'reviewer'], env);
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.model, 'glm-5.3-flash');
  assert.equal(seat.runner, 'cc-shim');
  assert.equal(seat.endpoint, 'glm_local');
  assert.equal(seat.source, 'review-pool');
});

test('fake roster: neon quota readable and below 100% → neon stays the default', () => {
  const r = run(['--role', 'reviewer'], feedEnv2({
    AUTOPILOT_FLEET_QUOTA_JSON_FILE: AGY_GEMINI_OK,
  }));
  assert.equal(r.status, 0, r.stderr);
  const seat = jsonOut(r);
  assert.equal(seat.model, 'gemini-4-neon-high');
  assert.equal(seat.runner, 'agy');
  assert.equal(seat.source, 'default');
});

test('fake roster: every reviewer seat unusable → exit 3 with the full tried list on stderr', () => {
  const env = feedEnv({});
  env.AUTOPILOT_CONFIG_FILE = ALL_REVIEWER_EXCLUDED;
  const r = run(['--role', 'reviewer'], env);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /no fleet-roster reviewer seat usable; tried:/);
  assert.match(r.stderr, /review-loop 席 [^ \/]+\/[^ :]+: /);
  assert.match(r.stderr, /grok\/grok-4\.7: 在操作者排除清單上/);
  assert.match(r.stderr, /agy\/gemini-helium-low: 在操作者排除清單上/);
  assert.match(r.stderr, /codex\/gpt-6\.1-terra: 在操作者排除清單上/);
  assert.match(r.stderr, /claude-native\/sonnet: claude 家族（reviewer 不走 Claude 家族）/);
  assert.match(r.stderr, /cc-shim\/glm-5\.3-flash: 在操作者排除清單上/);
});

test('builtin roster: the review-loop seat is kept unchanged (previous round behaviour)', () => {
  const env = baseEnv({});
  env.AUTOPILOT_CONFIG_FILE = AGY_EXCLUDED;
  const r = run(['--role', 'reviewer'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(jsonOut(r).source, 'review-loop');
  assert.doesNotMatch(r.stderr, /review-pool/);
});
