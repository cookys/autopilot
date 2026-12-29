'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const RESOLVE_SH = path.join(ROOT, 'scripts', 'resolve-dispatch.sh');
const ROUTING_JSON = path.join(ROOT, 'scripts', 'lib', 'routing-table.json');
const POLICY_JSON = path.join(ROOT, 'scripts', 'lib', 'data-class-policy.json');
const LANES_JSON = path.join(ROOT, 'scripts', 'lib', 'data-class-lanes.json');
const DRIFT_JS = path.join(ROOT, 'scripts', 'check-routing-table-drift.js');
const routingTable = require('../lib/routing-table');
const dataClassPolicy = require('../lib/data-class-policy');

function runResolve(args, extraEnv = {}) {
  const out = execFileSync('bash', [RESOLVE_SH, ...args], {
    cwd: ROOT,
    env: { ...process.env, AUTOPILOT_POOL_MECH_ROUTE: '0', ...extraEnv },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

test('resolve-dispatch.sh matches routing-table.json for every role and tree_role', () => {
  const table = routingTable.load();
  const implEnv = { AUTOPILOT_LOCAL_FIRST: '0', AGY_BIN: process.execPath, CODEX_BIN: '/nonexistent-codex' };
  for (const [role, expected] of Object.entries(table.roles)) {
    if (role === 'implementer') {
      const actual = runResolve(['--role', role], implEnv);
      assert.equal(actual.model, table.implementer_order.tiers[0].seats[0].model);
      assert.equal(actual.source, 'implementer-order');
      continue;
    }
    const actual = runResolve(['--role', role]);
    if (role === 'foreman' && table.foreman_order.some(seat => seat.model === actual.model)) {
      assert.equal(actual.source, 'default');
      continue;
    }
    assert.deepEqual(actual, { ...expected, source: 'default' }, `role=${role}`);
  }
  for (const [role, expected] of Object.entries(table.tree_roles)) {
    if (role === 'implementer') {
      const actual = runResolve(['--role', role, '--tree'], implEnv);
      assert.equal(actual.model, table.implementer_order.tiers[0].seats[0].model);
      assert.equal(actual.table, 'tree');
      continue;
    }
    const actual = runResolve(['--role', role, '--tree']);
    assert.deepEqual(actual, { ...expected, table: 'tree', source: 'default' }, `tree role=${role}`);
  }
});

test('single-source: modifying temp routing-table.json updates resolve-dispatch and data-class-policy simultaneously', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-single-'));
  try {
    const tmpTable = path.join(tmpDir, 'routing-table.json');
    const data = JSON.parse(fs.readFileSync(ROUTING_JSON, 'utf8'));
    data.roles.planner.model = 'haiku';
    data.lanes['test-single-lane'] = { data_class: 'internal', origin: 'manual', note: 'test' };
    fs.writeFileSync(tmpTable, JSON.stringify(data, null, 2));

    const resolved = runResolve(['--role', 'planner'], { AUTOPILOT_ROUTING_TABLE_PATH: tmpTable });
    assert.equal(resolved.model, 'haiku');

    const prevEnv = process.env.AUTOPILOT_ROUTING_TABLE_PATH;
    process.env.AUTOPILOT_ROUTING_TABLE_PATH = tmpTable;
    try {
      const lanes = dataClassPolicy.loadLanes();
      assert.equal(lanes['test-single-lane'].data_class, 'internal');
      assert.equal(routingTable.role('planner').model, 'haiku');
    } finally {
      if (prevEnv === undefined) delete process.env.AUTOPILOT_ROUTING_TABLE_PATH;
      else process.env.AUTOPILOT_ROUTING_TABLE_PATH = prevEnv;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('negative control: fake resolve-dispatch.sh with embedded DEFAULTS fails single-source check', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-neg-'));
  try {
    const fakeResolve = path.join(tmpDir, 'resolve-dispatch.sh');
    fs.writeFileSync(
      fakeResolve,
      '#!/usr/bin/env bash\ndeclare -A DEFAULTS\nDEFAULTS[planner]=\'{"model":"sonnet","mode":"plan","agent":"autopilot:planner"}\'\necho "${DEFAULTS[$2]}"\n',
      { mode: 0o755 }
    );
    const content = fs.readFileSync(fakeResolve, 'utf8');
    assert.match(content, /declare -A DEFAULTS/);

    const realContent = fs.readFileSync(RESOLVE_SH, 'utf8');
    assert.doesNotMatch(realContent, /declare -A DEFAULTS/);
    assert.doesNotMatch(realContent, /declare -A TREE_DEFAULTS/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('old seat_preference key removed from data-class-policy.json and data-class-lanes.json absent', () => {
  const policy = JSON.parse(fs.readFileSync(POLICY_JSON, 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(policy, 'seat_preference'), false);
  assert.equal(fs.existsSync(LANES_JSON), false);
});

test('drift check: passes on repo and fails when md disagrees with routing-table.json', () => {
  const okRes = spawnSync('node', [DRIFT_JS], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(okRes.status, 0, okRes.stderr);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-drift-'));
  try {
    const tmpTable = path.join(tmpDir, 'routing-table.json');
    const data = JSON.parse(fs.readFileSync(ROUTING_JSON, 'utf8'));
    data.roles.reviewer.model = 'haiku';
    fs.writeFileSync(tmpTable, JSON.stringify(data, null, 2));

    const badRes = spawnSync('node', [DRIFT_JS, '--table', tmpTable], { cwd: ROOT, encoding: 'utf8' });
    assert.notEqual(badRes.status, 0);
    assert.match(badRes.stderr, /DRIFT:.*reviewer/);

    // mode column is checked too (reviewer finding: model-only compare missed mode drift)
    const modeData = JSON.parse(fs.readFileSync(ROUTING_JSON, 'utf8'));
    modeData.roles.planner.mode = 'default';
    const modeTable = path.join(tmpDir, 'routing-table-mode.json');
    fs.writeFileSync(modeTable, JSON.stringify(modeData, null, 2));
    const modeRes = spawnSync('node', [DRIFT_JS, '--table', modeTable], { cwd: ROOT, encoding: 'utf8' });
    assert.notEqual(modeRes.status, 0);
    assert.match(modeRes.stderr, /DRIFT:.*planner.*mode/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Unregistered lanes are private by default (data-class-policy laneEntry): Claude, OpenAI, Google, xAI and
// local models pass, cloud Chinese models are refused; autopilot stays internal. Fake name here — the
// assertion is about the unregistered shape, not about any real seat.
test('private-demo is an unregistered lane: Claude, OpenAI, Google, xAI and local models pass, cloud Chinese models are refused; autopilot stays internal', () => {
  const policy = dataClassPolicy.loadPolicy();
  const lanes = dataClassPolicy.loadLanes();
  const prev = process.env.AUTOPILOT_DATA_CLASS_LANE_MODE;
  process.env.AUTOPILOT_DATA_CLASS_LANE_MODE = 'enforce';
  try {
    assert.equal(dataClassPolicy.laneEntry('private-demo', lanes).data_class, 'private');
    assert.equal(dataClassPolicy.laneEntry('private-demo', lanes).registered, false);
    assert.equal(dataClassPolicy.checkLane({ lane: 'private-demo', engine: 'sonnet' }, policy, lanes).ok, true);
    assert.equal(dataClassPolicy.checkLane({ lane: 'private-demo', engine: 'codex' }, policy, lanes).ok, true); // PM ruling 01M8P6KWST: OpenAI/Google/xAI allowed
    assert.equal(dataClassPolicy.checkLane({ lane: 'private-demo', engine: 'grok-4.7' }, policy, lanes).ok, true);
    assert.equal(dataClassPolicy.checkLane({ lane: 'private-demo', engine: 'kimi' }, policy, lanes).ok, false); // cloud Chinese barred
    assert.equal(dataClassPolicy.checkLane({ lane: 'private-demo', engine: 'glm-5.4', endpoint: 'glm-zai' }, policy, lanes).ok, false);
    assert.equal(dataClassPolicy.checkLane({ lane: 'autopilot', engine: 'codex' }, policy, lanes).ok, true); // negative control: internal stays open
  } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_DATA_CLASS_LANE_MODE; else process.env.AUTOPILOT_DATA_CLASS_LANE_MODE = prev;
  }
});
