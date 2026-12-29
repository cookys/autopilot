'use strict';
// local-impl-slot-pool.test.js — the decide() entry (--prompt-file, what dispatch-hetero.sh
// calls) picks from the published local engine list exactly like --probe-only
// (Fleet-Task 01MAEC9WN3ZTB4RSVJZH0F7F47). Fake fleet binary + fake loopback gateways; the
// child env is built from nothing, so no host endpoint, seat or home setting is inherited.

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

function gateway(model, status = 200, { requireLane = true } = {}) {
  const server = http.createServer((req, res) => {
    const code = status !== 200 ? status : requireLane && !req.headers['x-lane'] ? 401 : 200;
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(code === 200 ? { data: [{ id: model }] } : { error: 'no' }));
  });
  return new Promise((r) => server.listen(0, LOOP, () => r({ server, port: server.address().port })));
}

// llmgwPort null = the list cannot be read at all (fleet fails, no cache).
function sandbox(llmgwPort) {
  const root = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'lisp-')));
  const fleet = path.join(root, 'fleet');
  const doc = llmgwPort === null ? null : {
    schema: 'fleet.model-pool/1', version: 7, generated_at: '2026-12-22T08:00:00Z',
    roles: { implementer: { cloud: [], local: ['glimmer-1.5'] } }, engine_rules: [],
    local_engines: [{ id: 'glimmer-1.5', model: 'glimmer-1.5', state: 'ok', max_concurrency: 39, free: 12,
      dispatch: { endpoint: 'llmgw', base_url: url(llmgwPort), rank: 5, roles: ['implementer'], family: 'meta', aliases: [] } }],
    role_pools: { implementer: { cloud: [], local: [{ runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' }] } },
  };
  const feed = doc && JSON.stringify({ entries: [{ name: 'fleet.model-pool', payload: JSON.stringify(doc) }] });
  fs.writeFileSync(fleet, feed
    ? `#!/usr/bin/env bash\n[[ "$1 $2" == "feed show" ]] || exit 2\ncat <<'EOF'\n${feed}\nEOF\n`
    : '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'brief.txt'), 'please change one line\n');
  return root;
}

function decide(root, extra = {}, scripts = SCRIPTS, extraArgs = []) {
  const env = {
    PATH: process.env.PATH, HOME: root, AUTOPILOT_HOME: path.join(root, '.autopilot'), TMPDIR: os.tmpdir(),
    AUTOPILOT_FLEET_BIN: path.join(root, 'fleet'), AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(root, 'rr.json'),
    ...extra,
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(scripts, 'lib', 'local-impl-slot.js'),
      '--prompt-file', path.join(root, 'brief.txt'), '--cwd', root, ...extraArgs], { env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', () => resolve({ got: JSON.parse(out), err }));
  });
}

function selectPool(root, extra = {}, scripts = SCRIPTS) {
  const env = {
    PATH: process.env.PATH, HOME: root, AUTOPILOT_HOME: path.join(root, '.autopilot'), TMPDIR: os.tmpdir(),
    AUTOPILOT_FLEET_BIN: path.join(root, 'fleet'), AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(root, 'rr.json'),
    ...extra,
  };
  const code = "require(process.argv[1]).selectByPool({ env: process.env, role: 'implementer' })"
    + ".then((r) => process.stdout.write(JSON.stringify(r.result)))"
    + ".catch((e) => { process.stderr.write(String((e && e.stack) || e)); process.exit(3); });";
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', code, path.join(scripts, 'lib', 'local-impl-slot.js')], { env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', () => resolve({ got: JSON.parse(out), err }));
  });
}

const localEnv = (name, port) => ({
  [`AUTOPILOT_ENDPOINT_${name}_URL`]: url(port),
  [`AUTOPILOT_ENDPOINT_${name}_TRANSPORT`]: 'plaintext-private',
});

test('decide picks the first published row (llmgw, x-lane required) in a shape dispatch-hetero parses', async () => {
  const gw = await gateway('glimmer-1.5');
  try {
    const { got } = await decide(sandbox(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.family, 'llmgw');
    assert.equal(got.endpoint, 'llmgw');
    assert.equal(got.model, 'glimmer-1.5');
    assert.equal(got.local_slots, null);
    assert.equal(got.local_lease.mode, 'health');
    assert.equal(got.local_lease.id, null);
  } finally { gw.server.close(); }
});

test('llmgw full (503): the second candidate is chosen and the reason is visible', async () => {
  const full = await gateway('glimmer-1.5', 503);
  const q4 = await gateway('qwen4-a3b');
  try {
    const { got, err } = await decide(sandbox(full.port), localEnv('QWEN4_35B_LOCAL', q4.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'qwen4_35b_local');
    assert.match(got.skipped, /llmgw=http_503/);
    assert.match(err, /skipped=.*llmgw=http_503/);
  } finally { full.server.close(); q4.server.close(); }
});

test('llmgw 401 and nothing else answers: every candidate reason stays on the record', async () => {
  const bad = await gateway('glimmer-1.5', 401);
  const full = await gateway('qwen', 503);
  try {
    const { got } = await decide(sandbox(bad.port), localEnv('QWEN_LOCAL', full.port));
    assert.equal(got.choose, false);
    assert.equal(got.reason, 'no_free_slot');
    assert.match(got.detail, /llmgw=http_401/);
    assert.match(got.detail, /qwen=http_503/);
  } finally { bad.server.close(); full.server.close(); }
});

function sandboxAllPublished(pP4, pQwen) {
  const root = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'lisp-allpub-')));
  const doc = {
    schema: 'fleet.model-pool/1', version: 7, generated_at: '2026-12-22T08:00:00Z', roles: {}, engine_rules: [],
    local_engines: [
      { id: 'qwen4-a3b', model: 'qwen4-a3b', state: 'ok', max_concurrency: 10, free: 9,
        dispatch: { endpoint: 'qwen4_35b_local', base_url: url(pP4), rank: 5, roles: ['implementer'], family: 'meta', aliases: [] } },
      { id: 'qwen-local', model: 'qwen-local', state: 'ok', max_concurrency: 10, free: 9,
        dispatch: { endpoint: 'qwen_local', base_url: url(pQwen), rank: 10, roles: ['implementer'], family: 'qwen', aliases: [] } },
    ],
    role_pools: { implementer: { cloud: [], local: [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'published' },
      { runner: 'cc-shim', model: 'qwen-local', hint: 'published' },
    ] } },
  };
  const feed = JSON.stringify({ entries: [{ name: 'fleet.model-pool', payload: JSON.stringify(doc) }] });
  fs.writeFileSync(path.join(root, 'fleet'),
    `#!/usr/bin/env bash\n[[ "$1 $2" == "feed show" ]] || exit 2\ncat <<'EOF'\n${feed}\nEOF\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'brief.txt'), 'please change one line\n');
  return root;
}

test('all published candidates 401 with no other endpoint: not chosen, no crash, every reason listed', async () => {
  const p4 = await gateway('qwen4-a3b', 401);
  const qwen = await gateway('qwen-local', 401);
  try {
    const { got } = await selectPool(sandboxAllPublished(p4.port, qwen.port));
    assert.equal(got.choose, false);
    assert.equal(got.reason, 'no_free_slot');
    assert.match(got.detail, /qwen4_35b_local=http_401/);
    assert.match(got.detail, /qwen_local=http_401/);
  } finally { p4.server.close(); qwen.server.close(); }
});

test('all published candidates full with no other endpoint: not chosen, no crash, every reason listed', async () => {
  const p4 = await capGateway('qwen4-a3b', { used: 10, max: 10 }, { requireLane: false });
  const qwen = await capGateway('qwen-local', { used: 10, max: 10 }, { requireLane: false });
  try {
    const { got } = await selectPool(sandboxAllPublished(p4.port, qwen.port));
    assert.equal(got.choose, false);
    assert.equal(got.reason, 'no_free_slot');
    assert.match(got.detail, /qwen4_35b_local=full:10\/10/);
    assert.match(got.detail, /qwen_local=full:10\/10/);
  } finally { p4.server.close(); qwen.server.close(); }
});

test('list unreadable: the old order and result shape are unchanged', async () => {
  const q = await gateway('qwen', 200, { requireLane: false });
  const q4 = await gateway('qwen4-a3b', 200, { requireLane: false });
  try {
    // Both healthy: the old order reaches qwen_local first; the list-driven selection
    // would take the preferred seat (qwen4_35b_local).
    const { got, err } = await decide(sandbox(null),
      { ...localEnv('QWEN_LOCAL', q.port), ...localEnv('QWEN4_35B_LOCAL', q4.port) });
    assert.equal(got.endpoint, 'qwen_local', JSON.stringify(got));
    assert.equal(got.model_pool, undefined);
    assert.doesNotMatch(got.skipped || '', /llmgw|qwen4/);
    assert.doesNotMatch(err, /model-pool source=/);
  } finally { q.server.close(); q4.server.close(); }
});

test('negative control: without the selectByPool call in decide(), llmgw is not chosen', async () => {
  const gw = await gateway('glimmer-1.5');
  const copy = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'lisp-mutant-')));
  try {
    fs.cpSync(SCRIPTS, path.join(copy, 'scripts'), { recursive: true });
    const file = path.join(copy, 'scripts', 'lib', 'local-impl-slot.js');
    const src = fs.readFileSync(file, 'utf8');
    const call = "await selectByPool({ env, role: 'implementer', publishedOnly: true, size: opts.size })";
    assert.ok(src.includes(call), 'the call site under test exists');
    fs.writeFileSync(file, src.replace(call, '{ publishedOrder: [] }'));
    const { got } = await decide(sandbox(gw.port), {}, path.join(copy, 'scripts'));
    assert.notEqual(got.endpoint, 'llmgw', JSON.stringify(got));
    assert.equal(got.choose, false);
  } finally { gw.server.close(); }
});

// A gateway serving both /v1/models and /v1/local/slots with the legacy
// top-level used/max shape. Without x-lane both paths answer 401, like the
// real gateway, so an unauthenticated capacity probe sees no free slots.
function capGateway(model, slots, { requireLane = true } = {}) {
  const server = http.createServer((req, res) => {
    if (requireLane && !req.headers['x-lane']) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.url.startsWith('/v1/local/slots')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(slots));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: model }] }));
  });
  return new Promise((r) => server.listen(0, LOOP, () => r({ server, port: server.address().port })));
}

// --- Capacity probe against the real gateway shape (Fleet-Task 01MAFQ6N7) ---
// One fake gateway serves both published candidates (two backends, different
// models keys), exactly like the real gateway: candidates share one address
// and backend ids differ from endpoint names, so only the model key matches.
// Without x-lane the slots path answers 401, like the real gateway, so an
// unauthenticated capacity probe sees no free slots.

function backend(id, state, { state: stateOverride, inFlight = 0, cap = 10, free = 0, freeForCaller = 0, models } = {}) {
  return { id, state: stateOverride || state, cap: { config: cap, effective: cap, live: null },
    in_flight: inFlight, leased: 0, free, free_for_caller: freeForCaller, queued: 0, models };
}

function realGateway(endpoints, { requireLane = true } = {}) {
  let modelHits = 0;
  const served = [...new Set(endpoints.flatMap((ep) => Object.keys(ep.models || {})))];
  const server = http.createServer((req, res) => {
    if (requireLane && !req.headers['x-lane']) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.url.startsWith('/v1/local/slots')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ endpoints, models: {}, seat_classes: [],
        generated_at: '2026-12-22T08:00:00Z', generation: 1 }));
      return;
    }
    modelHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: served.map((id) => ({ id })) }));
  });
  return new Promise((r) => server.listen(0, LOOP, () => r({ server, port: server.address().port, modelHits: () => modelHits })));
}

// Both backends on one gateway, llmgw (glimmer-1.5) first in list order.
// Overrides tweak one backend's live fields per test.
function sharedGateway(glimmer = {}, qwen4 = {}) {
  return realGateway([
    backend('glimmer-cuda', 'up', { inFlight: 1, cap: 39, free: 38, freeForCaller: 36,
      models: { 'glimmer-1.5': 'Muse Glimmer 1.5 30B NVFP4' }, ...glimmer }),
    backend('qwen4-35-a3b_A', 'up', { inFlight: 5, cap: 32, free: 27, freeForCaller: 25,
      models: { 'qwen4-a3b': 'qwen4-a3b' }, ...qwen4 }),
  ]);
}

function splitGateway(model, slotsStatus) {
  let modelHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/v1/local/slots')) {
      res.writeHead(slotsStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(slotsStatus === 200 ? { used: 0, max: 10 } : { error: 'no' }));
      return;
    }
    if (!req.headers['x-lane']) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    modelHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: model }] }));
  });
  return new Promise((r) => server.listen(0, LOOP, () => r({ server, port: server.address().port, modelHits: () => modelHits })));
}

// Two separate gateways, one per published candidate (legacy-shape tests).
function sandboxTwo(p1, p2) {
  const root = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'lisp-two-')));
  const doc = {
    schema: 'fleet.model-pool/1', version: 7, generated_at: '2026-12-22T08:00:00Z', roles: {}, engine_rules: [],
    local_engines: [
      { id: 'glimmer-1.5', model: 'glimmer-1.5', state: 'ok', max_concurrency: 10, free: 9,
        dispatch: { endpoint: 'llmgw', base_url: url(p1), rank: 5, roles: ['implementer'], family: 'meta', aliases: [] } },
      { id: 'qwen4-a3b', model: 'qwen4-a3b', state: 'ok', max_concurrency: 10, free: 9,
        dispatch: { endpoint: 'qwen4_35b_local', base_url: url(p2), rank: 10, roles: ['implementer'], family: 'meta', aliases: [] } },
    ],
    role_pools: { implementer: { cloud: [], local: [
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'published' },
    ] } },
  };
  const feed = JSON.stringify({ entries: [{ name: 'fleet.model-pool', payload: JSON.stringify(doc) }] });
  fs.writeFileSync(path.join(root, 'fleet'),
    `#!/usr/bin/env bash\n[[ "$1 $2" == "feed show" ]] || exit 2\ncat <<'EOF'\n${feed}\nEOF\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'brief.txt'), 'please change one line\n');
  return root;
}

// Both published candidates point at ONE fake gateway (as in production:
// llmgw and qwen4_35b_local share the gateway address); the model key is
// the only thing that tells their backends apart.
function sandboxShared(port) {
  const root = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'lisp-shared-')));
  const doc = {
    schema: 'fleet.model-pool/1', version: 7, generated_at: '2026-12-22T08:00:00Z', roles: {}, engine_rules: [],
    local_engines: [
      { id: 'glimmer-1.5', model: 'glimmer-1.5', state: 'ok', max_concurrency: 39, free: 36,
        dispatch: { endpoint: 'llmgw', base_url: url(port), rank: 5, roles: ['implementer'], family: 'meta', aliases: [] } },
      { id: 'qwen4-a3b', model: 'qwen4-a3b', state: 'ok', max_concurrency: 32, free: 25,
        dispatch: { endpoint: 'qwen4_35b_local', base_url: url(port), rank: 10, roles: ['implementer'], family: 'meta', aliases: [] } },
    ],
    role_pools: { implementer: { cloud: [], local: [
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'published' },
    ] } },
  };
  const feed = JSON.stringify({ entries: [{ name: 'fleet.model-pool', payload: JSON.stringify(doc) }] });
  fs.writeFileSync(path.join(root, 'fleet'),
    `#!/usr/bin/env bash\n[[ "$1 $2" == "feed show" ]] || exit 2\ncat <<'EOF'\n${feed}\nEOF\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'brief.txt'), 'please change one line\n');
  return root;
}

test('real gateway: free_for_caller 0 is full even while in_flight < cap -> next candidate, llmgw skip visible', async () => {
  const gw = await sharedGateway({ inFlight: 2, freeForCaller: 0 }); // gateway held seats for others
  try {
    const { got, err } = await decide(sandboxShared(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'qwen4_35b_local', 'free_for_caller 0 means full despite in_flight 2 < cap 39');
    assert.match(got.skipped || '', /llmgw=full:2\/39/);
    assert.match(err, /capacity.*llmgw:used=2\/max=39.*qwen4_35b_local:used=5\/max=32/,
      'stderr prints the real aggregated used/max');
  } finally { gw.server.close(); }
});

test('real gateway: list order beats utilization (glimmer busier, still first)', async () => {
  const gw = await sharedGateway({ inFlight: 30, freeForCaller: 5 }, { inFlight: 1, freeForCaller: 25 }); // 30/39 vs 1/32
  try {
    const { got, err } = await decide(sandboxShared(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'llmgw', 'first in list order wins even at higher utilization');
    assert.match(err, /capacity.*llmgw:used=30\/max=39.*qwen4_35b_local:used=1\/max=32/);
  } finally { gw.server.close(); }
});

test('real gateway: draining backend is unavailable, reason visible', async () => {
  const gw = await sharedGateway({ state: 'draining', inFlight: 0, free: 0, freeForCaller: 0 });
  try {
    const { got, err } = await decide(sandboxShared(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'qwen4_35b_local');
    assert.match(got.skipped || '', /llmgw=unavailable:state=draining/);
    assert.match(err, /skipped=.*llmgw=unavailable:state=draining/);
  } finally { gw.server.close(); }
});

test('real gateway: both full -> not chosen, no crash, both reasons listed', async () => {
  const gw = await sharedGateway({ freeForCaller: 0 }, { freeForCaller: 0 });
  try {
    // selectPool, not decide(): decide() falls back to in-code endpoints
    // when the published list picks nothing, which would mask the
    // both-full record the pool itself produces.
    const { got } = await selectPool(sandboxShared(gw.port));
    assert.equal(got.choose, false, JSON.stringify(got));
    assert.equal(got.reason, 'no_free_slot');
    assert.match(got.detail, /llmgw=full:1\/39/);
    assert.match(got.detail, /qwen4_35b_local=full:5\/32/);
  } finally { gw.server.close(); }
});

test('real gateway: first backend without a state field is no cap data -> first candidate still chosen, not skipped', async () => {
  const first = backend('glimmer-cuda', 'up', { inFlight: 1, cap: 39, free: 38, freeForCaller: 36,
    models: { 'glimmer-1.5': 'Muse Glimmer 1.5 30B NVFP4' } });
  delete first.state;
  const second = backend('qwen4-35-a3b_A', 'up', { inFlight: 5, cap: 32, free: 27, freeForCaller: 25,
    models: { 'qwen4-a3b': 'qwen4-a3b' } });
  const gw = await realGateway([first, second]);
  try {
    const { got, err } = await decide(sandboxShared(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'llmgw', 'a missing state is no cap data, so list order still picks the first candidate');
    assert.doesNotMatch(got.skipped || '', /llmgw/, 'a missing state is not a skip reason');
    assert.doesNotMatch(err, /skipped=.*llmgw/);
  } finally { gw.server.close(); }
});

test('real gateway: cap.effective 0 with free_for_caller 0 is a valid full backend -> next candidate, full:0/39', async () => {
  const gw = await sharedGateway({ inFlight: 0, cap: 0, freeForCaller: 0 });
  try {
    const { got } = await decide(sandboxShared(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'qwen4_35b_local', 'cap 0 with free_for_caller 0 is full, not a malformed field');
    assert.match(got.skipped || '', /llmgw=full:0\/39/, 'live cap 0 is no cap data; the published list cap 39 shows');
  } finally { gw.server.close(); }
});

test('legacy used/max shape still gates fullness', async () => {
  const llmgw = await capGateway('glimmer-1.5', { used: 10, max: 10 });
  const q4 = await capGateway('qwen4-a3b', { used: 2, max: 10 });
  try {
    const { got, err } = await decide(sandboxTwo(llmgw.port, q4.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'qwen4_35b_local', 'legacy full first candidate -> second');
    assert.match(got.skipped || '', /llmgw=full:10\/10/, 'the full skip is recorded with counts');
    assert.match(err, /llmgw=full:10\/10/);
  } finally { llmgw.server.close(); q4.server.close(); }
});

test('capacity: a 401 slot probe skips the candidate before any health probe', async () => {
  const bad = await splitGateway('glimmer-1.5', 401);
  const q4 = await splitGateway('qwen4-a3b', 404);
  try {
    const { got, err } = await decide(sandboxTwo(bad.port, q4.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'qwen4_35b_local', 'the 401 candidate cannot be chosen');
    assert.equal(bad.modelHits(), 0, 'a capacity 401 skips the health probe');
    assert.match(got.skipped || '', /llmgw=http_401/);
    assert.match(err, /skipped=.*llmgw=http_401/);
    assert.doesNotMatch(got.skipped || '', /qwen4_35b_local/, 'the chosen endpoint is not a skip reason');
  } finally { bad.server.close(); q4.server.close(); }
});

test('capacity: a 404 slot probe is no cap data, chosen in list order and not skipped', async () => {
  const gw = await splitGateway('glimmer-1.5', 404);
  try {
    const { got, err } = await decide(sandbox(gw.port));
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'llmgw', '404 is no cap data, so list order still picks llmgw');
    assert.doesNotMatch(got.skipped || '', /llmgw/, '404 is not a skip reason');
    assert.doesNotMatch(err, /skipped=.*llmgw/);
    assert.ok(gw.modelHits() > 0, 'the 404 row is still health-probed');
  } finally { gw.server.close(); }
});

// --- Size-based engine order (Fleet 01MAHKD57QE2GQD5DT809D976X) ---
// Published list: glimmer-1.5 rank 5, qwen4-a3b rank 10.

test('size S and XS prefer qwen4-a3b over the lower-ranked glimmer', async () => {
  for (const size of ['S', 'XS']) {
    const llmgw = await capGateway('glimmer-1.5', { used: 0, max: 10 });
    const q4 = await capGateway('qwen4-a3b', { used: 0, max: 10 });
    try {
      const { got, err } = await decide(sandboxTwo(llmgw.port, q4.port), {}, SCRIPTS, ['--size', size]);
      assert.equal(got.choose, true, JSON.stringify(got));
      assert.equal(got.endpoint, 'qwen4_35b_local', `size=${size}`);
      assert.equal(got.model, 'qwen4-a3b');
      assert.match(err, new RegExp(`size=${size}`));
    } finally { llmgw.server.close(); q4.server.close(); }
  }
});

test('size M, L, missing and bogus keep the published order (glimmer first)', async () => {
  for (const args of [['--size', 'M'], ['--size', 'L'], [], ['--size', 'bogus']]) {
    const llmgw = await capGateway('glimmer-1.5', { used: 0, max: 10 });
    const q4 = await capGateway('qwen4-a3b', { used: 0, max: 10 });
    try {
      const { got } = await decide(sandboxTwo(llmgw.port, q4.port), {}, SCRIPTS, args);
      assert.equal(got.choose, true, JSON.stringify(got));
      assert.equal(got.endpoint, 'llmgw', `args=${args.join(' ')}`);
    } finally { llmgw.server.close(); q4.server.close(); }
  }
});

test('size S but qwen4-a3b full falls through to glimmer and names qwen4', async () => {
  const llmgw = await capGateway('glimmer-1.5', { used: 0, max: 10 });
  const q4 = await capGateway('qwen4-a3b', { used: 10, max: 10 });
  try {
    const { got } = await decide(sandboxTwo(llmgw.port, q4.port), {}, SCRIPTS, ['--size', 'S']);
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'llmgw');
    assert.match(got.skipped || '', /qwen4_35b_local=full:10\/10/);
  } finally { llmgw.server.close(); q4.server.close(); }
});

test('size S but qwen4-a3b draining (paused) falls through to glimmer and names qwen4', async () => {
  const gw = await sharedGateway({}, { state: 'draining', inFlight: 0, freeForCaller: 0 });
  try {
    const { got } = await decide(sandboxShared(gw.port), {}, SCRIPTS, ['--size', 'S']);
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'llmgw');
    assert.match(got.skipped || '', /qwen4_35b_local=unavailable:state=draining/);
  } finally { gw.server.close(); }
});

test('size M but glimmer full falls through to qwen4-a3b', async () => {
  const gw = await sharedGateway({ freeForCaller: 0 }, {});
  try {
    const { got } = await decide(sandboxShared(gw.port), {}, SCRIPTS, ['--size', 'M']);
    assert.equal(got.choose, true, JSON.stringify(got));
    assert.equal(got.endpoint, 'qwen4_35b_local');
    assert.match(got.skipped || '', /llmgw=full:/);
  } finally { gw.server.close(); }
});

test('no published list: size S behaves exactly like no size', async () => {
  const q = await gateway('qwen', 200, { requireLane: false });
  const q4 = await gateway('qwen4-a3b', 200, { requireLane: false });
  const env = { ...localEnv('QWEN_LOCAL', q.port), ...localEnv('QWEN4_35B_LOCAL', q4.port) };
  try {
    const plain = await decide(sandbox(null), env);
    const sized = await decide(sandbox(null), env, SCRIPTS, ['--size', 'S']);
    assert.equal(sized.got.endpoint, plain.got.endpoint);
    assert.equal(sized.got.endpoint, 'qwen_local');
    assert.equal(sized.got.model, plain.got.model);
  } finally { q.server.close(); q4.server.close(); }
});

test('capacity negative control: dropping the fullness judgment makes the first full row win', async () => {
  const gw = await sharedGateway({ freeForCaller: 0 });
  const copy = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'lisp-cap-mutant-')));
  try {
    fs.cpSync(SCRIPTS, path.join(copy, 'scripts'), { recursive: true });
    const file = path.join(copy, 'scripts', 'lib', 'local-impl-slot.js');
    const src = fs.readFileSync(file, 'utf8');
    const judgment = "      const error = live && live.error\n"
      + '        ? live.error\n'
      + "        : (live && Number.isSafeInteger(live.used) && Number.isSafeInteger(cap) && live.used >= cap ? 'full' : null);";
    assert.ok(src.includes(judgment), 'fullness judgment under test exists');
    // Drop the fullness judgment only: no `error` is recorded, so the first
    // row is probed (and chosen) even though free_for_caller is 0.
    fs.writeFileSync(file, src.replace(judgment, '      const error = null;'));
    const { got } = await decide(sandboxShared(gw.port), {}, path.join(copy, 'scripts'));
    assert.equal(got.endpoint, 'llmgw', 'without the fullness judgment the first row wins even when full (red on base behavior)');
  } finally { gw.server.close(); }
});
