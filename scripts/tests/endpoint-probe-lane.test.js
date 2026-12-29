'use strict';
// endpoint-probe-lane.test.js — the pre-dispatch probe carries the same x-lane
// the formal call sends (Fleet-Task 01MAKTWEPZ85GNT0Z1P04M7VP0). Before the fix
// the probe only marked published local endpoints (isPublishedLocalEndpoint
// stays false for in-code names, published-local.js), so a built-in no_token
// name pointed at a gateway answered 401, was judged inconclusive, and the
// dispatch went out anyway; the formal call carries x-lane and passes.
//
// Cases (all on a 127.0.0.1 fake gateway, no real config, no external network):
//   1. built-in no_token name sends x-lane (the seat name; red before the fix)
//   2. x-lane sent, still 401 on a no-token endpoint -> unreachable (was inconclusive)
//   3. key-carrying endpoint 401 -> inconclusive, bearer sent, no x-lane
//   4. a new name published through the model pool still sends x-lane (unchanged path)
//   5. PROBE_LANE is sent verbatim and wins over the seat/lane env sources
//
// Negative controls: cases 1, 2 and 5 go red against the pre-fix
// scripts/lib/endpoint-probe.js (no x-lane on an in-code name -> case 1/5 fail
// the header assertion, case 2 fails the unreachable assertion).
//
// The fake gateway runs in its OWN process: the probe is spawned with
// spawnSync, which blocks this process's event loop — an in-process server
// could never answer.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PROBE_JS = path.join(ROOT, 'scripts', 'lib', 'endpoint-probe.js');

const SRV_JS = [
  "const http = require('http');",
  "const fs = require('fs');",
  'const [portFile, modeFile, hitsFile] = process.argv.slice(2);',
  'const server = http.createServer((req, res) => {',
  "  fs.appendFileSync(hitsFile, JSON.stringify({ url: req.url, headers: req.headers }) + String.fromCharCode(10));",
  "  const mode = fs.readFileSync(modeFile, 'utf8').trim();",
  "  if (mode === '401') { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{\"error\":\"unauthorized\"}'); return; }",
  "  if (mode === '403') { res.writeHead(403, { 'content-type': 'application/json' }); res.end('{\"error\":\"forbidden\"}'); return; }",
  "  res.writeHead(200, { 'content-type': 'application/json' });",
  "  res.end(JSON.stringify({ object: 'list', data: [{ id: 'mini' }] }));",
  '});',
  "server.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(server.address().port)));",
].join('\n');

async function startServer(dir) {
  const srvFile = path.join(dir, 'srv.js');
  const portFile = path.join(dir, 'srv.port');
  const modeFile = path.join(dir, 'srv.mode');
  const hitsFile = path.join(dir, 'srv.hits');
  fs.writeFileSync(srvFile, SRV_JS);
  fs.writeFileSync(modeFile, 'ok');
  fs.writeFileSync(hitsFile, '');
  const child = spawn(process.execPath, [srvFile, portFile, modeFile, hitsFile], { stdio: 'ignore' });
  for (let i = 0; i < 50 && !fs.existsSync(portFile); i += 1) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const port = parseInt(fs.readFileSync(portFile, 'utf8').trim(), 10);
  assert.ok(Number.isFinite(port) && port > 0, 'fake gateway did not start');
  return {
    port,
    setMode: (m) => fs.writeFileSync(modeFile, m),
    hits: () => fs.readFileSync(hitsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    stop: () => child.kill(),
  };
}

// The host's real seat, lane, endpoint and dispatch-fifo env must never reach a
// test: copy process.env, drop them, then apply only what the test provides.
function makeEnv(dir, extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('AUTOPILOT_ENDPOINT_') || k.startsWith('FLEET_') || k.startsWith('DISPATCH_')) delete env[k];
  }
  for (const k of ['AUTOPILOT_LANE', 'PROBE_LANE', 'FIRST_GATEWAY_REQUEST_NOTED', 'AUTOPILOT_TEST_POOL_LOOPBACK', 'AUTOPILOT_FLEET_BIN', 'AUTOPILOT_HOME']) delete env[k];
  env.HOME = dir; // isTestSandbox: HOME must differ from the real homedir
  env.AUTOPILOT_TEST_POOL_LOOPBACK = '1';
  const endpointsEnv = path.join(dir, 'no-endpoints.env');
  fs.writeFileSync(endpointsEnv, '');
  fs.chmodSync(endpointsEnv, 0o600); // the resolver refuses a wider mode outright
  env.AUTOPILOT_ENDPOINTS_ENV = endpointsEnv;
  const stub = path.join(dir, 'fleet-stub.sh');
  fs.writeFileSync(stub, '#!/usr/bin/env bash\nexit 1\n');
  fs.chmodSync(stub, 0o755);
  env.AUTOPILOT_FLEET_BIN = stub; // feed always misses: cache/builtin only
  Object.assign(env, extra);
  return env;
}

function runProbe(env, endpoint, model = 'mini') {
  const r = spawnSync(process.execPath, [PROBE_JS, '--endpoint', endpoint, '--model', model, '--timeout-ms', '2000'], {
    env, encoding: 'utf8',
  });
  const line = String(r.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean).pop() || '';
  let json = null;
  try { json = JSON.parse(line); } catch { /* surfaced below */ }
  return { json, status: r.status, stderr: r.stderr };
}

async function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epl-'));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('built-in no_token name carries x-lane with the seat name', async () => {
  await withTmp(async (dir) => {
    const srv = await startServer(dir);
    try {
      const env = makeEnv(dir, {
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: `http://127.0.0.1:${srv.port}`,
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: '',
        FLEET_SEAT: 'probe-seat-1',
        PROBE_LANE: '', // empty: fall back to the seat-name judgment, never a refusal
      });
      const { json } = runProbe(env, 'qwen4_35b_local');
      assert.ok(json, 'no probe JSON');
      assert.equal(json.decision, 'ok', JSON.stringify(json));
      assert.equal(srv.hits().length, 1);
      assert.equal(srv.hits()[0].headers['x-lane'], 'probe-seat-1');
    } finally {
      srv.stop();
    }
  });
});

test('x-lane sent and still 401 on a no-token endpoint: auth refused', async () => {
  await withTmp(async (dir) => {
    const srv = await startServer(dir);
    srv.setMode('401');
    try {
      const env = makeEnv(dir, {
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: `http://127.0.0.1:${srv.port}`,
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: '',
        FLEET_SEAT: 'probe-seat-1',
      });
      const { json } = runProbe(env, 'qwen4_35b_local');
      assert.ok(json, 'no probe JSON');
      assert.equal(json.decision, 'unreachable', JSON.stringify(json));
      assert.equal(json.class, 'endpoint_auth_refused');
      assert.equal(json.status, 401);
      assert.equal(srv.hits()[0].headers['x-lane'], 'probe-seat-1');
    } finally {
      srv.stop();
    }
  });
});

test('key-carrying endpoint 401 keeps inconclusive and sends the bearer', async () => {
  await withTmp(async (dir) => {
    const srv = await startServer(dir);
    srv.setMode('401');
    try {
      const env = makeEnv(dir, {
        AUTOPILOT_ENDPOINT_LANE_PROBE_KEY_URL: `http://127.0.0.1:${srv.port}`,
        AUTOPILOT_ENDPOINT_LANE_PROBE_KEY_TOKEN: 'FAKE-token-not-real',
      });
      const { json } = runProbe(env, 'lane_probe_key');
      assert.ok(json, 'no probe JSON');
      assert.equal(json.decision, 'inconclusive', JSON.stringify(json));
      assert.equal(json.status, 401);
      assert.equal(srv.hits()[0].headers.authorization, 'Bearer FAKE-token-not-real');
      assert.equal(srv.hits()[0].headers['x-api-key'], 'FAKE-token-not-real');
      assert.equal(srv.hits()[0].headers['x-lane'], undefined);
    } finally {
      srv.stop();
    }
  });
});

test('a new name published through the model pool still carries x-lane', async () => {
  await withTmp(async (dir) => {
    const srv = await startServer(dir);
    const autoDir = path.join(dir, '.autopilot-auto');
    fs.mkdirSync(autoDir, { recursive: true });
    const row = {
      id: 'glimmer-probe',
      model: 'glimmer-probe',
      state: 'ok',
      max_concurrency: 2,
      dispatch: {
        endpoint: 'lane_probe_new',
        base_url: `http://127.0.0.1:${srv.port}`,
        rank: 10,
        roles: ['implementer'],
        family: 'meta',
        aliases: [],
      },
    };
    fs.writeFileSync(path.join(autoDir, 'model-pool.cache.json'), JSON.stringify({
      schema: 'fleet.model-pool/1',
      local_engines: [row],
    }));
    try {
      const env = makeEnv(dir, {
        AUTOPILOT_HOME: autoDir,
        FLEET_SEAT: 'pool-seat-1',
      });
      const { json } = runProbe(env, 'lane_probe_new');
      assert.ok(json, 'no probe JSON');
      assert.equal(json.decision, 'ok', JSON.stringify(json));
      assert.equal(json.url_host, `127.0.0.1:${srv.port}`);
      assert.equal(srv.hits()[0].headers['x-lane'], 'pool-seat-1');
    } finally {
      srv.stop();
    }
  });
});

test('PROBE_LANE is sent verbatim and wins over the lane env sources', async () => {
  await withTmp(async (dir) => {
    const srv = await startServer(dir);
    try {
      const env = makeEnv(dir, {
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: `http://127.0.0.1:${srv.port}`,
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: '',
        AUTOPILOT_LANE: 'other-lane',
        PROBE_LANE: 'probe-lane-1225',
      });
      const { json } = runProbe(env, 'qwen4_35b_local');
      assert.ok(json, 'no probe JSON');
      assert.equal(json.decision, 'ok', JSON.stringify(json));
      assert.equal(srv.hits()[0].headers['x-lane'], 'probe-lane-1225');
    } finally {
      srv.stop();
    }
  });
});
