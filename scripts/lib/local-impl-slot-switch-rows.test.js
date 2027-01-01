'use strict';
// local-impl-slot-switch-rows.test.js — L/XL table rows (Fleet-Task
// 01MB59Z2VY974P9EYPD9DQMZCH step 1b): when dispatch_defaults / an override
// writes engine_by_size.L or .XL, --switch-engine walks the table rows on the
// shared llmgw gateway per row (model), not per endpoint. Fake fleet binary +
// AUTOPILOT_LOCAL_SLOTS_CMD gateway answer only; no real gateway is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');

const SCRIPTS = path.resolve(__dirname, '..');
const LOOP = [127, 0, 0, 1].join('.');
const made = [];
function keep(dir) { made.push(dir); return dir; }
test.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

// llmgw on two rows: glimmer-1.5 rank 5, DeepSeek-V4.1-Flash rank 7.
function sandbox(opts = {}) {
  const root = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'lis-rowsel-')));
  const doc = {
    schema: 'fleet.model-pool/1', version: 7, generated_at: '2026-12-22T08:00:00Z',
    roles: { implementer: { cloud: [], local: ['glimmer-1.5', 'DeepSeek-V4.1-Flash'] } }, engine_rules: [],
    local_engines: [
      { id: 'glimmer-1.5', model: 'glimmer-1.5', state: 'ok', max_concurrency: 39, free: 12,
        dispatch: { endpoint: 'llmgw', base_url: `http://${LOOP}:12345`, rank: 5, roles: ['implementer'], family: 'meta', aliases: [] } },
      { id: 'DeepSeek-V4.1-Flash', model: 'DeepSeek-V4.1-Flash', state: 'ok', max_concurrency: 10, free: 9,
        dispatch: { endpoint: 'llmgw', base_url: `http://${LOOP}:12345`, rank: 7, roles: ['implementer'], family: 'deepseek', aliases: ['deepseek-local'] } },
    ],
    role_pools: { implementer: { cloud: [], local: [
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
      { runner: 'cc-shim', model: 'DeepSeek-V4.1-Flash', hint: 'published' },
    ] } },
  };
  if (opts.dispatchDefaults) doc.dispatch_defaults = opts.dispatchDefaults;
  const feed = JSON.stringify({ entries: [{ name: 'fleet.model-pool', payload: JSON.stringify(doc) }] });
  fs.writeFileSync(path.join(root, 'fleet'),
    `#!/usr/bin/env bash\n[[ "$1 $2" == "feed show" ]] || exit 2\ncat <<'EOF'\n${feed}\nEOF\n`, { mode: 0o755 });
  return root;
}

function gatewayDoc({ glimmer = 38, deepseek = 9, deepseekState = 'up' } = {}) {
  return { endpoints: [
    { id: 'glimmer-1.5', state: 'up', models: { 'glimmer-1.5': {} }, in_flight: 39 - glimmer, cap: { effective: 39 }, free_for_caller: glimmer },
    { id: 'deepseek', state: deepseekState, models: { 'DeepSeek-V4.1-Flash': {} }, in_flight: 10 - deepseek, cap: { effective: 10 }, free_for_caller: deepseek },
    { id: 'glm-a', state: 'up', models: { 'GLM-5.3-Flash': {} }, in_flight: 11, cap: { effective: 14 }, free_for_caller: 3 },
    { id: 'qwen-27b', state: 'up', models: { 'qwen-local': {} }, in_flight: 1, cap: { effective: 14 }, free_for_caller: 13 },
  ] };
}

function childEnv(root, slotsDoc) {
  return {
    PATH: process.env.PATH, HOME: root, AUTOPILOT_HOME: path.join(root, '.autopilot'), TMPDIR: os.tmpdir(),
    AUTOPILOT_FLEET_BIN: path.join(root, 'fleet'), AUTOPILOT_REPO: 'testrepo',
    AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(root, 'rr.json'),
    AUTOPILOT_LOCAL_SLOTS_CMD: `printf '%s\\n' '${JSON.stringify(slotsDoc)}'`,
  };
}

function resolveDispatch(root, slotsDoc, size) {
  const r = spawnSync('bash', [path.join(SCRIPTS, 'resolve-dispatch.sh'), '--role', 'implementer', '--size', size],
    { encoding: 'utf8', env: childEnv(root, slotsDoc), cwd: root });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

function switchEngine(root, slotsDoc, args) {
  const code = 'require(process.argv[1]).switchEngineFor(process.argv[2] ? JSON.parse(process.argv[2]) : {})'
    + '.then((r) => process.stdout.write(JSON.stringify(r)))';
  // opts carry env=cwd sentinel: child uses process.env; pass model/endpoint/size via argv JSON.
  const r = spawnSync(process.execPath, ['-e', code, path.join(SCRIPTS, 'lib', 'local-impl-slot.js'),
    JSON.stringify({ model: args.model, endpoint: args.endpoint, size: args.size, assumeDead: args.assumeDead === true, cfg: {} })],
    { encoding: 'utf8', env: childEnv(root, slotsDoc) });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const TABLE_L = { engine_by_size: { L: ['DeepSeek-V4.1-Flash', 'glimmer-1.5'] } };
const TABLE_L_XL = { engine_by_size: { L: ['DeepSeek-V4.1-Flash', 'glimmer-1.5'], XL: ['DeepSeek-V4.1-Flash', 'glimmer-1.5'] } };

test('A: L table puts DeepSeek first, both free -> DeepSeek', () => {
  const got = resolveDispatch(sandbox({ dispatchDefaults: TABLE_L }), gatewayDoc(), 'L');
  assert.equal(got.model, 'DeepSeek-V4.1-Flash', JSON.stringify(got));
  assert.equal(got.endpoint, 'llmgw');
});

test('B: L table, DeepSeek free_for_caller 0 -> glimmer', () => {
  const got = resolveDispatch(sandbox({ dispatchDefaults: TABLE_L }), gatewayDoc({ deepseek: 0 }), 'L');
  assert.equal(got.model, 'glimmer-1.5', JSON.stringify(got));
  assert.equal(got.endpoint, 'llmgw');
});

test('C: L table, DeepSeek backend paused -> glimmer', () => {
  const got = resolveDispatch(sandbox({ dispatchDefaults: TABLE_L }), gatewayDoc({ deepseekState: 'paused' }), 'L');
  assert.equal(got.model, 'glimmer-1.5', JSON.stringify(got));
});

test('D: XL table, both free -> DeepSeek', () => {
  const got = resolveDispatch(sandbox({ dispatchDefaults: TABLE_L_XL }), gatewayDoc(), 'XL');
  assert.equal(got.model, 'DeepSeek-V4.1-Flash', JSON.stringify(got));
});

test('E: no engine_by_size.L -> byte-identical old result (glimmer head)', () => {
  const got = resolveDispatch(sandbox({}), gatewayDoc(), 'L');
  assert.equal(got.model, 'glimmer-1.5', JSON.stringify(got));
  assert.equal(got.endpoint, 'llmgw');
  assert.equal(got.runner, 'local');
});

test('F: no L table, direct switchEngineFor named glimmer full -> unchanged old shape', async () => {
  const r = await switchEngine(sandbox({}), gatewayDoc({ glimmer: 0, deepseek: 0 }), { model: 'glimmer-1.5', endpoint: 'llmgw', size: 'L' });
  assert.equal(r.switch, true);
  assert.equal(r.detail, 'named_full');
  assert.equal(r.to.endpoint, 'qwen_local');
  assert.equal(typeof r.to.model, 'string');
  assert.equal(r.states.llmgw, 'full');
  assert.equal(r.slots.llmgw, 0);
});

test('G: S_compile table order ignored -> old S_compile head (qwen-local)', () => {
  const got = resolveDispatch(sandbox({ dispatchDefaults: { engine_by_size: { S_compile: ['DeepSeek-V4.1-Flash', 'glimmer-1.5'] } } }), gatewayDoc(), 'S_compile');
  assert.equal(got.model, 'qwen-local', JSON.stringify(got));
  assert.equal(got.endpoint, 'qwen_local');
});

test('H: table path, named DeepSeek full, glimmer free -> switches to glimmer', async () => {
  const r = await switchEngine(sandbox({ dispatchDefaults: TABLE_L }), gatewayDoc({ deepseek: 0 }), { model: 'DeepSeek-V4.1-Flash', endpoint: 'llmgw', size: 'L' });
  assert.equal(r.switch, true, JSON.stringify(r));
  assert.equal(r.to.model, 'glimmer-1.5', JSON.stringify(r));
  assert.equal(r.to.endpoint, 'llmgw');
  assert.equal(r.detail, 'named_full');
});

test('I: named by alias and dead mid-run -> the next row, never the same engine again', async () => {
  const r = await switchEngine(sandbox({ dispatchDefaults: TABLE_L }), gatewayDoc(), { model: 'deepseek-local', endpoint: 'llmgw', size: 'L', assumeDead: true });
  assert.equal(r.switch, true, JSON.stringify(r));
  assert.equal(r.to.model, 'glimmer-1.5', JSON.stringify(r));
});
