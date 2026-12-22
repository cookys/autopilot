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

function decide(root, extra = {}, scripts = SCRIPTS) {
  const env = {
    PATH: process.env.PATH, HOME: root, AUTOPILOT_HOME: path.join(root, '.autopilot'), TMPDIR: os.tmpdir(),
    AUTOPILOT_FLEET_BIN: path.join(root, 'fleet'), AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(root, 'rr.json'),
    ...extra,
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(scripts, 'lib', 'local-impl-slot.js'),
      '--prompt-file', path.join(root, 'brief.txt'), '--cwd', root], { env });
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
    const call = "await selectByPool({ env, role: 'implementer', publishedOnly: true })";
    assert.ok(src.includes(call), 'the call site under test exists');
    fs.writeFileSync(file, src.replace(call, '{ publishedOrder: [] }'));
    const { got } = await decide(sandbox(gw.port), {}, path.join(copy, 'scripts'));
    assert.notEqual(got.endpoint, 'llmgw', JSON.stringify(got));
    assert.equal(got.choose, false);
  } finally { gw.server.close(); }
});
