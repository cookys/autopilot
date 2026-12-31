'use strict';
// local-impl-slot-rows.test.js — per-row selection on one gateway (Fleet-Task
// 01MB59Z2VY974P9EYPD9DQMZCH): two published rows on the SAME endpoint (llmgw)
// are each probed in rank order; a full / draining / role-excluded / no-dispatch
// first row falls through to the next row instead of endpoint-level dedupe
// dropping every later model on the gateway. Follows local-impl-slot-pool.test.js:
// fake fleet binary + fake loopback gateway; the child env is built from nothing,
// so no host endpoint, seat or home setting is inherited.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SCRIPTS = path.resolve(__dirname, '..');
const LOOP = [127, 0, 0, 1].join('.');
const url = (port) => `http://${LOOP}:${port}`;
const made = [];
function keep(dir) {
  made.push(dir);
  return dir;
}
test.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

const MODEL_A = 'fake-a'; // rank 5 by default
const MODEL_B = 'fake-b'; // rank 7 by default

// One fake gateway serving both rows: /v1/models lists every served id,
// /v1/local/slots answers the real gateway shape (endpoints[] whose models
// object keys the model id). Without x-lane both paths answer 401, like the
// real gateway; the probes carry the seat lane.
function gateway(served, endpoints, { slotsStatus = 200, requireLane = true } = {}) {
  const server = http.createServer((req, res) => {
    if (requireLane && !req.headers['x-lane']) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.url.startsWith('/v1/local/slots')) {
      res.writeHead(slotsStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(slotsStatus === 200
        ? { endpoints, models: {}, seat_classes: [], generated_at: '2026-12-22T08:00:00Z', generation: 1 }
        : { error: 'no' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: served.map((id) => ({ id })) }));
  });
  return new Promise((r) => server.listen(0, LOOP, () => r({ server, port: server.address().port })));
}

// One gateway backend, the real shape gatewayCapacity reads: state, models
// (object keyed by the served model), in_flight, cap.effective, free_for_caller.
function backend(id, models, over = {}) {
  return { id, state: 'up', cap: { config: 48, effective: 48, live: null },
    in_flight: 0, leased: 0, free: 48, free_for_caller: 48, queued: 0, models, ...over };
}

function freeBackends(modelA = MODEL_A, modelB = MODEL_B) {
  return [
    backend('a-be', { [modelA]: modelA }),
    backend('b-be', { [modelB]: modelB }),
  ];
}

// Sandbox: two published rows on ONE endpoint and ONE fake gateway — the model
// key is the only thing that tells their backends apart, exactly like production.
// Defaults: A rank 5, B rank 7, both implementer, both in the role pool, both
// backends up with room. opts.rowA/rowB override one row (noDispatch drops the
// dispatch block; dispatchRoles replaces dispatch.roles; rank re-ranks).
function sandbox(port, opts = {}) {
  const root = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'lisp-rows-')));
  const modelA = opts.modelA || MODEL_A;
  const modelB = opts.modelB || MODEL_B;
  const mkRow = (model, rank, extra = {}) => {
    const { noDispatch, dispatchRoles, dispatch: dispatchOver, ...rest } = extra;
    const base = { id: model, model, state: 'ok', max_concurrency: 16, free: 48 };
    if (noDispatch) return { ...base, ...rest }; // published without dispatch: not a dispatch candidate
    const dispatch = { endpoint: 'llmgw', base_url: url(port), rank,
      roles: dispatchRoles || ['implementer'], family: 'meta', aliases: [], ...dispatchOver };
    return { ...base, ...rest, dispatch };
  };
  const doc = {
    schema: 'fleet.model-pool/1', version: 7, generated_at: '2026-12-22T08:00:00Z',
    roles: { implementer: { cloud: [], local: [modelA, modelB] } }, engine_rules: [],
    local_engines: [mkRow(modelA, opts.rankA != null ? opts.rankA : 5, opts.rowA || {}),
      mkRow(modelB, opts.rankB != null ? opts.rankB : 7, opts.rowB || {})],
    role_pools: { implementer: { cloud: [], local: opts.pool || [
      { runner: 'cc-shim', model: modelA, hint: 'published' },
      { runner: 'cc-shim', model: modelB, hint: 'published' },
    ] } },
  };
  if (opts.dispatchDefaults) doc.dispatch_defaults = opts.dispatchDefaults;
  const feed = JSON.stringify({ entries: [{ name: 'fleet.model-pool', payload: JSON.stringify(doc) }] });
  fs.writeFileSync(path.join(root, 'fleet'),
    `#!/usr/bin/env bash\n[[ "$1 $2" == "feed show" ]] || exit 2\ncat <<'EOF'\n${feed}\nEOF\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'brief.txt'), 'please change one line\n');
  return root;
}

// selectByPool in a child, same shape as local-impl-slot-pool.test.js, printing
// the full selectByPool record (result + capacity) and accepting a size.
function selectPool(root, extra = {}, scripts = SCRIPTS, size) {
  const env = {
    PATH: process.env.PATH, HOME: root, AUTOPILOT_HOME: path.join(root, '.autopilot'), TMPDIR: os.tmpdir(),
    AUTOPILOT_FLEET_BIN: path.join(root, 'fleet'), AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(root, 'rr.json'),
    // The fake rows carry model names the roster does not know (fake-a/fake-b):
    // the published-local loopback release (isTestSandbox, pure env) is the seam
    // that lets the fallback guard pass them, like the real gateway's names pass.
    AUTOPILOT_TEST_POOL_LOOPBACK: '1',
    ...extra,
  };
  const code = 'const mod = require(process.argv[1]);'
    + 'const size = process.argv[2] === "none" ? undefined : process.argv[2];'
    + 'mod.selectByPool({ env: process.env, role: "implementer", size })'
    + '.then((r) => process.stdout.write(JSON.stringify({ result: r.result, capacity: r.capacity })))'
    + '.catch((e) => { process.stderr.write(String((e && e.stack) || e)); process.exit(3); });';
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', code, path.join(scripts, 'lib', 'local-impl-slot.js'), size || 'none'], { env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', () => {
      const parsed = JSON.parse(out);
      resolve({ got: parsed.result, capacity: parsed.capacity, err });
    });
  });
}

// A: row A full (free_for_caller 0), row B free -> B chosen, A's full reason visible.
test('A: first row full falls to the next row on the same endpoint', async () => {
  const gw = await gateway([MODEL_A, MODEL_B], [
    backend('a-be', { [MODEL_A]: MODEL_A }, { free_for_caller: 0 }),
    backend('b-be', { [MODEL_B]: MODEL_B }),
  ]);
  try {
    const { got } = await selectPool(sandbox(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'llmgw');
    assert.equal(got.model, MODEL_B, 'the full first row must not block the free second row');
    assert.ok((got.skipped || '').includes(`${MODEL_A}=full:0/48`), `A full reason visible: ${got.skipped}`);
  } finally { gw.server.close(); }
});

// B: both rows free -> the first-ranked row (A) is chosen.
test('B: both rows free picks the first-ranked row', async () => {
  const gw = await gateway([MODEL_A, MODEL_B], freeBackends());
  try {
    const { got } = await selectPool(sandbox(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'llmgw');
    assert.equal(got.model, MODEL_A);
  } finally { gw.server.close(); }
});

// C: row A's backend is draining -> B chosen, draining reason visible.
test('C: first row backend draining falls to the next row', async () => {
  const gw = await gateway([MODEL_A, MODEL_B], [
    backend('a-be', { [MODEL_A]: MODEL_A }, { state: 'draining', in_flight: 0, free: 0, free_for_caller: 0 }),
    backend('b-be', { [MODEL_B]: MODEL_B }),
  ]);
  try {
    const { got } = await selectPool(sandbox(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.model, MODEL_B);
    assert.ok((got.skipped || '').includes('unavailable:state=draining'), `draining reason visible: ${got.skipped}`);
  } finally { gw.server.close(); }
});

// D: row A without a dispatch block is not a dispatch candidate -> B chosen.
test('D: row without a dispatch block is skipped, next row chosen', async () => {
  const gw = await gateway([MODEL_A, MODEL_B], freeBackends());
  try {
    const { got } = await selectPool(sandbox(gw.port, { rowA: { noDispatch: true } }));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.model, MODEL_B);
  } finally { gw.server.close(); }
});

// E: row A is a reviewer row -> the implementer selection skips it, B chosen.
test('E: row not dispatchable for the role falls to the next row', async () => {
  const gw = await gateway([MODEL_A, MODEL_B], freeBackends());
  try {
    const { got } = await selectPool(sandbox(gw.port, { rowA: { dispatchRoles: ['reviewer'] } }));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.model, MODEL_B);
  } finally { gw.server.close(); }
});

// F: both rows full -> not chosen, and BOTH rows' full reasons are on the record.
test('F: both rows full: not chosen, both reasons present', async () => {
  const gw = await gateway([MODEL_A, MODEL_B], [
    backend('a-be', { [MODEL_A]: MODEL_A }, { free_for_caller: 0 }),
    backend('b-be', { [MODEL_B]: MODEL_B }, { free_for_caller: 0 }),
  ]);
  try {
    const { got } = await selectPool(sandbox(gw.port));
    assert.equal(got.choose, false, JSON.stringify(got));
    assert.equal(got.reason, 'no_free_slot');
    assert.ok((got.detail || '').includes(`${MODEL_A}=full:0/48`), `A full reason present: ${got.detail}`);
    assert.ok((got.detail || '').includes(`${MODEL_B}=full:0/48`), `B full reason present: ${got.detail}`);
  } finally { gw.server.close(); }
});

// G: table max_concurrency 16 vs gateway cap.effective 48 (in_flight 20,
// free_for_caller 28): the gateway's positive cap governs -> selectable, max 48.
test('G: gateway cap governs over the smaller table cap', async () => {
  const gw = await gateway([MODEL_A, MODEL_B], [
    backend('a-be', { [MODEL_A]: MODEL_A }, { in_flight: 20, free_for_caller: 28 }),
    backend('b-be', { [MODEL_B]: MODEL_B }, { in_flight: 20, free_for_caller: 28 }),
  ]);
  try {
    const { got, capacity, err } = await selectPool(sandbox(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.model, MODEL_A);
    const a = (capacity || []).find((c) => c.model === MODEL_A);
    assert.ok(a && a.max === 48, `max is the gateway cap 48: ${JSON.stringify(capacity)}`);
    assert.ok(err.includes(`${MODEL_A}:used=20/max=48`), `stderr capacity line: ${err}`);
  } finally { gw.server.close(); }
});

// H: the gateway has no /v1/local/slots (404): no cap data, the table value governs.
test('H: slots 404 falls back to the table max_concurrency', async () => {
  const gw = await gateway([MODEL_A, MODEL_B], freeBackends(), { slotsStatus: 404 });
  try {
    const { got, capacity } = await selectPool(sandbox(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.model, MODEL_A);
    assert.ok((capacity || []).length && (capacity || []).every((c) => c.max === 16),
      `max uses the table value 16: ${JSON.stringify(capacity)}`);
  } finally { gw.server.close(); }
});

// I: /v1/models does not list B and A is full: A (or any other served id) must
// never be dispatched as B.
test('I: a model the gateway does not serve for the row is not dispatched as it', async () => {
  const gw = await gateway([MODEL_A], [ // B absent from /v1/models
    backend('a-be', { [MODEL_A]: MODEL_A }, { free_for_caller: 0 }),
    backend('b-be', { [MODEL_B]: MODEL_B }),
  ]);
  try {
    const { got } = await selectPool(sandbox(gw.port));
    assert.equal(got.choose, false, `must not dispatch A or another id as B: ${JSON.stringify(got)}`);
    assert.ok(!got.model || got.model === MODEL_B,
      `never another id under B's name: ${JSON.stringify(got)}`);
  } finally { gw.server.close(); }
});

// J: B is DeepSeek-V4.1-Flash, A is glimmer-1.5, A full -> DeepSeek is chosen.
test('J: a full first row does not starve a differently-named second model', async () => {
  const gw = await gateway(['glimmer-1.5', 'DeepSeek-V4.1-Flash'], [
    backend('a-be', { 'glimmer-1.5': 'glimmer-1.5' }, { free_for_caller: 0 }),
    backend('b-be', { 'DeepSeek-V4.1-Flash': 'DeepSeek-V4.1-Flash' }),
  ]);
  try {
    const { got } = await selectPool(sandbox(gw.port, { modelA: 'glimmer-1.5', modelB: 'DeepSeek-V4.1-Flash' }));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.model, 'DeepSeek-V4.1-Flash');
  } finally { gw.server.close(); }
});

// L: A is role-excluded (reviewer only) but still a table row on llmgw; the
// gateway lists only A and has no slots data. B is the only candidate, yet
// llmgw carries 2 table rows, so the per-row served check must reject A's id
// under B's name.
test('L: role-excluded sibling row still counts for the per-row served check', async () => {
  const gw = await gateway([MODEL_A], freeBackends(), { slotsStatus: 404 });
  try {
    const { got } = await selectPool(sandbox(gw.port, { rowA: { dispatchRoles: ['reviewer'] } }));
    assert.equal(got.choose, false, `must not choose A as B: ${JSON.stringify(got)}`);
    assert.ok((got.detail || '').includes(`model_not_served:${MODEL_B}`),
      `reason names model_not_served:B: ${got.detail}`);
  } finally { gw.server.close(); }
});

// M: A is full; B is served only under its alias X (gateway lists A and X,
// B's backend is keyed by X). Health and capacity must both accept the alias.
test('M: a row served only under its alias is selectable', async () => {
  const gw = await gateway([MODEL_A, 'X'], [
    backend('a-be', { [MODEL_A]: MODEL_A }, { free_for_caller: 0 }),
    backend('b-be', { X: 'X' }),
  ]);
  try {
    const { got } = await selectPool(sandbox(gw.port, { rowB: { dispatch: { aliases: ['X'] } } }));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'llmgw');
    assert.equal(got.model, 'X', 'the alias id the gateway serves is chosen');
  } finally { gw.server.close(); }
});

// K: DeepSeek rank 5, glimmer-1.5 rank 7, dispatch_defaults.engine_by_size.S =
// ["glimmer-1.5"], size S -> the size order moves glimmer-1.5 ahead and it is
// chosen (the row match must not ride the shared endpoint name).
test('K: size order matches the row, not the shared endpoint name', async () => {
  const gw = await gateway(['DeepSeek-V4.1-Flash', 'glimmer-1.5'], [
    backend('a-be', { 'DeepSeek-V4.1-Flash': 'DeepSeek-V4.1-Flash' }),
    backend('b-be', { 'glimmer-1.5': 'glimmer-1.5' }),
  ]);
  try {
    const { got } = await selectPool(
      sandbox(gw.port, { modelA: 'DeepSeek-V4.1-Flash', modelB: 'glimmer-1.5', rankA: 5, rankB: 7,
        dispatchDefaults: { engine_by_size: { S: ['glimmer-1.5'] } } }),
      {}, SCRIPTS, 'S');
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.model, 'glimmer-1.5', 'size S must reorder the row, not the endpoint name');
  } finally { gw.server.close(); }
});