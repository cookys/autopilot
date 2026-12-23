'use strict';
// Fleet-Task 01M9ECQMN4MHPEHPDKE4DA8ZM9 (operator a-59c02a0d via PM 01M9ECQMN4):
// Register local Qwen4 35B-A3B as a selectable /l5 & /l6 implementer (foreman grok-4.7 low),
// runner cc-shim + endpoint qwen4_35b_local, concurrency from endpoint_max_running,
// local private/infra lane & host-facts allowed for qwen4 only, one-row revocable.
// Run: node --test scripts/tests/qwen4-implementer-registration.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const RESOLVE_SH = path.join(ROOT, 'scripts', 'resolve-dispatch.sh');
const ROUTING_JSON = path.join(ROOT, 'scripts', 'lib', 'routing-table.json');
const ENDPOINTS_JSON = path.join(ROOT, 'scripts', 'lib', 'local-sandbox-endpoints.json');
const POOL_ROUTE_JS = path.join(ROOT, 'scripts', 'lib', 'pool-mech-route.js');
const DATA_CLASS_JS = path.join(ROOT, 'scripts', 'lib', 'data-class-policy.js');
const LAUNCH_JS = path.join(ROOT, 'scripts', 'lib', 'launch-decision.js');
const { decide: launchDecide } = require('../lib/launch-decision');
const { build: buildDispatchCommand } = require('../lib/dispatch-command');
const cnGate = require('../lib/cn-model-dispatch-gate');
const localRevExcl = require('../lib/local-reviewer-exclusion');
const { buildImplementationArgs } = require('../../src/engine/autopilot-engine');

const EXPECTED_PROVENANCE =
  'qualification failed (security_canary); admitted by operator a-59c02a0d via PM 01M9ECQMN4; revoke = remove this row';

function runResolve(args, extraEnv = {}) {
  // Default to a throwaway AUTOPILOT_HOME with a fake fleet returning an EMPTY
  // local_engines list, so resolve-dispatch never reads the host's real
  // published model-pool feed or cache (which would override the in-code cap
  // with max_running_source 'model_pool'). Callers that need a published row
  // pass their own AUTOPILOT_HOME/AUTOPILOT_FLEET_BIN via extraEnv.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-resolve-'));
  const docFile = path.join(dir, 'pool-doc.json');
  fs.writeFileSync(docFile, JSON.stringify({
    schema: 'fleet.model-pool/1', version: 1, generated_at: '2026-12-22T08:00:00Z',
    roles: { implementer: { cloud: [], local: ['qwen4-a3b'] } }, engine_rules: [], local_engines: [],
    role_pools: { implementer: { cloud: [], local: [{ runner: 'cc-shim', model: 'qwen4-a3b', hint: 'empty list' }] } },
  }));
  const fleet = path.join(dir, 'fleet');
  fs.writeFileSync(fleet, `#!/usr/bin/env bash\nnode -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(d)}]}))' "${docFile}"\n`);
  fs.chmodSync(fleet, 0o755);
  try {
    return spawnSync('bash', [RESOLVE_SH, ...args], {
      cwd: ROOT,
      env: {
        ...process.env,
        AUTOPILOT_POOL_MECH_ROUTE: '0',
        AUTOPILOT_LOCAL_FIRST: '0',
        MODEL_ROUTING_CONFIG_OVERRIDE: '/dev/null/nonexistent',
        AUTOPILOT_HOME: dir,
        AUTOPILOT_FLEET_BIN: fleet,
        ...extraEnv,
      },
      encoding: 'utf8',
      timeout: 30000,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('resolve-dispatch --role implementer --engine qwen4 resolves to cc-shim + qwen4_35b_local with foreman grok-4.7', () => {
  for (const alias of ['qwen4', 'qwen4-35b-a3b', 'qwen4-a3b', 'qwen4_35b_local']) {
    const res = runResolve(['--role', 'implementer', '--engine', alias]);
    assert.equal(res.status, 0, `alias=${alias} stderr=${res.stderr}`);
    const got = JSON.parse(res.stdout.trim());
    assert.equal(got.runner, 'cc-shim', `alias=${alias}`);
    assert.equal(got.endpoint, 'qwen4_35b_local', `alias=${alias}`);
    assert.equal(got.sandbox, 'bwrap', `alias=${alias}`);
    assert.equal(got.model, 'qwen4-a3b', `alias=${alias}`);
    assert.equal(got.foreman, 'grok-4.7', `alias=${alias}`);
    assert.equal(got.local, true, `alias=${alias}`);
    assert.equal(got.counts_toward_claude_subagent_cap, false, `alias=${alias}`);
    assert.equal(got.max_running_source, 'endpoint_max_running', `alias=${alias}`);
    assert.equal(got.max_running, 32, `alias=${alias} committed cap matches the gateway (llmgw 39, qwen4_35b_local 32, glm_local 14, qwen_local 14)`);
    assert.equal(got.provenance, EXPECTED_PROVENANCE, `alias=${alias}`);
    assert.equal(got.source, 'default', `alias=${alias}`);
  }

  // --tree mode preserves table:"tree" and the same tuple
  const treeRes = runResolve(['--role', 'implementer', '--tree', '--engine', 'qwen4']);
  assert.equal(treeRes.status, 0, treeRes.stderr);
  const treeGot = JSON.parse(treeRes.stdout.trim());
  assert.equal(treeGot.table, 'tree');
  assert.equal(treeGot.runner, 'cc-shim');
  assert.equal(treeGot.endpoint, 'qwen4_35b_local');
  assert.equal(treeGot.foreman, 'grok-4.7');

  // foreman role itself resolves to grok-4.7 low
  const fmRes = runResolve(['--role', 'foreman']);
  assert.equal(fmRes.status, 0, fmRes.stderr);
  const fm = JSON.parse(fmRes.stdout.trim());
  assert.equal(fm.model, 'grok-4.7');
  assert.equal(fm.runner, 'grok');
  assert.equal(fm.effort, 'low');

  // unset --engine is the local Qwen4 default
  const defRes = runResolve(['--role', 'implementer']);
  assert.equal(defRes.status, 0, defRes.stderr);
  assert.equal(JSON.parse(defRes.stdout.trim()).model, 'qwen4-a3b');
});

test('gateway model qwen4-a3b is the roster primary and the old id Qwen4-35B-A3B is still accepted', () => {
  const doc = JSON.parse(fs.readFileSync(ENDPOINTS_JSON, 'utf8'));
  const row = doc.endpoints.qwen4_35b_local;
  const meta = doc.endpoint_meta.qwen4_35b_local;
  assert.equal(row.models[0], 'qwen4-a3b');
  assert.equal(meta.expected_models[0], 'qwen4-a3b');
  assert.ok(row.models.includes('Qwen4-35B-A3B'));
  assert.ok(meta.expected_models.includes('Qwen4-35B-A3B'));
  assert.ok(row.aliases.includes('qwen4-a3b'));
});

test('registry: glm_local and qwen4_35b_local are no_token=true local lanes', () => {
  // Fleet-Task 01MA8JJ0F257SGTV9FGK9PT0Z8: glm_local joins qwen4_35b_local as a
  // no_token lane — seats run it through the gateway lane identity (x-lane, no
  // bearer) instead of demanding AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN (auth_failed).
  const doc = JSON.parse(fs.readFileSync(ENDPOINTS_JSON, 'utf8'));
  for (const name of ['glm_local', 'qwen4_35b_local']) {
    assert.equal(doc.endpoints[name].no_token, true, `${name}.no_token must be true`);
  }
});

test('resolve-dispatch --role implementer --engine qwen4 reads max_running dynamically from endpoint_max_running', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-maxrun-'));
  try {
    const tmpRouting = path.join(dir, 'routing-table.json');
    const tmpEndpoints = path.join(dir, 'local-sandbox-endpoints.json');
    fs.copyFileSync(ROUTING_JSON, tmpRouting);
    const epDoc = JSON.parse(fs.readFileSync(ENDPOINTS_JSON, 'utf8'));
    epDoc.endpoint_max_running = { ...epDoc.endpoint_max_running, qwen4_35b_local: 4 };
    if (epDoc.endpoints && epDoc.endpoints.qwen4_35b_local) epDoc.endpoints.qwen4_35b_local.max_running = 4;
    fs.writeFileSync(tmpEndpoints, JSON.stringify(epDoc, null, 2));

    const res = runResolve(['--role', 'implementer', '--engine', 'qwen4'], {
      AUTOPILOT_ROUTING_TABLE_PATH: tmpRouting,
    });
    assert.equal(res.status, 0, res.stderr);
    const got = JSON.parse(res.stdout.trim());
    assert.equal(got.max_running, 4);
    assert.equal(got.max_running_source, 'endpoint_max_running');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolve-dispatch --role implementer --engine qwen4 prefers a published qwen4_35b_local row (max_concurrency 7) over the in-code cap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-pool-'));
  try {
    const tmpRouting = path.join(dir, 'routing-table.json');
    const tmpEndpoints = path.join(dir, 'local-sandbox-endpoints.json');
    fs.copyFileSync(ROUTING_JSON, tmpRouting);
    const epDoc = JSON.parse(fs.readFileSync(ENDPOINTS_JSON, 'utf8'));
    epDoc.endpoint_max_running = { ...epDoc.endpoint_max_running, qwen4_35b_local: 4 };
    if (epDoc.endpoints && epDoc.endpoints.qwen4_35b_local) epDoc.endpoints.qwen4_35b_local.max_running = 4;
    fs.writeFileSync(tmpEndpoints, JSON.stringify(epDoc, null, 2));
    const docFile = path.join(dir, 'pool-doc.json');
    fs.writeFileSync(docFile, JSON.stringify({
      schema: 'fleet.model-pool/1', version: 3, generated_at: '2026-12-22T08:00:00Z',
      roles: { implementer: { cloud: [], local: ['qwen4-a3b'] } }, engine_rules: [],
      local_engines: [{
        id: 'qwen4-a3b', model: 'qwen4-a3b', state: 'ok', max_concurrency: 7, free: 2,
        dispatch: { endpoint: 'qwen4_35b_local', rank: 1, roles: ['implementer'], family: 'alibaba', aliases: [] },
      }],
      role_pools: { implementer: { cloud: [], local: [{ runner: 'cc-shim', model: 'qwen4-a3b', hint: 'published' }] } },
    }));
    const fleet = path.join(dir, 'fleet');
    fs.writeFileSync(fleet, `#!/usr/bin/env bash\nnode -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(d)}]}))' "${docFile}"\n`);
    fs.chmodSync(fleet, 0o755);

    const res = runResolve(['--role', 'implementer', '--engine', 'qwen4'], {
      AUTOPILOT_ROUTING_TABLE_PATH: tmpRouting,
      AUTOPILOT_HOME: dir,
      AUTOPILOT_FLEET_BIN: fleet,
    });
    assert.equal(res.status, 0, res.stderr);
    const got = JSON.parse(res.stdout.trim());
    assert.equal(got.max_running, 7, 'the published max_concurrency wins over the in-code cap 4');
    assert.equal(got.max_running_source, 'model_pool');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolve-dispatch --role implementer --engine qwen4 --emit-command includes cc-shim, endpoint, and --sandbox bwrap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-cmd-'));
  try {
    const brief = path.join(dir, 'brief.md');
    fs.writeFileSync(brief, 'Lane: private-demo\nRole: implementer\nTask: test\n');
    const res = runResolve([
      '--role', 'implementer',
      '--engine', 'qwen4',
      '--emit-command',
      '--prompt-file', brief,
      '--branch', 'feat/qwen4-smoke-check',
    ]);
    assert.equal(res.status, 0, res.stderr);
    const cmd = res.stdout.trim();
    assert.match(cmd, /scripts\/dispatch-hetero\.sh\b/);
    assert.match(cmd, /--runner cc-shim\b/);
    assert.match(cmd, /--endpoint qwen4_35b_local\b/);
    assert.match(cmd, /--sandbox bwrap\b/);
    assert.match(cmd, /--model qwen4-a3b\b/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('non-implementer role cannot select qwen4', () => {
  const res = runResolve(['--role', 'reviewer', '--engine', 'qwen4']);
  assert.notEqual(res.status, 0, 'reviewer role must refuse implementer-only qwen4 row');
});

test('negative control: removing the qwen4-35b-a3b row from routing-table.json makes resolution fail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-neg-'));
  try {
    const tmpRouting = path.join(dir, 'routing-table.json');
    const doc = JSON.parse(fs.readFileSync(ROUTING_JSON, 'utf8'));
    assert.ok(doc.implementer_engines && doc.implementer_engines['qwen4-35b-a3b'], 'row must exist before removal');
    delete doc.implementer_engines['qwen4-35b-a3b'];
    fs.writeFileSync(tmpRouting, JSON.stringify(doc, null, 2));

    const res = runResolve(['--role', 'implementer', '--engine', 'qwen4'], {
      AUTOPILOT_ROUTING_TABLE_PATH: tmpRouting,
    });
    assert.equal(res.status, 1, `expected exit 1 after removing row, got ${res.status} stdout=${res.stdout}`);
    assert.match(res.stderr, /unknown implementer engine/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('private & infra lanes + host facts in brief are allowed for local qwen4_35b_local only; other CN engines stay barred', () => {
  // 1. data-class-policy check-lane: unregistered private (private-demo), infra (hangar), unregistered ("") allow local qwen4
  for (const lane of ['private-demo', 'hangar', '']) {
    const args = [DATA_CLASS_JS, 'check-lane', '--engine', 'qwen4-35b-a3b', '--endpoint', 'qwen4_35b_local'];
    if (lane) args.push('--lane', lane);
    const r = spawnSync(process.execPath, args, {
      env: { ...process.env, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce' },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, `check-lane lane=${lane || '(empty)'} stderr=${r.stderr}`);
  }
  // Cloud qwen (no endpoint or cloud endpoint) and other CN engines stay refused on private lane private-demo
  for (const bad of [
    ['--lane', 'private-demo', '--engine', 'qwen4-35b-a3b'],
    ['--lane', 'private-demo', '--engine', 'qwen4-35b-a3b', '--endpoint', 'qwen'],
    ['--lane', 'private-demo', '--engine', 'kimi'],
    ['--lane', 'private-demo', '--engine', 'MiniMax-M3.1-Flash', '--endpoint', 'minimax'],
  ]) {
    const r = spawnSync(process.execPath, [DATA_CLASS_JS, 'check-lane', ...bad], {
      env: { ...process.env, AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce' },
      encoding: 'utf8',
    });
    assert.equal(r.status, 3, `expected refusal for ${bad.join(' ')}`);
  }
  // Transcript data-class still refuses local qwen4
  const tr = runResolve(['--role', 'implementer', '--engine', 'qwen4', '--data-class', 'transcript']);
  assert.equal(tr.status, 3, `transcript must still refuse local qwen4, got ${tr.status}`);

  // 2. pool-mech-route private-model-ok & resolve-dispatch on private lane private-demo
  const okPm = spawnSync(process.execPath, [
    POOL_ROUTE_JS, 'private-model-ok', '--model', 'qwen4-35b-a3b', '--endpoint', 'qwen4_35b_local', '--lane', 'private-demo',
  ], { encoding: 'utf8' });
  assert.equal(okPm.status, 0, 'private-model-ok allows local qwen4_35b_local on lane private-demo');

  const badPmNoEp = spawnSync(process.execPath, [
    POOL_ROUTE_JS, 'private-model-ok', '--model', 'qwen4-35b-a3b', '--lane', 'private-demo',
  ], { encoding: 'utf8' });
  assert.equal(badPmNoEp.status, 1, 'private-model-ok still refuses cloud qwen4 without local endpoint on lane private-demo');

  const badPmMinimax = spawnSync(process.execPath, [
    POOL_ROUTE_JS, 'private-model-ok', '--model', 'MiniMax-M3.1-Flash', '--endpoint', 'minimax', '--lane', 'private-demo',
  ], { encoding: 'utf8' });
  assert.equal(badPmMinimax.status, 1, 'private-model-ok still refuses minimax on lane private-demo');

  const rdPriv = runResolve(['--role', 'implementer', '--engine', 'qwen4'], { AUTOPILOT_LANE: 'private-demo' });
  assert.equal(rdPriv.status, 0, `resolve-dispatch on lane private-demo failed: ${rdPriv.stderr}`);

  // 3. launch-decision on private lane private-demo routes as hetero (not claude subagent) with endpoint + bwrap
  const launchRes = spawnSync(process.execPath, [
    LAUNCH_JS, '--json', rdPriv.stdout.trim(), '--branch', 'feat/priv-qwen4',
  ], {
    env: { ...process.env, AUTOPILOT_LANE: 'private-demo' },
    encoding: 'utf8',
  });
  assert.equal(launchRes.status, 0, `launch-decision failed: ${launchRes.stderr}`);
  const launched = JSON.parse(launchRes.stdout.trim());
  assert.equal(launched.launch, 'hetero');
  assert.equal(launched.runner, 'cc-shim');
  assert.ok(launched.argv.includes('--endpoint') && launched.argv.includes('qwen4_35b_local'));
  assert.ok(launched.argv.includes('--sandbox') && launched.argv.includes('bwrap'));

  // Negative check on launch-decision: cloud qwen4 without qwen4_35b_local stays refused on lane private-demo
  const badLaunch = spawnSync(process.execPath, [
    LAUNCH_JS, '--json', JSON.stringify({ engine: 'qwen4', runner: 'cc-shim', model: 'qwen4-35b-a3b', endpoint: 'qwen' }),
  ], {
    env: { ...process.env, AUTOPILOT_LANE: 'private-demo' },
    encoding: 'utf8',
  });
  assert.equal(badLaunch.status, 3, 'cloud qwen endpoint must stay refused by launch-decision on private lane');

  // 4. CN dispatch gate: private repo + host facts in brief allowed ONLY when qwen4_35b_local resolves locally
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-cngate-'));
  try {
    const repoDir = path.join(dir, 'private-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    const brief = path.join(repoDir, 'brief.md');
    // Synthetic host-fact lines built dynamically so committed test source has no literal private IP
    const syntheticRfc1918 = ['10', '20', '30', '40'].join('.');
    fs.writeFileSync(brief, `Lane: private-demo\nHost: node01.internal (${syntheticRfc1918})\nTask: fix private repo\n`);
    const cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(cfgPath, '{}');

    const localAllowed = cnGate.check({
      runner: 'cc-shim',
      model: 'qwen4-35b-a3b',
      endpoint: 'qwen4_35b_local',
      cwd: repoDir,
      files: [brief],
      env: {
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: 'http://127.0.0.1:30010',
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: '',
        AUTOPILOT_CONFIG: cfgPath,
      },
    });
    assert.equal(localAllowed.allowed, true, `local qwen4 must pass CN gate on private repo with host facts: ${JSON.stringify(localAllowed)}`);

    const extRefused = cnGate.check({
      runner: 'cc-shim',
      model: 'qwen4-35b-a3b',
      endpoint: 'qwen4_35b_local',
      cwd: repoDir,
      files: [brief],
      env: {
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: 'https://external.example/v1',
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: 'tok',
        AUTOPILOT_CONFIG: cfgPath,
      },
    });
    assert.equal(extRefused.allowed, false);
    assert.equal(extRefused.cls, 'local_name_external_host');

    const cloudMinimaxRefused = cnGate.check({
      runner: 'cc-shim',
      model: 'MiniMax-M3.1-Flash',
      endpoint: 'minimax',
      cwd: repoDir,
      files: [brief],
      env: {
        AUTOPILOT_ENDPOINT_MINIMAX_URL: 'https://api.minimax.io/anthropic',
        AUTOPILOT_ENDPOINT_MINIMAX_TOKEN: 'tok',
        AUTOPILOT_CONFIG: cfgPath,
      },
    });
    assert.equal(cloudMinimaxRefused.allowed, false, 'other CN engine must remain barred on private repo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/l5 & /l6 engine wiring: buildImplementationArgs sandboxes qwen4_35b_local and local-reviewer-exclusion decorrelates it', () => {
  const args = buildImplementationArgs({
    roster: {
      implementer_runner: 'cc-shim',
      implementer_engine: 'qwen4-35b-a3b',
      implementer_effort: 'medium',
      implementer_endpoint: 'qwen4_35b_local',
    },
    promptFile: '/tmp/brief.md',
    branch: 'feat/qwen4-l5',
    base: 'a'.repeat(40),
    cwd: ROOT,
  });
  assert.ok(args.includes('--runner') && args[args.indexOf('--runner') + 1] === 'cc-shim');
  assert.ok(args.includes('--model') && args[args.indexOf('--model') + 1] === 'qwen4-35b-a3b');
  assert.ok(args.includes('--endpoint') && args[args.indexOf('--endpoint') + 1] === 'qwen4_35b_local');
  assert.ok(args.includes('--sandbox') && args[args.indexOf('--sandbox') + 1] === 'bwrap');
  assert.ok(args.includes('--worktree-parent'));

  // Cross-family reviewer decorrelation recognizes qwen4_35b_local even if model is an opaque alias
  assert.equal(localRevExcl.implementerIsLocalQwen({ runner: 'cc-shim', endpoint: 'qwen4_35b_local', model: 'qwen4-35b-a3b' }), true);
  assert.equal(localRevExcl.implementerIsLocalQwen({ runner: 'cc-shim', endpoint: 'qwen4_35b_local', model: 'local-alias' }), true);
  const filtered = localRevExcl.filterReviewers(
    [{ model: 'Qwen3.8-27B-QUASAR-NVFP4', endpoint: 'qwen_local' }, { model: 'gpt-6.1-sol', runner: 'codex' }],
    { runner: 'cc-shim', endpoint: 'qwen4_35b_local', model: 'qwen4-35b-a3b' },
  );
  assert.equal(filtered.dropped, 1);
  assert.deepEqual(filtered.seats.map((s) => s.model), ['gpt-6.1-sol']);
});

test('scope isolation: other cc-shim engines (minimax, qwen_local, glm_local) keep develop argv and command unchanged', () => {
  // 1. launch-decision.js: minimax (another cc-shim engine with endpoint) keeps exact develop argv (no --endpoint, no --sandbox)
  const mmLaunch = launchDecide(
    {
      engine: 'minimax',
      runner: 'cc-shim',
      model: 'MiniMax-M3.1-Flash',
      endpoint: 'minimax',
      pool: 'minimax',
      source: 'pool-route',
    },
    { branch: 'feat/mm-argv-check', 'prompt-file': '/tmp/brief.md' },
    {},
  );
  assert.equal(mmLaunch.code, 0, mmLaunch.err);
  assert.deepEqual(mmLaunch.out.argv, [
    'scripts/dispatch-hetero.sh',
    '--runner', 'cc-shim',
    '--model', 'MiniMax-M3.1-Flash',
    '--no-campaign',
    '--pin-reason', 'pool-route minimax',
    '--branch', 'feat/mm-argv-check',
    '--prompt-file', '/tmp/brief.md',
  ]);

  // 2. launch-decision.js: other local cc-shim routes (qwen_local, glm_local) also keep exact develop argv
  for (const other of [
    { engine: 'qwen_local', runner: 'cc-shim', model: 'Qwen3.8-27B', endpoint: 'qwen_local' },
    { engine: 'glm_local', runner: 'cc-shim', model: 'glm-5.3-flash', endpoint: 'glm_local' },
  ]) {
    const res = launchDecide(other, {}, {});
    assert.equal(res.code, 0, res.err);
    assert.deepEqual(res.out.argv, [
      'scripts/dispatch-hetero.sh',
      '--runner', 'cc-shim',
      '--model', other.model,
      '--no-campaign',
      '--pin-reason', `pool-route ${other.engine}`,
    ], `launch-decision leaked extra flags for ${other.engine}`);
  }

  // 3. dispatch-command.js: minimax, qwen_local, glm_local keep exact develop command (no --sandbox bwrap)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-scope-'));
  try {
    const brief = path.join(dir, 'brief.md');
    fs.writeFileSync(brief, 'Lane: autopilot\nRole: implementer\nTask: scope check\n');

    const mmCmd = buildDispatchCommand({
      json: JSON.stringify({
        role: 'implementer',
        engine: 'minimax',
        runner: 'cc-shim',
        endpoint: 'minimax',
        model: 'MiniMax-M3.1-Flash',
      }),
      promptFile: brief,
      branch: 'feat/mm-cmd-check',
      repoDir: ROOT,
    });
    assert.equal(
      mmCmd.command,
      `scripts/dispatch-hetero.sh --branch feat/mm-cmd-check --no-campaign --prompt-file ${brief} --runner cc-shim --endpoint minimax --model MiniMax-M3.1-Flash`,
    );

    for (const [label, route] of [
      ['qwen_local', { role: 'implementer', runner: 'cc-shim', endpoint: 'qwen_local', model: 'Qwen3.8-27B' }],
      ['glm_local', { role: 'implementer', runner: 'cc-shim', endpoint: 'glm_local', model: 'glm-5.3-flash' }],
    ]) {
      const cmd = buildDispatchCommand({
        json: JSON.stringify(route),
        promptFile: brief,
        branch: `feat/${label}-cmd-check`,
        repoDir: ROOT,
      });
      assert.equal(
        cmd.command,
        `scripts/dispatch-hetero.sh --branch feat/${label}-cmd-check --no-campaign --prompt-file ${brief} --runner cc-shim --endpoint ${route.endpoint} --model ${route.model}`,
        `dispatch-command leaked --sandbox for ${label}`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reverse control: a local route with a case-differing or unlisted model/endpoint name still goes local (no cloud fall-through)', () => {
  // Operator ruling (fleet 01M9FH07YQ): the local flags are no longer gated on a
  // case-insensitive list-membership match. A local cc-shim route hits its endpoint
  // with the roster-registered model as-is; nothing is rewritten and nothing is
  // re-dispatched to cloud over a name the list does not carry.
  for (const route of [
    { engine: 'qwen4', runner: 'cc-shim', model: 'Qwen4-35B-A3B', endpoint: 'QWEN4_35B_LOCAL', local: true }, // endpoint name case differs from the roster
    { engine: 'qwen4', runner: 'cc-shim', model: 'qwen4-35b-a3b', endpoint: 'qwen4_35b_local', local: true }, // model id case differs / not a roster models id
    { engine: 'brandnew', runner: 'cc-shim', model: 'Brand-New-Model', endpoint: 'brand_new_local', local: true }, // endpoint not in the roster list at all
  ]) {
    const res = launchDecide(route, {}, {});
    assert.equal(res.code, 0, res.err);
    assert.ok(res.out.argv.includes('--endpoint'), `launch-decision dropped --endpoint for ${route.endpoint}`);
    assert.equal(res.out.argv[res.out.argv.indexOf('--endpoint') + 1], route.endpoint, 'endpoint must pass through as written');
    assert.ok(res.out.argv.includes('--sandbox'), `launch-decision dropped --sandbox for ${route.endpoint}`);
    assert.equal(res.out.argv[res.out.argv.indexOf('--sandbox') + 1], 'bwrap');
    assert.equal(res.out.argv[res.out.argv.indexOf('--model') + 1], route.model, 'the roster-registered model must pass through as-is');
  }
  // dispatch-command.js: the emitted command keeps both local flags the same way
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-rev-'));
  try {
    const brief = path.join(dir, 'brief.md');
    fs.writeFileSync(brief, 'Lane: autopilot\nRole: implementer\nTask: reverse control\n');
    for (const [label, ep] of [['case-differs', 'QWEN4_35B_LOCAL'], ['unlisted', 'brand_new_local']]) {
      const cmd = buildDispatchCommand({
        json: JSON.stringify({ role: 'implementer', runner: 'cc-shim', endpoint: ep, model: 'Qwen4-35B-A3B', local: true }),
        promptFile: brief,
        branch: `feat/rev-${label}`,
        repoDir: ROOT,
      });
      assert.ok(cmd.command.includes(`--endpoint ${ep}`), `dispatch-command dropped --endpoint ${ep}`);
      assert.match(cmd.command, /--sandbox bwrap/, `dispatch-command dropped --sandbox for ${label} endpoint`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('engine-flag endpoint binding: mismatched --endpoint is rejected and cannot override engine endpoint in data-class check', () => {
  // 1. Mismatched --endpoint on --engine qwen4 (with or without --tree / --data-class) is rejected (exit 2)
  for (const args of [
    ['--role', 'implementer', '--engine', 'qwen4', '--endpoint', 'minimax'],
    ['--role', 'implementer', '--engine', 'qwen4', '--endpoint', 'qwen_local'],
    ['--role', 'implementer', '--tree', '--engine', 'qwen4', '--endpoint', 'minimax'],
    ['--role', 'implementer', '--engine', 'qwen4', '--endpoint', 'haiku', '--data-class', 'transcript'],
  ]) {
    const res = runResolve(args);
    assert.equal(res.status, 2, `expected exit 2 for ${args.join(' ')}, got ${res.status} stdout=${res.stdout} stderr=${res.stderr}`);
    assert.equal(res.stdout.trim(), '', `mismatch must emit no route JSON for ${args.join(' ')}`);
    assert.match(res.stderr, /endpoint mismatch/i, `expected mismatch reason on stderr for ${args.join(' ')}`);
  }

  // 2. Matching --endpoint succeeds (including case-insensitive match) and still runs data-class against engine endpoint
  for (const ep of ['qwen4_35b_local', 'QWEN4_35B_LOCAL']) {
    const ok = runResolve(['--role', 'implementer', '--engine', 'qwen4', '--endpoint', ep]);
    assert.equal(ok.status, 0, `matching --endpoint ${ep} failed: ${ok.stderr}`);
    const parsed = JSON.parse(ok.stdout.trim());
    assert.equal(parsed.endpoint, 'qwen4_35b_local');
  }
  const treeOk = runResolve(['--role', 'implementer', '--tree', '--engine', 'qwen4', '--endpoint', 'qwen4_35b_local']);
  assert.equal(treeOk.status, 0, treeOk.stderr);
  assert.equal(JSON.parse(treeOk.stdout.trim()).table, 'tree');

  const trMatch = runResolve(['--role', 'implementer', '--engine', 'qwen4', '--endpoint', 'qwen4_35b_local', '--data-class', 'transcript']);
  assert.equal(trMatch.status, 3, `matching endpoint must still fail transcript data-class, got ${trMatch.status}`);

  // 3. Negative control for data-class override: engine with allowed model (grok-4.7) but denied endpoint
  // (qwen4_35b_local) cannot pass --data-class transcript by supplying --endpoint haiku.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen4-ep-override-'));
  try {
    const tmpRouting = path.join(dir, 'routing-table.json');
    const doc = JSON.parse(fs.readFileSync(ROUTING_JSON, 'utf8'));
    doc.implementer_engines['synth-ep-bound'] = {
      key: 'synth-ep-bound',
      aliases: ['synth-ep-bound'],
      role: 'implementer',
      foreman: 'sonnet-5.5',
      runner: 'cc-shim',
      endpoint: 'qwen4_35b_local',
      model: 'grok-4.7',
      family: 'xai',
      local: true,
    };
    doc.implementer_engines['synth-no-ep'] = {
      key: 'synth-no-ep',
      aliases: ['synth-no-ep'],
      role: 'implementer',
      foreman: 'sonnet-5.5',
      runner: 'codex',
      endpoint: '',
      model: 'grok-4.7',
      family: 'xai',
      local: false,
    };
    fs.writeFileSync(tmpRouting, JSON.stringify(doc, null, 2));

    // Without --endpoint: data-class checks engine's own endpoint (qwen4_35b_local -> alibaba) and refuses (exit 3)
    const ownEpRefused = runResolve(
      ['--role', 'implementer', '--engine', 'synth-ep-bound', '--data-class', 'transcript'],
      { AUTOPILOT_ROUTING_TABLE_PATH: tmpRouting },
    );
    assert.equal(ownEpRefused.status, 3, `engine own endpoint must fail transcript, got ${ownEpRefused.status} stderr=${ownEpRefused.stderr}`);
    assert.match(ownEpRefused.stderr, /endpoint qwen4_35b_local/);

    // With mismatched --endpoint haiku: must NOT override data-class check to pass; rejected with exit 2
    const overrideRefused = runResolve(
      ['--role', 'implementer', '--engine', 'synth-ep-bound', '--endpoint', 'haiku', '--data-class', 'transcript'],
      { AUTOPILOT_ROUTING_TABLE_PATH: tmpRouting },
    );
    assert.equal(overrideRefused.status, 2, `mismatched --endpoint must be rejected (exit 2), got ${overrideRefused.status} stdout=${overrideRefused.stdout} stderr=${overrideRefused.stderr}`);
    assert.equal(overrideRefused.stdout.trim(), '');
    assert.match(overrideRefused.stderr, /endpoint mismatch/i);

    // Engine with empty own endpoint + user-supplied --endpoint: rejected with exit 2
    const emptyEpMismatch = runResolve(
      ['--role', 'implementer', '--engine', 'synth-no-ep', '--endpoint', 'qwen_local', '--data-class', 'transcript'],
      { AUTOPILOT_ROUTING_TABLE_PATH: tmpRouting },
    );
    assert.equal(emptyEpMismatch.status, 2, `user --endpoint on endpointless engine must be rejected (exit 2), got ${emptyEpMismatch.status}`);
    assert.match(emptyEpMismatch.stderr, /endpoint mismatch/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
