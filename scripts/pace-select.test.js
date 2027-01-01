'use strict';

/**
 * Tests for scripts/lib/pace-reading.js, scripts/lib/routing-table.json#pace, and scripts/pace-select.js.
 * Run: node --test scripts/pace-select.test.js
 */
require('./lib/test-tmp').isolateTmp('ps-');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { mkTestTmp } = require('./lib/test-tmp');
// Broker observations are test inputs, never the host account's ambient quota rows.
const quotaFixture = fs.mkdtempSync(path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), 'pace-quota-test-'));
process.env.AUTOPILOT_LIVE_DIR = quotaFixture;
// The paid-subscription running counts read the dispatch-runs manifests; tests stay
// hermetic with an empty runs dir (nothing is running, the caps never block).
const runsFixture = fs.mkdtempSync(path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), 'pace-runs-test-'));
process.env.AUTOPILOT_DISPATCH_RUNS_DIR = runsFixture;
// The game-repo gate (task 01MASSMV6GZ231ZP3GB69SF3RZ) resolves the working copy's
// origin and fails closed when it cannot. The suite's default cwd is a throwaway
// recognized non-game repo, so cloud-CN engines stay selectable for every test that
// does not pin its own cwd, and no test depends on the host checkout's git config.
const suiteRepoDir = fs.mkdtempSync(path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), 'pace-suite-repo-'));
spawnSync('git', ['init', '-q'], { cwd: suiteRepoDir, stdio: 'ignore' });
spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/cookys/autopilot.git'], { cwd: suiteRepoDir, stdio: 'ignore' });
test.after(() => {
  fs.rmSync(quotaFixture, { recursive: true, force: true });
  fs.rmSync(runsFixture, { recursive: true, force: true });
  fs.rmSync(suiteRepoDir, { recursive: true, force: true });
});

const {
  freshReading,
  isBehindPaceRow,
  isBehindPaceStatus,
  isSeenAtFresh,
  BEHIND_PACE_STATUSES,
} = require('./lib/pace-reading.js');
const {
  resolveAuditPath,
  evaluateBehindSignal,
  DEFAULT_BROKER_AUDIT,
  DEFAULT_DAILY_RUN_TARGETS,
} = require('./lib/broker-run-pace.js');
const {
  selectEngine: rawSelectEngine,
  loadPools,
  loadRoles,
  mergePools,
  defaultPacePath,
  defaultQualifiedPath,
  QUALIFIED_SCHEMA,
  inAvailableWindow,
} = require('./pace-select.js');
const { isChineseFamily } = require('./lib/engine-spelling.js');

const {
  normalizeFamily,
  reviewerFallbackPlan,
  reviewerFallbackChain,
  implementerFallbackPlan,
  implementerFallbackChain,
  selectReviewerFallback,
  selectImplementerFallback,
  buildFallbackRecord,
  inferImplementerFamily,
  formatRung,
  isCodexRung,
} = require('./lib/seat-fallback.js');
const { AutopilotEngine } = require('../src/engine');
const CLI = path.join(__dirname, 'pace-select.js');
const SEAT_FALLBACK_CLI = path.join(__dirname, 'lib', 'seat-fallback.js');
const SCORECARD_CLI = path.join(__dirname, 'engine-scorecard.js');
const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'pace-select');
const MISSING_PACE = path.join(FIXTURES_DIR, '__missing_pace__.json');
const MISSING_CURSOR_AUDIT = path.join(FIXTURES_DIR, '__missing_cursor_audit__.tsv');
const MISSING_KIMI_AUDIT = path.join(FIXTURES_DIR, '__missing_kimi_audit__.tsv');
const MISSING_CURSOR_SOCKET = path.join(os.tmpdir(), `pace-select-missing-cursor-${process.pid}.sock`);
const MISSING_KIMI_SOCKET = path.join(os.tmpdir(), `pace-select-missing-kimi-${process.pid}.sock`);
process.env.AUTOPILOT_CURSOR_BROKER_SOCK = MISSING_CURSOR_SOCKET;
process.env.AUTOPILOT_KIMI_BROKER_SOCK = MISSING_KIMI_SOCKET;
process.env.AUTOPILOT_CURSOR_BROKER_AUDIT = MISSING_CURSOR_AUDIT;
process.env.AUTOPILOT_KIMI_BROKER_AUDIT = MISSING_KIMI_AUDIT;
// Unit tests never start a real grok. A test that wants the live probe sets the flag itself.
process.env.AUTOPILOT_GROK_PROBE = 'off';
const allEndpointsReady = () => true;
// Operator-based cloud eligibility is exercised through endpoint fixtures.
// Keep fixture routing independent of removed dispatch-gate metadata.
const testTask = { AUTOPILOT_KIMI_LOCAL_ALLOW: '1' };
Object.assign(process.env, testTask);

// Every test owns its observer store; explicit env objects must inherit it too.
let testLiveDir;
function makeLiveDir() {
  try {
    return fs.mkdtempSync('/dev/shm/pace-select-live-');
  } catch (err) {
    if (!['ENOENT', 'EACCES', 'EROFS'].includes(err.code)) throw err;
    return fs.mkdtempSync(path.join(os.tmpdir(), 'pace-select-live-'));
  }
}
test.beforeEach(() => {
  testLiveDir = makeLiveDir();
  process.env.AUTOPILOT_LIVE_DIR = testLiveDir;
});
test.afterEach(() => {
  fs.rmSync(testLiveDir, { recursive: true, force: true });
});

function selectEngine(options = {}) {
  const env = { ...(options.env || process.env) };
  if (env.AUTOPILOT_TEST_CN_GATE_OFF === undefined) env.AUTOPILOT_TEST_CN_GATE_OFF = '1';
  if (env.AUTOPILOT_CURSOR_BROKER_SOCK === undefined) env.AUTOPILOT_CURSOR_BROKER_SOCK = MISSING_CURSOR_SOCKET;
  if (env.AUTOPILOT_KIMI_BROKER_SOCK === undefined) env.AUTOPILOT_KIMI_BROKER_SOCK = MISSING_KIMI_SOCKET;
  if (env.AUTOPILOT_GROK_PROBE === undefined) env.AUTOPILOT_GROK_PROBE = 'off';
  env.AUTOPILOT_LIVE_DIR = options.env?.AUTOPILOT_LIVE_DIR || testLiveDir;
  if (!options.env || !Object.prototype.hasOwnProperty.call(options.env, 'AUTOPILOT_CURSOR_BROKER_AUDIT')) {
    env.AUTOPILOT_CURSOR_BROKER_AUDIT = MISSING_CURSOR_AUDIT;
  } else if (options.env.AUTOPILOT_CURSOR_BROKER_AUDIT === undefined) {
    delete env.AUTOPILOT_CURSOR_BROKER_AUDIT;
  }
  if (!options.env || !Object.prototype.hasOwnProperty.call(options.env, 'AUTOPILOT_KIMI_BROKER_AUDIT')) {
    env.AUTOPILOT_KIMI_BROKER_AUDIT = MISSING_KIMI_AUDIT;
  } else if (options.env.AUTOPILOT_KIMI_BROKER_AUDIT === undefined) {
    delete env.AUTOPILOT_KIMI_BROKER_AUDIT;
  }
  if (options.cwd === undefined) options.cwd = suiteRepoDir;
  // Hermetic paid-subscription state: the live table now carries a zai seat too
  // (01MB3F41ZC13C0WNHN7XPHD1HY), so tests that do not pin paidSubs explicitly get
  // the pre-zai three-subscription state instead of whatever the host table holds.
  if (!options.paidSubs && !env.AUTOPILOT_ROUTING_TABLE_PATH) options.paidSubs = paidSubsState({});
  // The cn-limit gate is exercised explicitly (cnLimitChecked:false); the rest of
  // the suite tests routing itself, so default to the checked state here.
  if (!Object.prototype.hasOwnProperty.call(options, 'cnLimitChecked')) options.cnLimitChecked = true;
  return rawSelectEngine({ ...options, roles: { ...(options.roles || loadRoles()), implementer_tiers: undefined }, env });
}

// The cursor and opencode brokers are retired (Fleet task 01M8Z0DYY49F0DDHG6TQA7W326): the live table no longer
// registers them. These tests exercise the still-shipped cursor behind-pace and observer code, so they load a frozen
// copy of the pre-retirement table; scripts/tests/retired-cursor-opencode.test.js pins that the live table is clean.
const LEGACY_CURSOR_TABLE = path.join(FIXTURES_DIR, 'routing-table-with-cursor.json');
function legacyCursorTest(name, fn) {
  return test(name, async (t) => {
    const prev = process.env.AUTOPILOT_ROUTING_TABLE_PATH;
    process.env.AUTOPILOT_ROUTING_TABLE_PATH = LEGACY_CURSOR_TABLE;
    try { return await fn(t); } finally {
      if (prev === undefined) delete process.env.AUTOPILOT_ROUTING_TABLE_PATH; else process.env.AUTOPILOT_ROUTING_TABLE_PATH = prev;
    }
  });
}

function withoutRankedCandidates(value) {
  const { ranked_candidates, ...rest } = value;
  return rest;
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// Inline-pace builders for the (priority a)-(priority f) tests.
const priorityPace = (rows) => ({
  schema: 'capacity.pace/1',
  generated_at: '2026-11-13T04:00:00Z',
  rows: rows.map(row => ({ hours_to_reset: 24, ...row })),
});
const paceRow = (pool, used, expected, extra = {}) => ({
  pool,
  class: 'other',
  status: 'ok',
  stale: false,
  used_pct: used,
  hours_to_reset: 24,
  expected_pct: expected,
  ...extra,
});

function fixturePath(name) {
  return path.join(FIXTURES_DIR, name);
}

function readFixture(name) {
  return JSON.parse(fs.readFileSync(fixturePath(name), 'utf8'));
}

function cli(args, envExtra = {}) {
  const env = { ...process.env, AUTOPILOT_LIVE_DIR: testLiveDir };
  delete env.AUTOPILOT_PACE_FILE;
  delete env.AUTOPILOT_NONCQ_POOLS;
  const rolesFile = path.join(quotaFixture, 'roles.json');
  // Hermetic CLI ranking tests: drop the zai paid seat (01MB3F41ZC13C0WNHN7XPHD1HY)
  // from the roles copy so a free glm slot cannot outrank the quota rows under test;
  // zai behaviour is pinned by the wrapper tests that pass paidSubs explicitly.
  const cliRoles = { ...loadRoles(), implementer_tiers: undefined };
  if (cliRoles.paid_subscriptions) cliRoles.paid_subscriptions = { ...cliRoles.paid_subscriptions };
  delete cliRoles.paid_subscriptions?.zai;
  fs.writeFileSync(rolesFile, JSON.stringify(cliRoles));
  env.AUTOPILOT_PACE_ROLES = rolesFile;
  delete env.ANTHROPIC_COMPATIBLE_BASE_URL;
  delete env.ANTHROPIC_COMPATIBLE_AUTH_TOKEN;
  // Hermetic default: isolate from host ~/.autopilot/qualified.v1.json and endpoints.env
  // unless a test explicitly overrides AUTOPILOT_QUALIFIED_FILE or AUTOPILOT_ENDPOINT_GLM_*.
  env.AUTOPILOT_QUALIFIED_FILE = path.join(FIXTURES_DIR, '__missing_qualified__.json');
  // Isolate from the host's dispatch-runs records (the three-discard stop reads them).
  env.AUTOPILOT_DISPATCH_RUNS_DIR = path.join(FIXTURES_DIR, '__missing_runs__');
  env.AUTOPILOT_CURSOR_BROKER_AUDIT = MISSING_CURSOR_AUDIT;
  env.AUTOPILOT_KIMI_BROKER_AUDIT = MISSING_KIMI_AUDIT;
  env.AUTOPILOT_CURSOR_BROKER_SOCK = MISSING_CURSOR_SOCKET;
  env.AUTOPILOT_KIMI_BROKER_SOCK = MISSING_KIMI_SOCKET;
  if (env.AUTOPILOT_GROK_PROBE === undefined) env.AUTOPILOT_GROK_PROBE = 'off';
  env.AUTOPILOT_TEST_CN_GATE_OFF = '1';
  env.AUTOPILOT_ENDPOINTS_ENV = '/nonexistent';
  env.AUTOPILOT_ENDPOINT_GLM_URL = 'https://glm.example.invalid/v1';
  env.AUTOPILOT_ENDPOINT_GLM_TOKEN = 'test-glm-token';
  delete env.AUTOPILOT_ENDPOINT_GLM_TRANSPORT;
  Object.assign(env, envExtra);
  env.AUTOPILOT_LIVE_DIR = envExtra.AUTOPILOT_LIVE_DIR || testLiveDir;
  for (const k of ['AUTOPILOT_QUALIFIED_FILE', 'AUTOPILOT_CURSOR_BROKER_AUDIT', 'AUTOPILOT_KIMI_BROKER_AUDIT']) {
    if (Object.prototype.hasOwnProperty.call(envExtra, k) && envExtra[k] === undefined) {
      delete env[k];
    }
  }
  return spawnSync(process.execPath, [CLI, ...args, '--cn-limit-checked'], {
    encoding: 'utf8',
    env,
    input: '',
    cwd: suiteRepoDir,
  });
}

test('freshReading: returns slack for fresh finite rows and null for stale or missing/null numbers', () => {
  assert.deepEqual(
    freshReading({
      pool: 'agy',
      stale: false,
      used_pct: 26,
      expected_pct: 40,
      hours_to_reset: 12.5,
    }),
    {
      pool: 'agy',
      used_pct: 26,
      expected_pct: 40,
      slack: 14,
      hours_to_reset: 12.5,
    },
  );

  // Explicit numeric 0 is valid and distinct from null/missing.
  assert.deepEqual(
    freshReading({
      pool: 'glm',
      stale: false,
      used_pct: 0,
      expected_pct: 0,
      hours_to_reset: 0,
    }),
    {
      pool: 'glm',
      used_pct: 0,
      expected_pct: 0,
      slack: 0,
      hours_to_reset: 0,
    },
  );

  assert.deepEqual(
    freshReading({
      pool: 'glm',
      stale: false,
      used_pct: 10,
      expected_pct: 25,
    }),
    {
      pool: 'glm',
      used_pct: 10,
      expected_pct: 25,
      slack: 15,
      hours_to_reset: null,
    },
  );

  const unknowns = [
    null,
    undefined,
    [],
    {},
    { pool: '', stale: false, used_pct: 10, expected_pct: 20 },
    { pool: 'agy', stale: true, used_pct: 10, expected_pct: 20 },
    { pool: 'agy', stale: null, used_pct: 10, expected_pct: 20 },
    { pool: 'agy', used_pct: 10, expected_pct: 20 },
    { pool: 'agy', stale: 'false', used_pct: 10, expected_pct: 20 },
    { pool: 'agy', stale: false, used_pct: null, expected_pct: 20 },
    { pool: 'agy', stale: false, expected_pct: 20 },
    { pool: 'agy', stale: false, used_pct: Number.NaN, expected_pct: 20 },
    { pool: 'agy', stale: false, used_pct: '10', expected_pct: 20 },
    { pool: 'agy', stale: false, used_pct: 10, expected_pct: null },
    { pool: 'agy', stale: false, used_pct: 10 },
    { pool: 'agy', stale: false, used_pct: 10, expected_pct: Number.POSITIVE_INFINITY },
    { pool: 'agy', stale: false, used_pct: 10, expected_pct: '20' },
  ];
  for (const bad of unknowns) {
    assert.equal(freshReading(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('routing-table.json (pace): matches scorecard qualification allowlists, codex pools, and excludes non-role keys', () => {
  const roles = loadRoles();
  assert.equal(typeof roles._why, 'string');
  assert.match(roles._why, /engine-scorecard current/);
  assert.match(roles._why, /glm: reviewer provisional, implementer qualified 2026-11-13, scorecard event 34, 24\/24, integrity 0/);
  assert.match(roles._why, /agyclaude: reviewer and implementer pass 2026-11-13/);
  assert.match(roles._why, /minimax: failed both 2026-11-13/);
  assert.match(roles._why, /hydrogen passed all four prereg bars \(develop d40e9ad43\)/);
  assert.doesNotMatch(roles._why, /kimi-code\/k3\.1-pro/);
  assert.match(roles._why, /model from scripts\/lib\/noncq-pools\.json/);
  assert.match(roles._why, /ALERT_behind or behind_early/);
  assert.match(roles._why, /seen_at/);
  assert.match(roles._why, /yes\/no preference/);

  assert.deepEqual(roles.reviewer, ['agy', 'glm', 'codex', 'grok', 'agyclaude', 'deepseek']);
  // 01MASSMV6GZ231ZP3GB69SF3RZ: minimax (paid subscription, no reading) and the
  // opencode-go deepseek seat join the implementer list; the CN gate still decides.
  // glm-go (opencode-go GLM, same subscription cap) joins in lane route2b.
  assert.deepEqual(roles.implementer, ['agy', 'glm', 'codex', 'grok', 'kimi', 'minimax', 'deepseek-flash', 'glm-go']);
  assert.deepEqual(roles.author, ['agy', 'glm', 'codex', 'grok', 'agyclaude', 'kimi']);
  assert.deepEqual(roles.priority, {
    implementer: ['agyclaude', 'agy', 'codex', 'grok', 'minimax', 'kimi', 'glm'], // agyclaude first: fleet.model-pool v21; glm seat: 01MB3F41ZC13C0WNHN7XPHD1HY
    reviewer: ['agy', 'grok', 'codex', 'glm', 'agyclaude'],
    author: ['agy', 'grok', 'codex', 'glm', 'agyclaude'],
  });
  for (const role of ['implementer', 'reviewer', 'author']) {
    assert.equal(roles.role_models[role].agy, role === 'implementer' ? 'gemini-helium-low' : 'gemini-4-neon-high');
    assert.equal(roles.role_models[role].codex, 'gpt-6.1-terra');
    assert.equal(roles.role_models[role].grok, 'grok-4.7');
    assert.equal(roles.role_models[role].opencode, undefined);
  }
  assert.equal(roles.unpinned_seats.agy.model, 'gemini-helium-low');
  assert.equal(roles.unpinned_seats.codex.model, 'gpt-6.1-terra');
  assert.equal(roles.implementer.includes('agyclaude'), false);

  for (const r of ['reviewer', 'author']) {
    assert.equal(roles[r].includes('agyclaude'), true);
    assert.equal(roles[r].includes('minimax'), false);
  }
  // 01MASSMV6GZ231ZP3GB69SF3RZ: minimax returned from _disabled as a paid subscription
  // without a reading; it is an implementer-list key now, capped by paid_subscriptions.
  assert.equal(roles.implementer.includes('minimax'), true);
  // route5b: expiry_window 'weekly' is the explicit default — 'five_hour' would ride
  // the epoch-aligned 5-hour window instead (3 picks, front of the paid tier).
  assert.deepEqual(roles.paid_subscriptions.minimax, { cap: 1, engines: ['minimax', 'minimax-m4'], expiry_window: 'weekly' });
  assert.deepEqual(roles.paid_subscriptions.kimi, { cap: 2, engines: ['kimi'] });
  assert.deepEqual(roles.paid_subscriptions['opencode-go'], { cap: 2, engines: ['deepseek-flash', 'glm-go'] });
  // z.ai Coding Plan (01MB3F41ZC13C0WNHN7XPHD1HY): direct cc-shim --endpoint glm seat,
  // cap 1, weekly — parallel with the other paid subscriptions, not a fallback.
  assert.deepEqual(roles.paid_subscriptions.zai, { cap: 1, engines: ['glm'], expiry_window: 'weekly' });
  assert.deepEqual(roles.paid_subscriptions['qoder-cn'], { cap: 1, engines: [] });

  assert.deepEqual(roles.pools, {
    'codex A': { key: 'codex', runner: 'codex', model: 'gpt-6.1-terra', effort: 'low' },
    'codex B': { key: 'codex', runner: 'codex', model: 'gpt-6.1-terra', effort: 'low' },
    deepseek: roles.pools.deepseek, // the cn_gate seat: pinned field by field in the (deepseek 1) test
    'deepseek-flash': { key: 'deepseek-flash', runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', family: 'deepseek', cloud_cn: true },
    'glm-go': { key: 'glm-go', runner: 'opencode', model: 'opencode-go/glm-5.4', family: 'zhipu', cloud_cn: true },
  });

  const badWhy = cli(['--role', '_why', '--pace', fixturePath('ahead-vs-behind.json')]);
  assert.equal(badWhy.status, 2);

  const badPools = cli(['--role', 'pools', '--pace', fixturePath('ahead-vs-behind.json')]);
  assert.equal(badPools.status, 2);

  const badPriority = cli(['--role', 'priority', '--pace', fixturePath('ahead-vs-behind.json')]);
  assert.equal(badPriority.status, 2);

  const badRoleModels = cli(['--role', 'role_models', '--pace', fixturePath('ahead-vs-behind.json')]);
  assert.equal(badRoleModels.status, 2);

  const missingRole = cli(['--pace', fixturePath('ahead-vs-behind.json')]);
  assert.equal(missingRole.status, 2);
});

// 01MB09JY42ZZRE2ZEQY4WTJM4V: implementer_order.tiers carries two kimi seats
// (kimi-code/k3.2-flash and kimi-code/kimi-for-coding) for implementer_order
// routing; the derived pace runner order must not repeat a runner (first
// occurrence wins), while role_models.implementer still sees both seats.
test('routing-table (dedup): derived pace.priority.implementer has no repeated runner; kimi exactly once', () => {
  const routingTable = require('./lib/routing-table.js');
  const order = routingTable.pace().priority.implementer;
  assert.ok(Array.isArray(order) && order.length > 0, 'expected a derived pace.priority.implementer runner order');
  assert.equal(new Set(order).size, order.length, `duplicated runners in pace.priority.implementer: ${JSON.stringify(order)}`);
  assert.equal(order.filter((k) => k === 'kimi').length, 1, `expected exactly one kimi rung: ${JSON.stringify(order)}`);
});

test('(a) reset-weighted quota outranks linear pace; claude rows are never candidates', () => {
  const pace = readFixture('ahead-vs-behind.json');
  const pools = loadPools();
  const roles = loadRoles();

  const res = selectEngine({
    pace,
    pools,
    roles,
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    // Deterministic offline run: the kimi broker socket is missing (kimi excluded and
    // reported in filtered) and no dispatch records are read.
    env: { AUTOPILOT_KIMI_BROKER_SOCK: '/nonexistent-kimi-broker-sock', AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs' },
  });
  // 01MASSMV6GZ231ZP3GB69SF3RZ: the paid subscriptions (no reading, free slot) rank
  // before every engine with a reading — minimax first (unknown resets, table order),
  // the opencode-go deepseek-flash seat runner-up (subscription list order), glm-go
  // behind it.
  assert.deepEqual(withoutRankedCandidates(res), {
    engine: 'minimax',
    runner: 'cc-shim',
    // role_models.implementer.minimax is derived from implementer_order (MiniMax-M4).
    model: 'MiniMax-M4',
    endpoint: 'minimax',
    pool: 'minimax',
    slack_pts: null,
    used_pct: null,
    expected_pct: null,
    reset_at: null, score: -Infinity, status: 'paid_free_slot', runner_up: 'deepseek-flash', reason: 'paid_subscription_free_slot',
    over_pace: false,
    selected_by: 'quota_score',
    quota: 'no_reading',
    filtered: [{ engine: 'kimi', reason: 'kimi_broker_unreachable' }],
    stopped: [],
    low_keys: [],
    reviewer_exclude: ['minimax'],
    role: 'implementer',
    qualified_source: 'routing-table.json#pace',
    pace_generated_at: '2026-11-13T02:00:00Z',
    candidates: [
      { engine: 'agy', pool: 'agy', slack_pts: -25, basis: 'pace', demoted: 'ahead' },
      { engine: 'glm', pool: 'glm', slack_pts: -3 },
      { engine: 'codex', reason: 'unknown' },
      { engine: 'grok', pool: 'grok-cli', slack_pts: 14 },
      { engine: 'minimax', pool: 'minimax', slack_pts: null },
      { engine: 'deepseek-flash', pool: 'deepseek-flash', slack_pts: null },
      { engine: 'glm-go', pool: 'glm-go', slack_pts: null },
    ],
  });

  // The reading-only walk (paid subs excluded) still pins the reset-weighted quota
  // order: glm's fresh reading outranks grok, and the ahead-demoted agy ranks last.
  assert.deepEqual(withoutRankedCandidates(selectEngine({
    pace,
    pools,
    roles,
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    env: { AUTOPILOT_KIMI_BROKER_SOCK: '/nonexistent-kimi-broker-sock', AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs' },
    exclude: 'minimax,deepseek-flash,glm-go', // the free-slot paid subs outrank every reading
  })), {
    engine: 'glm',
    runner: 'cc-shim',
    model: 'glm-5.3',
    endpoint: 'glm',
    pool: 'glm',
    slack_pts: -3,
    used_pct: 43,
    expected_pct: 40,
    reset_at: null, score: 57 / 14.4, status: 'fresh', runner_up: 'grok', reason: 'quota_score',
    over_pace: false,
    selected_by: 'quota_score',
    filtered: [{ engine: 'kimi', reason: 'kimi_broker_unreachable' }],
    stopped: [],
    low_keys: [],
    reviewer_exclude: ['glm'],
    role: 'implementer',
    qualified_source: 'routing-table.json#pace',
    pace_generated_at: '2026-11-13T02:00:00Z',
    candidates: [
      { engine: 'agy', pool: 'agy', slack_pts: -25, basis: 'pace', demoted: 'ahead' },
      { engine: 'glm', pool: 'glm', slack_pts: -3 },
      { engine: 'codex', reason: 'unknown' },
      { engine: 'grok', pool: 'grok-cli', slack_pts: 14 },
    ],
  });

  // MINIMAX_API_KEY makes the minimax endpoint resolvable, so the CLI admits the paid
  // subscription exactly like the direct selectEngine call above does. (JSON has no
  // -Infinity: the CLI roundtrip serializes the free slot's score as null.) The CLI
  // harness's kimi broker socket is missing, so kimi is reported as filtered — the
  // direct call stubbed the broker available and reports an empty list instead.
  const r = cli(['--role', 'implementer', '--pace', fixturePath('ahead-vs-behind.json'), '--json'], { MINIMAX_API_KEY: 'test-token' });
  assert.equal(r.status, 0, r.stderr);
  const viaCli = JSON.parse(r.stdout);
  const direct = withoutRankedCandidates(res);
  assert.equal(viaCli.score, direct.score === -Infinity ? null : direct.score);
  assert.deepEqual(viaCli.filtered, [{ engine: 'kimi', reason: 'kimi_broker_unreachable' }]);
  assert.deepEqual(withoutRankedCandidates(viaCli), { ...direct, score: viaCli.score });

  // Even if a pool map entry mapped claude-pool-a (+80 slack) to codex, class "claude" is rejected.
  const poolsWithClaudeMapped = {
    ...pools,
    'claude-pool-a': { key: 'codex', runner: 'codex', model: 'gpt-6.1-sol' },
  };
  const withClaude = selectEngine({
    pace,
    pools: poolsWithClaudeMapped,
    roles,
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    exclude: 'minimax,deepseek-flash,glm-go', // the free-slot paid subs outrank every reading; this pins the claude rejection
  });
  assert.equal(withClaude.engine, 'glm');
  assert.deepEqual(
    withClaude.candidates.find((c) => c.engine === 'codex'),
    { engine: 'codex', reason: 'unknown' },
  );

  // agyclaude is not an implementer pace seat: a fresh opus reading cannot win.
  const agyClaudeFresh = structuredClone(pace);
  agyClaudeFresh.rows.find((row) => row.pool === 'agyclaude(alias 2)').stale = false;
  const agyClaudeLater = selectEngine({
    pace: agyClaudeFresh,
    pools,
    roles,
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    exclude: 'minimax,deepseek-flash,glm-go',
  });
  assert.equal(agyClaudeLater.engine, 'glm');
  assert.equal(agyClaudeLater.candidates.some((c) => c.engine === 'agyclaude'), false);
});

legacyCursorTest('observer stores are isolated by default; explicit env opts into cursor and kimi observations', async () => {
  const observedLiveDir = makeLiveDir();
  const socket = path.join(observedLiveDir, 'broker.sock');
  const server = require('net').createServer(conn => conn.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  try {
    const cursor = require('./lib/cursor-quota-observe');
    assert.equal(cursor.observe({ verdict: 'done', liveDir: observedLiveDir }).wrote, true);
    const options = {
      pace: readFixture('ahead-vs-behind.json'),
      role: 'implementer',
      checkEndpoint: allEndpointsReady,
    };
    const baseline = selectEngine(options);
    assert.equal(baseline.engine, 'glm');
    assert.equal(baseline.runner_up, 'grok');
    assert.equal(baseline.candidates.some(c => c.engine === 'cursor'), false);
    const args = ['--role', 'implementer', '--pace', fixturePath('ahead-vs-behind.json'), '--json'];

    withEnv({ AUTOPILOT_LIVE_DIR: observedLiveDir }, () => {
      for (const liveDir of [undefined, '']) {
        const env = { ...testTask, AUTOPILOT_LIVE_DIR: liveDir };
        assert.deepEqual(selectEngine({ ...options, env }), baseline);
        const isolatedCli = cli(args, env);
        assert.equal(isolatedCli.status, 0, isolatedCli.stderr);
        assert.deepEqual(JSON.parse(isolatedCli.stdout), baseline);
      }
      assert.deepEqual(selectEngine(options), baseline);
      const defaultCli = cli(args);
      assert.equal(defaultCli.status, 0, defaultCli.stderr);
      assert.deepEqual(JSON.parse(defaultCli.stdout), baseline);

      const optedInEnv = { ...testTask, AUTOPILOT_LIVE_DIR: observedLiveDir };
      const optedIn = selectEngine({ ...options, env: optedInEnv });
      assert.equal(optedIn.engine, 'glm');
      assert.ok(optedIn.candidates.some(c => c.engine === 'cursor' && c.pool === 'cursor'));
      const optedInCli = cli(args, optedInEnv);
      assert.equal(optedInCli.status, 0, optedInCli.stderr);
      assert.deepEqual(JSON.parse(optedInCli.stdout), optedIn);

      const kimi = require('./lib/kimi-quota-observe');
      assert.equal(kimi.observe({ rc: 1, text: '429 retry-after: 3600', liveDir: observedLiveDir }).wrote, true);
      const kimiNow = new Date();
      const kimiOptions = {
        pace: priorityPace([paceRow('kimi', 10, 40, { seen_at: kimiNow.toISOString() })]),
        role: 'implementer',
        roles: { implementer: ['kimi'], _disabled: [] },
        now: kimiNow,
        checkEndpoint: allEndpointsReady,
      };
      const brokerEnv = { ...testTask, AUTOPILOT_KIMI_BROKER_SOCK: socket };
      assert.equal(selectEngine({ ...kimiOptions, env: brokerEnv }).engine, 'kimi');
      assert.equal(selectEngine({ ...kimiOptions, env: { ...brokerEnv, ...optedInEnv } }).engine, null);
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(observedLiveDir, { recursive: true, force: true });
  }
});

test('(b) stale row and null expected_pct/used_pct rows are reported as unknown and never selected', () => {
  const pace = readFixture('stale-and-null.json');
  const pools = loadPools();
  const roles = loadRoles();

  // agy is stale (+76 if read as fresh); glm has expected_pct:null, used_pct:0 (0 slack if null read as 0);
  // grok-cli has used_pct:null, expected_pct:70 (+70 slack if null read as 0);
  // grok-cli(alias 2) is fresh with slack -6. Every broken reading would beat -6 if misread.
  const r = cli(['--role', 'author', '--pace', fixturePath('stale-and-null.json'), '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.engine, 'grok');
  assert.equal(out.pool, 'grok-cli(alias 2)');
  assert.equal(out.slack_pts, -6);
  assert.equal(out.over_pace, false);
  assert.deepEqual(out.candidates, [
    { engine: 'agy', reason: 'unknown' },
    { engine: 'glm', reason: 'unknown' },
    { engine: 'codex', reason: 'unknown' },
    { engine: 'grok', pool: 'grok-cli(alias 2)', slack_pts: -6 },
    { engine: 'agyclaude', reason: 'unknown' },
  ]);

  // Negative controls: coalescing null expected_pct -> 0 makes glm win (0 > -6);
  // ignoring stale on agy makes agy win (76 > -6).
  const nullAsZeroPace = structuredClone(pace);
  Object.assign(nullAsZeroPace.rows.find((row) => row.pool === 'glm'), { expected_pct: 0, hours_to_reset: 1 });
  assert.equal(
    selectEngine({
      pace: nullAsZeroPace,
      pools,
      roles,
      role: 'author',
      checkEndpoint: allEndpointsReady,
    }).engine,
    'glm',
  );

  const staleIgnoredPace = structuredClone(pace);
  staleIgnoredPace.rows.find((row) => row.pool === 'agy').stale = false;
  assert.equal(
    selectEngine({
      pace: staleIgnoredPace,
      pools,
      roles,
      role: 'author',
      checkEndpoint: allEndpointsReady,
    }).engine,
    'agy',
  );
});

test('(c) only ahead keys (< -10 slack) -> largest slack chosen with over_pace: true', () => {
  const r = cli(['--role', 'author', '--pace', fixturePath('only-ahead.json'), '--json'], { MINIMAX_API_KEY: 'test-token' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.engine, 'glm');
  assert.equal(out.runner, 'cc-shim');
  assert.equal(out.endpoint, 'glm');
  assert.equal(out.model, 'glm-5.3');
  assert.equal(out.pool, 'glm');
  assert.equal(out.slack_pts, -15);
  assert.equal(out.used_pct, 45);
  assert.equal(out.expected_pct, 30);
  assert.equal(out.over_pace, true);

  // implementer: the priority walk fails (agy -32, grok -22, glm -15, agyclaude unknown),
  // every reading is ahead-of-pace and demoted, so the admitted paid subscription
  // (minimax: no reading, under its cap — 01MASSMV6GZ231ZP3GB69SF3RZ) is picked first.
  const impl = selectEngine({
    pace: readFixture('only-ahead.json'),
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
  });
  assert.equal(impl.engine, 'minimax');
  assert.equal(impl.selected_by, 'quota_score');
  assert.equal(impl.slack_pts, null);
  assert.equal(impl.over_pace, false);
  // Without the paid subscriptions the slack fallback picks glm (-15), the least-behind
  // eligible key. The opencode-go seats are excluded with minimax: both subs are admitted
  // no-reading paid subs.
  const implNoMinimax = selectEngine({
    pace: readFixture('only-ahead.json'),
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    exclude: 'minimax,deepseek-flash,glm-go',
  });
  assert.equal(implNoMinimax.engine, 'glm');
  assert.equal(implNoMinimax.selected_by, 'quota_score');
  assert.equal(implNoMinimax.slack_pts, -15);
  assert.equal(implNoMinimax.over_pace, true);

  // Boundary: slack === -10 qualifies (over_pace: false); slack === -11 sets over_pace: true.
  // The paid subscriptions are excluded: they outrank an ahead-demoted reading, and this
  // pins the over_pace boundary of the reading itself.
  const atFloor = selectEngine({
    pace: {
      schema: 'capacity.pace/1',
      generated_at: '2026-11-13T02:12:00Z',
      rows: [{ pool: 'agy', class: 'other', status: 'WARN_ahead', stale: false, hours_to_reset: 24, used_pct: 50, expected_pct: 40 }],
    },
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    exclude: 'minimax,deepseek-flash,glm-go',
  });
  assert.equal(atFloor.engine, 'agy');
  assert.equal(atFloor.slack_pts, -10);
  assert.equal(atFloor.over_pace, false);

  const belowFloor = selectEngine({
    pace: {
      schema: 'capacity.pace/1',
      generated_at: '2026-11-13T02:12:00Z',
      rows: [{ pool: 'agy', class: 'other', status: 'WARN_ahead', stale: false, hours_to_reset: 24, used_pct: 51, expected_pct: 40 }],
    },
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    exclude: 'minimax,deepseek-flash,glm-go',
  });
  assert.equal(belowFloor.engine, 'agy');
  assert.equal(belowFloor.slack_pts, -11);
  assert.equal(belowFloor.over_pace, true);
});

test('(d) all unknown -> exit 3 with engine: null and reason: pace_unknown', () => {
  const r = cli(['--role', 'reviewer', '--pace', fixturePath('all-unknown.json'), '--json']);
  assert.equal(r.status, 3, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.engine, null);
  assert.equal(out.reason, 'pace_unknown');
  assert.equal(out.role, 'reviewer');
  assert.equal(out.qualified_source, 'routing-table.json#pace');
  assert.equal(out.pace_generated_at, '2026-11-13T02:15:00Z');
  assert.deepEqual(out.candidates, [
    { engine: 'agy', reason: 'unknown' },
    { engine: 'glm', reason: 'unknown' },
    { engine: 'codex', reason: 'unknown' },
    { engine: 'grok', reason: 'unknown' },
    { engine: 'agyclaude', reason: 'unknown' },
    { engine: 'deepseek', reason: 'cn_gate_scope' },
  ]);

  // Default --pace resolution: AUTOPILOT_PACE_FILE, else $HOME/projects/capacity/out/pace.v1.json.
  assert.equal(
    defaultPacePath({ AUTOPILOT_PACE_FILE: fixturePath('ahead-vs-behind.json'), HOME: '/nonexistent' }),
    fixturePath('ahead-vs-behind.json'),
  );
  const viaEnv = cli(['--role', 'implementer', '--exclude', 'minimax,deepseek-flash,glm-go', '--json'], {
    AUTOPILOT_PACE_FILE: fixturePath('ahead-vs-behind.json'),
  });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  assert.equal(JSON.parse(viaEnv.stdout).engine, 'glm');

  let emptyHome;
  try {
    emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-select-home-'));
    // 01MASSMV6GZ231ZP3GB69SF3RZ: with no pace file and a quota table that answers an
    // empty array, EVERY engine is without a reading — the paid subscription still
    // answers under its cap instead of exit 3 (fake fleet, fixed output, never live).
    const fakeFleet = path.join(emptyHome, 'fleet');
    fs.writeFileSync(fakeFleet, '#!/usr/bin/env sh\nprintf \'[]\\n\'\n');
    fs.chmodSync(fakeFleet, 0o755);
    const noQuota = cli(['--role', 'implementer', '--json'], {
      HOME: emptyHome,
      FLEET_BIN: fakeFleet,
      AUTOPILOT_FLEET_READ_CACHE: '0',
      MINIMAX_API_KEY: 'test-token',
    });
    assert.equal(noQuota.status, 0, noQuota.stderr);
    const noQuotaOut = JSON.parse(noQuota.stdout);
    assert.equal(noQuotaOut.engine, 'minimax');
    assert.equal(noQuotaOut.status, 'paid_free_slot');
  } finally {
    if (emptyHome) fs.rmSync(emptyHome, { recursive: true, force: true });
  }
});

test('(e) --exclude removes keys from consideration', () => {
  const file = fixturePath('ahead-vs-behind.json');

  const base = cli(['--role', 'author', '--pace', file, '--json']);
  assert.equal(base.status, 0, base.stderr);
  assert.equal(JSON.parse(base.stdout).engine, 'glm');

  const noGrok = cli(['--role', 'author', '--pace', file, '--exclude', 'grok', '--json']);
  assert.equal(noGrok.status, 0, noGrok.stderr);
  const noGrokOut = JSON.parse(noGrok.stdout);
  assert.equal(noGrokOut.engine, 'glm');
  assert.equal(noGrokOut.slack_pts, -3);
  assert.equal(noGrokOut.over_pace, false);
  assert.equal(noGrokOut.candidates.some((c) => c.engine === 'grok'), false);

  const noGrokGlm = cli(['--role', 'author', '--pace', file, '--exclude', 'grok,glm', '--json']);
  assert.equal(noGrokGlm.status, 0, noGrokGlm.stderr);
  const noGrokGlmOut = JSON.parse(noGrokGlm.stdout);
  assert.equal(noGrokGlmOut.engine, 'agy');
  assert.equal(noGrokGlmOut.slack_pts, -25);
  assert.equal(noGrokGlmOut.over_pace, true);

  const noneLeft = cli(['--role', 'author', '--pace', file, '--exclude', 'grok,glm,agy', '--json']);
  assert.equal(noneLeft.status, 3);
  assert.equal(JSON.parse(noneLeft.stdout).reason, 'pace_unknown');
});

test('(e2) --exclude <key> removes the key from the priority walk: same input twice, control lists it, excluded run does not', () => {
  const file = fixturePath('ahead-vs-behind.json');
  const key = 'glm';

  // Control: the same input without --exclude must list the key in the candidates.
  const control = cli(['--role', 'author', '--pace', file, '--json']);
  assert.equal(control.status, 0, control.stderr);
  const controlOut = JSON.parse(control.stdout);
  const controlOrder = controlOut.candidates.map((c) => c.engine);
  assert.ok(
    controlOrder.includes(key),
    `control (no --exclude) must list ${key}: ${JSON.stringify(controlOrder)}`,
  );
  assert.equal(controlOut.engine, 'glm'); // the key even wins the walk

  // Excluded: the same input plus --exclude <key>; the key is gone from the candidates and their order.
  const excluded = cli(['--role', 'author', '--pace', file, '--exclude', key, '--json']);
  assert.equal(excluded.status, 0, excluded.stderr);
  const excludedOut = JSON.parse(excluded.stdout);
  const excludedOrder = excludedOut.candidates.map((c) => c.engine);
  assert.equal(
    excludedOrder.includes(key),
    false,
    `--exclude ${key}: the key must not appear in the candidates or their order: ${JSON.stringify(excludedOrder)}`,
  );
  assert.notEqual(excludedOut.engine, key);
  // Exclusion is a pure removal: the surviving candidates keep the control order and content.
  assert.deepEqual(
    excludedOut.candidates,
    controlOut.candidates.filter((c) => c.engine !== key),
  );
  // The walk continues past the excluded key: grok (+14) now wins over agy (-25).
  assert.equal(excludedOut.engine, 'grok');
  assert.equal(excludedOut.slack_pts, 14);
});

test('(f) alias rows of one key: the larger fresh slack is used', () => {
  // 01MASSMV6GZ231ZP3GB69SF3RZ: the paid subs (no reading, free slot) take the pick; the
  // alias-slack mechanics stay pinned by the excluded walk below and the candidates list.
  const r = cli(['--role', 'implementer', '--pace', fixturePath('aliases.json'), '--json'], { MINIMAX_API_KEY: 'test-token' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.engine, 'minimax');
  assert.equal(out.reason, 'paid_subscription_free_slot');
  assert.deepEqual(out.candidates.find((c) => c.engine === 'agy'), { engine: 'agy', pool: 'agy(alias 2)', slack_pts: 28 });
  assert.deepEqual(out.candidates.find((c) => c.engine === 'grok'), { engine: 'grok', pool: 'grok-cli(alias 2)', slack_pts: 11 });
  assert.deepEqual(withoutRankedCandidates(out), {
    engine: 'minimax',
    runner: 'cc-shim',
    // role_models.implementer.minimax is derived from implementer_order (MiniMax-M4).
    model: 'MiniMax-M4',
    endpoint: 'minimax',
    pool: 'minimax',
    slack_pts: null,
    used_pct: null,
    expected_pct: null,
    reset_at: null, score: null, status: 'paid_free_slot', runner_up: 'deepseek-flash', reason: 'paid_subscription_free_slot',
    over_pace: false,
    selected_by: 'quota_score',
    quota: 'no_reading',
    filtered: [{ engine: 'kimi', reason: 'kimi_broker_unreachable' }],
    stopped: [],
    low_keys: [],
    reviewer_exclude: ['minimax'],
    role: 'implementer',
    qualified_source: 'routing-table.json#pace',
    pace_generated_at: '2026-11-13T02:20:00Z',
    candidates: [
      { engine: 'agy', pool: 'agy(alias 2)', slack_pts: 28 },
      { engine: 'glm', reason: 'unknown' },
      { engine: 'codex', reason: 'unknown' },
      { engine: 'grok', pool: 'grok-cli(alias 2)', slack_pts: 11 },
      { engine: 'minimax', pool: 'minimax', slack_pts: null },
      { engine: 'deepseek-flash', pool: 'deepseek-flash', slack_pts: null },
      { engine: 'glm-go', pool: 'glm-go', slack_pts: null },
    ],
  });

  // With the paid subs excluded, the alias walk decides: agy(alias 2) +28 beats grok(alias 2) +11.
  const noPaid = cli(['--role', 'implementer', '--pace', fixturePath('aliases.json'), '--exclude', 'minimax,deepseek-flash,glm-go', '--json'], { MINIMAX_API_KEY: 'test-token' });
  assert.equal(noPaid.status, 0, noPaid.stderr);
  assert.deepEqual(withoutRankedCandidates(JSON.parse(noPaid.stdout)), {
    engine: 'agy',
    runner: 'agy',
    model: 'gemini-helium-low',
    pool: 'agy(alias 2)',
    slack_pts: 28,
    used_pct: 12,
    expected_pct: 40,
    reset_at: null, score: 88 / 72, status: 'fresh', runner_up: 'grok', reason: 'behind_pace',
    over_pace: false,
    selected_by: 'behind_pace',
    filtered: [{ engine: 'kimi', reason: 'kimi_broker_unreachable' }],
    stopped: [],
    low_keys: [],
    reviewer_exclude: ['agy'],
    role: 'implementer',
    qualified_source: 'routing-table.json#pace',
    pace_generated_at: '2026-11-13T02:20:00Z',
    candidates: [
      { engine: 'agy', pool: 'agy(alias 2)', slack_pts: 28 },
      { engine: 'glm', reason: 'unknown' },
      { engine: 'codex', reason: 'unknown' },
      { engine: 'grok', pool: 'grok-cli(alias 2)', slack_pts: 11 },
    ],
  });
});

test('(g) scarce codex row 35 pts ahead is a known reading with slack -35, not unknown', () => {
  const pace = readFixture('scarce-codex.json');
  const pools = loadPools();
  const roles = loadRoles();

  // noncq-pools.json has no codex pool; mergePools supplies codex A / codex B from routing-table.json (pace).
  assert.equal(Object.prototype.hasOwnProperty.call(pools, 'codex A'), false);
  const merged = mergePools(pools, roles);
  assert.deepEqual(merged['codex A'], { key: 'codex', runner: 'codex', model: 'gpt-6.1-terra', effort: 'low' });
  assert.deepEqual(merged['codex B'], { key: 'codex', runner: 'codex', model: 'gpt-6.1-terra', effort: 'low' });

  const res = selectEngine({
    pace,
    pools,
    roles,
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    env: { AUTOPILOT_KIMI_BROKER_SOCK: '/nonexistent-kimi-broker-sock', AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs' },
  });
  // 01MASSMV6GZ231ZP3GB69SF3RZ: the ahead-demoted codex reading loses to the admitted
  // paid subscriptions (no reading, under their caps — minimax first by list order,
  // the opencode-go deepseek-flash seat runner-up); codex keeps its slack in the candidates list.
  assert.deepEqual(withoutRankedCandidates(res), {
    engine: 'minimax',
    runner: 'cc-shim',
    // role_models.implementer.minimax is derived from implementer_order (MiniMax-M4).
    model: 'MiniMax-M4',
    endpoint: 'minimax',
    pool: 'minimax',
    slack_pts: null,
    used_pct: null,
    expected_pct: null,
    reset_at: null, score: -Infinity, status: 'paid_free_slot', runner_up: 'deepseek-flash', reason: 'paid_subscription_free_slot',
    over_pace: false,
    selected_by: 'quota_score',
    quota: 'no_reading',
    filtered: [{ engine: 'kimi', reason: 'kimi_broker_unreachable' }],
    stopped: [],
    low_keys: [],
    reviewer_exclude: ['minimax'],
    role: 'implementer',
    qualified_source: 'routing-table.json#pace',
    pace_generated_at: '2026-11-13T02:25:00Z',
    candidates: [
      { engine: 'agy', reason: 'unknown' },
      { engine: 'glm', reason: 'unknown' },
      { engine: 'codex', pool: 'codex A', slack_pts: -35, basis: 'pace', demoted: 'ahead' },
      { engine: 'grok', reason: 'unknown' },
      { engine: 'minimax', pool: 'minimax', slack_pts: null },
      { engine: 'deepseek-flash', pool: 'deepseek-flash', slack_pts: null },
      { engine: 'glm-go', pool: 'glm-go', slack_pts: null },
    ],
  });

  // Both codex A (-35) and codex B (-8) fresh scarce rows -> larger slack (-8) wins, over_pace: false.
  const bothCodex = {
    schema: 'capacity.pace/1',
    generated_at: '2026-11-13T02:26:00Z',
    rows: [
      ...pace.rows,
      {
        pool: 'codex B',
        class: 'scarce',
        status: 'ok',
        stale: false, hours_to_reset: 24,
        used_pct: 48,
        expected_pct: 40,
      },
    ],
  };
  const bothRes = selectEngine({
    pace: bothCodex,
    pools,
    roles,
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    exclude: 'minimax,deepseek-flash,glm-go', // the paid subs admitted above are out of scope here: this pins the codex slack walk
  });
  assert.equal(bothRes.engine, 'codex');
  assert.equal(bothRes.pool, 'codex B');
  assert.equal(bothRes.slack_pts, -8);
  assert.equal(bothRes.over_pace, false);
});

// ---- 01MASSMV6GZ231ZP3GB69SF3RZ: paid subscriptions dispatch first while a slot is free ----

// A paidSubs-shaped state override (offline injection; the live path reads the dispatch records).
function paidSubsState(running, { caps, engines, refusals } = {}) {
  return {
    caps: caps || new Map([['minimax', 1], ['kimi', 2], ['opencode-go', 2]]),
    engines: engines || new Map([['minimax', 'minimax'], ['kimi', 'kimi'], ['deepseek-flash', 'opencode-go'], ['glm-go', 'opencode-go']]),
    running: running || {},
    refusals: refusals || new Map(),
  };
}

test('paid-subscription free slot: no-reading paid subs outrank a reading; at the caps the reading wins', () => {
  // codex carries the only reading (3% used = 97% left); minimax / opencode-go have none.
  const pace = priorityPace([paceRow('codex A', 3, 10)]);
  const res = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({}),
  });
  // Negative control: this assertion IS the new ranking — under the old order (paid subs
  // behind every reading) codex would win this pick instead.
  assert.equal(res.engine, 'minimax'); // ratio tie 0 -> the routing table's subscription order
  assert.equal(res.runner_up, 'deepseek-flash'); // first opencode-go seat in the implementer order
  assert.equal(res.reason, 'paid_subscription_free_slot');
  assert.equal(res.status, 'paid_free_slot');
  assert.equal(res.slack_pts, null);

  // Every subscription at its cap: the pick falls back to the reading (codex, 97% left).
  const resFull = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ minimax: 1, kimi: 2, 'opencode-go': 2 }),
  });
  assert.equal(resFull.engine, 'codex');
  assert.equal(resFull.reason, 'quota_score');
  assert.equal(resFull.status, 'fresh');
});

test('paid-subscription free slot: the smallest running/cap ratio first, ties by table order', () => {
  const pace = priorityPace([paceRow('codex A', 3, 10)]);
  // minimax sits at 1/2 = 0.5 while opencode-go is at 0: the opencode-go seats win
  // despite the later spot in the routing table's paid_subscriptions order, and the
  // implementer-order seat (deepseek-flash) leads its subscription's pair.
  const res = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ minimax: 1 }),
  });
  assert.equal(res.engine, 'deepseek-flash');
  assert.equal(res.runner_up, 'glm-go');
  assert.equal(res.reason, 'paid_subscription_free_slot');

  // Exact tie (both 0): the routing table's paid_subscriptions order — minimax (row 1)
  // before the opencode-go seats (row 3).
  const tie = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({}),
  });
  assert.equal(tie.engine, 'minimax');
});

test('paid-subscription free slot: deepseek-flash is listed and ranks before glm-go (01MB3F41ZC13C0WNHN7XPHD1HY)', () => {
  // deepseek-flash carried the deepseek reviewer seat's cn_gate (mechanical-scope-only)
  // flag: without --scope mechanical the selector silently did not list it at all, while
  // its opencode-go sister seat glm-go was offered. The flag is gone (routing-table.json
  // pace._why, 2026-12-31) — with a free opencode-go slot deepseek-flash is a plain
  // no-reading paid seat: listed, and ranked before glm-go in the implementer order.
  const res = selectEngine({
    pace: priorityPace([paceRow('codex A', 3, 10)]),
    role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({}),
  });
  assert.equal(res.engine, 'minimax'); // minimax (row 1) leads the ratio tie
  assert.equal(res.runner_up, 'deepseek-flash');
  assert.equal(res.reason, 'paid_subscription_free_slot');
  assert.deepEqual(
    res.candidates.find((c) => c.engine === 'deepseek-flash'),
    { engine: 'deepseek-flash', pool: 'deepseek-flash', slack_pts: null },
  );
  const ranked = res.ranked_candidates || [];
  const deepIdx = ranked.findIndex((c) => c.model === 'opencode-go/deepseek-v4.1-flash');
  const glmIdx = ranked.findIndex((c) => c.model === 'opencode-go/glm-5.4');
  assert.ok(deepIdx >= 0, `deepseek-flash in ranked_candidates: ${JSON.stringify(ranked)}`);
  assert.ok(glmIdx >= 0, `glm-go in ranked_candidates: ${JSON.stringify(ranked)}`);
  assert.ok(deepIdx < glmIdx, `deepseek-flash before glm-go: ${JSON.stringify(ranked)}`);
});

test('paid-subscription free slot: a twgameproject repo never picks a cloud_cn paid sub', () => {
  const gameRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-twgame-'));
  spawnSync('git', ['init', '-q'], { cwd: gameRepo, stdio: 'ignore' });
  spawnSync('git', ['config', 'remote.origin.url', 'https://github.com/cookys/twgameproject.git'], { cwd: gameRepo, stdio: 'ignore' });
  try {
    const pace = priorityPace([paceRow('codex A', 3, 10)]);
    const res = selectEngine({
      pace, role: 'implementer', checkEndpoint: allEndpointsReady,
      paidSubs: paidSubsState({}),
      cwd: gameRepo,
    });
    assert.equal(res.engine, 'codex', 'the reading wins: every cloud_cn paid sub is barred');
    for (const key of ['minimax', 'deepseek-flash', 'glm-go']) {
      assert.equal(res.candidates.find((c) => c.engine === key).reason, 'game_repo_cn_barred');
    }
  } finally {
    fs.rmSync(gameRepo, { recursive: true, force: true });
  }
});

test('paid-subscription free slot: a standing refusal keeps the subscription out of the pick', () => {
  const pace = priorityPace([paceRow('codex A', 3, 10)]);
  const res = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({}, { refusals: new Map([['minimax', { retry_at: 1798311989 }]]) }),
  });
  assert.equal(res.engine, 'deepseek-flash', 'the next free paid sub takes the pick');
  assert.equal(res.candidates.find((c) => c.engine === 'minimax').reason, 'quota_exhausted:minimax');
});

// route6 point 4: a capped subscription with a free slot dispatches first whether or
// not a weekly reading exists — the reading no longer keeps the engine in the measured
// tier. Negative control: under the no-reading-only rule codex's better score won.
test('route6: a paid subscription with a weekly reading still dispatches first while its slot is free', () => {
  // minimax: fresh 50% reading (score ~0.5) — codex: fresh 3% reading (score ~9.7).
  // Under the old rule codex's better score won; the free slot now outranks it.
  const pace = priorityPace([paceRow('codex A', 3, 10), paceRow('minimax', 50, 100)]);
  const res = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({}),
  });
  assert.equal(res.engine, 'minimax', `the free slot outranks the better measured score (got ${res.engine})`);
  assert.equal(res.reason, 'paid_subscription_free_slot');
  // The engine's own reading stays on the pick — no fabricated no-reading marker.
  assert.equal(res.used_pct, 50, `the measured reading is kept: ${JSON.stringify(res)}`);
  assert.equal(res.quota, undefined, 'no no-reading quota marker on a reading-holding pick');

  // Still blocked, unchanged: over the weekly ceiling the reading loses its slot.
  const over = selectEngine({
    pace: priorityPace([paceRow('codex A', 3, 10), paceRow('minimax', 100, 100)]),
    role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({}),
    exclude: 'deepseek-flash,glm-go', // the other free-slot paid sub out: this pins the ceiling guard
  });
  assert.equal(over.engine, 'codex', 'a reading over the ceiling never walks the free-slot path');

  // Still blocked, unchanged: at the concurrent cap the pick falls back to the reading.
  const atCap = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ minimax: 1 }),
    exclude: 'deepseek-flash,glm-go', // this pins the cap guard
  });
  assert.equal(atCap.engine, 'codex', 'a subscription at its cap is not admitted through its reading');
  assert.equal(atCap.candidates.find((c) => c.engine === 'minimax').reason, 'subscription_at_cap');
});

test('zai paid subscription (01MB3F41ZC13C0WNHN7XPHD1HY): glm free slot outranks a reading; at cap 1 the reading wins', () => {
  const withZai = (running) => paidSubsState(running, {
    caps: new Map([['minimax', 1], ['kimi', 2], ['opencode-go', 2], ['zai', 1]]),
    engines: new Map([['minimax', 'minimax'], ['kimi', 'kimi'], ['deepseek-flash', 'opencode-go'], ['glm-go', 'opencode-go'], ['glm', 'zai']]),
  });
  const pace = priorityPace([paceRow('codex A', 3, 10)]);
  // Only zai has a free slot (others at cap): glm is picked despite codex's reading.
  const free = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: withZai({ minimax: 1, kimi: 2, 'opencode-go': 2 }),
  });
  assert.equal(free.engine, 'glm');
  assert.equal(free.reason, 'paid_subscription_free_slot');
  // zai at its cap of 1: no paid seat is free, the reading wins.
  const atCap = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: withZai({ minimax: 1, kimi: 2, 'opencode-go': 2, zai: 1 }),
  });
  assert.equal(atCap.engine, 'codex');
  assert.equal(atCap.candidates.find((c) => c.engine === 'glm').reason, 'subscription_at_cap');
});

test('paid subscriptions are small-work only (01MB3F41ZC13C0WNHN7XPHD1HY): L/XL never takes the free-slot tier', () => {
  const pace = priorityPace([paceRow('codex A', 3, 10)]);
  // S: minimax free slot outranks the reading (baseline paid behaviour).
  const small = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({}), env: { AUTOPILOT_DISPATCH_SIZE: 'S' },
  });
  assert.equal(small.engine, 'minimax');
  assert.equal(small.reason, 'paid_subscription_free_slot');
  // L: the same free slot is barred; the reading wins (Kimi's timeouts were L tasks).
  const large = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({}), env: { AUTOPILOT_DISPATCH_SIZE: 'L' },
  });
  assert.equal(large.engine, 'codex');
  assert.notEqual(large.reason, 'paid_subscription_free_slot');
  // Masking regression (codex FIX-THEN-SHIP): a small DISPATCH_SIZE must not hide
  // an L TASK_SIZE — both variables are checked.
  const masked = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({}), env: { AUTOPILOT_DISPATCH_SIZE: 'S', AUTOPILOT_TASK_SIZE: 'L' },
  });
  assert.equal(masked.engine, 'codex');
  assert.notEqual(masked.reason, 'paid_subscription_free_slot');
});

test('five-hour-only reading: no weekly window walks the paid-sub rules; 100% unreset blocks the seat', () => {
  const nowMs = Date.parse('2026-12-20T10:00:00Z');
  // A kimi-style 0.01% five-hour reading with no weekly window: the paid-sub path picks it.
  const withFiveHour = priorityPace([paceRow('codex A', 3, 10)]);
  withFiveHour.five_hour = { minimax: { used_pct: 0.01, resets_at_ms: nowMs + 3600 * 1000 } };
  const admitted = selectEngine({
    pace: withFiveHour, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ 'opencode-go': 2 }), // opencode-go at cap: only minimax is left
    now: new Date(nowMs),
  });
  assert.equal(admitted.engine, 'minimax');
  assert.equal(admitted.reason, 'paid_subscription_free_slot');

  // The 5-hour window 100% full and not yet reset: not dispatched.
  const fullUnreset = priorityPace([paceRow('codex A', 3, 10)]);
  fullUnreset.five_hour = { minimax: { used_pct: 100, resets_at_ms: nowMs + 3600 * 1000 } };
  const blocked = selectEngine({
    pace: fullUnreset, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ 'opencode-go': 2 }),
    now: new Date(nowMs),
  });
  assert.equal(blocked.engine, 'codex');
  assert.equal(blocked.candidates.find((c) => c.engine === 'minimax').reason, 'five_hour_full');

  // 100% full but the reset time has passed: the window rolled over, the seat is usable.
  const fullReset = priorityPace([paceRow('codex A', 3, 10)]);
  fullReset.five_hour = { minimax: { used_pct: 100, resets_at_ms: nowMs - 60 * 1000 } };
  const afterReset = selectEngine({
    pace: fullReset, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ 'opencode-go': 2 }),
    now: new Date(nowMs),
  });
  assert.equal(afterReset.engine, 'minimax');
});

test('weekly-full guard: a stale 100% weekly reading with the reset ahead holds back the paid free slot', () => {
  const nowMs = Date.parse('2026-12-20T10:00:00Z');
  // minimax has no scoring row (the reading is stale / untrusted / past the freshness
  // limit — pace.rows carries none), but its weekly window sits 100% full with the
  // reset still ahead: the paid-subscription free slot must not admit it.
  const fullWeek = priorityPace([paceRow('codex A', 3, 10)]);
  fullWeek.weekly_full = { minimax: { used_pct: 100, resets_at_ms: nowMs + 3600 * 1000 } };
  const blocked = selectEngine({
    pace: fullWeek, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ 'opencode-go': 2 }),
    now: new Date(nowMs),
  });
  assert.equal(blocked.engine, 'codex', `the full unreset tank is not dispatched: ${JSON.stringify(blocked)}`);
  assert.equal(blocked.candidates.find((c) => c.engine === 'minimax').reason, 'weekly_full');

  // The reset has passed: the window may have rolled over, the seat is usable again.
  const resetPassed = priorityPace([paceRow('codex A', 3, 10)]);
  resetPassed.weekly_full = { minimax: { used_pct: 100, resets_at_ms: nowMs - 60 * 1000 } };
  const afterReset = selectEngine({
    pace: resetPassed, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ 'opencode-go': 2 }),
    now: new Date(nowMs),
  });
  assert.equal(afterReset.engine, 'minimax');
  assert.equal(afterReset.reason, 'paid_subscription_free_slot');

  // No reset time named: not blocked either.
  const noReset = priorityPace([paceRow('codex A', 3, 10)]);
  noReset.weekly_full = { minimax: { used_pct: 100, resets_at_ms: null } };
  const unknownReset = selectEngine({
    pace: noReset, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ 'opencode-go': 2 }),
    now: new Date(nowMs),
  });
  assert.equal(unknownReset.engine, 'minimax', 'no reset time: the guard does not block');

  // Not full (the map only lists full tanks; a 99% entry never blocks): selectable.
  const notFull = priorityPace([paceRow('codex A', 3, 10)]);
  notFull.weekly_full = { minimax: { used_pct: 99, resets_at_ms: nowMs + 3600 * 1000 } };
  const under = selectEngine({
    pace: notFull, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ 'opencode-go': 2 }),
    now: new Date(nowMs),
  });
  assert.equal(under.engine, 'minimax', 'only a full tank is blocked');
});

test('rollback route: S/M sizes still dispatch the local engines before the paid subscriptions', () => {
  const pace = priorityPace([paceRow('codex A', 3, 10)]);
  for (const [size, key, model] of [['S', 'qwen4', 'qwen4-a3b'], ['M', 'glimmer-1.5', 'glimmer-1.5']]) {
    const res = selectEngine({
      pace, role: 'implementer', checkEndpoint: allEndpointsReady,
      paidSubs: paidSubsState({}),
      env: { AUTOPILOT_PACE_ROUTE_LEGACY: '1', AUTOPILOT_DISPATCH_SIZE: size },
    });
    assert.equal(res.engine, key, `size ${size} keeps its local engine`);
    assert.equal(res.model, model);
  }
});

test('local fallback: every cloud engine full still lands on an idle local engine', () => {
  // No pace rows and every paid subscription at its concurrent cap: the quota route
  // used to return engine null here (178 replay rows); local engines are the fallback.
  const res = selectEngine({
    pace: priorityPace([]), role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ minimax: 1, kimi: 2, 'opencode-go': 2 }),
    env: { AUTOPILOT_DISPATCH_SIZE: 'S' },
  });
  assert.notEqual(res.engine, null, 'local fallback must pick an engine');
  assert.equal(res.reason, 'local_fallback');
  assert.equal(res.status, 'local_available');
  assert.ok(['qwen4', 'glimmer-1.5', 'inkling2', 'deepseek-local'].includes(res.engine), `local engine, got ${res.engine}`);
});

test('local fallback: a fresh cloud reading still beats every local engine', () => {
  const pace = priorityPace([paceRow('codex A', 3, 10)]);
  const res = selectEngine({
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ minimax: 1, kimi: 2, 'opencode-go': 2 }),
  });
  assert.equal(res.engine, 'codex');
  assert.equal(res.reason, 'quota_score');
});

test('(h) endpoint readiness: glm has best slack (+30) but endpoint_not_ready -> another engine is chosen', () => {
  const pace = readFixture('glm-best-slack.json');
  const pools = loadPools();
  const roles = loadRoles();

  // Control: grok is second in reviewer priority and on pace (+14), so it wins
  // before glm (+30). The glm endpoint is still probed during the pool scan.
  const checkedReady = [];
  const whenReady = selectEngine({
    pace,
    pools,
    roles,
    role: 'author',
    checkEndpoint: (ep) => {
      checkedReady.push(ep);
      return true;
    },
  });
  assert.deepEqual(checkedReady, ['glm']);
  assert.equal(whenReady.engine, 'glm');
  assert.equal(whenReady.selected_by, 'behind_pace');
  assert.equal(whenReady.slack_pts, 30);

  // When earlier priority keys are behind, a ready glm endpoint still wins.
  const grokBehind = structuredClone(pace);
  grokBehind.rows.find((row) => row.pool === 'grok-cli').used_pct = 51;
  const glmWhenGrokBehind = selectEngine({
    pace: grokBehind,
    pools,
    roles,
    role: 'author',
    checkEndpoint: () => true,
  });
  assert.equal(glmWhenGrokBehind.engine, 'glm');
  assert.equal(glmWhenGrokBehind.selected_by, 'behind_pace');
  assert.equal(glmWhenGrokBehind.slack_pts, 30);
  const glmDown = selectEngine({
    pace: grokBehind,
    pools,
    roles,
    role: 'author',
    checkEndpoint: (ep) => ep !== 'glm',
  });
  // BL-0468: agy is WARN_ahead, demoted below grok (used_pct 51 → slack -11).
  assert.equal(glmDown.engine, 'grok');
  assert.equal(glmDown.pool, 'grok-cli');
  assert.equal(glmDown.slack_pts, -11);
  assert.equal(glmDown.selected_by, 'quota_score');
  assert.equal(glmDown.over_pace, true);

  // When glm endpoint is not ready (injected, no shell spawn), glm is listed as
  // { engine: "glm", reason: "endpoint_not_ready" } and grok (+14) is chosen instead.
  // BL-0468: agy is WARN_ahead, demoted below the on-pace grok
  const checkedUnready = [];
  const whenNotReady = selectEngine({
    pace,
    pools,
    roles,
    role: 'author',
    checkEndpoint: (ep) => {
      checkedUnready.push(ep);
      return ep !== 'glm';
    },
  });
  assert.deepEqual(checkedUnready, ['glm']);
  assert.equal(whenNotReady.engine, 'grok');
  assert.equal(whenNotReady.runner, 'grok');
  assert.equal(whenNotReady.model, 'grok-4.7');
  assert.equal(whenNotReady.pool, 'grok-cli');
  assert.equal(whenNotReady.slack_pts, 14);
  assert.equal(whenNotReady.selected_by, 'quota_score');
  assert.equal(whenNotReady.over_pace, false);
  assert.deepEqual(whenNotReady.candidates, [
    { engine: 'agy', pool: 'agy', slack_pts: -15, basis: 'pace', demoted: 'ahead' },
    { engine: 'glm', reason: 'endpoint_not_ready' },
    { engine: 'codex', reason: 'unknown' },
    { engine: 'grok', pool: 'grok-cli', slack_pts: 14 },
    { engine: 'agyclaude', reason: 'unknown' },
  ]);

  // End-to-end CLI check through resolve-endpoint.sh when GLM credentials are unconfigured.
  const unconfiguredCli = cli(
    ['--role', 'author', '--pace', fixturePath('glm-best-slack.json'), '--json'],
    {
      AUTOPILOT_ENDPOINT_GLM_URL: '',
      AUTOPILOT_ENDPOINT_GLM_TOKEN: '',
    },
  );
  assert.equal(unconfiguredCli.status, 0, unconfiguredCli.stderr);
  const cliOut = JSON.parse(unconfiguredCli.stdout);
  assert.equal(cliOut.engine, 'grok');
  assert.deepEqual(
    cliOut.candidates.find((c) => c.engine === 'glm'),
    { engine: 'glm', reason: 'endpoint_not_ready' },
  );
});

test('(i) qualified.v1.json eligibility: fail-only excluded, provisional allowed, missing file falls back', () => {
  let tmpDir;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-select-qualified-'));
    const paceFile = fixturePath('ahead-vs-behind.json');
    const pace = readFixture('ahead-vs-behind.json');
    const pools = loadPools();
    const roles = loadRoles();

    // 1. Fail-only key (grok, +14 slack) is excluded; provisional key (glm, -3 slack) is allowed
    // and wins over pass key (agy, -25 slack); qualified_source reports the file path.
    const qPath = path.join(tmpDir, 'qualified.v1.json');
    const qualifiedDoc = {
      schema: QUALIFIED_SCHEMA,
      generated_at: '2026-11-13T03:00:00.000Z',
      rows: [
        { engine: 'grok-4.7', runner: 'grok', role: 'author', result: 'fail', date: '2026-11-12', event_id: 1 },
        { engine: 'glm-5.3', runner: 'cc-shim', role: 'author', result: 'provisional', date: '2026-11-11', event_id: 2 },
        { engine: 'gemini-4-neon-high', runner: 'agy', role: 'author', result: 'pass', date: '2026-11-10', event_id: 3 },
      ],
    };
    fs.writeFileSync(qPath, `${JSON.stringify(qualifiedDoc, null, 2)}\n`, 'utf8');

    const viaFlag = cli(['--role', 'author', '--pace', paceFile, '--qualified', qPath, '--json']);
    assert.equal(viaFlag.status, 0, viaFlag.stderr);
    const flagOut = JSON.parse(viaFlag.stdout);
    assert.equal(flagOut.engine, 'glm');
    assert.equal(flagOut.runner, 'cc-shim');
    assert.equal(flagOut.model, 'glm-5.3');
    assert.equal(flagOut.slack_pts, -3);
    assert.equal(flagOut.over_pace, false);
    assert.equal(flagOut.qualified_source, qPath);
    assert.equal(flagOut.candidates.some((c) => c.engine === 'grok'), false);
    assert.deepEqual(flagOut.candidates, [
      { engine: 'agy', pool: 'agy', slack_pts: -25, basis: 'pace', demoted: 'ahead' },
      { engine: 'glm', pool: 'glm', slack_pts: -3 },
      // agyneon shares agy's runner and (since role_models.author.agy moved to
      // gemini-4-neon-high) its role model id, so the pass row admits it too.
      { engine: 'agyneon', reason: 'unknown' },
    ]);

    const viaEnv = cli(['--role', 'author', '--pace', paceFile, '--json'], {
      AUTOPILOT_QUALIFIED_FILE: qPath,
    });
    assert.equal(viaEnv.status, 0, viaEnv.stderr);
    assert.deepEqual(JSON.parse(viaEnv.stdout), flagOut);

    // 2. Role eligibility comes from qualified.v1.json (not intersected with routing-table.json (pace)):
    // glm is absent from routing-table.json (pace) implementer, yet a provisional row in qualified.v1.json admits it.
    const implQualified = {
      schema: QUALIFIED_SCHEMA,
      generated_at: '2026-11-13T03:05:00.000Z',
      rows: [
        { engine: 'grok-4.7', runner: 'grok', role: 'implementer', result: 'fail', date: '2026-11-12', event_id: 1 },
        { engine: 'glm-5.3', runner: 'cc-shim', role: 'implementer', result: 'provisional', date: '2026-11-13', event_id: 2 },
      ],
    };
    const implRes = selectEngine({
      pace,
      pools,
      roles,
      role: 'implementer',
      qualified: implQualified,
      qualifiedSource: qPath,
      checkEndpoint: allEndpointsReady,
    });
    assert.equal(implRes.engine, 'glm');
    assert.equal(implRes.qualified_source, qPath);
    assert.deepEqual(implRes.candidates, [{ engine: 'glm', pool: 'glm', slack_pts: -3 }]);

    // 3. Missing qualified file falls back to scripts/lib/routing-table.json (pace) with qualified_source: "routing-table.json (pace)".
    const missingPath = path.join(tmpDir, 'does-not-exist.json');
    const viaMissingFlag = cli(['--role', 'author', '--pace', paceFile, '--qualified', missingPath, '--json']);
    assert.equal(viaMissingFlag.status, 0, viaMissingFlag.stderr);
    const missingFlagOut = JSON.parse(viaMissingFlag.stdout);
    assert.equal(missingFlagOut.engine, 'glm');
    assert.equal(missingFlagOut.qualified_source, 'routing-table.json#pace');

    assert.equal(
      defaultQualifiedPath({ HOME: tmpDir }),
      path.join(tmpDir, '.autopilot', 'qualified.v1.json'),
    );
    const viaMissingDefault = cli(['--role', 'author', '--pace', paceFile, '--json'], {
      HOME: tmpDir,
      AUTOPILOT_QUALIFIED_FILE: undefined,
    });
    assert.equal(viaMissingDefault.status, 0, viaMissingDefault.stderr);
    const missingDefaultOut = JSON.parse(viaMissingDefault.stdout);
    assert.equal(missingDefaultOut.engine, 'glm');
    assert.equal(missingDefaultOut.qualified_source, 'routing-table.json#pace');

    // 4. End-to-end round-trip: engine-scorecard.js export-qualified -> pace-select.js --role author
    // (canonical verification_author role in export matches --role author).
    const scDir = path.join(tmpDir, 'scorecard');
    const capDir = path.join(tmpDir, 'cap');
    const outboxDir = path.join(tmpDir, 'outbox');
    const exportedPath = path.join(tmpDir, 'exported-qualified.v1.json');
    fs.mkdirSync(scDir, { recursive: true });
    fs.mkdirSync(capDir, { recursive: true });
    fs.mkdirSync(outboxDir, { recursive: true });
    const scEnv = {
      ...process.env,
      HOME: tmpDir,
      ENGINE_SCORECARD_DIR: scDir,
      ENGINE_CAPABILITY_DIR: capDir,
      AUTOPILOT_OUTBOX_DIR: outboxDir,
      AUTOPILOT_STRIKE_WRITER: 'off',
    };
    const makeRow = (engine, runner, family, status, date) => JSON.stringify({
      engine,
      runner,
      family,
      role: 'verification_author',
      model_version: 'v1',
      version_source: 'manual',
      corpus_version: 'c@1',
      harness_version: 'h@1',
      runner_version: 'rv1',
      prompt_config_hash: 'sha256:x',
      date,
      quality: { corpus_pass: '10/10', false_pass_critical: 0, specificity: '3/3' },
      capability_score: 0.85,
      cost: { source: 'manual', usd_per_mtok_input: 1, usd_per_mtok_output: 1, sample_tokens: 100 },
      latency: { sample_wall_time_s: 1 },
      status,
      qualified_at: date,
    });
    const rFail = spawnSync(process.execPath, [SCORECARD_CLI, 'record'], {
      encoding: 'utf8',
      env: scEnv,
      input: `${makeRow('grok-4.7', 'grok', 'xai', 'failed', '2026-11-12')}\n`,
    });
    assert.equal(rFail.status, 0, rFail.stderr);
    const rPass = spawnSync(process.execPath, [SCORECARD_CLI, 'record'], {
      encoding: 'utf8',
      env: scEnv,
      input: `${makeRow('gemini-4-neon-high', 'agy', 'google', 'qualified', '2026-11-13')}\n`,
    });
    assert.equal(rPass.status, 0, rPass.stderr);
    const expRes = spawnSync(process.execPath, [SCORECARD_CLI, 'export-qualified', '--out', exportedPath], {
      encoding: 'utf8',
      env: scEnv,
      input: '',
    });
    assert.equal(expRes.status, 0, expRes.stderr);

    const authorPick = cli(['--role', 'author', '--pace', paceFile, '--qualified', exportedPath, '--json']);
    assert.equal(authorPick.status, 0, authorPick.stderr);
    const authorOut = JSON.parse(authorPick.stdout);
    assert.equal(authorOut.engine, 'agy');
    assert.equal(authorOut.qualified_source, exportedPath);
    assert.deepEqual(authorOut.candidates, [
      { engine: 'agy', pool: 'agy', slack_pts: -25, basis: 'pace', demoted: 'ahead' },
      { engine: 'agyneon', reason: 'unknown' },
    ]);

    // 5. Negative control: invalid schema or invented result in an existing qualified file fails closed (exit 2).
    const badPath = path.join(tmpDir, 'bad-qualified.json');
    fs.writeFileSync(
      badPath,
      JSON.stringify({
        schema: QUALIFIED_SCHEMA,
        generated_at: '2026-11-13T03:00:00Z',
        rows: [{ engine: 'grok-4.7', runner: 'grok', role: 'reviewer', result: 'invented', date: '2026-11-13', event_id: 1 }],
      }),
      'utf8',
    );
    const badCli = cli(['--role', 'reviewer', '--pace', paceFile, '--qualified', badPath, '--json']);
    assert.equal(badCli.status, 2);
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('selectEngine emits reviewer_exclude only when role is implementer', () => {
  const pace = priorityPace([paceRow('agy', 40, 50), paceRow('codex A', 40, 60)]);
  const pick = (role) => selectEngine({ pace, role, checkEndpoint: allEndpointsReady });
  assert.equal(Object.hasOwn(pick('implementer'), 'reviewer_exclude'), true);
  assert.equal(Object.hasOwn(pick('reviewer'), 'reviewer_exclude'), false);
  assert.equal(Object.hasOwn(pick('author'), 'reviewer_exclude'), false);
});

test('quota tie-breaks: score, slack, then configured priority; role model and family exclusions stay intact', () => {
  const pace = priorityPace([paceRow('agy', 40, 50), paceRow('codex A', 40, 60)]);
  // The paid subs are excluded: with a free slot they outrank every reading, and this
  // test pins the tie-breaks among the readings themselves.
  const run = (role = 'implementer') => selectEngine({ pace, role, checkEndpoint: allEndpointsReady, exclude: 'minimax,deepseek-flash,glm-go' });
  assert.equal(run().engine, 'codex'); // equal score, codex has larger slack
  pace.rows[0].expected_pct = 60;
  assert.equal(run().engine, 'agy'); // exact tie uses priority
  assert.equal(run().model, 'gemini-helium-low');
  assert.deepEqual(run().reviewer_exclude, ['agy']);
  assert.equal(run('reviewer').model, 'gemini-4-neon-high');
  assert.equal(run('author').model, 'gemini-4-neon-high');
  pace.rows[1].used_pct = 13;
  assert.equal(run('reviewer').engine, 'codex'); // priority never beats quota
  pace.rows[1].stale = true;
  assert.equal(run().engine, 'agy'); // incomplete stale row stays unknown
});

// ---------------------------------------------------------------------------
// Seat fallback order & implementer family inference (PM 01M7AHAM)
// ---------------------------------------------------------------------------

test('(seat-fallback a) reviewer retreat skips google/hydrogen and picks grok, never codex', () => withEnv({ AUTOPILOT_PACE_FILE: MISSING_PACE }, () => {
  const roles = loadRoles();
  assert.deepEqual(
    roles.fallback.reviewer.map((r) => r.key),
    ['hydrogen', 'grok', 'glm', 'agyclaude']
  );

  const chain = reviewerFallbackChain({ implementerFamily: 'google' });
  assert.deepEqual(chain.map((r) => r.key), ['grok', 'agyclaude']);
  const first = selectReviewerFallback({ implementerFamily: 'google' });
  assert.equal(first.key, 'grok');
  assert.equal(first.runner, 'grok');
  assert.equal(first.model, 'grok-4.7');
  assert.equal(first.effort, 'high');
  assert.equal(first.family, 'xai');
  assert.equal(first.endpoint, null);
  assert.equal(chain.some((r) => r.runner === 'codex' || isCodexRung(r)), false);

  // xai / grok implementer skips the grok rung (same family) and keeps hydrogen first.
  const xaiChain = reviewerFallbackChain({ implementerFamily: 'xai' });
  assert.deepEqual(xaiChain.map((r) => r.key), ['hydrogen', 'agyclaude']);
  assert.equal(xaiChain.some((r) => r.key === 'grok'), false);
}));

test('(seat-fallback b) reviewer retreat for anthropic/agyclaude implementer picks hydrogen first', () => withEnv({ AUTOPILOT_PACE_FILE: MISSING_PACE }, () => {
  for (const imp of ['anthropic', 'agyclaude', 'claude-opus-5-5-medium']) {
    const first = selectReviewerFallback({ implementerFamily: imp });
    assert.equal(first.key, 'hydrogen');
    assert.equal(first.runner, 'agy');
    assert.equal(first.model, 'gemini-4-neon-high');
    const chain = reviewerFallbackChain({ implementerFamily: imp });
    assert.deepEqual(chain.map((r) => r.key), ['hydrogen', 'grok']);
    assert.equal(chain.some((r) => r.runner === 'codex'), false);
  }
}));

test('(seat-fallback c) unknown implementer family never assumes openai and drops barred reviewer rungs', () => withEnv({ AUTOPILOT_PACE_FILE: MISSING_PACE }, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-fb-infer-'));
  try {
    const emptyRuns = path.join(tmpDir, 'runs');
    fs.mkdirSync(emptyRuns, { recursive: true });
    const inferred = inferImplementerFamily({
      cwd: tmpDir,
      runsDir: emptyRuns,
      chainFile: path.join(tmpDir, 'missing-chain.json'),
      branchLedgerFile: path.join(tmpDir, 'missing-branches.jsonl'),
      diffFile: path.join(tmpDir, 'diff.patch'),
      branch: 'feat/unknown',
      env: {},
    });
    assert.equal(inferred.family, 'unknown');
    assert.equal(inferred.source, 'none');

    const chain = reviewerFallbackChain({ implementerFamily: inferred.family });
    assert.deepEqual(chain.map((r) => r.key), ['hydrogen', 'grok', 'agyclaude']);
    assert.equal(chain[0].model, 'gemini-4-neon-high');
    assert.equal(chain.some((r) => r.key === 'glm'), false);

    // Inference from runsDir when recorded: matches by branch/diff without defaulting to openai.
    const runsFile = path.join(emptyRuns, 'impl-run-1.manifest.json');
    fs.writeFileSync(runsFile, JSON.stringify({
      run_id: 'impl-run-1',
      role: 'implementer',
      branch: 'feat/glm-work',
      model: 'glm-5.3',
    }));
    const fromRuns = inferImplementerFamily({
      cwd: tmpDir,
      runsDir: emptyRuns,
      branch: 'feat/glm-work',
      env: {},
    });
    assert.equal(fromRuns.family, 'zhipu');
    assert.equal(fromRuns.source, 'runs_dir');

    // Inference from chainFile takes precedence cleanly.
    const chainFile = path.join(tmpDir, 'chain.json');
    fs.writeFileSync(chainFile, JSON.stringify({ implementer_family: 'anthropic' }));
    const fromChain = inferImplementerFamily({
      cwd: tmpDir,
      chainFile,
      runsDir: emptyRuns,
      branch: 'feat/glm-work',
      env: {},
    });
    assert.equal(fromChain.family, 'anthropic');
    assert.equal(fromChain.source, 'chain_file');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}));

test('(seat-fallback cn) reviewer fallback drops every barred Chinese-model rung', () => withEnv({ AUTOPILOT_PACE_FILE: MISSING_PACE }, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-fb-nocn-'));
  try {
    const rolesPath = path.join(tmpDir, 'roles.json');
    fs.writeFileSync(rolesPath, JSON.stringify({
      fallback: {
        reviewer: [
          { key: 'minimax', runner: 'cc-shim', endpoint: 'minimax', model: 'MiniMax-M3', effort: 'high', family: 'minimax' },
          { key: 'kimi', runner: 'kimi', model: 'kimi-code/k3', effort: 'high', family: 'moonshot' },
          { key: 'glm', runner: 'cc-shim', endpoint: 'glm', model: 'glm-5.3', effort: 'high', family: 'zhipu' },
          { key: 'grok', runner: 'grok', model: 'grok-4.7', effort: 'high', family: 'xai' },
        ],
      },
    }));
    const plan = reviewerFallbackPlan({
      rolesPath,
      pacePath: MISSING_PACE,
      implementerFamily: 'unknown',
    });
    assert.deepEqual(plan.chain.map((r) => r.key), ['grok']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}));

test('(seat-fallback d) unset on_engine_unavailable fails closed; explicit cloud-fallback still retreats', (t) => withEnv({ AUTOPILOT_PACE_FILE: MISSING_PACE }, () => {
  // The deepseek-flash rung is CN-gated to the allowlisted origins: a throwaway repo with
  // one keeps the chain deterministic on every host (task 01MASSMV6GZ231ZP3GB69SF3RZ).
  const allowlistedRepo = mkTestTmp('seat-fb-origin-');
  fs.writeFileSync(path.join(allowlistedRepo, '.git-keep'), '');
  spawnSync('git', ['-C', allowlistedRepo, 'init', '-q'], { stdio: 'ignore' });
  spawnSync('git', ['-C', allowlistedRepo, 'config', 'remote.origin.url', 'https://github.com/cookys/autopilot.git'], { stdio: 'ignore' });
  const chainOpts = { now: '2026-12-31', cwd: allowlistedRepo };
  const chainAll = implementerFallbackChain(chainOpts);
  assert.deepEqual(chainAll.map((r) => r.key), ['agyclaude', 'agy', 'grok', 'minimax', 'kimi', 'glm']);
  assert.equal(chainAll[0].model, 'claude-opus-5-5-medium');
  assert.equal(chainAll[1].model, 'gemini-helium-low');
  assert.equal(chainAll[2].key, 'grok');
  assert.equal(chainAll[2].runner, 'grok');
  assert.equal(chainAll[2].model, 'grok-4.7');
  assert.equal(chainAll[3].endpoint, 'minimax');

  const afterAgy = selectImplementerFallback({
    failedRunner: 'agy',
    failedModel: 'gemini-helium-low',
    cwd: allowlistedRepo,
  });
  assert.equal(afterAgy.key, 'agyclaude');
  assert.equal(afterAgy.runner, 'agy');
  assert.equal(afterAgy.model, 'claude-opus-5-5-medium');
  assert.equal(afterAgy.effort, 'high');
  assert.equal(afterAgy.family, 'anthropic');
  fs.rmSync(allowlistedRepo, { recursive: true, force: true });

  // The engine sub-cases need a usable local sandbox parent (a non-tmpfs directory with
  // no .git ancestor) that can actually hold a new directory: evaluateCandidate says
  // nothing about writability, and a read-only or missing /var/tmp in an isolated
  // sandbox throws EROFS/ENOENT at mkdtemp (task 01MASSMV6GZ231ZP3GB69SF3RZ). Each
  // candidate is qualified AND really created once; a candidate that fails moves to
  // the next one. The repo root's parent is a candidate too (the root itself carries a
  // .git, its parent often qualifies). Only when no candidate at all accepts a new
  // directory does the case skip — loudly, with every failure named, through t.skip.
  const { evaluateCandidate } = require('./lib/local-sandbox-parent.js');
  const repoRoot = path.join(__dirname, '..');
  const baseCandidates = ['/var/tmp', '/tmp', process.env.HOME, process.env.AUTOPILOT_LOCAL_SANDBOX_PARENT, path.dirname(repoRoot)]
    .filter((d) => typeof d === 'string' && d !== '');
  const tried = [];
  let sandboxRoot = null;
  for (const candidate of baseCandidates) {
    const verdict = evaluateCandidate(candidate);
    if (!verdict.ok) {
      tried.push(`${candidate}: ${verdict.reason}`);
      continue;
    }
    try {
      sandboxRoot = fs.mkdtempSync(path.join(verdict.base, 'seat-fb-d-'));
      break;
    } catch (err) {
      tried.push(`${verdict.base}: mkdir failed (${err && err.code ? err.code : err})`);
    }
  }
  if (!sandboxRoot) {
    t.skip(`no qualified base accepts a new directory (read-only/EROFS or missing everywhere): ${tried.join('; ')}`);
    return;
  }
  const prevSandboxParent = process.env.AUTOPILOT_LOCAL_SANDBOX_PARENT;
  process.env.AUTOPILOT_LOCAL_SANDBOX_PARENT = sandboxRoot;

  const flagOf = (argv, flag) => {
    if (!Array.isArray(argv)) return '';
    for (let i = 0; i < argv.length; i += 1) {
      if (argv[i] === flag && i + 1 < argv.length) return argv[i + 1];
      if (typeof argv[i] === 'string' && argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
    }
    return '';
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-fb-engine-'));
  try {
    const promptFile = path.join(tmpDir, 'prompt.txt');
    fs.writeFileSync(promptFile, 'implementer task\n');
    const base = '1111111111111111111111111111111111111111';

    // Case 1: local qwen endpoint unavailable with unset on_engine_unavailable -> agy/hydrogen first.
    const callsQwen = [];
    const engineQwen = new AutopilotEngine({
      clock: () => 1782864000000,
      implementationDispatcher(args) {
        callsQwen.push(args);
        return {
          error: null,
          status: 1,
          signal: null,
          stdout: '',
          stderr: '',
          parseError: null,
          result: {
            status: 'engine_unavailable',
            runner: callsQwen.length === 1 ? 'cc-shim' : 'agy',
            model: callsQwen.length === 1 ? 'Qwen3.8-27B-QUASAR-NVFP4' : 'gemini-4-hydrogen-high',
            commit: null,
            base,
            branch: 'feat/qwen-down',
            files_changed: 0,
            insertions: 0,
            deletions: 0,
            worktree: null,
            agent_log: null,
            error: 'engine unavailable (endpoint_unreachable): endpoint pre-probe qwen_local: refused',
          },
        };
      },
    });
    const outQwen = engineQwen.implementTask({
      promptFile,
      branch: 'feat/qwen-down',
      base,
      runId: 'run-fb-d1',
      implementationRound: 1,
      extraImplementationArgs: ['--endpoint', 'qwen_local'],
      roster: {
        implementer_engine: 'Qwen3.8-27B-QUASAR-NVFP4',
        implementer_effort: 'high',
        implementer_runner: 'cc-shim',
        implementer_endpoint: 'qwen_local',
      },
    });
    assert.equal(callsQwen.length, 1);
    assert.equal(outQwen.engine_unavailable.policy, 'ask');
    assert.equal(outQwen.engine_unavailable.action, 'escalate');
    assert.match(String(outQwen.implementation.error || ''), /engine unavailable \(endpoint_unreachable\)/);

    // Case 2: agy seat unavailable with unset policy -> retreats to grok (grok-4.7).
    const callsAgy = [];
    const engineAgy = new AutopilotEngine({
      clock: () => 1782864000000,
      implementationDispatcher(args) {
        callsAgy.push(args);
        return {
          error: null,
          status: 1,
          signal: null,
          stdout: '',
          stderr: '',
          parseError: null,
          result: {
            status: 'engine_unavailable',
            runner: 'agy',
            model: 'gemini-4-hydrogen-low',
            commit: null,
            base,
            branch: 'feat/agy-down',
            files_changed: 0,
            insertions: 0,
            deletions: 0,
            worktree: null,
            agent_log: null,
            error: 'engine unavailable (endpoint_busy): agy overloaded',
          },
        };
      },
    });
    engineAgy.implementTask({
      promptFile,
      branch: 'feat/agy-down',
      base,
      runId: 'run-fb-d2',
      implementationRound: 1,
      roster: {
        implementer_engine: 'gemini-4-hydrogen-low',
        implementer_effort: 'high',
        implementer_runner: 'agy',
      },
    });
    assert.equal(callsAgy.length, 1);

    // Case 3: explicit roster.on_engine_unavailable = 'ask' still escalates without retreating.
    const callsAsk = [];
    const engineAsk = new AutopilotEngine({
      clock: () => 1782864000000,
      implementationDispatcher(args) {
        callsAsk.push(args);
        return {
          error: null,
          status: 1,
          signal: null,
          stdout: '',
          stderr: '',
          parseError: null,
          result: {
            status: 'engine_unavailable',
            runner: 'cc-shim',
            model: 'Qwen3.8-27B-QUASAR-NVFP4',
            commit: null,
            base,
            branch: 'feat/explicit-ask',
            files_changed: 0,
            insertions: 0,
            deletions: 0,
            worktree: null,
            agent_log: null,
            error: 'engine unavailable (endpoint_unreachable): refused',
          },
        };
      },
    });
    const outAsk = engineAsk.implementTask({
      promptFile,
      branch: 'feat/explicit-ask',
      base,
      runId: 'run-fb-d3',
      implementationRound: 1,
      roster: {
        implementer_engine: 'Qwen3.8-27B-QUASAR-NVFP4',
        implementer_effort: 'high',
        implementer_runner: 'cc-shim',
        on_engine_unavailable: 'ask',
      },
    });
    assert.equal(callsAsk.length, 1);
    assert.equal(outAsk.engine_unavailable.policy, 'ask');
    assert.equal(outAsk.engine_unavailable.action, 'escalate');

    // Explicit roster cloud-fallback still retreats once.
    const callsFb = [];
    const engineFb = new AutopilotEngine({
      clock: () => 1782864000000,
      implementationDispatcher(args) {
        callsFb.push(args);
        const first = callsFb.length === 1;
        return {
          error: null,
          status: first ? 1 : 0,
          signal: null,
          stdout: '',
          stderr: '',
          parseError: null,
          result: first ? {
            status: 'engine_unavailable',
            runner: 'cc-shim',
            model: 'Qwen3.8-27B-QUASAR-NVFP4',
            commit: null,
            base,
            branch: 'feat/explicit-fb',
            files_changed: 0,
            insertions: 0,
            deletions: 0,
            worktree: null,
            agent_log: null,
            error: 'engine unavailable (endpoint_unreachable): refused',
          } : {
            status: 'committed', runner: 'agy', model: 'gemini-4-hydrogen-low', branch: 'feat/explicit-fb',
            base, commit: '2222222222222222222222222222222222222222',
            files_changed: 1, insertions: 1, deletions: 0, worktree: null, agent_log: null, error: null,
          },
        };
      },
    });
    const outFb = engineFb.implementTask({
      promptFile,
      branch: 'feat/explicit-fb',
      base,
      runId: 'run-fb-d4',
      implementationRound: 1,
      extraImplementationArgs: ['--endpoint', 'qwen_local'],
      roster: {
        implementer_engine: 'Qwen3.8-27B-QUASAR-NVFP4',
        implementer_effort: 'high',
        implementer_runner: 'cc-shim',
        implementer_endpoint: 'qwen_local',
        on_engine_unavailable: 'cloud-fallback',
      },
    });
    assert.equal(callsFb.length, 2);
    assert.equal(flagOf(callsFb[1], '--runner'), 'agy');
    assert.equal(outFb.status, 'committed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
    if (prevSandboxParent === undefined) delete process.env.AUTOPILOT_LOCAL_SANDBOX_PARENT;
    else process.env.AUTOPILOT_LOCAL_SANDBOX_PARENT = prevSandboxParent;
  }
}));

test('(seat-fallback e) codex never appears as a retreat target in reviewer or implementer chains', () => withEnv({ AUTOPILOT_PACE_FILE: MISSING_PACE }, () => {
  for (const fam of ['google', 'anthropic', 'zhipu', 'xai', 'openai', 'unknown', '']) {
    const rev = reviewerFallbackChain({ implementerFamily: fam });
    assert.equal(
      rev.some((r) => r.runner === 'codex' || r.key === 'codex' || r.endpoint === 'codex' || isCodexRung(r)),
      false,
      `codex leaked into reviewerFallbackChain for ${fam}`
    );
  }
  for (const failed of [
    {},
    { failedRunner: 'cc-shim', failedEndpoint: 'qwen_local', failedModel: 'Qwen3.8-27B-QUASAR-NVFP4' },
    { failedRunner: 'agy', failedModel: 'gemini-4-hydrogen-high' },
    { failedRunner: 'cc-shim', failedEndpoint: 'glm', failedModel: 'glm-5.3' },
  ]) {
    const imp = implementerFallbackChain(failed);
    assert.equal(
      imp.some((r) => r.runner === 'codex' || r.key === 'codex' || r.endpoint === 'codex' || isCodexRung(r)),
      false,
      'codex leaked into implementerFallbackChain'
    );
  }

  // Even a custom roles file injecting codex must have codex filtered out by seat-fallback.js.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-fb-nocodex-'));
  try {
    const customRoles = path.join(tmpDir, 'roles.json');
    fs.writeFileSync(customRoles, JSON.stringify({
      priority: { implementer: ['codex', 'agy', 'glm'] },
      fallback: {
        reviewer: [
          { key: 'codex', runner: 'codex', model: 'gpt-6.1-sol', effort: 'high', family: 'openai' },
          { key: 'hydrogen', runner: 'agy', model: 'gemini-4-hydrogen-high', effort: 'high', family: 'google' },
        ],
      },
      role_models: { implementer: { agy: 'gemini-4-hydrogen-high' } },
    }));
    const rev = reviewerFallbackChain({ rolesPath: customRoles, implementerFamily: 'unknown' });
    assert.deepEqual(rev.map((r) => r.runner), ['agy']);
    const imp = implementerFallbackChain({ rolesPath: customRoles, cwd: suiteRepoDir });
    assert.deepEqual(imp.map((r) => r.key), ['agy', 'glm']);
    assert.equal(formatRung(imp[0]), 'gemini-4-hydrogen-high/high@agy');
    assert.equal(normalizeFamily('agyclaude'), 'anthropic');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}));

// ---------------------------------------------------------------------------
// Low-quota warning demotion (PM 01M7AVE2 item 3)
// ---------------------------------------------------------------------------

test('(low 3a) quota score ranks codex then agyclaude; low_keys is diagnostic', () => {
  const withCodex = priorityPace([
    paceRow('agy', 45, 40),
    {
      pool: 'agyclaude(alias 2)',
      id: 'agyclaude-2',
      class: 'other',
      status: 'WARN_agyclaude_low',
      stale: false, hours_to_reset: 24,
      used_pct: 36,
      expected_pct: 40,
      left_pts: 4,
    },
    { pool: 'codex A', class: 'scarce', status: 'ok', stale: false, hours_to_reset: 24, used_pct: 20, expected_pct: 40 },
  ]);

  const resWithCodex = selectEngine({
    pace: withCodex,
    pools: loadPools(),
    roles: loadRoles(),
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    exclude: 'minimax,deepseek-flash,glm-go', // the paid subs outrank every reading; this pins the reading walk
  });
  assert.equal(resWithCodex.engine, 'codex');
  assert.equal(resWithCodex.selected_by, 'behind_pace');
  assert.equal(resWithCodex.over_pace, false);
  assert.deepEqual(resWithCodex.low_keys, []);
  assert.equal(resWithCodex.demoted_last_resort, undefined);

  // Without codex/grok, no non-low key is >= 0 slack -> agyclaude wins as last resort.
  const withoutCodexOrGrok = priorityPace([
    paceRow('agy', 45, 40),
    {
      pool: 'agyclaude(alias 2)',
      id: 'agyclaude-2',
      class: 'other',
      status: 'WARN_agyclaude_low',
      stale: false, hours_to_reset: 24,
      used_pct: 36,
      expected_pct: 40,
      left_pts: 4,
    },
  ]);

  const resLastResort = selectEngine({
    pace: withoutCodexOrGrok,
    pools: loadPools(),
    roles: loadRoles(),
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    exclude: 'minimax,deepseek-flash,glm-go',
  });
  assert.equal(resLastResort.engine, 'agy');
  assert.equal(resLastResort.demoted_last_resort, undefined);
  assert.deepEqual(resLastResort.low_keys, []);

  // The CLI uses quota score and preserves low_keys diagnostics.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-low-3a-'));
  try {
    const f1 = path.join(tmpDir, 'pace-codex.json');
    const f2 = path.join(tmpDir, 'pace-last-resort.json');
    fs.writeFileSync(f1, JSON.stringify(withCodex));
    fs.writeFileSync(f2, JSON.stringify(withoutCodexOrGrok));

    const r1 = cli(['--role', 'implementer', '--pace', f1, '--exclude', 'minimax,deepseek-flash,glm-go', '--json']);
    assert.equal(r1.status, 0, r1.stderr);
    const out1 = JSON.parse(r1.stdout);
    assert.equal(out1.engine, 'codex');
    assert.equal(out1.selected_by, 'behind_pace');
    assert.deepEqual(out1.low_keys, []);
    assert.equal(out1.demoted_last_resort, undefined);

    const r2 = cli(['--role', 'implementer', '--pace', f2, '--exclude', 'minimax,deepseek-flash,glm-go', '--json']);
    assert.equal(r2.status, 0, r2.stderr);
    const out2 = JSON.parse(r2.stdout);
    assert.equal(out2.engine, 'agy');
    assert.equal(out2.demoted_last_resort, undefined);
    assert.deepEqual(out2.low_keys, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('quota score supersedes legacy WARN low demotion; low_keys remains diagnostic', () => {
  const res = selectEngine({ pace: priorityPace([
    paceRow('agy', 10, 40, { status: 'WARN_agy_low' }), paceRow('glm', 38, 40),
  ]), role: 'implementer', checkEndpoint: allEndpointsReady, exclude: 'minimax,deepseek-flash,glm-go' });
  assert.equal(res.engine, 'agy');
  assert.equal(res.selected_by, 'behind_pace');
  assert.deepEqual(res.low_keys, ['agy']);
});

test('(seat-fallback f / 3c) pace demotion moves low rungs behind non-low rungs and records fallback.demoted only when order changed', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-fb-low-'));
  try {
    // 1. google implementer + GLM unavailable + agyclaude low -> grok (not low) stays ahead of agyclaude; order unchanged -> demoted [].
    const agyclaudeLowPace = path.join(tmpDir, 'pace-agyclaude-low.json');
    fs.writeFileSync(agyclaudeLowPace, JSON.stringify(priorityPace([
      {
        pool: 'agyclaude(alias 2)',
        id: 'agyclaude-2',
        class: 'other',
        status: 'WARN_agyclaude_low',
        stale: false, hours_to_reset: 24,
        used_pct: 90,
        expected_pct: 40,
        left_pts: 3,
      },
    ])));
    const planGoogleLastResort = reviewerFallbackPlan({
      implementerFamily: 'google',
      excludeKeys: ['glm'],
      pacePath: agyclaudeLowPace,
    });
    assert.deepEqual(planGoogleLastResort.chain.map((r) => r.key), ['grok', 'agyclaude']);
    assert.deepEqual(planGoogleLastResort.demoted, []);

    const recNoReorder = buildFallbackRecord({
      from: 'Qwen3.8-27B@anthropic-compatible#qwen_local',
      to: formatRung(planGoogleLastResort.chain[0]),
      reason: 'endpoint_busy',
      demoted: planGoogleLastResort.demoted,
    });
    assert.equal(recNoReorder.reason, 'endpoint_busy');
    assert.equal(Object.prototype.hasOwnProperty.call(recNoReorder, 'demoted'), false);

    // 2. hydrogen low + zhipu implementer -> grok and agyclaude before hydrogen, demoted: ['hydrogen'].
    const hydrogenLowPace = path.join(tmpDir, 'pace-hydrogen-low.json');
    fs.writeFileSync(hydrogenLowPace, JSON.stringify(priorityPace([
      paceRow('hydrogen', 92, 40, { status: 'WARN_hydrogen_low', left_pts: 2 }),
      paceRow('agyclaude', 20, 40),
    ])));
    const planZhipu = reviewerFallbackPlan({
      implementerFamily: 'zhipu',
      pacePath: hydrogenLowPace,
    });
    assert.deepEqual(planZhipu.chain.map((r) => r.key), ['grok', 'agyclaude', 'hydrogen']);
    assert.deepEqual(planZhipu.demoted, ['hydrogen']);

    // Shared agy quota (WARN_agy_low) also demotes hydrogen behind grok and agyclaude.
    const agyLowPace = path.join(tmpDir, 'pace-agy-low.json');
    fs.writeFileSync(agyLowPace, JSON.stringify(priorityPace([
      paceRow('agy', 92, 40, { status: 'WARN_agy_low', left_pts: 2 }),
      paceRow('glm', 20, 40),
      paceRow('agyclaude', 25, 40),
    ])));
    const planZhipuViaAgy = reviewerFallbackPlan({
      implementerFamily: 'zhipu',
      pacePath: agyLowPace,
    });
    assert.deepEqual(planZhipuViaAgy.chain.map((r) => r.key), ['grok', 'agyclaude', 'hydrogen']);
    assert.deepEqual(planZhipuViaAgy.demoted, ['hydrogen']);

    const recDemoted = buildFallbackRecord({
      from: 'Qwen3.8-27B@anthropic-compatible#qwen_local',
      to: formatRung(planZhipu.chain[0]),
      reason: 'endpoint_busy',
      demoted: planZhipu.demoted,
    });
    assert.equal(recDemoted.reason, 'endpoint_busy');
    assert.deepEqual(recDemoted.demoted, ['hydrogen']);

    // 3. Implementer walk with agy low moves agy behind grok, glm and agyclaude.
    const implRepo = allowlistedRepoDir();
    const implPlan = implementerFallbackPlan({ pacePath: agyLowPace, now: '2026-12-31', cwd: implRepo });
    assert.deepEqual(implPlan.chain.map((r) => r.key), ['agyclaude', 'grok', 'minimax', 'kimi', 'glm', 'agy']);
    assert.deepEqual(implPlan.demoted, ['agy']);

    // 4. CLI supports --pace and AUTOPILOT_PACE_FILE.
    const cliFlag = spawnSync(process.execPath, [
      SEAT_FALLBACK_CLI, 'reviewer', '--implementer-family', 'zhipu', '--pace', hydrogenLowPace, '--all',
    ], { encoding: 'utf8', env: { ...process.env } });
    assert.equal(cliFlag.status, 0, cliFlag.stderr);
    assert.deepEqual(JSON.parse(cliFlag.stdout).map((r) => r.key), ['grok', 'agyclaude', 'hydrogen']);

    const cliEnv = spawnSync(process.execPath, [
      SEAT_FALLBACK_CLI, 'implementer', '--all',
    ], { encoding: 'utf8', env: { ...process.env, AUTOPILOT_PACE_FILE: agyLowPace, AUTOPILOT_NOW: '2026-12-31T00:00:00.000Z' }, cwd: implRepo });
    assert.equal(cliEnv.status, 0, cliEnv.stderr);
    assert.deepEqual(JSON.parse(cliEnv.stdout).map((r) => r.key), ['agyclaude', 'grok', 'minimax', 'kimi', 'glm', 'agy']);
    fs.rmSync(implRepo, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('(seat-fallback g / 3d) missing or unreadable pace file leaves fallback order unchanged', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-fb-nopace-'));
  const implRepo = allowlistedRepoDir();
  try {
    const missing = path.join(tmpDir, 'does-not-exist.json');
    const badJson = path.join(tmpDir, 'not-json.json');
    fs.writeFileSync(badJson, '{ broken json');

    for (const pacePath of [missing, badJson]) {
      const revZhipu = reviewerFallbackPlan({ implementerFamily: 'zhipu', pacePath });
      assert.deepEqual(revZhipu.chain.map((r) => r.key), ['hydrogen', 'grok', 'agyclaude']);
      assert.deepEqual(revZhipu.demoted, []);

      const revGoogle = reviewerFallbackPlan({ implementerFamily: 'google', pacePath });
      assert.deepEqual(revGoogle.chain.map((r) => r.key), ['grok', 'agyclaude']);
      assert.deepEqual(revGoogle.demoted, []);

      const imp = implementerFallbackPlan({ pacePath, now: '2026-12-31', cwd: implRepo });
      assert.deepEqual(imp.chain.map((r) => r.key), ['agyclaude', 'agy', 'grok', 'minimax', 'kimi', 'glm']);
      assert.deepEqual(imp.demoted, []);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(implRepo, { recursive: true, force: true });
  }
});

test('(seat-fallback zdr) on 2027-01-01 UTC the implementer chain omits deepseek-flash', () => {
  const chain = implementerFallbackChain({ now: '2027-01-01' });
  assert.equal(chain.map((r) => r.key).includes('deepseek-flash'), false);
});

// PM addendum 2: a kimi Highspeed variant burns 3x Coding Plan quota; no kimi id with "highspeed" may sit in a
// reviewer/implementer list, the live roster or the pool table.
test('no kimi highspeed model id in the live roster, implementer/reviewer lists or noncq pools', () => {
  const fsx = require('fs');
  const pathx = require('path');
  const root = pathx.join(__dirname, '..');
  const roster = fsx.readFileSync(pathx.join(root, '.claude', 'review-loop-config.md'), 'utf8');
  const kimiLines = roster.split('\n').filter((l) => /kimi/i.test(l));
  assert.ok(kimiLines.length >= 1, 'the live roster names kimi (as a disabled note)');
  // PM addendum 3: no highspeed id, no K3.1 Pro, no bare 1M k3 (k3-256k is the only k3 spelling allowed).
  for (const l of kimiLines) assert.doesNotMatch(l, /highspeed|k3\.1-pro|kimi-code[\/-]k3(?!-256k)/i, l);
  const pools = fsx.readFileSync(pathx.join(root, 'scripts', 'lib', 'noncq-pools.json'), 'utf8');
  for (const p of Object.values(JSON.parse(pools))) {
    if (/kimi/i.test(JSON.stringify(p))) assert.doesNotMatch(JSON.stringify(p), /highspeed|k3\.1-pro/i);
  }
});

test('routing-table pace _disabled: emptied by 01MASSMV6GZ231ZP3GB69SF3RZ, a listed key is still honoured', () => {
  const pace = priorityPace([paceRow('minimax', 5, 60)]);
  const pools = loadPools();
  const stock = loadRoles();
  // minimax / minimax-m4 / opencode / cursor all left the list: minimax and minimax-m4
  // returned as paid subscriptions, cursor is gated by its broker observation, the
  // opencode-go deepseek seat by the CN gate.
  assert.deepEqual(stock._disabled, []);
  const roles = { ...stock, implementer: [...stock.implementer, 'minimax'] };
  const run = (r) => { try { return selectEngine({ pace, pools, roles: r, role: 'implementer', checkEndpoint: allEndpointsReady, exclude: 'glm-go' }); } catch (e) { return { error: e.code || e.message }; } };
  const on = run({ ...roles, _disabled: [] });
  assert.equal(on.engine, 'minimax', JSON.stringify(on));
  const off = run({ ...roles, _disabled: ['minimax'] });
  assert.notEqual(off.engine, 'minimax', JSON.stringify(off));
});

// ---- DeepSeek restricted reviewer seat (PM 01M7EETN): cn_gate pool in routing-table.json (pace) -------------------
const dsPace = (rows) => ({
  schema: 'capacity.pace/1',
  generated_at: '2026-11-15T01:00:00Z',
  rows: rows || [{ pool: 'agy', class: 'other', stale: false, hours_to_reset: 24, used_pct: 10, expected_pct: 20 }],
});
const DS_IN_WINDOW = new Date('2026-11-15T02:00:00Z'); // 10:00 Taipei
const DS_OUT_WINDOW = new Date('2026-11-15T05:00:00Z'); // 13:00 Taipei
// Default seam file lists the in-window clock's Taipei date, so the existing
// deepseek cases stay on "date listed" once available_dates_file is set.
const dsSeamDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-seam-default-'));
const dsSeamFile = path.join(dsSeamDir, 'days.txt');
fs.writeFileSync(dsSeamFile, '# listed\n\n2026-11-15\n');
const dsSeamEnv = { ...testTask, HOME: dsSeamDir, AUTOPILOT_DS_SEAM_DAYS_FILE: dsSeamFile };
const dsSelect = (extra) => selectEngine({
  pace: dsPace(extra && extra.rows),
  role: 'reviewer',
  qualified: undefined,
  checkEndpoint: allEndpointsReady,
  env: dsSeamEnv,
  ...extra,
  // Use the gate test seam only for unrelated pace-selection fixture checks.
  env: { ...testTask, AUTOPILOT_TEST_CN_GATE_OFF: '1', ...(extra?.env || dsSeamEnv) },
  // only the deepseek seat is under test: take the other pools out of the walk unless the case wants them
});
const dsRolesDated = (fileOrNull) => {
  const roles = loadRoles();
  const deepseek = { ...roles.pools.deepseek };
  if (fileOrNull === null) delete deepseek.available_dates_file;
  else deepseek.available_dates_file = fileOrNull;
  // Deepseek-gate tests pin the gate, not the zai paid seat (01MB3F41ZC13C0WNHN7XPHD1HY).
  const paid = roles.paid_subscriptions ? { ...roles.paid_subscriptions } : undefined;
  if (paid) delete paid.zai;
  return { ...roles, pools: { ...roles.pools, deepseek }, paid_subscriptions: paid };
};
const DS_OTHERS = ['glm', 'codex', 'grok', 'agyclaude'];
const dsCandidate = (res) => res.candidates.find((c) => c.engine === 'deepseek');

test('(deepseek 1) deepseek is classified Chinese-family, seat pool is cn_gate', () => {
  assert.equal(isChineseFamily('deepseek'), true);
  for (const f of ['zhipu', 'alibaba', 'moonshot', 'minimax', 'meituan']) assert.equal(isChineseFamily(f), true, f);
  for (const f of ['google', 'openai', 'anthropic', 'xai', 'unknown', undefined]) assert.equal(isChineseFamily(f), false, String(f));
  const pool = loadRoles().pools.deepseek;
  assert.equal(pool.cn_gate, true);
  assert.equal(pool.family, 'deepseek');
  assert.equal(isChineseFamily(pool.family), true);
  assert.deepEqual(pool.available_window, { tz: 'Asia/Taipei', start: '09:00', end: '12:45' });
  assert.equal(pool.available_dates_file, '~/.config/autopilot/ds-seam-days.txt');
  assert.match(pool.available_dates_why, /Delete this key when the recovery line ends/);
  assert.match(loadRoles()._why, /available_dates_file/);
});

test('(deepseek 2) without --scope mechanical the seat is skipped and says why (01MB3F41ZC13C0WNHN7XPHD1HY)', () => {
  const res = dsSelect({ now: DS_IN_WINDOW });
  assert.deepEqual(dsCandidate(res), { engine: 'deepseek', reason: 'cn_gate_scope' });
  assert.notEqual(res.engine, 'deepseek');
});

test('(deepseek 3) mechanical scope inside the window with a non-Chinese pair: candidate, pair reported', () => {
  const res = dsSelect({ scope: 'mechanical', now: DS_IN_WINDOW, exclude: ['glm', 'codex', 'grok', 'agyclaude'] });
  // agy stays eligible (the pair); deepseek ranks behind it (slack 0 vs +10) and is listed as a candidate
  assert.equal(res.engine, 'agy');
  assert.deepEqual(dsCandidate(res), { engine: 'deepseek', pool: 'deepseek', slack_pts: 0 });
});

test('(deepseek 4) outside 09:00-12:45 Asia/Taipei the seat is skipped with reason outside_window', () => {
  const res = dsSelect({ scope: 'mechanical', now: DS_OUT_WINDOW });
  assert.deepEqual(dsCandidate(res), { engine: 'deepseek', reason: 'outside_window' });
  assert.equal(inAvailableWindow({ tz: 'Asia/Taipei', start: '09:00', end: '12:45' }, new Date('2026-11-15T00:59:00Z')), false); // 08:59
  assert.equal(inAvailableWindow({ tz: 'Asia/Taipei', start: '09:00', end: '12:45' }, new Date('2026-11-15T01:00:00Z')), true); // 09:00
  assert.equal(inAvailableWindow({ tz: 'Asia/Taipei', start: '09:00', end: '12:45' }, new Date('2026-11-15T04:44:00Z')), true); // 12:44
  assert.equal(inAvailableWindow({ tz: 'Asia/Taipei', start: '09:00', end: '12:45' }, new Date('2026-11-15T04:45:00Z')), false); // 12:45
});

test('(deepseek 5) offline (probe not ok) -> endpoint_not_ready, never waited for; the probe gets the pool entry', () => {
  let probed = null;
  const res = dsSelect({
    scope: 'mechanical',
    now: DS_IN_WINDOW,
    checkEndpoint: (ep, entry) => { if (ep === 'deepseek') { probed = entry; return false; } return true; },
  });
  assert.deepEqual(dsCandidate(res), { engine: 'deepseek', reason: 'endpoint_not_ready' });
  assert.equal(probed.probe_model, 'deepseek-v4.1-flash');
  assert.notEqual(res.engine, 'deepseek');
});

test('(deepseek 6) never the sole reviewer: with no non-Chinese key to pair, it is dropped (no_non_cn_pair)', () => {
  // only the deepseek seat and a Chinese-family seat (glm, zhipu pool has no family field -> keep it explicit) are left
  const res = dsSelect({
    scope: 'mechanical',
    now: DS_IN_WINDOW,
    exclude: ['agy', 'codex', 'grok', 'agyclaude'],
    rows: [{ pool: 'glm', class: 'other', stale: false, hours_to_reset: 24, used_pct: 10, expected_pct: 20 }],
  });
  assert.deepEqual(dsCandidate(res), { engine: 'deepseek', reason: 'no_non_cn_pair' });
  assert.notEqual(res.engine, 'deepseek');
  // with the pair present (agy) and deepseek the priority pick, it is chosen and reports its pair
  const roles = loadRoles();
  const only = { ...roles, priority: { ...roles.priority, reviewer: ['deepseek'] } };
  const paired = selectEngine({
    pace: dsPace([...dsPace().rows, { pool: 'deepseek', class: 'other', stale: false, used_pct: 0, expected_pct: 0, hours_to_reset: 1 }]), pools: loadPools(), roles: only, role: 'reviewer', scope: 'mechanical', now: DS_IN_WINDOW,
    checkEndpoint: allEndpointsReady, exclude: ['glm', 'codex', 'grok', 'agyclaude'], env: { ...dsSeamEnv, AUTOPILOT_TEST_CN_GATE_OFF: '1' },
  });
  assert.equal(paired.engine, 'deepseek');
  assert.deepEqual(paired.cn_gate, { scope: 'mechanical', never_sole: true, pair_with: 'agy' });
});

test('(deepseek 7) listed seam day inside the window: deepseek stays selectable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-seam-in-'));
  try {
    const file = path.join(dir, 'days.txt');
    fs.writeFileSync(file, '# comment\n\n2026-11-16\n2026-11-17\n');
    const res = dsSelect({
      scope: 'mechanical',
      now: new Date('2026-11-16T10:00:00+08:00'),
      roles: dsRolesDated(file),
      env: { HOME: dir },
      exclude: DS_OTHERS,
    });
    assert.equal(res.engine, 'agy');
    assert.deepEqual(dsCandidate(res), { engine: 'deepseek', pool: 'deepseek', slack_pts: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(deepseek 8) inside the window but not a listed seam day: not_seam_day, next reviewer, exit 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-seam-out-'));
  try {
    const file = path.join(dir, 'days.txt');
    fs.writeFileSync(file, '# comment\n\n2026-11-16\n2026-11-17\n');
    const now = new Date('2026-11-18T10:00:00+08:00');
    const res = dsSelect({
      scope: 'mechanical',
      now,
      roles: dsRolesDated(file),
      env: { HOME: dir },
      exclude: DS_OTHERS,
    });
    assert.deepEqual(dsCandidate(res), { engine: 'deepseek', reason: 'not_seam_day' });
    assert.equal(res.engine, 'agy');

    const rolesPath = path.join(dir, 'routing-table.json#pace');
    const pacePath = path.join(dir, 'pace.json');
    fs.writeFileSync(rolesPath, JSON.stringify(dsRolesDated(file)));
    fs.writeFileSync(pacePath, JSON.stringify(dsPace()));
    const cliRes = cli([
      '--role', 'reviewer', '--scope', 'mechanical', '--now', '2026-11-18T10:00:00+08:00', '--pace', pacePath,
    ], {
      AUTOPILOT_PACE_ROLES: rolesPath,
      AUTOPILOT_DS_SEAM_DAYS_FILE: file,
      AUTOPILOT_ENDPOINT_DEEPSEEK_URL: '',
      AUTOPILOT_ENDPOINT_DEEPSEEK_TOKEN: '',
      HOME: dir,
    });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const body = JSON.parse(cliRes.stdout);
    assert.equal(body.engine, 'agy');
    assert.deepEqual(dsCandidate(body), { engine: 'deepseek', reason: 'not_seam_day' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(deepseek 9) absent available_dates_file keeps today behaviour even when the seam file would block', () => {
  const missing = path.join(dsSeamDir, 'no-such-days.txt');
  const res = dsSelect({
    scope: 'mechanical',
    now: DS_IN_WINDOW,
    roles: dsRolesDated(null),
    env: { HOME: dsSeamDir, AUTOPILOT_DS_SEAM_DAYS_FILE: missing },
    exclude: DS_OTHERS,
  });
  assert.equal(res.engine, 'agy');
  assert.deepEqual(dsCandidate(res), { engine: 'deepseek', pool: 'deepseek', slack_pts: 0 });
});

test('(deepseek 10) a non YYYY-MM-DD line fails closed with bad_available_dates; another reviewer is chosen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-seam-bad-'));
  try {
    const file = path.join(dir, 'days.txt');
    fs.writeFileSync(file, '2026-11-15\n2026-02-31\n');
    const res = dsSelect({
      scope: 'mechanical',
      now: DS_IN_WINDOW,
      roles: dsRolesDated(file),
      env: { HOME: dir },
      exclude: DS_OTHERS,
    });
    assert.deepEqual(dsCandidate(res), { engine: 'deepseek', reason: 'bad_available_dates' });
    assert.equal(res.engine, 'agy');

    const rolesPath = path.join(dir, 'routing-table.json#pace');
    const pacePath = path.join(dir, 'pace.json');
    fs.writeFileSync(rolesPath, JSON.stringify(dsRolesDated(file)));
    fs.writeFileSync(pacePath, JSON.stringify(dsPace()));
    const cliRes = cli([
      '--role', 'reviewer', '--scope', 'mechanical', '--now', '2026-11-15T10:00:00+08:00', '--pace', pacePath,
    ], {
      AUTOPILOT_PACE_ROLES: rolesPath,
      HOME: dir,
      AUTOPILOT_ENDPOINT_DEEPSEEK_URL: '',
      AUTOPILOT_ENDPOINT_DEEPSEEK_TOKEN: '',
    });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const body = JSON.parse(cliRes.stdout);
    assert.equal(body.engine, 'agy');
    assert.deepEqual(dsCandidate(body), { engine: 'deepseek', reason: 'bad_available_dates' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(deepseek 11) missing seam-days file: seam_days_unreadable; another reviewer is chosen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-seam-gone-'));
  try {
    const file = path.join(dir, 'missing.txt');
    const res = dsSelect({
      scope: 'mechanical',
      now: DS_IN_WINDOW,
      roles: dsRolesDated(file),
      env: { HOME: dir },
      exclude: DS_OTHERS,
    });
    assert.deepEqual(dsCandidate(res), { engine: 'deepseek', reason: 'seam_days_unreadable' });
    assert.equal(res.engine, 'agy');

    const rolesPath = path.join(dir, 'routing-table.json#pace');
    const pacePath = path.join(dir, 'pace.json');
    fs.writeFileSync(rolesPath, JSON.stringify(dsRolesDated(file)));
    fs.writeFileSync(pacePath, JSON.stringify(dsPace()));
    const cliRes = cli([
      '--role', 'reviewer', '--scope', 'mechanical', '--now', '2026-11-15T10:00:00+08:00', '--pace', pacePath,
    ], {
      AUTOPILOT_PACE_ROLES: rolesPath,
      HOME: dir,
      AUTOPILOT_ENDPOINT_DEEPSEEK_URL: '',
      AUTOPILOT_ENDPOINT_DEEPSEEK_TOKEN: '',
    });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const body = JSON.parse(cliRes.stdout);
    assert.equal(body.engine, 'agy');
    assert.deepEqual(dsCandidate(body), { engine: 'deepseek', reason: 'seam_days_unreadable' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(deepseek 12) ~ expands to HOME and the file is read again at each pick', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-seam-home-'));
  try {
    const file = path.join(home, '.config', 'autopilot', 'ds-seam-days.txt');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '2026-11-15\n');
    const pick = () => dsSelect({
      scope: 'mechanical',
      now: DS_IN_WINDOW,
      roles: dsRolesDated('~/.config/autopilot/ds-seam-days.txt'),
      env: { HOME: home },
      exclude: DS_OTHERS,
    });
    assert.deepEqual(dsCandidate(pick()), { engine: 'deepseek', pool: 'deepseek', slack_pts: 0 });
    fs.writeFileSync(file, '2026-11-16\n');
    assert.deepEqual(dsCandidate(pick()), { engine: 'deepseek', reason: 'not_seam_day' });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('(deepseek 13) AUTOPILOT_DS_SEAM_DAYS_FILE overrides available_dates_file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-seam-over-'));
  try {
    const configured = path.join(dir, 'configured.txt');
    const override = path.join(dir, 'override.txt');
    fs.writeFileSync(configured, '2026-11-15\n');
    fs.writeFileSync(override, '2026-11-16\n');
    const res = dsSelect({
      scope: 'mechanical',
      now: DS_IN_WINDOW,
      roles: dsRolesDated(configured),
      env: { HOME: dir, AUTOPILOT_DS_SEAM_DAYS_FILE: override },
      exclude: DS_OTHERS,
    });
    assert.deepEqual(dsCandidate(res), { engine: 'deepseek', reason: 'not_seam_day' });
    assert.equal(res.engine, 'agy');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(deepseek 14) outside the window stays outside_window even when the seam file is missing or the date is absent', () => {
  const missing = dsSelect({
    scope: 'mechanical',
    now: DS_OUT_WINDOW,
    roles: dsRolesDated(path.join(dsSeamDir, 'definitely-missing.txt')),
    env: { HOME: dsSeamDir },
    exclude: DS_OTHERS,
  });
  assert.deepEqual(dsCandidate(missing), { engine: 'deepseek', reason: 'outside_window' });

  const otherDay = path.join(dsSeamDir, 'other-day.txt');
  fs.writeFileSync(otherDay, '2026-11-16\n');
  const unlisted = dsSelect({
    scope: 'mechanical',
    now: DS_OUT_WINDOW,
    roles: dsRolesDated(otherDay),
    env: { HOME: dsSeamDir },
    exclude: DS_OTHERS,
  });
  assert.deepEqual(dsCandidate(unlisted), { engine: 'deepseek', reason: 'outside_window' });
});

// PM 01M7K384: quota score replaces the habitual priority walk.
test('quota ranking: reviewer picks codex at 13 over agy at 43 and grok at 93', () => {
  const result = selectEngine({ pace: readFixture('quota-default.json'), role: 'reviewer', checkEndpoint: allEndpointsReady });
  assert.equal(result.engine, 'codex');
});
test('quota ranking: equal remaining quota prefers the sooner reset', () => {
  const pace = readFixture('quota-default.json');
  pace.rows = pace.rows.filter(r => r.pool !== 'grok-cli');
  pace.rows.forEach(r => { r.used_pct = 40; });
  const result = selectEngine({ pace, role: 'reviewer', checkEndpoint: allEndpointsReady });
  assert.equal(result.engine, 'codex');
});

test('quota ceiling: 100 inclusive, configurable, and reported before ranking', () => {
  const pace = readFixture('quota-default.json');
  const run = (roles = loadRoles()) => selectEngine({ pace, roles, role: 'reviewer', checkEndpoint: allEndpointsReady });
  assert.equal(run().candidates.find(c => c.engine === 'grok').reason, undefined);
  pace.rows = [pace.rows[0]];
  pace.rows[0].used_pct = 100;
  assert.equal(run().engine, null);
  pace.rows[0].expected_pct = null;
  assert.equal(run().candidates.find(c => c.engine === 'grok').reason, 'over_ceiling');
  pace.rows[0].expected_pct = 60;
  pace.rows[0].used_pct = 85;
  assert.equal(run({ ...loadRoles(), PACE_CEILING_PCT: 90 }).engine, 'grok');
});

test('quota stale: recent codex loses to every fresh row but beats over-ceiling grok', () => {
  const pace = readFixture('quota-default.json');
  const now = new Date('2026-11-17T00:00:00Z');
  const codex = pace.rows.find(r => r.pool === 'codex A');
  codex.stale = true;
  pace.rows[0].used_pct = 70;
  pace.rows[0].hours_to_reset = 100;
  const run = () => selectEngine({ pace, now, role: 'reviewer', checkEndpoint: allEndpointsReady });
  assert.equal(run().engine, 'agy');
  pace.rows = pace.rows.filter(r => r.pool !== 'agy');
  pace.rows[0].used_pct = 100;
  assert.equal(run().engine, 'codex');
  assert.equal(run().status, 'stale_recent');
  for (const patch of [{ seen_at: '2026-11-15T23:59:59Z' }, { seen_at: null }, { reset_at: '2026-11-16T00:00:00Z' }, { used_pct: null }, { seen_at: '2026-11-17T00:00:01Z' }]) {
    const saved = { ...codex };
    Object.assign(codex, patch);
    assert.equal(run().engine, null, JSON.stringify(patch));
    Object.assign(codex, saved);
  }
  codex.expected_pct = null; // score needs usage and reset; slack is only a tie-breaker
  assert.equal(run().engine, 'codex');
  codex.seen_at = '2026-11-16T00:00:00Z'; // inclusive 24-hour boundary
  assert.equal(run().engine, 'codex');
});

test('quota gates: endpoint readiness, qualification and disabled keys precede ranking', () => {
  const pace = readFixture('quota-default.json');
  pace.rows.push({ ...pace.rows[0], pool: 'glm', used_pct: 0, hours_to_reset: 1 });
  const run = (extra = {}) => selectEngine({ pace, role: 'reviewer', env: { AUTOPILOT_TEST_CN_GATE_OFF: '1' },
    checkEndpoint: () => false, ...extra });
  assert.equal(run().engine, 'codex');
  assert.equal(run().candidates.find(c => c.engine === 'glm').reason, 'endpoint_not_ready');
  // Endpoint failures are recorded before quota ranking.
  const revSmall = selectEngine({
    pace, role: 'reviewer', scope: 'mechanical', now: DS_IN_WINDOW,
    env: { ...dsSeamEnv, AUTOPILOT_TEST_CN_GATE_OFF: '1' },
    checkEndpoint: (ep) => ep !== 'glm' && ep !== 'deepseek',
  });
  assert.equal(revSmall.candidates.find(c => c.engine === 'glm').reason, 'endpoint_not_ready');
  assert.equal(revSmall.candidates.find(c => c.engine === 'deepseek').reason, 'endpoint_not_ready');
  assert.equal(run({ roles: { ...loadRoles(), _disabled: ['codex'] } }).engine, 'agy');
  const qualified = { schema: QUALIFIED_SCHEMA, rows: [
    { runner: 'codex', engine: 'gpt-6.1-terra', role: 'reviewer', result: 'fail' },
    { runner: 'agy', engine: 'gemini-4-neon-high', role: 'reviewer', result: 'pass' },
  ] };
  assert.equal(run({ qualified }).engine, 'agy');
});

test('quota caller pin: broken qualification data cannot veto a named runner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-named-'));
  try {
    const qualified = path.join(dir, 'qualified.json');
    fs.writeFileSync(qualified, '{broken');
    const pace = readFixture('quota-default.json');
    pace.rows[0].used_pct = 100;
    const pacePath = path.join(dir, 'pace.json');
    fs.writeFileSync(pacePath, JSON.stringify(pace));
    const r = cli(['--role', 'reviewer', '--dispatch', '--pace', pacePath,
      '--qualified', qualified, '--named-runner', 'grok', '--named-model', 'grok-4.7']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /named by caller, dispatching anyway/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('quota review: every comma-separated implementer family is excluded before ranking', () => {
  const pace = readFixture('quota-default.json');
  pace.rows[0].used_pct = 70;
  const result = selectEngine({ pace, role: 'reviewer', excludeFamily: 'openai, google', checkEndpoint: allEndpointsReady });
  assert.equal(result.engine, 'grok');
  for (const engine of ['codex', 'agy']) assert.equal(result.candidates.find(c => c.engine === engine).reason, 'same_family');
});

test('cc-shim named pool matching: --named-endpoint isolates pools and runner-only fallback requires single key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-ccshim-'));
  try {
    const pace = readFixture('quota-default.json');
    pace.rows.push(
      { pool: 'glm', class: 'other', used_pct: 100, expected_pct: 60, stale: false, hours_to_reset: 12, reset_at: '2026-11-17T12:00:00.000Z', seen_at: '2026-11-16T23:00:00Z', status: 'ok' },
      { pool: 'minimax', class: 'other', used_pct: 0, expected_pct: 60, stale: false, hours_to_reset: 12, reset_at: '2026-11-17T12:00:00.000Z', seen_at: '2026-11-16T23:00:00Z', status: 'ok' },
    );
    const pacePath = path.join(dir, 'pace.json');
    fs.writeFileSync(pacePath, JSON.stringify(pace));

    // Direction 1: cc-shim + glm endpoint while glm at 100% and minimax 0% must still warn about glm.
    // (--exclude keeps the free-slot paid subs out of the alternative text: this test pins the warning.)
    for (const extra of [
      ['--named-runner', 'cc-shim', '--named-endpoint', 'glm'],
      ['--named-endpoint', 'glm'],
      ['--named-runner', 'cc-shim', '--named-model', 'glm-5.3', '--named-endpoint', 'glm'],
    ]) {
      const r = cli(['--role', 'implementer', '--dispatch', '--pace', pacePath, '--exclude', 'minimax,deepseek-flash,glm-go', ...extra]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /pace: glm is at 100% of its 7-day window.*named by caller, dispatching anyway — codex has 87% left/);
    }

    // Direction 2: naming minimax while glm at 100% must not warn about glm.
    for (const extra of [
      ['--named-runner', 'cc-shim', '--named-model', 'MiniMax-M3.1-Flash'],
      ['--named-runner', 'cc-shim', '--named-endpoint', 'minimax'],
      ['--named-runner', 'cc-shim', '--named-model', 'MiniMax-M3.1-Flash', '--named-endpoint', 'minimax'],
      ['--named-runner', 'cc-shim', '--named-endpoint', 'qwen_local'],
      ['--named-runner', 'cc-shim'],
    ]) {
      const r = cli(['--role', 'implementer', '--dispatch', '--pace', pacePath, ...extra]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
      assert.equal(r.stderr, '', `expected no warning for ${extra.join(' ')}`);
    }

    // Single-key runner fallback still works for grok and codex, not multi-key agy.
    pace.rows.find(r => r.pool === 'grok-cli').used_pct = 100;
    fs.writeFileSync(pacePath, JSON.stringify(pace));
    const grokDiffModel = cli(['--role', 'implementer', '--dispatch', '--pace', pacePath, '--named-runner', 'grok', '--named-model', 'grok-4.6']);
    assert.equal(grokDiffModel.status, 0, grokDiffModel.stderr);
    assert.match(grokDiffModel.stderr, /pace: grok is at 100% of its 7-day window/);

    const multiPace = structuredClone(pace);
    multiPace.rows.find(r => r.pool === 'codex A').used_pct = 100;
    multiPace.rows.find(r => r.pool === 'agy').used_pct = 90;
    multiPace.rows.push({ pool: 'agyclaude', class: 'other', used_pct: 0, expected_pct: 60, stale: false, hours_to_reset: 12, reset_at: '2026-11-17T12:00:00.000Z', seen_at: '2026-11-16T23:00:00Z', status: 'ok' });
    const multiPacePath = path.join(dir, 'pace-multi.json');
    fs.writeFileSync(multiPacePath, JSON.stringify(multiPace));

    const codexOnly = cli(['--role', 'implementer', '--dispatch', '--pace', multiPacePath, '--named-runner', 'codex']);
    assert.equal(codexOnly.status, 0, codexOnly.stderr);
    assert.match(codexOnly.stderr, /pace: codex is at 100% of its 7-day window/);

    const agyOnly = cli(['--role', 'implementer', '--dispatch', '--pace', multiPacePath, '--named-runner', 'agy']);
    assert.equal(agyOnly.status, 0, agyOnly.stderr);
    assert.equal(agyOnly.stderr, '');

    // parseArgs rejects empty/missing --named-endpoint.
    assert.equal(cli(['--role', 'implementer', '--dispatch', '--pace', pacePath, '--named-endpoint', '']).status, 2);
    assert.equal(cli(['--role', 'implementer', '--dispatch', '--pace', pacePath, '--named-endpoint']).status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Fleet-Task 01M7QARGF5VS61N2JFJF4R2E77: behind-pace preference for cursor and kimi (real pace or daily-run proxy).
const TAIPEI_1500_ISO = '2026-11-18T15:00:00+08:00';
const TAIPEI_1500_DATE = new Date(TAIPEI_1500_ISO);

legacyCursorTest('behind-pace config & behind-pace helper: reuses pace-reading ALERT_behind|behind_early and configures targets/audit paths', () => {
  const roles = loadRoles();
  assert.deepEqual(roles.daily_run_targets, { cursor: 15, kimi: 12 });
  assert.deepEqual(roles.broker_audit, {
    cursor: '/srv/cursor-broker/audit.tsv',
    kimi: '~/.local/state/kimi-broker/audit.tsv',
  });
  assert.deepEqual(DEFAULT_DAILY_RUN_TARGETS, { cursor: 15, kimi: 12 });
  assert.deepEqual(DEFAULT_BROKER_AUDIT, {
    cursor: '/srv/cursor-broker/audit.tsv',
    kimi: '~/.local/state/kimi-broker/audit.tsv',
  });
  assert.equal(resolveAuditPath('cursor', { roles, env: {} }), '/srv/cursor-broker/audit.tsv');
  assert.equal(resolveAuditPath('kimi', { roles, env: { HOME: '/h' }, expandHome: (r, e) => r.replace(/^~/, e.HOME) }), '/h/.local/state/kimi-broker/audit.tsv');
  assert.equal(
    resolveAuditPath('cursor', { roles, env: { AUTOPILOT_CURSOR_BROKER_AUDIT: '/custom/cursor-audit.tsv' } }),
    '/custom/cursor-audit.tsv',
  );
  assert.equal(
    resolveAuditPath('kimi', { roles, env: { AUTOPILOT_KIMI_BROKER_AUDIT: '/custom/kimi-audit.tsv' } }),
    '/custom/kimi-audit.tsv',
  );

  assert.deepEqual(BEHIND_PACE_STATUSES, ['ALERT_behind', 'behind_early']);
  assert.equal(isBehindPaceStatus('ALERT_behind'), true);
  assert.equal(isBehindPaceStatus('behind_early'), true);
  assert.equal(isBehindPaceStatus('ok'), false);
  assert.equal(isBehindPaceStatus('WARN_ahead'), false);
  assert.equal(isBehindPaceRow({ pool: 'cursor', stale: false, status: 'ALERT_behind', used_pct: 10, expected_pct: 55 }), true);
  assert.equal(isBehindPaceRow({ pool: 'cursor', stale: false, status: 'behind_early', used_pct: 10, expected_pct: 55 }), true);
  assert.equal(isBehindPaceRow({ pool: 'cursor', stale: false, status: 'ok', used_pct: 10, expected_pct: 55 }), false);
  assert.equal(isBehindPaceRow({ pool: 'cursor', stale: true, status: 'ALERT_behind', used_pct: 10, expected_pct: 55 }), false);
  assert.equal(isBehindPaceRow({ pool: 'cursor', stale: false, status: 'ALERT_behind', used_pct: null, expected_pct: 55 }), false);
});

legacyCursorTest('behind-pace (1): cursor proxy behind (2 runs at 15:00 Taipei, target 15) beats high-score agy -> cursor chosen, basis proxy_runs', () => {
  const cursor = require('./lib/cursor-quota-observe');
  cursor.observe({ verdict: 'done', liveDir: testLiveDir });

  const pace = priorityPace([
    paceRow('agy', 10, 50, { hours_to_reset: 4 }),
    { pool: 'cursor', class: 'other', status: 'no_source', stale: false, used_pct: null, expected_pct: null, hours_to_reset: null },
  ]);
  const env = {
    ...process.env,
    AUTOPILOT_LIVE_DIR: testLiveDir,
    AUTOPILOT_CURSOR_BROKER_AUDIT: fixturePath('cursor-audit-behind.tsv'),
  };
  const res = selectEngine({
    pace,
    role: 'implementer',
    now: TAIPEI_1500_DATE,
    env,
    checkEndpoint: allEndpointsReady,
  });
  assert.equal(res.engine, 'cursor');
  assert.equal(res.runner, 'cursor');
  assert.equal(res.model, 'composer-2.5');
  assert.equal(res.basis, 'proxy_runs');
  assert.equal(res.runs_today, 2);
  assert.equal(res.daily_target, 15);
  assert.equal(res.expected_runs, 9.375);
  assert.equal(res.note, 'runs per day, not quota percent');
  assert.equal(res.runner_up, 'agy');
  assert.deepEqual(
    res.candidates.find((c) => c.engine === 'cursor'),
    {
      engine: 'cursor',
      pool: 'cursor',
      slack_pts: null,
      basis: 'proxy_runs',
      runs_today: 2,
      daily_target: 15,
      expected_runs: 9.375,
      note: 'runs per day, not quota percent',
    },
  );

  // CLI --now + env override agrees end-to-end.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-cursor-behind-'));
  try {
    const pacePath = path.join(dir, 'pace.json');
    fs.writeFileSync(pacePath, JSON.stringify(pace));
    const cliRes = cli(
      ['--role', 'implementer', '--pace', pacePath, '--now', TAIPEI_1500_ISO, '--json'],
      { AUTOPILOT_CURSOR_BROKER_AUDIT: fixturePath('cursor-audit-behind.tsv') },
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const cliOut = JSON.parse(cliRes.stdout);
    assert.equal(cliOut.engine, 'cursor');
    assert.equal(cliOut.basis, 'proxy_runs');
    assert.equal(cliOut.runs_today, 2);
    assert.equal(cliOut.daily_target, 15);
    assert.equal(cliOut.expected_runs, 9.375);
    assert.equal(cliOut.note, 'runs per day, not quota percent');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

legacyCursorTest('behind-pace (2): cursor proxy ahead (12 runs at 15:00 Taipei) -> choice unchanged, candidates still carry proxy fields', () => {
  const cursor = require('./lib/cursor-quota-observe');
  cursor.observe({ verdict: 'done', liveDir: testLiveDir });

  const pace = priorityPace([paceRow('agy', 10, 50, { hours_to_reset: 4 })]);
  const res = selectEngine({
    pace,
    role: 'implementer',
    now: TAIPEI_1500_DATE,
    env: {
      ...process.env,
      AUTOPILOT_LIVE_DIR: testLiveDir,
      AUTOPILOT_CURSOR_BROKER_AUDIT: fixturePath('cursor-audit-ahead.tsv'),
    },
    checkEndpoint: allEndpointsReady,
  });
  assert.equal(res.engine, 'agy');
  assert.equal(res.selected_by, 'behind_pace');
  assert.equal(Object.prototype.hasOwnProperty.call(res, 'basis'), false);
  assert.deepEqual(
    res.candidates.find((c) => c.engine === 'cursor'),
    {
      engine: 'cursor',
      pool: 'cursor',
      slack_pts: null,
      basis: 'proxy_runs',
      runs_today: 12,
      daily_target: 15,
      expected_runs: 9.375,
      note: 'runs per day, not quota percent',
    },
  );
});

legacyCursorTest('behind-pace (4): kimi behind, prompt passes gate, broker available -> kimi chosen; model from noncq-pools.json & exclusions respected', async () => {
  const sockDir = makeLiveDir();
  const socket = path.join(sockDir, 'broker.sock');
  const server = require('net').createServer((conn) => conn.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-kimi-behind-'));
  try {
    const pace = priorityPace([
      paceRow('agy', 10, 50, { hours_to_reset: 4 }),
      { pool: 'kimi', class: 'other', status: 'no_source', stale: false, used_pct: null, expected_pct: null, hours_to_reset: null },
    ]);
    const env = {
      ...process.env,
      AUTOPILOT_LIVE_DIR: testLiveDir,
      AUTOPILOT_KIMI_BROKER_SOCK: socket,
      AUTOPILOT_KIMI_BROKER_AUDIT: fixturePath('kimi-audit-behind.tsv'),
    };
    const res = selectEngine({
      pace,
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env,
      checkEndpoint: allEndpointsReady,
    });
    const expectedKimiModel = loadPools().kimi.model;
    assert.equal(typeof expectedKimiModel, 'string');
    assert.notEqual(expectedKimiModel, '');
    assert.equal(res.engine, 'kimi');
    assert.ok(res.candidates.some((candidate) => candidate.engine === 'kimi'), 'kimi remains in the pool while its broker socket is listening');
    assert.equal(res.runner, 'kimi');
    assert.equal(res.model, expectedKimiModel);
    assert.equal(res.basis, 'proxy_runs');
    assert.equal(res.runs_today, 2);
    assert.equal(res.daily_target, 12);
    assert.equal(res.expected_runs, 7.5);
    assert.equal(res.note, 'runs per day, not quota percent');
    assert.equal(res.runner_up, 'agy');

    // CLI --prompt-file + --now selects kimi.
    const pacePath = path.join(dir, 'pace.json');
    fs.writeFileSync(pacePath, JSON.stringify(pace));
    const cliRes = cli(
      [
        '--role', 'implementer',
        '--pace', pacePath,
        '--prompt-file', fixturePath('prompt-size-s.md'),
        '--now', TAIPEI_1500_ISO,
        '--json',
      ],
      {
        AUTOPILOT_KIMI_BROKER_SOCK: socket,
        AUTOPILOT_KIMI_BROKER_AUDIT: fixturePath('kimi-audit-behind.tsv'),
      },
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const cliOut = JSON.parse(cliRes.stdout);
    assert.equal(cliOut.engine, 'kimi');
    assert.equal(cliOut.model, expectedKimiModel);
    assert.equal(cliOut.basis, 'proxy_runs');

    // Both cursor and kimi behind via proxy_runs: behind is a yes/no preference only (no shortfall scaling),
    // so allowlist order (kimi before cursor) holds whether cursor has 2 runs or 8 runs.
    const cursor = require('./lib/cursor-quota-observe');
    cursor.observe({ verdict: 'done', liveDir: testLiveDir });
    const bothRes = selectEngine({
      pace,
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env: {
        ...env,
        AUTOPILOT_CURSOR_BROKER_AUDIT: fixturePath('cursor-audit-behind.tsv'),
      },
      checkEndpoint: allEndpointsReady,
    });
    assert.equal(bothRes.engine, 'kimi');
    assert.equal(bothRes.runner_up, 'cursor');

    const cursorEightAudit = path.join(dir, 'cursor-8.tsv');
    const eightRows = ['ts\trun_id\trunner\tverdict'];
    for (let i = 1; i <= 8; i += 1) {
      eightRows.push(`2026-11-18T0${Math.min(i, 9)}:00:00+08:00\tr-${i}\tcursor\tdone`);
    }
    fs.writeFileSync(cursorEightAudit, `${eightRows.join('\n')}\n`);
    const cursorEightRes = selectEngine({
      pace,
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env: {
        ...env,
        AUTOPILOT_CURSOR_BROKER_AUDIT: cursorEightAudit,
      },
      checkEndpoint: allEndpointsReady,
    });
    assert.equal(cursorEightRes.engine, 'kimi');
    assert.equal(cursorEightRes.runner_up, 'cursor');

    // Exclusions still apply first: --exclude, _disabled, broker unavailable, exhausted-kimi, and over_ceiling are never resurrected.
    assert.equal(
      selectEngine({
        pace,
        role: 'implementer',
        exclude: 'kimi',
        files: [fixturePath('prompt-size-s.md')],
        now: TAIPEI_1500_DATE,
        env,
        checkEndpoint: allEndpointsReady,
      }).engine,
      'agy',
    );
    assert.equal(
      selectEngine({
        pace,
        role: 'implementer',
        roles: { ...loadRoles(), _disabled: ['minimax', 'kimi'] },
        files: [fixturePath('prompt-size-s.md')],
        now: TAIPEI_1500_DATE,
        env,
        checkEndpoint: allEndpointsReady,
      }).engine,
      'agy',
    );
    assert.equal(
      selectEngine({
        pace,
        role: 'implementer',
        files: [fixturePath('prompt-size-s.md')],
        now: TAIPEI_1500_DATE,
        env: { ...env, AUTOPILOT_KIMI_BROKER_SOCK: path.join(dir, 'missing.sock') },
        checkEndpoint: allEndpointsReady,
      }).engine,
      'agy',
    );

    const kimiQuota = require('./lib/kimi-quota-observe');
    kimiQuota.observe({ verdict: 'stopped_billing', billing_confirmed: true, liveDir: testLiveDir, now: TAIPEI_1500_DATE.getTime() });
    assert.equal(
      selectEngine({
        pace,
        role: 'implementer',
        files: [fixturePath('prompt-size-s.md')],
        now: TAIPEI_1500_DATE,
        env,
        checkEndpoint: allEndpointsReady,
      }).engine,
      'agy',
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(sockDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('behind-pace (5): real pace row for kimi with finite used/expected wins -> basis pace, proxy ignored even if audit says behind', async () => {
  const sockDir = makeLiveDir();
  const socket = path.join(sockDir, 'broker.sock');
  const server = require('net').createServer((conn) => conn.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  try {
    const env = {
      ...process.env,
      AUTOPILOT_LIVE_DIR: testLiveDir,
      AUTOPILOT_KIMI_BROKER_SOCK: socket,
      AUTOPILOT_KIMI_BROKER_AUDIT: fixturePath('kimi-audit-behind.tsv'),
    };

    // Real pace row has status "ok" (not ALERT_behind / behind_early) -> proxy audit (2 runs) is ignored; agy wins by quota_score.
    const okPace = priorityPace([
      paceRow('agy', 10, 50, { hours_to_reset: 4 }),
      paceRow('kimi', 50, 40, { status: 'ok', hours_to_reset: 48, seen_at: '2026-11-18T06:00:00Z' }),
    ]);
    const notBehind = selectEngine({
      pace: okPace,
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env,
      checkEndpoint: allEndpointsReady,
      exclude: 'minimax,deepseek-flash,glm-go', // the free-slot paid subs outrank every reading; this pins the kimi walk
    });
    // route6 point 4: kimi's own subscription has a free slot, so kimi's reading no
    // longer keeps it in the measured tier — kimi outranks agy. The audit proxy is
    // still ignored: the pick is the free slot, never a behind-pace preference.
    assert.equal(notBehind.engine, 'kimi');
    assert.equal(notBehind.selected_by, 'quota_score');
    assert.equal(notBehind.reason, 'paid_subscription_free_slot');
    const kimiCand = notBehind.candidates.find((c) => c.engine === 'kimi');
    assert.deepEqual(kimiCand, {
      engine: 'kimi',
      pool: 'kimi',
      slack_pts: -10,
      basis: 'pace',
    });

    // Real pace row has status "ALERT_behind" (even with lower quota_score than agy) -> kimi preferred on basis "pace".
    const behindPace = priorityPace([
      paceRow('agy', 10, 50, { hours_to_reset: 4 }),
      paceRow('kimi', 10, 75, { status: 'ALERT_behind', hours_to_reset: 100, seen_at: '2026-11-18T06:00:00Z' }),
    ]);
    const alertRes = selectEngine({
      pace: behindPace,
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env,
      checkEndpoint: allEndpointsReady,
      exclude: 'minimax,deepseek-flash,glm-go',
    });
    assert.equal(alertRes.engine, 'kimi');
    assert.equal(alertRes.basis, 'pace');
    assert.equal(Object.prototype.hasOwnProperty.call(alertRes, 'runs_today'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(alertRes, 'note'), false);
    assert.deepEqual(
      alertRes.candidates.find((c) => c.engine === 'kimi'),
      {
        engine: 'kimi',
        pool: 'kimi',
        slack_pts: 65,
        basis: 'pace',
      },
    );

    // Over-ceiling fresh row is still blocked even if status were ALERT_behind.
    const overCeilingPace = priorityPace([
      paceRow('agy', 10, 50, { hours_to_reset: 4 }),
      paceRow('kimi', 100, 95, { status: 'ALERT_behind', hours_to_reset: 10, seen_at: '2026-11-18T06:00:00Z' }),
    ]);
    const overRes = selectEngine({
      pace: overCeilingPace,
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env,
      checkEndpoint: allEndpointsReady,
      exclude: 'minimax,deepseek-flash,glm-go',
    });
    assert.equal(overRes.engine, 'agy');
    assert.equal(overRes.candidates.find((c) => c.engine === 'kimi')?.reason, 'over_ceiling');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(sockDir, { recursive: true, force: true });
  }
});

legacyCursorTest('behind-pace (6): missing audit file -> no throw, basis none, old behaviour preserved', async () => {
  const sockDir = makeLiveDir();
  const socket = path.join(sockDir, 'broker.sock');
  const server = require('net').createServer((conn) => conn.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  try {
    const cursor = require('./lib/cursor-quota-observe');
    cursor.observe({ verdict: 'done', liveDir: testLiveDir });

    const env = {
      ...process.env,
      AUTOPILOT_LIVE_DIR: testLiveDir,
      AUTOPILOT_KIMI_BROKER_SOCK: socket,
      AUTOPILOT_CURSOR_BROKER_AUDIT: MISSING_CURSOR_AUDIT,
      AUTOPILOT_KIMI_BROKER_AUDIT: MISSING_KIMI_AUDIT,
    };

    const withAgy = selectEngine({
      pace: priorityPace([paceRow('agy', 25, 50, { hours_to_reset: 12 })]),
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env,
      checkEndpoint: allEndpointsReady,
    });
    assert.equal(withAgy.engine, 'agy');
    assert.deepEqual(
      withAgy.candidates.find((c) => c.engine === 'cursor'),
      { engine: 'cursor', pool: 'cursor', slack_pts: null, basis: 'none' },
    );
    assert.deepEqual(
      withAgy.candidates.find((c) => c.engine === 'kimi'),
      { engine: 'kimi', reason: 'unknown', basis: 'none' },
    );

    // When all measured pools are unknown, cursor remains the last fallback with basis "none".
    const fallbackOnly = selectEngine({
      pace: { schema: 'capacity.pace/1', generated_at: '2026-11-18T07:00:00Z', rows: [] },
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env,
      checkEndpoint: allEndpointsReady,
    });
    assert.equal(fallbackOnly.engine, 'cursor');
    assert.equal(fallbackOnly.status, 'observed_available');
    assert.equal(fallbackOnly.basis, 'none');
    assert.equal(Object.prototype.hasOwnProperty.call(fallbackOnly, 'runs_today'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(fallbackOnly, 'note'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(sockDir, { recursive: true, force: true });
  }
});

legacyCursorTest('behind-pace (2a): fresh pace row counts as behind iff status is ALERT_behind or behind_early', async () => {
  const sockDir = makeLiveDir();
  const socket = path.join(sockDir, 'broker.sock');
  const server = require('net').createServer((conn) => conn.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  try {
    const cursor = require('./lib/cursor-quota-observe');
    cursor.observe({ verdict: 'done', liveDir: testLiveDir });

    const env = {
      ...process.env,
      AUTOPILOT_LIVE_DIR: testLiveDir,
      AUTOPILOT_KIMI_BROKER_SOCK: socket,
      AUTOPILOT_CURSOR_BROKER_AUDIT: fixturePath('cursor-audit-behind.tsv'),
      AUTOPILOT_KIMI_BROKER_AUDIT: fixturePath('kimi-audit-behind.tsv'),
    };

    // Positive: both ALERT_behind and behind_early count as behind for cursor and kimi.
    for (const behindStatus of ['ALERT_behind', 'behind_early']) {
      const cursorPace = priorityPace([
        paceRow('agy', 10, 50, { hours_to_reset: 4 }),
        paceRow('cursor', 20, 45, { status: behindStatus, hours_to_reset: 100 }),
      ]);
      const cursorRes = selectEngine({
        pace: cursorPace,
        role: 'implementer',
        exclude: 'kimi',
        now: TAIPEI_1500_DATE,
        env,
        checkEndpoint: allEndpointsReady,
      });
      assert.equal(cursorRes.engine, 'cursor', `cursor must be behind for status=${behindStatus}`);
      assert.equal(cursorRes.selected_by, 'behind_pace');
      assert.equal(cursorRes.reason, 'behind_pace');
      assert.equal(cursorRes.basis, 'pace');
      assert.equal(cursorRes.runner_up, 'agy');

      const kimiPace = priorityPace([
        paceRow('agy', 10, 50, { hours_to_reset: 4 }),
        paceRow('kimi', 20, 45, { status: behindStatus, hours_to_reset: 100, seen_at: '2026-11-18T06:30:00Z' }),
      ]);
      const kimiRes = selectEngine({
        pace: kimiPace,
        role: 'implementer',
        exclude: 'cursor',
        files: [fixturePath('prompt-size-s.md')],
        now: TAIPEI_1500_DATE,
        env,
        checkEndpoint: allEndpointsReady,
      });
      assert.equal(kimiRes.engine, 'kimi', `kimi must be behind for status=${behindStatus}`);
      assert.equal(kimiRes.selected_by, 'behind_pace');
      assert.equal(kimiRes.reason, 'behind_pace');
      assert.equal(kimiRes.basis, 'pace');
      assert.equal(kimiRes.runner_up, 'agy');
    }

    // Negative: any other status on a fresh pace row is NOT behind (and retires the behind audit proxy).
    for (const nonBehindStatus of ['ok', 'WARN_ahead', 'WARN_kimi_low', 'WARN_cursor_low', 'no_source', 'window_unknown', 'behind', 'ok+stale', '', null]) {
      const cursorPace = priorityPace([
        paceRow('agy', 10, 50, { hours_to_reset: 4 }),
        paceRow('cursor', 20, 75, { status: nonBehindStatus, hours_to_reset: 100 }),
      ]);
      const cursorRes = selectEngine({
        pace: cursorPace,
        role: 'implementer',
        exclude: 'kimi',
        now: TAIPEI_1500_DATE,
        env,
        checkEndpoint: allEndpointsReady,
      });
      assert.equal(cursorRes.engine, 'agy', `cursor must NOT be behind for status=${JSON.stringify(nonBehindStatus)}`);
      assert.equal(cursorRes.selected_by, 'behind_pace');
      assert.equal(cursorRes.candidates.find((c) => c.engine === 'cursor')?.basis, 'pace');

      const kimiPace = priorityPace([
        paceRow('agy', 10, 50, { hours_to_reset: 4 }),
        paceRow('kimi', 20, 75, { status: nonBehindStatus, hours_to_reset: 100, seen_at: '2026-11-18T06:30:00Z' }),
      ]);
      const kimiRes = selectEngine({
        pace: kimiPace,
        role: 'implementer',
        exclude: 'cursor',
        files: [fixturePath('prompt-size-s.md')],
        now: TAIPEI_1500_DATE,
        env,
        checkEndpoint: allEndpointsReady,
      });
      assert.equal(kimiRes.engine, 'agy', `kimi must NOT be behind for status=${JSON.stringify(nonBehindStatus)}`);
      assert.equal(kimiRes.selected_by, 'behind_pace');
      assert.equal(kimiRes.candidates.find((c) => c.engine === 'kimi')?.basis, 'pace');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(sockDir, { recursive: true, force: true });
  }
});

test('behind-pace (2b): kimi reading freshness is judged by row seen_at, not reset_at or file mtime', async () => {
  const sockDir = makeLiveDir();
  const socket = path.join(sockDir, 'broker.sock');
  const server = require('net').createServer((conn) => conn.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-kimi-seen-at-'));
  try {
    const baseEnv = {
      ...process.env,
      AUTOPILOT_LIVE_DIR: testLiveDir,
      AUTOPILOT_KIMI_BROKER_SOCK: socket,
      AUTOPILOT_KIMI_BROKER_AUDIT: MISSING_KIMI_AUDIT,
    };

    // 1. Fresh seen_at (30 min ago at TAIPEI_1500_DATE = 2026-11-18T07:00:00Z) counts as fresh even when
    //    reset_at is in the past, hours_to_reset is null, stale is true, and pace file mtime is 17 days old.
    const freshSeenPace = priorityPace([
      paceRow('agy', 10, 50, { hours_to_reset: 4 }),
      {
        pool: 'kimi',
        class: 'other',
        status: 'behind_early',
        stale: true,
        seen_at: '2026-11-18T06:30:00Z',
        reset_at: '2026-11-10T00:00:00Z',
        hours_to_reset: null,
        used_pct: 15,
        expected_pct: 60,
      },
    ]);
    const freshPacePath = path.join(dir, 'pace-fresh-seen.json');
    fs.writeFileSync(freshPacePath, JSON.stringify(freshSeenPace));
    const oldMtime = new Date('2026-11-01T00:00:00Z');
    fs.utimesSync(freshPacePath, oldMtime, oldMtime);

    const freshRes = selectEngine({
      pace: freshSeenPace,
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env: baseEnv,
      checkEndpoint: allEndpointsReady,
      exclude: 'minimax,glm-go', // the free-slot paid subs outrank every reading; this pins the kimi freshness walk
    });
    assert.equal(freshRes.engine, 'kimi');
    assert.equal(freshRes.basis, 'pace');
    assert.equal(freshRes.status, 'fresh');
    assert.equal(freshRes.selected_by, 'behind_pace');
    assert.equal(freshRes.slack_pts, 45);

    const freshCli = cli(
      [
        '--role', 'implementer',
        '--pace', freshPacePath,
        '--prompt-file', fixturePath('prompt-size-s.md'),
        '--now', TAIPEI_1500_ISO,
        '--exclude', 'minimax,glm-go',
        '--json',
      ],
      {
        AUTOPILOT_KIMI_BROKER_SOCK: socket,
        AUTOPILOT_KIMI_BROKER_AUDIT: MISSING_KIMI_AUDIT,
      },
    );
    assert.equal(freshCli.status, 0, freshCli.stderr);
    const freshCliOut = JSON.parse(freshCli.stdout);
    assert.equal(freshCliOut.engine, 'kimi');
    assert.equal(freshCliOut.basis, 'pace');
    assert.equal(freshCliOut.status, 'fresh');

    // Exact 24 h boundary on seen_at is still fresh even with reset_at null and stale: true.
    assert.equal(isSeenAtFresh({ pool: 'kimi', seen_at: '2026-11-17T07:00:00Z' }, TAIPEI_1500_DATE), true);
    const boundaryRes = selectEngine({
      pace: priorityPace([
        paceRow('agy', 10, 50, { hours_to_reset: 4 }),
        {
          pool: 'kimi',
          class: 'other',
          status: 'ALERT_behind',
          stale: true,
          seen_at: '2026-11-17T07:00:00Z',
          reset_at: null,
          hours_to_reset: null,
          used_pct: 10,
          expected_pct: 55,
        },
      ]),
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env: baseEnv,
      checkEndpoint: allEndpointsReady,
      exclude: 'minimax,glm-go',
    });
    assert.equal(boundaryRes.engine, 'kimi');
    assert.equal(boundaryRes.basis, 'pace');

    // 2. Stale, missing, or future seen_at is NOT fresh even when stale: false, reset_at is 6 days in the future,
    //    hours_to_reset is finite, and the pace file mtime on disk is brand new (now).
    for (const badSeenAt of ['2026-11-17T06:59:59Z', '2026-11-15T07:00:00Z', null, undefined, '2026-11-18T07:00:01Z']) {
      const kimiRow = {
        pool: 'kimi',
        class: 'other',
        status: 'ALERT_behind',
        stale: false,
        reset_at: '2026-11-24T07:00:00Z',
        hours_to_reset: 144,
        used_pct: 10,
        expected_pct: 75,
      };
      if (badSeenAt !== undefined) kimiRow.seen_at = badSeenAt;
      assert.equal(isSeenAtFresh(kimiRow, TAIPEI_1500_DATE), false, `seen_at=${String(badSeenAt)} must not be fresh`);

      const staleSeenPace = {
        schema: 'capacity.pace/1',
        generated_at: TAIPEI_1500_ISO,
        rows: [
          paceRow('agy', 10, 50, { hours_to_reset: 4 }),
          kimiRow,
        ],
      };
      const stalePacePath = path.join(dir, 'pace-stale-seen.json');
      fs.writeFileSync(stalePacePath, JSON.stringify(staleSeenPace));
      fs.utimesSync(stalePacePath, TAIPEI_1500_DATE, TAIPEI_1500_DATE);

      const staleRes = selectEngine({
        pace: staleSeenPace,
        role: 'implementer',
        files: [fixturePath('prompt-size-s.md')],
        now: TAIPEI_1500_DATE,
        env: baseEnv,
        checkEndpoint: allEndpointsReady,
      });
      // 01MASSMV6GZ231ZP3GB69SF3RZ: the stale/missing seen_at row is not a reading, so
      // kimi walks the paid-subscription free-slot path — but as the paid sub (basis
      // none), never as a pace reading. The pick itself is kimi: its row names a weekly
      // reset, and a known reset ranks before the table-order tie under the new
      // free-slot rule (the old smallest-ratio tie is retired).
      assert.equal(staleRes.engine, 'kimi', `stale/missing seen_at=${String(badSeenAt)} must not read as a pace reading`);
      assert.equal(staleRes.reason, 'paid_subscription_free_slot');
      assert.deepEqual(
        staleRes.candidates.find((c) => c.engine === 'kimi'),
        // kimi without a fresh reading: annotated as the paid subscription (no slack), not a pace reading.
        { engine: 'kimi', pool: 'kimi', slack_pts: null, basis: 'none' },
      );

      const staleCli = cli(
        [
          '--role', 'implementer',
          '--pace', stalePacePath,
          '--prompt-file', fixturePath('prompt-size-s.md'),
          '--now', TAIPEI_1500_ISO,
          '--json',
        ],
        {
          AUTOPILOT_KIMI_BROKER_SOCK: socket,
          AUTOPILOT_KIMI_BROKER_AUDIT: MISSING_KIMI_AUDIT,
        },
      );
      assert.equal(staleCli.status, 0, staleCli.stderr);
      // Without MINIMAX_API_KEY the CLI cannot resolve the minimax endpoint, so kimi
      // takes the free slot — still as the paid subscription, never as a pace reading.
      assert.equal(JSON.parse(staleCli.stdout).engine, 'kimi');
    }

    // A stale-seen_at kimi row with status "ok" and future reset_at does NOT retire the daily-run proxy.
    const staleOkFallback = selectEngine({
      pace: {
        schema: 'capacity.pace/1',
        generated_at: TAIPEI_1500_ISO,
        rows: [
          paceRow('agy', 10, 50, { hours_to_reset: 4 }),
          {
            pool: 'kimi',
            class: 'other',
            status: 'ok',
            stale: false,
            seen_at: '2026-11-17T06:59:59Z',
            reset_at: '2026-11-24T07:00:00Z',
            hours_to_reset: 144,
            used_pct: 50,
            expected_pct: 40,
          },
        ],
      },
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env: {
        ...baseEnv,
        AUTOPILOT_KIMI_BROKER_AUDIT: fixturePath('kimi-audit-behind.tsv'),
      },
      checkEndpoint: allEndpointsReady,
      exclude: 'minimax,glm-go', // the free-slot paid subs outrank every reading; this pins the kimi proxy fallback
    });
    assert.equal(staleOkFallback.engine, 'kimi');
    assert.equal(staleOkFallback.basis, 'proxy_runs');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(sockDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

legacyCursorTest('behind-pace (2c): behind signal is a yes/no preference only with no proportional boost by points behind', async () => {
  const sockDir = makeLiveDir();
  const socket = path.join(sockDir, 'broker.sock');
  const server = require('net').createServer((conn) => conn.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-behind-yesno-'));
  try {
    const cursor = require('./lib/cursor-quota-observe');
    cursor.observe({ verdict: 'done', liveDir: testLiveDir });

    const env = {
      ...process.env,
      AUTOPILOT_LIVE_DIR: testLiveDir,
      AUTOPILOT_KIMI_BROKER_SOCK: socket,
      AUTOPILOT_CURSOR_BROKER_AUDIT: MISSING_CURSOR_AUDIT,
      AUTOPILOT_KIMI_BROKER_AUDIT: MISSING_KIMI_AUDIT,
    };

    // 1. Both behind on pace rows: cursor is only 5 pts behind (score 20) while kimi is 70 pts behind (score 0.9).
    //    No proportional boost for being 70 pts behind -> cursor wins by ordinary quota score.
    const diffScorePace = priorityPace([
      paceRow('agy', 5, 50, { status: 'ok', hours_to_reset: 1 }),
      paceRow('cursor', 20, 25, { status: 'behind_early', hours_to_reset: 4 }),
      paceRow('kimi', 10, 80, { status: 'ALERT_behind', hours_to_reset: 100, seen_at: '2026-11-18T06:30:00Z' }),
    ]);
    const res1 = selectEngine({
      pace: diffScorePace,
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env,
      checkEndpoint: allEndpointsReady,
    });
    assert.equal(res1.engine, 'cursor');
    assert.equal(res1.runner_up, 'kimi');
    assert.equal(res1.selected_by, 'behind_pace');

    // 2. Equal quota scores: cursor being 75 pts behind vs kimi being 5 pts behind never boosts cursor over kimi.
    const equalScorePace = priorityPace([
      paceRow('agy', 5, 50, { status: 'ok', hours_to_reset: 1 }),
      paceRow('kimi', 20, 25, { status: 'behind_early', hours_to_reset: 24, seen_at: '2026-11-18T06:30:00Z' }),
      paceRow('cursor', 20, 95, { status: 'ALERT_behind', hours_to_reset: 24 }),
    ]);
    const res2 = selectEngine({
      pace: equalScorePace,
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env,
      checkEndpoint: allEndpointsReady,
    });
    assert.equal(res2.engine, 'kimi');
    assert.equal(res2.runner_up, 'cursor');
    assert.equal(res2.selected_by, 'behind_pace');

    // 3. Proxy runs: cursor 1/9.375 runs (large shortfall) vs kimi 7/7.5 runs (tiny shortfall) -> no shortfall
    //    field on evaluateBehindSignal or selectEngine, and kimi still precedes cursor without proportional boost.
    const cursorOneRun = path.join(dir, 'cursor-1.tsv');
    fs.writeFileSync(cursorOneRun, 'ts\trun_id\trunner\tverdict\n2026-11-18T09:00:00+08:00\tc-1\tcursor\tdone\n');
    const kimiSevenRuns = path.join(dir, 'kimi-7.tsv');
    const kimiRows = ['ts\trun_id\trunner\tverdict'];
    for (let i = 1; i <= 7; i += 1) {
      kimiRows.push(`2026-11-18T0${i}:00:00+08:00\tk-${i}\tkimi\tdone`);
    }
    fs.writeFileSync(kimiSevenRuns, `${kimiRows.join('\n')}\n`);

    const proxyEnv = {
      ...env,
      AUTOPILOT_CURSOR_BROKER_AUDIT: cursorOneRun,
      AUTOPILOT_KIMI_BROKER_AUDIT: kimiSevenRuns,
    };
    const sig = evaluateBehindSignal({
      key: 'cursor',
      paceRows: [],
      poolNames: new Set(['cursor']),
      roles: loadRoles(),
      now: TAIPEI_1500_DATE,
      env: proxyEnv,
    });
    assert.equal(sig.behind, true);
    assert.equal(Object.prototype.hasOwnProperty.call(sig, 'shortfall'), false);

    const res3 = selectEngine({
      pace: priorityPace([paceRow('agy', 5, 50, { status: 'ok', hours_to_reset: 1 })]),
      role: 'implementer',
      files: [fixturePath('prompt-size-s.md')],
      now: TAIPEI_1500_DATE,
      env: proxyEnv,
      checkEndpoint: allEndpointsReady,
    });
    assert.equal(res3.engine, 'kimi');
    assert.equal(res3.runner_up, 'cursor');
    assert.equal(res3.selected_by, 'behind_pace');
    assert.equal(Object.prototype.hasOwnProperty.call(res3, 'shortfall'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(sockDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WARN_ahead demotion: two eligible candidates -> non-ahead picked and ahead candidate annotated', () => {
  const res = selectEngine({
    pace: priorityPace([
      paceRow('agy', 10, 50, { status: 'WARN_ahead', hours_to_reset: 1 }),
      paceRow('grok-cli', 40, 50, { status: 'ok', hours_to_reset: 2 }),
    ]),
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    exclude: 'minimax,deepseek-flash,glm-go', // the free-slot paid subs outrank every reading; this pins the demotion
  });
  assert.equal(res.engine, 'grok');
  const agyCand = res.candidates.find((c) => c.engine === 'agy');
  assert.equal(agyCand.basis, 'pace');
  assert.equal(agyCand.demoted, 'ahead');
});

test('WARN_ahead demotion: only eligible candidate is WARN_ahead -> still picked', () => {
  const res = selectEngine({
    pace: priorityPace([
      paceRow('agy', 10, 50, { status: 'WARN_ahead', hours_to_reset: 1 }),
    ]),
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    exclude: 'minimax,deepseek-flash,glm-go', // the admitted paid subs outrank an ahead-demoted reading; this pins the demotion itself
  });
  assert.equal(res.engine, 'agy');
  const agyCand = res.candidates.find((c) => c.engine === 'agy');
  assert.equal(agyCand.basis, 'pace');
  assert.equal(agyCand.demoted, 'ahead');
});

// A throwaway git repo whose origin is on the CN allowlist (cn-repo-allowlist-families):
// chain walks that consult the gate (the deepseek seat) stay deterministic on every host
// instead of depending on the ambient checkout's remote (task 01MASSMV6GZ231ZP3GB69SF3RZ).
function allowlistedRepoDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allowlisted-repo-'));
  spawnSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' });
  spawnSync('git', ['-C', dir, 'config', 'remote.origin.url', 'https://github.com/cookys/autopilot.git'], { stdio: 'ignore' });
  return dir;
}

function grokOnlyOptions(extraEnv) {
  return {
    pace: priorityPace([]),
    pools: { 'grok-cli': { key: 'grok', runner: 'grok', model: 'grok-4.7' } },
    roles: {
      implementer: ['grok'],
      role_models: { implementer: { grok: 'grok-4.7' } },
      PACE_CEILING_PCT: 85,
    },
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    env: extraEnv,
  };
}

function writeFakeGrok(dir, script) {
  const bin = path.join(dir, 'fake-grok');
  fs.writeFileSync(bin, script, { mode: 0o755 });
  return bin;
}

test('unknown grok reading + probe passes -> grok is the selected engine', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-probe-pass-'));
  try {
    const bin = writeFakeGrok(dir, '#!/bin/sh\necho PONG\n');
    const probeFile = path.join(dir, 'grok.json');
    const res = selectEngine(grokOnlyOptions({
      AUTOPILOT_GROK_PROBE: 'on',
      AUTOPILOT_GROK_PROBE_BIN: bin,
      AUTOPILOT_GROK_PROBE_FILE: probeFile,
      HOME: dir,
    }));
    assert.equal(res.engine, 'grok');
    assert.equal(res.pool, 'grok-cli');
    const grokCand = res.candidates.find((c) => c.engine === 'grok');
    assert.equal(grokCand.reason, undefined);
    assert.equal(grokCand.pool, 'grok-cli');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unknown grok reading + probe fails -> grok stays unknown and is not selected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-probe-fail-'));
  try {
    const bin = writeFakeGrok(dir, '#!/bin/sh\nexit 1\n');
    const res = selectEngine(grokOnlyOptions({
      AUTOPILOT_GROK_PROBE: 'on',
      AUTOPILOT_GROK_PROBE_BIN: bin,
      AUTOPILOT_GROK_PROBE_FILE: path.join(dir, 'grok.json'),
      HOME: dir,
    }));
    assert.equal(res.reason, 'local_fallback', 'no cloud candidate: an idle local engine rescues the pick');
    assert.ok(['qwen4', 'glimmer-1.5', 'inkling2', 'deepseek-local'].includes(res.engine));
    const grokCand = res.candidates.find((c) => c.engine === 'grok');
    assert.equal(grokCand.reason, 'unknown');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fresh failed grok probe cache -> fake bin is not run again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-probe-cache-'));
  try {
    const stamp = path.join(dir, 'ran');
    const bin = writeFakeGrok(dir, `#!/bin/sh\necho ran >> ${JSON.stringify(stamp)}\necho PONG\n`);
    const probeFile = path.join(dir, 'grok.json');
    fs.writeFileSync(probeFile, JSON.stringify({
      ok: false,
      model: 'grok-4.7',
      at: new Date().toISOString(),
    }));
    const res = selectEngine(grokOnlyOptions({
      AUTOPILOT_GROK_PROBE: 'on',
      AUTOPILOT_GROK_PROBE_BIN: bin,
      AUTOPILOT_GROK_PROBE_FILE: probeFile,
      HOME: dir,
    }));
    assert.equal(fs.existsSync(stamp), false);
    assert.equal(res.reason, 'local_fallback', 'no cloud candidate: an idle local engine rescues the pick');
    assert.ok(['qwen4', 'glimmer-1.5', 'inkling2', 'deepseek-local'].includes(res.engine));
    const grokCand = res.candidates.find((c) => c.engine === 'grok');
    assert.equal(grokCand.reason, 'unknown');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WARN_ahead demotion: missing pace file -> unchanged pace_unknown pick', () => {
  // Hermetic local rescue: the per-test live dir doubles as HOME (its .autopilot/endpoints.env
  // names a loopback llmgw, the only endpoint the gate lets reach the probe) and as cwd (a
  // non-git dir: every allowlisted CN family fails closed at the origin gate, so only the
  // unrestricted local seat can rescue). The fleet bin is dead — no published local_engines
  // row can win over the env — and the host's pace/roles/pool/size overrides are dropped, so
  // the rescue is judged by the code, not by the host's ambient state.
  const home = testLiveDir;
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.autopilot', 'endpoints.env'),
    'AUTOPILOT_ENDPOINT_LLMGW_URL=http://127.0.0.1:9\n',
    { mode: 0o600 },
  );
  const spawnEnv = { ...process.env, HOME: home, AUTOPILOT_HOME: path.join(home, '.autopilot') };
  for (const k of [
    'AUTOPILOT_PACE_FILE', 'AUTOPILOT_NONCQ_POOLS', 'AUTOPILOT_PACE_ROLES', 'AUTOPILOT_ROUTING_TABLE_PATH',
    'AUTOPILOT_PACE_ROUTE_LEGACY', 'AUTOPILOT_DISPATCH_SIZE', 'AUTOPILOT_TASK_SIZE', 'AUTOPILOT_TEST_CN_GATE_OFF',
    'AUTOPILOT_ENDPOINTS_ENV', 'AUTOPILOT_ENDPOINT_LLMGW_URL', 'AUTOPILOT_ENDPOINT_LLMGW_TOKEN',
    'AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT',
  ]) delete spawnEnv[k];
  spawnEnv.AUTOPILOT_FLEET_BIN = path.join(home, 'no-such-fleet');
  const res = spawnSync('node', [CLI, '--role', 'implementer', '--pace', MISSING_PACE, '--json'], {
    encoding: 'utf8',
    cwd: home,
    env: spawnEnv,
  });
  assert.equal(res.status, 0);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.reason, 'local_fallback', 'no pace reading at all: an idle local engine rescues the pick');
  assert.ok(['qwen4', 'glimmer-1.5', 'inkling2', 'deepseek-local'].includes(parsed.engine));
});

// ---- general behind-pace preference (Fleet-Task 01M8NB95C6YD00CKJR5AZ8T52T) ----
const gbSelect = (rows, extra = {}) => selectEngine({
  pace: priorityPace(rows), pools: loadPools(), roles: loadRoles(), role: 'implementer', checkEndpoint: allEndpointsReady,
  exclude: 'minimax,deepseek-flash,glm-go', // the free-slot paid subs outrank every reading; these pin the behind filter
  ...extra,
});

test('(general-behind 1) a weekly pool 20+ points behind beats a pool that resets sooner, furthest behind first', () => {
  const rows = [
    paceRow('codex A', 30, 40, { class: 'scarce', hours_to_reset: 2 }), // old rule: best score (70/2)
    paceRow('agy', 10, 50, { hours_to_reset: 100 }),                    // slack 40, weekly
    paceRow('grok-cli', 25, 50, { hours_to_reset: 100 }),               // slack 25, weekly
  ];
  const res = gbSelect(rows);
  assert.equal(res.engine, 'agy');
  assert.equal(res.selected_by, 'behind_pace');
  assert.equal(res.runner_up, 'grok');
  // once agy fills to slack 15 it loses the preference and the next-most-behind takes over
  const res2 = gbSelect([rows[0], paceRow('agy', 35, 50, { hours_to_reset: 100 }), rows[2]]);
  assert.equal(res2.engine, 'grok');
});

test('(general-behind 2) below the 20-point bar the old quota score still decides', () => {
  const res = gbSelect([
    paceRow('codex A', 30, 40, { class: 'scarce', hours_to_reset: 2 }),
    paceRow('agy', 25, 40, { hours_to_reset: 100 }), // slack 15
  ]);
  assert.equal(res.engine, 'codex');
  assert.equal(res.selected_by, 'quota_score');
});

test('(general-behind 3) a stale pool never gets the preference', () => {
  const res = gbSelect([
    paceRow('codex A', 30, 40, { class: 'scarce', hours_to_reset: 2 }),
    paceRow('agy', 5, 60, { hours_to_reset: 100, stale: true }),
  ]);
  assert.equal(res.engine, 'codex');
});

test('(general-behind 4) negative control: with the preference disabled the sooner-resetting codex wins', () => {
  const src = fs.readFileSync(path.join(__dirname, 'pace-select.js'), 'utf8');
  const mutated = src.replace('reading.slack >= GENERAL_BEHIND_MIN_SLACK', 'false');
  assert.notEqual(mutated, src);
  const file = path.join(__dirname, `.mut-pace-select-${process.pid}.js`);
  fs.writeFileSync(file, mutated);
  try {
    const mod = require(file);
    const res = mod.selectEngine({
      pace: priorityPace([
        paceRow('codex A', 30, 40, { class: 'scarce', hours_to_reset: 2 }),
        paceRow('agy', 10, 50, { hours_to_reset: 100 }),
      ]), pools: loadPools(), roles: { ...loadRoles(), implementer_tiers: undefined }, role: 'implementer', checkEndpoint: allEndpointsReady,
      exclude: 'minimax,glm-go',
    });
    assert.equal(res.engine, 'codex');
  } finally { fs.rmSync(file, { force: true }); }
});

test('(general-behind 5) a kimi pool row with an unreachable broker is listed as kimi_broker_unreachable, never silently dropped', () => {
  const rows = [
    paceRow('agy', 10, 50, { hours_to_reset: 100 }),
    paceRow('kimi', 10, 50, { hours_to_reset: 100, seen_at: '2026-11-18T06:30:00Z' }),
  ];
  const env = { ...process.env, AUTOPILOT_KIMI_BROKER_SOCK: path.join(os.tmpdir(), 'no-such-broker.sock') };
  const res = gbSelect(rows, { env });
  assert.deepEqual(res.candidates.find((c) => c.engine === 'kimi'), { engine: 'kimi', reason: 'kimi_broker_unreachable' });
  assert.notEqual(res.engine, 'kimi');
  // counter-cases: excluded by the caller, or no kimi pool row in the pace file -> not listed
  assert.equal(gbSelect(rows, { env, exclude: 'kimi' }).candidates.some((c) => c.reason === 'kimi_broker_unreachable'), false);
  assert.equal(gbSelect([rows[0]], { env }).candidates.some((c) => c.reason === 'kimi_broker_unreachable'), false);
});

// route5c point 4: an unavailable kimi names WHY — kimi_broker_not_configured when
// nothing was ever set up (no paths file, no env override, no default socket,
// 「Kimi 路徑沒設定」), kimi_broker_unreachable when set up but dead. Hermetic: the
// paths file lives in a temp dir; the broker probe is stubbed; the host's real
// ~/.config is never read.
test('(route5c 4) an unavailable kimi is not_configured when never set up, unreachable when set up but dead', () => {
  const rows = [
    paceRow('agy', 10, 50, { hours_to_reset: 100 }),
    paceRow('kimi', 10, 50, { hours_to_reset: 100, seen_at: '2026-11-18T06:30:00Z' }),
  ];
  const base = {
    pace: priorityPace(rows), pools: loadPools(), roles: loadRoles(), role: 'implementer',
    checkEndpoint: allEndpointsReady, brokerAvailable: () => false, cwd: suiteRepoDir,
  };
  const configuredDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-kimi-reason-'));
  try {
    // rawSelectEngine: the suite wrapper injects AUTOPILOT_KIMI_BROKER_SOCK when the
    // caller's env has none — exactly the configured case this test must not assume.
    const hermeticEnv = {
      AUTOPILOT_LIVE_DIR: testLiveDir,
      AUTOPILOT_DISPATCH_RUNS_DIR: runsFixture,
      AUTOPILOT_GROK_PROBE: 'off',
      AUTOPILOT_TEST_CN_GATE_OFF: '1',
    };
    // Set up but dead: a temp paths file names kimi at a socket that does not exist.
    const pathsFile = path.join(configuredDir, 'broker-paths.json');
    fs.writeFileSync(pathsFile, JSON.stringify({ kimi: { socket: path.join(configuredDir, 'dead.sock'), workRoot: configuredDir } }));
    const configured = rawSelectEngine({ ...base, env: { ...hermeticEnv, AUTOPILOT_BROKER_PATHS_FILE: pathsFile } });
    assert.deepEqual(configured.filtered.find((f) => f.engine === 'kimi'), { engine: 'kimi', reason: 'kimi_broker_unreachable' },
      'a kimi entry in the paths file is set up: unreachable');

    // Never set up: no paths file, no env override. Only a host with a deployed
    // /srv/kimi-broker-team/sock counts as set up (unreachable); everywhere else the
    // reason is kimi_broker_not_configured.
    const bare = rawSelectEngine({ ...base, env: { ...hermeticEnv, AUTOPILOT_BROKER_PATHS_FILE: path.join(configuredDir, 'missing.json') } });
    const expected = fs.existsSync('/srv/kimi-broker-team/sock') ? 'kimi_broker_unreachable' : 'kimi_broker_not_configured';
    assert.deepEqual(bare.filtered.find((f) => f.engine === 'kimi'), { engine: 'kimi', reason: expected });
    assert.ok(bare.candidates.some((c) => c.engine === 'kimi' && c.reason === expected),
      `the candidates list carries the same reason: ${JSON.stringify(bare.candidates)}`);
  } finally {
    fs.rmSync(configuredDir, { recursive: true, force: true });
  }
});
// --- 01MASSMV6GZ231ZP3GB69SF3RZ: filtered (no_qualification_row) -------------------------------

test('filtered no_qualification_row: engines the qualification file has no row for are reported, never silent (negative control: with rows they vanish)', () => {
  const pools = {
    'minimax-m4': { key: 'minimax-m4', runner: 'cc-shim', endpoint: 'minimax', model: 'MiniMax-M4' },
    kimi: { key: 'kimi', runner: 'kimi', model: 'kimi-code/k3.2-flash' },
    'glm-go': { key: 'glm-go', runner: 'opencode', model: 'opencode-go/glm-5.4' },
  };
  // unpinned_seats would replace the allowed keys: null it so the implementer list rules.
  const roles = { ...loadRoles(), implementer: ['minimax-m4', 'kimi', 'glm-go'], unpinned_seats: null, implementer_tiers: undefined, priority: {}, role_models: {} };
  const base = {
    pace: priorityPace([]),
    pools,
    roles,
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    brokerAvailable: () => true,
    now: new Date('2026-11-13T04:00:00Z'),
    paidSubs: paidSubsState({}, { engines: new Map([['kimi', 'kimi'], ['glm-go', 'opencode-go']]) }),
    env: { AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs' },
  };
  const qualified = (rows) => ({ schema: QUALIFIED_SCHEMA, rows });

  // Only kimi-code/k3.2-flash has a qualification row: MiniMax-M4 and opencode-go/glm-5.4
  // are filtered, each with one stderr line.
  const stderrLines = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { stderrLines.push(String(chunk)); return true; };
  let res;
  try {
    res = selectEngine({
      ...base,
      qualified: qualified([
        { engine: 'kimi-code/k3.2-flash', runner: 'kimi', role: 'implementer', result: 'pass' },
      ]),
    });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.deepEqual([...res.filtered].sort((a, b) => a.key.localeCompare(b.key)), [
    { engine: 'opencode-go/glm-5.4', key: 'glm-go', reason: 'no_qualification_row' },
    { engine: 'MiniMax-M4', key: 'minimax-m4', reason: 'no_qualification_row' },
  ]);
  assert.equal(res.engine, 'kimi', 'the qualified kimi seat stays pickable');
  assert.ok(
    stderrLines.some((l) => l.includes('filtered MiniMax-M4 (no_qualification_row)')),
    `one stderr line per filtered engine (got ${JSON.stringify(stderrLines)})`,
  );
  assert.ok(stderrLines.some((l) => l.includes('filtered opencode-go/glm-5.4 (no_qualification_row)')));

  // Negative control: with a qualification row for every pool entry nothing is filtered.
  const clean = selectEngine({
    ...base,
    qualified: qualified([
      { engine: 'kimi-code/k3.2-flash', runner: 'kimi', role: 'implementer', result: 'pass' },
      { engine: 'MiniMax-M4', runner: 'cc-shim', role: 'implementer', result: 'provisional' },
      { engine: 'opencode-go/glm-5.4', runner: 'opencode', role: 'implementer', result: 'pass' },
    ]),
  });
  assert.deepEqual(clean.filtered, [], 'every engine has a row: nothing filtered');
});

// --- 01MASSMV6GZ231ZP3GB69SF3RZ: the free-slot tier orders by reset time ------------------------

test('paid-subscription free slots: the subscription whose weekly reset comes first wins; unknown resets rank after known ones', () => {
  const pools = {
    'alpha-a': { key: 'alpha-a', runner: 'ra', model: 'ma' },
    'alpha-b': { key: 'alpha-b', runner: 'rb', model: 'mb' },
    'beta-a': { key: 'beta-a', runner: 'rc', model: 'mc' },
    'beta-b': { key: 'beta-b', runner: 'rd', model: 'md' },
  };
  const roles = { ...loadRoles(), implementer: ['alpha-a', 'alpha-b', 'beta-a', 'beta-b'] };
  roles.paid_subscriptions = {
    alpha: { cap: 1, engines: ['alpha-a', 'alpha-b'] }, // table order first, but the later reset
    beta: { cap: 1, engines: ['beta-a', 'beta-b'] },
  };
  const paidSubs = paidSubsState({}, {
    caps: new Map([['alpha', 1], ['beta', 1]]),
    engines: new Map([['alpha-a', 'alpha'], ['alpha-b', 'alpha'], ['beta-a', 'beta'], ['beta-b', 'beta']]),
  });
  const base = {
    pools,
    roles,
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    brokerAvailable: () => true,
    now: new Date(Date.parse('2026-11-13T04:00:00Z')),
    paidSubs,
    env: { AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs' },
  };
  const pace = (alphaReset, betaReset) => priorityPace([
    // The "a" seats carry the subscriptions' known weekly resets (readings); the "b"
    // seats have no reading and walk the free-slot path.
    paceRow('alpha-a', 50, 60, alphaReset ? { reset_at: alphaReset } : {}),
    paceRow('beta-a', 50, 60, betaReset ? { reset_at: betaReset } : {}),
  ]);

  // beta resets earlier: beta-b wins even though alpha is first in the table.
  const betaFirst = selectEngine({ ...base, pace: pace(null, '2026-11-16T04:00:00Z') });
  assert.equal(betaFirst.engine, 'beta-b', `the earlier-reset subscription is picked: ${betaFirst.engine}`);
  assert.equal(betaFirst.reason, 'paid_subscription_free_slot');

  // Negative control: swap the resets and alpha-b wins instead.
  const alphaFirst = selectEngine({ ...base, pace: pace('2026-11-16T04:00:00Z', '2026-11-20T04:00:00Z') });
  assert.equal(alphaFirst.engine, 'alpha-b', 'swapping the reset times swaps the pick');

  // Unknown resets rank after known ones: with alpha's reset unknown, beta still wins.
  const unknownAlpha = selectEngine({ ...base, pace: pace(null, '2026-11-20T04:00:00Z') });
  assert.equal(unknownAlpha.engine, 'beta-b', 'a known reset ranks before an unknown one');
});

// --- 01MASSMV6GZ231ZP3GB69SF3RZ: codex cannot-exhaust-before-reset exception --------------------

test('codex whose fastest observed pace cannot exhaust the window joins the paid-subscription tier (negative control: a fast pace keeps the score order)', () => {
  const base = {
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    brokerAvailable: () => true,
    now: new Date(Date.parse('2026-11-13T04:00:00Z')),
    paidSubs: paidSubsState({}),
    exclude: 'minimax,glm-go,kimi,deepseek-flash', // the paid subs out: this pins the codex exception
    env: { AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs' },
  };
  const pace = (pctPerHour) => {
    const p = priorityPace([
      // agy: 40% left over ~3.5 h -> score ~11.4, the best measured reading.
      paceRow('agy', 60, 60, { hours_to_reset: 3.5, reset_at: '2026-11-13T07:30:00Z' }),
      // codex: 97% left over ~148 h -> score ~0.65, the slower score — but a slow observed
      // pace cannot burn it before the reset.
      paceRow('codex A', 3, 3, { hours_to_reset: 148, reset_at: '2026-11-19T16:00:00Z' }),
    ]);
    return { ...p, reading_pace: { codex: { pct_per_hour: pctPerHour, points: 3, span_ms: 3 * 3600 * 1000 } } };
  };

  const cannotExhaust = selectEngine({ ...base, pace: pace(0.1) });
  assert.equal(cannotExhaust.engine, 'codex', `0.1 pct/h over 148 h cannot exhaust 97%: codex is picked (got ${cannotExhaust.engine})`);
  assert.equal(cannotExhaust.reason, 'cannot_exhaust_before_reset');

  // Negative control: at 50 pct/h the window burns out long before the reset — the
  // ordinary quota score decides and agy wins.
  const fastPace = selectEngine({ ...base, pace: pace(50) });
  assert.equal(fastPace.engine, 'agy', `a fast pace keeps the measured order (got ${fastPace.engine})`);
  assert.notEqual(fastPace.reason, 'cannot_exhaust_before_reset');

  // No reading history at all (fewer than two points): no exception, agy wins.
  const noHistory = selectEngine({ ...base, pace: { ...pace(0.1), reading_pace: {} } });
  assert.equal(noHistory.engine, 'agy', 'without pace evidence the exception never applies');
});

// --- 01MASSMV6GZ231ZP3GB69SF3RZ: three consecutive discards stop the engine ---------------------

test('three consecutive discards in the dispatch records stop the engine (negative control: two discards do not)', () => {
  const manifest = (over) => Object.assign({
    run_id: 'run', role: 'implementer', runner: 'codex', model: 'gpt-6.1-terra',
    started_at: '2026-11-13T09:00:00Z', ended_at: '2026-11-13T10:00:00Z', final_status: 'completed', commit: 'abc1234',
  }, over);
  const writeManifests = (dir, specs) => {
    for (const [i, m] of specs.entries()) {
      fs.writeFileSync(path.join(dir, `${m.run_id}.manifest.json`), JSON.stringify({ ...m, run_id: `${m.run_id}-${i}` }));
    }
  };
  const pace = priorityPace([
    paceRow('agy', 30, 40),
    paceRow('codex A', 3, 3, { hours_to_reset: 148 }),
  ]);
  const base = {
    pace,
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    brokerAvailable: () => true,
    now: new Date(Date.parse('2026-11-13T11:00:00Z')),
    paidSubs: paidSubsState({}),
    exclude: 'minimax,glm-go,kimi,deepseek-flash',
  };

  const stoppedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-discards-'));
  try {
    writeManifests(stoppedDir, [
      manifest({ run_id: 'f1', final_status: 'failed', commit: '' }),
      manifest({ run_id: 'f2', final_status: 'timeout', commit: '' }),
      manifest({ run_id: 'f3', final_status: 'verify_failed', commit: '' }),
    ]);
    const res = selectEngine({ ...base, env: { AUTOPILOT_DISPATCH_RUNS_DIR: stoppedDir } });
    assert.deepEqual(res.stopped, [{ engine: 'codex', reason: 'three_discards' }]);
    assert.equal(res.engine, 'agy', 'the stopped codex is not picked');
    assert.equal(res.candidates.some((c) => c.engine === 'codex'), false,
      'the stopped codex is not among the pickable candidates');
    // The live caller passes no clock: these old failures have expired, fresh ones have not.
    const stoppedNow = () => selectEngine({ ...base, now: undefined, env: { AUTOPILOT_DISPATCH_RUNS_DIR: stoppedDir } })
      .stopped.map((x) => x.engine);
    assert.deepEqual(stoppedNow(), [], 'an old streak expires without an explicit clock');
    fs.rmSync(stoppedDir, { recursive: true, force: true });
    fs.mkdirSync(stoppedDir);
    writeManifests(stoppedDir, ['f1', 'f2', 'f3'].map((id) => manifest({
      run_id: id, final_status: 'failed', commit: '', ended_at: new Date(Date.now() - 60000).toISOString(),
    })));
    assert.deepEqual(stoppedNow(), ['codex'], 'a fresh streak still stops');
  } finally {
    fs.rmSync(stoppedDir, { recursive: true, force: true });
  }

  // Negative control: two discards around a success never stop the engine.
  const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-discards-'));
  try {
    writeManifests(cleanDir, [
      manifest({ run_id: 'f1', final_status: 'failed', commit: '' }),
      manifest({ run_id: 's1', final_status: 'completed', commit: 'abc1234' }),
      manifest({ run_id: 'f2', final_status: 'failed', commit: '' }),
    ]);
    const res = selectEngine({ ...base, env: { AUTOPILOT_DISPATCH_RUNS_DIR: cleanDir } });
    assert.deepEqual(res.stopped, [], 'no streak below three: nothing stopped');
    assert.equal(res.engine, 'agy', 'the best score still wins (codex 0.65 < agy 2.9)');
    assert.ok(res.candidates.some((c) => c.engine === 'codex' && c.pool === 'codex A'),
      'codex stays pickable (a scored candidate, slack_pts 0)');
  } finally {
    fs.rmSync(cleanDir, { recursive: true, force: true });
  }
});

// ==== route5b (task 01MASSMV6GZ231ZP3GB69SF3RZ) ==================================

// Point 1: the 5-hour guard (100% full and not yet reset -> not dispatched) judges
// EVERY engine with a 5-hour window — including engines that also have a weekly
// reading, codex among them — not only the no-weekly-reading paid-sub path.
test('(route5b 1) a 100% unreset 5-hour window blocks an engine with a weekly reading too', () => {
  const nowMs = Date.parse('2026-12-20T10:00:00Z');
  const base = {
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    brokerAvailable: () => true,
    now: new Date(nowMs),
    // Every paid sub at its cap: codex's weekly reading is the only thing left to pick.
    paidSubs: paidSubsState({ minimax: 1, kimi: 2, 'opencode-go': 2 }),
    env: { AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs' },
  };
  const pace = () => priorityPace([paceRow('codex A', 3, 3, { hours_to_reset: 24 })]);

  const withoutFiveHour = selectEngine({ ...base, pace: pace() });
  assert.equal(withoutFiveHour.engine, 'codex', 'the control: the weekly reading picks codex');

  const blocked = { ...pace(), five_hour: { codex: { used_pct: 100, resets_at_ms: nowMs + 3600 * 1000 } } };
  const res = selectEngine({ ...base, pace: blocked });
  assert.equal(res.reason, 'local_fallback', 'the 5-hour window is full and unreset: codex is not dispatched either');
  assert.equal(res.candidates.find((c) => c.engine === 'codex').reason, 'five_hour_full');

  // Negative controls: not full, or already reset — the engine stays pickable.
  const notFull = selectEngine({
    ...base,
    pace: { ...pace(), five_hour: { codex: { used_pct: 99, resets_at_ms: nowMs + 3600 * 1000 } } },
  });
  assert.equal(notFull.engine, 'codex', '99% is not full: codex is picked');

  const resetPassed = selectEngine({
    ...base,
    pace: { ...pace(), five_hour: { codex: { used_pct: 100, resets_at_ms: nowMs - 1000 } } },
  });
  assert.equal(resetPassed.engine, 'codex', 'the window already reset: codex is picked');
});

// Point 2: the concurrent cap is checked before ANY path selects a capped
// subscription — including an engine that carries a usable weekly reading.
test('(route5b 2) a capped subscription at its cap is blocked even when a fresh reading would pick it', () => {
  const nowMs = Date.parse('2026-12-20T10:00:00Z');
  // minimax carries the only (fresh, low-usage) reading and every other subscription
  // sits at its cap — under the old rules the reading wins.
  const pace = priorityPace([paceRow('minimax', 10, 12, { hours_to_reset: 24, reset_at: '2026-12-21T10:00:00Z' })]);
  const base = {
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    brokerAvailable: () => true,
    now: new Date(nowMs),
    env: { AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs', AUTOPILOT_TEST_CN_GATE_OFF: '1' },
  };

  const free = selectEngine({ ...base, pace, paidSubs: paidSubsState({ kimi: 2, 'opencode-go': 2 }) });
  // route6 point 4: with a free slot the reading-holding subscription dispatches first
  // (reason paid_subscription_free_slot) — the reading no longer keeps it measured.
  assert.equal(free.engine, 'minimax', 'the control: with a free slot the reading picks minimax');
  assert.equal(free.reason, 'paid_subscription_free_slot');

  const atCap = selectEngine({ ...base, pace, paidSubs: paidSubsState({ minimax: 1, kimi: 2, 'opencode-go': 2 }) });
  assert.equal(atCap.reason, 'local_fallback', 'the subscription is at its cap of 1: minimax is not picked through its reading');
  assert.equal(atCap.candidates.find((c) => c.engine === 'minimax').reason, 'subscription_at_cap');
});

// Point 6: expiry_window "five_hour" — the subscription ranks at the FRONT of the
// capped tier while its window runs, 3 picks per window, then stops until the next.
const fiveHourRoles = (expiry) => {
  const roles = { ...loadRoles(), paid_subscriptions: { ...loadRoles().paid_subscriptions } };
  roles.paid_subscriptions = {
    minimax: { cap: 1, engines: ['minimax'], ...(expiry ? { expiry_window: expiry } : {}) },
    kimi: { cap: 2, engines: ['kimi'] },
    'opencode-go': { cap: 2, engines: ['deepseek-flash', 'glm-go'] },
  };
  return roles;
};

test('(route5b 6a) expiry_window five_hour ranks the subscription at the front of the capped tier (weekly keeps the codex-first order)', () => {
  const base = {
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    brokerAvailable: () => true,
    now: new Date(Date.parse('2026-11-13T04:00:00Z')),
    paidSubs: paidSubsState({ kimi: 2, 'opencode-go': 2 }), // minimax: the only free sub slot
    exclude: 'kimi,deepseek-flash,glm-go',
    env: { AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs' },
  };
  const pace = (pctPerHour) => {
    const p = priorityPace([
      paceRow('agy', 60, 60, { hours_to_reset: 3.5, reset_at: '2026-11-13T07:30:00Z' }),
      paceRow('codex A', 3, 3, { hours_to_reset: 148, reset_at: '2026-11-19T16:00:00Z' }),
    ]);
    return { ...p, reading_pace: { codex: { pct_per_hour: pctPerHour, points: 3, span_ms: 3 * 3600 * 1000 } } };
  };

  // weekly (the default): codex's finite cannot-exhaust reset ranks before the
  // free-slot subscription with no known reset.
  const weekly = selectEngine({ ...base, pace: pace(0.1), roles: loadRoles() });
  assert.equal(weekly.engine, 'codex', 'the control: the default expiry_window (weekly) keeps codex in front');

  // five_hour: minimax sits at the front of the capped tier, ahead of codex.
  const fiveHour = selectEngine({ ...base, pace: pace(0.1), roles: fiveHourRoles('five_hour') });
  assert.equal(fiveHour.engine, 'minimax', 'the 5-hour expiry ranks minimax at the very front of the tier');
  assert.equal(fiveHour.reason, 'paid_subscription_free_slot');
});

test('(route5b 6b) expiry_window five_hour: three picks in the current window stop it until the next window', () => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'route5b-expiry-'));
  try {
    const nowMs = Date.parse('2026-12-20T10:00:00Z');
    const manifest = (i, startedAt) => ({
      run_id: `mm-${i}`, role: 'implementer', runner: 'cc-shim', endpoint: 'minimax',
      // Current implementer seat model (implementer_order -> role_models.implementer.minimax).
      model: 'MiniMax-M4', started_at: startedAt, ended_at: startedAt + 60 * 1000, final_status: 'completed', commit: 'abc1234',
    });
    // Three MiniMax picks inside the current epoch-aligned 5-hour window.
    for (let i = 0; i < 3; i += 1) {
      fs.writeFileSync(path.join(runsDir, `mm${i}.manifest.json`), JSON.stringify(manifest(i, nowMs - (i + 1) * 1200 * 1000)));
    }
    // One pick in the PREVIOUS window: must not count against this one.
    fs.writeFileSync(path.join(runsDir, 'mm-old.manifest.json'), JSON.stringify(manifest(9, nowMs - 6 * 3600 * 1000)));
    const base = {
      role: 'implementer',
      checkEndpoint: allEndpointsReady,
      brokerAvailable: () => true,
      now: new Date(nowMs),
      paidSubs: paidSubsState({ kimi: 2, 'opencode-go': 2 }),
      exclude: 'kimi,deepseek-flash,glm-go',
      env: { AUTOPILOT_DISPATCH_RUNS_DIR: runsDir, AUTOPILOT_TEST_CN_GATE_OFF: '1' },
    };
    const pace = priorityPace([paceRow('agy', 60, 60, { hours_to_reset: 3.5, reset_at: '2026-12-20T13:30:00Z' })]);

    const full = selectEngine({ ...base, pace, roles: fiveHourRoles('five_hour') });
    assert.equal(full.engine, 'agy', 'three picks already spent this window: minimax stops until the next one');
    assert.equal(full.candidates.find((c) => c.engine === 'minimax').reason, 'five_hour_expiry_full');

    // Negative control: with the default expiry_window (weekly) the manifest count
    // never applies — the concurrent cap does — and minimax keeps the pick.
    const weekly = selectEngine({ ...base, pace, roles: fiveHourRoles('weekly') });
    assert.equal(weekly.engine, 'minimax', 'weekly expiry: no per-window pick count, minimax is picked');
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

// Point 7: a pick admitted through the no-reading path over an untrusted reading is
// marked quota:"untrusted" — treated as no reading, never as 100% remaining.
test('(route5b 7) an untrusted reading shows up as quota:"untrusted" on the pick; a plain no-reading stays no_reading', () => {
  const nowMs = Date.parse('2026-12-20T10:00:00Z');
  const pace = priorityPace([paceRow('codex A', 3, 10)]);
  const base = {
    pace, role: 'implementer', checkEndpoint: allEndpointsReady,
    paidSubs: paidSubsState({ 'opencode-go': 2, kimi: 2 }), // only minimax's sub slot is free
    now: new Date(nowMs),
  };

  const plain = selectEngine({ ...base });
  assert.equal(plain.engine, 'minimax');
  assert.equal(plain.quota, 'no_reading', 'the control: a plain no-reading pick is marked no_reading');

  const untrusted = selectEngine({ ...base, pace: { ...pace, untrusted: { minimax: true } } });
  assert.equal(untrusted.engine, 'minimax', 'an untrusted reading still walks the no-reading rules');
  assert.equal(untrusted.quota, 'untrusted', 'the pick is marked untrusted, never treated as a full tank');
});

// Point 9: the runner-level engine classifier, shared by the replay and live routing.
test('(route5b 9) engineFamilyOf: runner-level classification — codex astra/sol are codex, cc-shim local endpoints are local, unknown runners stay unknown_engine', () => {
  const { engineFamilyOf } = require('./pace-select.js');
  const pools = loadPools();
  // A codex model the pool table has never heard of is still codex (the old
  // unknown_engine hole that dropped codex dispatches from the population).
  assert.equal(engineFamilyOf({ runner: 'codex', model: 'gpt-6.1-astra' }, pools), 'codex');
  assert.equal(engineFamilyOf({ runner: 'codex', model: 'gpt-6.1-sol' }, pools), 'codex');
  assert.equal(engineFamilyOf({ runner: 'codex', model: 'gpt-6.1-terra' }, pools), 'codex');
  // agy: non-Claude models are agy, Claude models are agyclaude.
  assert.equal(engineFamilyOf({ runner: 'agy', model: 'gemini-helium-ultra' }, pools), 'agy');
  assert.equal(engineFamilyOf({ runner: 'agy', model: 'claude-opus-5-5-medium' }, pools), 'agyclaude');
  // cursor / kimi: every model of the runner is the same engine.
  assert.equal(engineFamilyOf({ runner: 'cursor', model: 'grok-4.7-low' }, pools), 'cursor');
  assert.equal(engineFamilyOf({ runner: 'cursor', model: 'composer-9' }, pools), 'cursor');
  assert.equal(engineFamilyOf({ runner: 'kimi', model: 'kimi-code/kimi-for-coding' }, pools), 'kimi');
  // local: the local runner, and cc-shim over a local endpoint.
  assert.equal(engineFamilyOf({ runner: 'local', model: 'glimmer-1.5' }, pools), 'local');
  assert.equal(engineFamilyOf({ runner: 'cc-shim', endpoint: 'qwen_local', model: 'qwen4-a3b' }, pools), 'local');
  assert.equal(engineFamilyOf({ runner: 'cc-shim', endpoint: 'glm', model: 'glm-5.3' }, pools), 'glm');
  // cc-shim over the cloud endpoint is the MiniMax account, not a local seat.
  assert.equal(engineFamilyOf({ runner: 'cc-shim', endpoint: 'minimax', model: 'MiniMax-M4' }, pools), 'minimax');
  // unknown_engine only for runners nothing recognizes.
  assert.equal(engineFamilyOf({ runner: 'mystery', model: 'mystery-1' }, pools), 'unknown_engine');
  assert.equal(engineFamilyOf({ runner: '', model: '' }, pools), 'unknown_engine');
});

// --- engine-table integration (Fleet-Task 01MB00Q4N1XYQC8Z3HES2QKA5Y) ------------------------

test('(engine-table) pace-select.js reads the engine table instead of keeping hardcoded lists', () => {
  const src = fs.readFileSync(path.join(__dirname, 'pace-select.js'), 'utf8');
  assert.ok(src.includes("require('./lib/engine-table.js')"), 'pace-select.js must require lib/engine-table.js');
  assert.ok(!/const RUNNER_FAMILY = \{/.test(src), 'the hardcoded RUNNER_FAMILY map must be gone (lib/engine-table.js owns it)');
  assert.ok(!/const REVIEWER_FAMILY_EXCLUDE = \{/.test(src), 'the hardcoded REVIEWER_FAMILY_EXCLUDE map must be gone (lib/engine-table.js owns it)');
});

test('(engine-table) engineFamilyOf stays exported from pace-select.js and is the engine-table function', () => {
  const { engineFamilyOf: fromPaceSelect } = require('./pace-select.js');
  const { engineFamilyOf: fromTable } = require('./lib/engine-table.js');
  // replay-route.js requires engineFamilyOf through pace-select.js — the re-export
  // must stay the very same judgment, not a copy.
  assert.equal(fromPaceSelect, fromTable);
  const pools = loadPools();
  assert.equal(fromPaceSelect({ runner: 'agy', model: 'claude-opus-5-5-medium' }, pools), 'agyclaude');
});

test('(engine-table) qualified ordering: role list first, then pool-table order; non-string models never eligible', () => {
  const pools = {
    // Role list is ['zed', 'alpha']: zed and alpha are eligible and keep the role
    // order; beta is eligible but unlisted and appends after them in pool order.
    // gamma's model is not a string: the engine table drops it from the ordering
    // (and it could never be eligible anyway — poolEntryEligibleInQualified needs
    // a string model), so it never surfaces as a candidate.
    zed: { key: 'zed', runner: 'grok', model: 'grok-4.7' },
    beta: { key: 'beta', runner: 'kimi', model: 'kimi-code/k3.2-flash' },
    alpha: { key: 'alpha', runner: 'grok', model: 'grok-4.7' },
    gamma: { key: 'gamma', runner: 'grok', model: 42 },
  };
  const roles = { ...loadRoles(), implementer: ['zed', 'alpha'], unpinned_seats: null };
  const res = selectEngine({
    pace: priorityPace([]),
    pools,
    roles,
    role: 'implementer',
    checkEndpoint: allEndpointsReady,
    brokerAvailable: () => true,
    now: new Date('2026-11-13T04:00:00Z'),
    paidSubs: paidSubsState({}, { engines: new Map() }),
    env: { AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs' },
    qualified: {
      schema: QUALIFIED_SCHEMA,
      rows: [
        { engine: 'grok-4.7', runner: 'grok', role: 'implementer', result: 'pass' },
        { engine: 'kimi-code/k3.2-flash', runner: 'kimi', role: 'implementer', result: 'pass' },
      ],
    },
  });
  assert.deepEqual(res.candidates.map((c) => c.engine), ['zed', 'alpha', 'beta']);
  assert.ok(!res.candidates.some((c) => c.engine === 'gamma'), 'the non-string-model seat never becomes a candidate');
});

test('implementer tiers rank pools and prefer the account with most remaining quota', () => {
  const roles = loadRoles();
  const run = (agy, codex) => rawSelectEngine({
    pace: priorityPace([paceRow('agy', agy, 40), paceRow('codex A', codex, 40), paceRow('grok-cli', 1, 40)]),
    roles, pools: loadPools(), role: 'implementer', checkEndpoint: allEndpointsReady,
    exclude: 'minimax,glm-go,kimi', cwd: suiteRepoDir,
    env: { ...process.env, AUTOPILOT_LIVE_DIR: testLiveDir, AUTOPILOT_TEST_CN_GATE_OFF: '1' },
  });
  assert.equal(run(80, 20).engine, 'codex');
  assert.equal(run(20, 80).engine, 'agy');
});

test('claude-native fallback: no known candidate + unconfirmed -> engine null with claude_native_unconfirmed filtered', () => {
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-cnative-home-'));
  try {
    const r = selectEngine({
      pace: { schema: 'capacity.pace/1', generated_at: '2026-11-13T02:15:00Z', rows: [] },
      role: 'implementer',
      exclude: [...loadRoles().implementer, 'qwen4', 'glimmer-1.5', 'inkling2', 'deepseek-local'].join(','),
      checkEndpoint: allEndpointsReady,
      env: { HOME: emptyHome },
    });
    assert.equal(r.engine, null);
    assert.equal(r.reason, 'pace_unknown');
    assert.ok(r.filtered.some((f) => f.engine === 'claude-native' && f.reason === 'claude_native_unconfirmed'),
      JSON.stringify(r.filtered));
  } finally {
    fs.rmSync(emptyHome, { recursive: true, force: true });
  }
});

test('claude-native fallback: no known candidate + confirmed_at in config -> claude-native fallback', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-cnative-home-'));
  try {
    fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
    fs.writeFileSync(path.join(home, '.autopilot', 'config.json'),
      JSON.stringify({ implementer_claude_native: { confirmed_at: '2020-01-01T00:00:00Z' } }));
    const r = selectEngine({
      pace: { schema: 'capacity.pace/1', generated_at: '2026-11-13T02:15:00Z', rows: [] },
      role: 'implementer',
      exclude: [...loadRoles().implementer, 'qwen4', 'glimmer-1.5', 'inkling2', 'deepseek-local'].join(','),
      checkEndpoint: allEndpointsReady,
      env: { HOME: home },
    });
    assert.equal(r.engine, 'claude-native');
    assert.equal(r.reason, 'claude_native_fallback');
    assert.equal(r.runner, 'claude-native');
    assert.ok(r.model === null || (typeof r.model === 'string' && r.model !== ''),
      JSON.stringify(r));
    assert.deepEqual(r.candidates[r.candidates.length - 1],
      { engine: 'claude-native', reason: 'claude_native_fallback' });
    assert.ok(r.candidates.some((c) => c.engine === 'claude-native'), JSON.stringify(r.candidates));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('claude-native fallback: no feed and no role_models falls back to claude-sonnet-5-6, never null', () => {
  const roles = { ...loadRoles() };
  delete roles.role_models;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-cnative-home-'));
  try {
    const r = selectEngine({
      pace: { schema: 'capacity.pace/1', generated_at: '2026-11-13T02:15:00Z', rows: [] },
      role: 'implementer',
      roles,
      exclude: [...loadRoles().implementer, 'qwen4', 'glimmer-1.5', 'inkling2', 'deepseek-local'].join(','),
      checkEndpoint: allEndpointsReady,
      claudeNativeConfirmed: true,
      env: { HOME: home },
    });
    assert.equal(r.engine, 'claude-native');
    assert.equal(r.runner, 'claude-native');
    assert.equal(r.model, 'claude-sonnet-5-6');
    assert.equal(r.used_pct, null);
    assert.equal(r.reset_at, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('claude-native fallback: future confirmed_at stays unconfirmed even when --now is later', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-cnative-home-'));
  try {
    fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
    const futureConfirmed = new Date(Date.now() + 86400000).toISOString();
    fs.writeFileSync(path.join(home, '.autopilot', 'config.json'),
      JSON.stringify({ implementer_claude_native: { confirmed_at: futureConfirmed } }));
    const r = selectEngine({
      pace: { schema: 'capacity.pace/1', generated_at: '2026-11-13T02:15:00Z', rows: [] },
      role: 'implementer',
      exclude: [...loadRoles().implementer, 'qwen4', 'glimmer-1.5', 'inkling2', 'deepseek-local'].join(','),
      checkEndpoint: allEndpointsReady,
      now: new Date(Date.now() + 2 * 86400000),
      env: { HOME: home },
    });
    assert.equal(r.engine, null);
    assert.ok(r.filtered.some((f) => f.engine === 'claude-native' && f.reason === 'claude_native_unconfirmed'),
      JSON.stringify(r.filtered));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('claude-native fallback: excluded claude-native returns engine null with excluded filtered', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-cnative-home-'));
  try {
    fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
    fs.writeFileSync(path.join(home, '.autopilot', 'config.json'),
      JSON.stringify({ implementer_claude_native: { confirmed_at: '2020-01-01T00:00:00Z' } }));
    const r = selectEngine({
      pace: { schema: 'capacity.pace/1', generated_at: '2026-11-13T02:15:00Z', rows: [] },
      role: 'implementer',
      exclude: `${[...loadRoles().implementer, 'qwen4', 'glimmer-1.5', 'inkling2', 'deepseek-local'].join(',')},claude-native`,
      checkEndpoint: allEndpointsReady,
      env: { HOME: home },
    });
    assert.equal(r.engine, null);
    assert.ok(r.filtered.some((f) => f.engine === 'claude-native' && f.reason === 'excluded'),
      JSON.stringify(r.filtered));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('claude-native fallback: known candidate wins even when confirmed', () => {
  const r = selectEngine({
    pace: readFixture('ahead-vs-behind.json'),
    role: 'implementer',
    exclude: 'minimax,deepseek-flash,glm-go',
    checkEndpoint: allEndpointsReady,
    claudeNativeConfirmed: true,
    env: { AUTOPILOT_KIMI_BROKER_SOCK: '/nonexistent-kimi-broker-sock', AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs' },
  });
  assert.equal(r.engine, 'glm');
  assert.notEqual(r.reason, 'claude_native_fallback');
});

test('claude-native fallback: excludeFamily anthropic bars the confirmed fallback', () => {
  const r = selectEngine({
    pace: { schema: 'capacity.pace/1', generated_at: '2026-11-13T02:15:00Z', rows: [] },
    role: 'implementer',
    // Local engines are a last-resort fallback now; exclude them too so this test
    // still pins the claude-native family bar, not the local tier.
    exclude: [...loadRoles().implementer, 'qwen4', 'glimmer-1.5', 'inkling2', 'deepseek-local'].join(','),
    excludeFamily: 'anthropic',
    checkEndpoint: allEndpointsReady,
    claudeNativeConfirmed: true,
    env: { HOME: os.tmpdir() },
  });
  assert.equal(r.engine, null);
  assert.ok(r.filtered.some((f) => f.engine === 'claude-native' && f.reason === 'excluded_family'),
    JSON.stringify(r.filtered));
});

test('(cn-limit) implementer: non-code brief blocks minimax (cn_code_only); code brief admits it; cnLimitChecked:true admits without a brief', () => {
  const roles = { ...loadRoles(), implementer: ['minimax'] };
  const pace = { schema: 'capacity.pace/1', generated_at: '2026-11-13T02:15:00Z', rows: [] };
  const base = { pace, roles, role: 'implementer', checkEndpoint: allEndpointsReady, cwd: suiteRepoDir };
  const nonCodeBrief = path.join(testLiveDir, 'brief-noncode.md');
  fs.writeFileSync(nonCodeBrief, '# 任務\n\n請撰寫使用文件說明。\n');
  const codeBrief = path.join(testLiveDir, 'brief-code.md');
  fs.writeFileSync(codeBrief, '任務類型：純程式碼\n\n修復 pace-select 的選路。\n');

  // (a) Gate on (cnLimitChecked:false), non-code brief: minimax is blocked, never picked.
  const blocked = selectEngine({ ...base, cnLimitChecked: false, files: [nonCodeBrief] });
  assert.notEqual(blocked.engine, 'minimax');
  assert.ok(
    blocked.candidates.some((c) => c.engine === 'minimax' && c.reason === 'cn_code_only')
      || blocked.filtered.some((f) => f.reason === 'cn_code_only'),
    `expected cn_code_only for minimax, got candidates=${JSON.stringify(blocked.candidates)} filtered=${JSON.stringify(blocked.filtered)}`);

  // (b) Same gate on, but the brief is pure code: minimax is selectable.
  const codePick = selectEngine({ ...base, cnLimitChecked: false, files: [codeBrief] });
  assert.equal(codePick.engine, 'minimax', JSON.stringify(codePick));

  // (c) Harness default (cnLimitChecked:true via the wrapper) admits minimax with no brief at all.
  const checkedPick = selectEngine({ ...base });
  assert.equal(checkedPick.engine, 'minimax', JSON.stringify(checkedPick));
});
