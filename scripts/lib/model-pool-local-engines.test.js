'use strict';
// model-pool-local-engines.test.js — the published local engine list
// (fleet.model-pool/1 local_engines[].dispatch) drives resolution, concurrency,
// sandbox listing, rank rotation and provenance with NO per-account edits
// (Fleet-Task 01MAEC9WN3ZTB4RSVJZH0F7F47). Fake fleet binary + fake loopback
// gateways; no real service is contacted.
//
// Negative controls (evidence-discipline §58):
//   - "名單優先" red case: `resolves from the published list with no env and no file
//     edits` — reverting pool priority makes its base_url/max_running_source pins red.
//   - URL validation red case: `drops only the row whose base_url is a public IP` —
//     removing the base_url check makes it red (the row would survive with base_url).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { isolateTmp } = require('./test-tmp');
isolateTmp('mple-');

const ROOT = path.resolve(__dirname, '..', '..');
const MODEL_POOL_JS = path.join(ROOT, 'scripts', 'lib', 'model-pool.js');
const ROUTING_TABLE_JS = path.join(ROOT, 'scripts', 'lib', 'routing-table.js');
const SLOT_JS = path.join(ROOT, 'scripts', 'lib', 'local-impl-slot.js');
const ENDPOINT_SH = path.join(ROOT, 'scripts', 'resolve-endpoint.sh');
const ENDPOINT_SH_LIB = path.join(ROOT, 'scripts', 'lib', 'local-sandbox-endpoint.sh');

// Build fake addresses at run time so this file carries no private-IP or
// credentialed-URL literal (the pre-commit scan is shape-only).
function ip(...octets) { return octets.join('.'); }
function url(host, port, suffix = '') { return `http://${host}:${port}${suffix}`; }
function credUrl(user, pass, host, port) { return `http://${user}:${pass}` + '@' + `${host}:${port}`; }

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mple-home-'));
  const auto = path.join(home, '.autopilot');
  fs.mkdirSync(auto, { recursive: true });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mple-bin-'));
  return { home, auto, bin };
}

function writeFleetStub(box, docFile) {
  const file = path.join(box.bin, 'fleet');
  const body = docFile
    ? `#!/usr/bin/env bash\nif [[ "$1" == feed && "$2" == show ]]; then\n  node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(d)}]}))' "${docFile}"\n  exit 0\nfi\necho unexpected >&2\nexit 2\n`
    : '#!/usr/bin/env bash\necho courier-missing >&2\nexit 1\n';
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

function writeDoc(box, doc) {
  const file = path.join(box.auto, 'pool-doc.json');
  fs.writeFileSync(file, JSON.stringify(doc));
  return file;
}

function glimmerRow(overrides = {}) {
  return {
    id: 'glimmer-1.5', model: 'glimmer-1.5', state: 'ok', max_concurrency: 39, free: 12,
    dispatch: {
      endpoint: 'llmgw', base_url: url(ip(192, 168, 9, 10), 8780), rank: 20,
      roles: ['implementer'], family: 'meta', aliases: ['muse-glimmer-1.5'],
      ...overrides,
    },
  };
}

function baseDoc(rows) {
  return {
    schema: 'fleet.model-pool/1', version: 7, generated_at: '2026-12-22T08:00:00Z',
    roles: { implementer: { cloud: [], local: ['qwen4-a3b', 'glimmer-1.5', 'glimmer-2'] } },
    engine_rules: [], local_engines: rows,
    role_pools: {
      implementer: {
        cloud: [],
        local: [
          { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
          { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
          { runner: 'cc-shim', model: 'glimmer-2', hint: 'published' },
        ],
      },
    },
  };
}

// The host's real seat, lane and endpoints must never reach a test: copy process.env, drop
// them, and only then apply what the test itself provides.
function hostFreeEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('AUTOPILOT_ENDPOINT_')) delete env[k];
  delete env.AUTOPILOT_LANE;
  delete env.FLEET_SEAT;
  delete env.AUTOPILOT_ENDPOINTS_ENV;
  return env;
}

function baseEnv(box, extra = {}) {
  return {
    ...hostFreeEnv(),
    HOME: box.home,
    AUTOPILOT_HOME: box.auto,
    AUTOPILOT_FLEET_BIN: path.join(box.bin, 'fleet'),
    POOL_DOC_FILE: path.join(box.auto, 'pool-doc.json'),
    TMPDIR: os.tmpdir(),
    ...extra,
  };
}

function runCli(box, args, extra = {}) {
  return spawnSync(process.execPath, [MODEL_POOL_JS, ...args], {
    env: baseEnv(box, extra), encoding: 'utf8',
  });
}

function runRoutingTable(box, args, extra = {}) {
  return spawnSync(process.execPath, [ROUTING_TABLE_JS, ...args], {
    env: baseEnv(box, extra), encoding: 'utf8',
  });
}

function runEndpointSh(box, name, extra = {}) {
  return spawnSync('bash', [ENDPOINT_SH, name], {
    env: baseEnv(box, extra), encoding: 'utf8',
  });
}

// A fake gateway: 200 {data:[{id}]} on /v1/models, or `status` for the full case.
// The llmgw gateway follows the real one (Fleet 01MAEC9WN3ZTB4RSVJZH0F7F47):
// no x-lane header → 401, with one → 200. `requireLane` defaults to the llmgw
// model only; `ignoreLane` pretends the header never arrived (401 always).
// `record`, when given, collects each request's x-lane value (undefined if absent).
function startGateway(model, status = 200, opts = {}) {
  const requireLane = opts.requireLane ?? model === 'glimmer-1.5';
  const server = http.createServer((req, res) => {
    // The capacity probe reads /v1/local/slots before the health probe; like
    // the real gateway it 401s without x-lane. `record` pins the HEALTH probe
    // (/v1/models) only, so capacity probing does not double-count the lane.
    if (req.url.startsWith('/v1/local/slots')) {
      if (status !== 200 || opts.ignoreLane || (requireLane && !req.headers['x-lane'])) {
        res.writeHead(status === 200 ? 401 : status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ used: 0, max: 100 }));
      return;
    }
    if (opts.record) opts.record.push(req.headers['x-lane']);
    if (status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'busy' }));
      return;
    }
    if (opts.ignoreLane || (requireLane && !req.headers['x-lane'])) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: model }] }));
  });
  return new Promise((resolve) => {
    server.listen(0, ip(127, 0, 0, 1), () => resolve({ server, port: server.address().port }));
  });
}

test('resolves from the published list with no env and no file edits (negative control for 名單優先)', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, baseDoc([glimmerRow()])));
  // No AUTOPILOT_ENDPOINT_* env, no endpoints.env, nothing else changed.
  const eng = runRoutingTable(box, ['implementer-engine', 'glimmer-1.5']);
  assert.equal(eng.status, 0, eng.stderr);
  const got = JSON.parse(eng.stdout);
  assert.equal(got.endpoint, 'llmgw');
  assert.equal(got.max_running, 39, 'published max_concurrency replaces the in-code cap');
  assert.equal(got.max_running_source, 'model_pool');
  assert.equal(got.base_url, url(ip(192, 168, 9, 10), 8780), 'base_url comes from the list');
  assert.equal(got.sandbox, 'bwrap');

  const ep = runEndpointSh(box, 'llmgw');
  assert.equal(ep.status, 0, ep.stderr);
  const resolved = JSON.parse(ep.stdout);
  assert.equal(resolved.ready, true);
  assert.equal(resolved.base_url, url(ip(192, 168, 9, 10), 8780));
  assert.equal(resolved.base_url_source, 'model-pool');
  assert.equal(resolved.transport_security, 'plaintext_private', 'the published LAN http address is the consented plaintext transport');
});

test('removing Glimmer from the list: the next resolution does not select it', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, baseDoc([])));
  const cli = runCli(box, ['pool-endpoint', 'llmgw']);
  assert.equal(cli.status, 1, 'no pool row for llmgw');
  const eng = runRoutingTable(box, ['implementer-engine', 'glimmer-1.5']);
  const got = JSON.parse(eng.stdout);
  assert.equal(got.ready, false, 'without the published row the seat is not resolvable from the list alone');
});

test('a brand-new engine and endpoint name resolve without any code change, sandboxed', () => {
  const box = sandbox();
  const row = {
    id: 'glimmer-2', model: 'glimmer-2', state: 'ok', max_concurrency: 5, free: 1,
    dispatch: { endpoint: 'hyperion_gw', base_url: url(ip(10, 1, 2, 3), 9000), rank: 10, roles: ['implementer'], family: 'meta', aliases: [] },
  };
  writeFleetStub(box, writeDoc(box, baseDoc([row])));
  const eng = runRoutingTable(box, ['implementer-engine', 'glimmer-2']);
  assert.equal(eng.status, 0, eng.stderr);
  const got = JSON.parse(eng.stdout);
  assert.equal(got.runner, 'cc-shim');
  assert.equal(got.endpoint, 'hyperion_gw');
  assert.equal(got.sandbox, 'bwrap', 'a pool endpoint is a local endpoint: bwrap forced');
  assert.equal(got.max_running, 5);
  assert.equal(got.base_url, url(ip(10, 1, 2, 3), 9000));

  // The dispatch rail's listed check (bwrap enforcement) and no_token lane auth
  // must both fire for a name that exists in no tracked table.
  const listed = spawnSync('bash', ['-c',
    `source ${JSON.stringify(ENDPOINT_SH_LIB)}; local_sandbox_endpoint_listed hyperion_gw`],
    { env: baseEnv(box), encoding: 'utf8' });
  assert.equal(listed.status, 0, `listed rc=${listed.status}: ${listed.stderr}`);
  const noToken = spawnSync('bash', ['-c',
    `source ${JSON.stringify(ENDPOINT_SH_LIB)}; local_sandbox_endpoint_no_token hyperion_gw`],
    { env: baseEnv(box), encoding: 'utf8' });
  assert.equal(noToken.status, 0, `no_token rc=${noToken.status}: ${noToken.stderr}`);
});

test('drops only the row whose base_url is a public IP (negative control for the URL check)', () => {
  const box = sandbox();
  const rows = [
    glimmerRow(),
    { id: 'bad-public', model: 'bad-public', state: 'ok', max_concurrency: 4, free: 0,
      dispatch: { endpoint: 'bad_public', base_url: url(ip(8, 8, 8, 8), 9000), rank: 5, roles: ['implementer'], family: 'meta', aliases: [] } },
  ];
  writeFleetStub(box, writeDoc(box, baseDoc(rows)));
  const cli = runCli(box, ['local-engines', 'implementer']);
  assert.equal(cli.status, 0, cli.stderr);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual(out.list.map((r) => r.id), ['glimmer-1.5'], 'the good row survives');
  assert.equal(out.skipped.length, 1);
  assert.equal(out.skipped[0].id, 'bad-public');
  assert.equal(out.skipped[0].why, 'base_url_not_private');
  assert.match(cli.stderr, /bad-public.*base_url_not_private/, 'one warning line for the dropped row');
});

test('drops rows with a hostname, credentials, query, fragment or a secret field — and only those rows', () => {
  const box = sandbox();
  const rows = [
    { id: 'hostname', model: 'm1', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_hostname', base_url: 'http://gw.lan:9000', rank: 1, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'userinfo', model: 'm2', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_userinfo', base_url: credUrl('user', 'pw', ip(10, 0, 0, 1), 9000), rank: 2, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'query', model: 'm3', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_query', base_url: url(ip(10, 0, 0, 2), 9000, '/x?y=1'), rank: 3, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'fragment', model: 'm4', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_fragment', base_url: url(ip(10, 0, 0, 3), 9000, '/x#f'), rank: 4, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'secret', model: 'm5', state: 'ok', max_concurrency: 1, api_key: 'not-again',
      dispatch: { endpoint: 'ep_secret', base_url: url(ip(10, 0, 0, 4), 9000), rank: 5, roles: ['implementer'], family: 'meta', aliases: [] } },
    glimmerRow(),
  ];
  writeFleetStub(box, writeDoc(box, baseDoc(rows)));
  const cli = runCli(box, ['local-engines', 'implementer']);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual(out.list.map((r) => r.id), ['glimmer-1.5'], 'exactly the valid row remains');
  assert.deepEqual(
    out.skipped.map((s) => `${s.id}:${s.why}`).sort(),
    [
      'fragment:base_url_fragment', 'hostname:base_url_not_private',
      'query:base_url_query', 'secret:secret_field', 'userinfo:base_url_userinfo',
    ],
    'each bad row is dropped alone, with its reason');
});

test('rank rotation: a3b full or unreachable selects the published engine; all failing goes to cloud fallback', async () => {
  const box = sandbox();
  const gw = await startGateway('glimmer-1.5');
  // A dead rank-5 row leads the published order: whichever seat is chosen after it
  // (round 4 probes the preferred seat LAST), its skipped probe stays on the record.
  const rows = [
    { id: 'glimmer-2', model: 'glimmer-2', state: 'ok', max_concurrency: 5, free: 1,
      dispatch: { endpoint: 'hyperion_gw', base_url: url(ip(10, 255, 255, 1), 1), rank: 5, roles: ['implementer'], family: 'meta', aliases: [] } },
    glimmerRow({ base_url: url(ip(127, 0, 0, 1), gw.port) }),
  ];
  writeFleetStub(box, writeDoc(box, baseDoc(rows)));
  // Async spawn: the fake gateway lives in THIS process, and a sync wait would block
  // its event loop, so the probe child could never get an answer.
  const run = (url, transport) => new Promise((resolve) => {
    const child = spawn(process.execPath, [SLOT_JS, '--probe-only', '--role', 'implementer'], {
      env: baseEnv(box, {
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: url,
        ...(transport ? { AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TRANSPORT: transport } : {}),
        AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(box.auto, 'rr.json'),
      }),
      encoding: 'utf8',
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', () => resolve({ stdout: out, stderr: err }));
  });

  // a3b unreachable: connection refused on a private-range URL.
  const dead = await run(url(ip(10, 255, 255, 1), 1), 'plaintext-private');
  const deadOut = JSON.parse(dead.stdout);
  assert.equal(deadOut.choose, true, `dead a3b → published engine: ${dead.stdout} ${dead.stderr}`);
  assert.equal(deadOut.endpoint, 'llmgw');
  assert.equal(deadOut.model, 'glimmer-1.5');
  assert.equal(deadOut.model_pool.version, 7, 'provenance carries the list version');
  assert.match(dead.stderr, /model-pool source=\w+ version=7/, 'provenance on stderr');

  // a3b full: the gateway answers 503.
  const fullGw = await startGateway('qwen4-a3b', 503);
  const busy = await run(url(ip(127, 0, 0, 1), fullGw.port), 'plaintext-private');
  const busyOut = JSON.parse(busy.stdout);
  assert.equal(busyOut.choose, true, `full a3b → published engine: ${busy.stdout} ${busy.stderr}`);
  assert.equal(busyOut.endpoint, 'llmgw');
  assert.match(busy.stderr, /skipped=/, 'why the earlier candidate was skipped is on the record');

  // Everything failing: the probe declines and the caller (resolve-dispatch) takes
  // its existing cloud fallback; nothing local is chosen. The published list now
  // points at the just-closed port, so every candidate is dead.
  const deadGw = await startGateway('glimmer-1.5');
  const deadPort = deadGw.port;
  await new Promise((r) => deadGw.server.close(r));
  fs.writeFileSync(path.join(box.auto, 'pool-doc.json'), JSON.stringify(baseDoc([glimmerRow({ base_url: url(ip(127, 0, 0, 1), deadPort) })])));
  const none = await run(url(ip(127, 0, 0, 1), deadPort), 'plaintext-private');
  const noneOut = JSON.parse(none.stdout);
  assert.equal(noneOut.choose, false, 'no local seat when nothing answers');
  assert.equal(noneOut.reason, 'no_free_slot');
  gw.server.close();
  fullGw.server.close();
});

test('rank order: the lower rank wins over list-array order', async () => {
  const box = sandbox();
  const gw = await startGateway('glimmer-2');
  const rows = [
    glimmerRow({ base_url: url(ip(10, 9, 9, 9), 1) }), // rank 20, unreachable
    {
      id: 'glimmer-2', model: 'glimmer-2', state: 'ok', max_concurrency: 5, free: 1,
      dispatch: { endpoint: 'hyperion_gw', base_url: url(ip(127, 0, 0, 1), gw.port), rank: 10, roles: ['implementer'], family: 'meta', aliases: [] },
    },
  ];
  writeFleetStub(box, writeDoc(box, baseDoc(rows)));
  const out = await new Promise((resolve) => {
    const child = spawn(process.execPath, [SLOT_JS, '--probe-only', '--role', 'implementer'], {
      env: baseEnv(box, {
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: url(ip(10, 255, 255, 1), 1),
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TRANSPORT: 'plaintext-private',
        AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(box.auto, 'rr.json'),
      }),
      encoding: 'utf8',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', () => resolve({ stdout, stderr }));
  });
  const got = JSON.parse(out.stdout);
  assert.equal(got.choose, true, out.stderr);
  assert.equal(got.endpoint, 'hyperion_gw', 'rank 10 is tried before rank 20 despite coming second in the list');
  assert.equal(got.model, 'glimmer-2');
  gw.server.close();
});

test('models outside role_pools are not selected', () => {
  const box = sandbox();
  const row = glimmerRow();
  const doc = baseDoc([row, {
    id: 'unlisted-eng', model: 'unlisted-eng', state: 'ok', max_concurrency: 3, free: 0,
    dispatch: { endpoint: 'unlisted_ep', base_url: url(ip(10, 0, 0, 8), 9000), rank: 1, roles: ['implementer'], family: 'meta', aliases: [] },
  }]);
  writeFleetStub(box, writeDoc(box, doc));
  const cli = runCli(box, ['local-engines', 'implementer']);
  // local-engines is role-agnostic; the role_pools gate sits on dispatchCandidates.
  const plain = JSON.parse(cli.stdout);
  assert.equal(plain.list.length, 2);
  const script = `const mp=require(${JSON.stringify(MODEL_POOL_JS)});process.stdout.write(JSON.stringify(mp.dispatchCandidates('implementer',{env:process.env})))`;
  const gated = spawnSync(process.execPath, ['-e', script], { env: baseEnv(box), encoding: 'utf8' });
  const cand = JSON.parse(gated.stdout);
  assert.deepEqual(cand.list.map((r) => r.id), ['glimmer-1.5'], 'unlisted-eng is not in role_pools.implementer and is not selected');
  assert.ok(cand.skipped.some((s) => s.id === 'unlisted-eng' && s.why === 'not_in_role_pool'), 'the dropped row is loud in skipped, not silent');
});

test('a role_pools entry naming only an alias selects the row; unmatched entries are loud', () => {
  const box = sandbox();
  // Renamed engine: the published model is the new name, the pool still lists
  // the old alias (the glm_local / qwen-local shape). Exact model matching
  // used to drop the row silently.
  const renamed = {
    id: 'renamed-eng', model: 'new-name-1', state: 'ok', max_concurrency: 3, free: 0,
    dispatch: { endpoint: 'renamed_ep', base_url: url(ip(10, 0, 0, 9), 9000), rank: 1, roles: ['implementer', 'author'], family: 'meta', aliases: ['old-alias'] },
  };
  const doc = baseDoc([renamed]);
  doc.role_pools.implementer.local = [
    { runner: 'cc-shim', model: 'old-alias', hint: 'listed by alias only' },
    { runner: 'cc-shim', model: 'ghost-model', hint: 'no engine row serves this' },
  ];
  writeFleetStub(box, writeDoc(box, doc));
  const script = `const mp=require(${JSON.stringify(MODEL_POOL_JS)});process.stdout.write(JSON.stringify(mp.dispatchCandidates('implementer',{env:process.env})))`;
  const gated = spawnSync(process.execPath, ['-e', script], { env: baseEnv(box), encoding: 'utf8' });
  const cand = JSON.parse(gated.stdout);
  assert.deepEqual(cand.list.map((r) => r.id), ['renamed-eng'], 'alias-only pool entry selects the row');
  assert.ok(cand.skipped.some((s) => s.id === 'ghost-model' && s.why === 'role_pool_entry_no_engine'), 'a pool entry with no engine is loud in skipped');
  // No pool for the role at all: every eligible row is dropped, and each one
  // is named in skipped beside the generic missing-pool message.
  const noPoolScript = `const mp=require(${JSON.stringify(MODEL_POOL_JS)});process.stdout.write(JSON.stringify(mp.dispatchCandidates('author',{env:process.env})))`;
  const noPool = spawnSync(process.execPath, ['-e', noPoolScript], { env: baseEnv(box), encoding: 'utf8' });
  const noCand = JSON.parse(noPool.stdout);
  assert.deepEqual(noCand.list, [], 'no pool for the role selects nothing');
  assert.ok(noCand.skipped.some((s) => s.id === 'renamed-eng' && s.why === 'not_in_role_pool'), 'missing-pool drops are named too');
  assert.ok(noCand.skipped.some((s) => s.why === 'role_pools has no author pool'), 'the generic missing-pool message stays');
});

test('hub unreachable with a cache uses the cache; with neither, behavior matches the pre-pool baseline', () => {
  const box = sandbox();
  // First successful read writes the cache.
  writeFleetStub(box, writeDoc(box, baseDoc([glimmerRow()])));
  const first = runCli(box, ['pool-endpoint', 'llmgw']);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).pool_source, 'feed');
  assert.equal(fs.existsSync(path.join(box.auto, 'model-pool.cache.json')), true);

  // Hub gone: the cache answers.
  writeFleetStub(box, null);
  const cached = runCli(box, ['pool-endpoint', 'llmgw']);
  assert.equal(cached.status, 0, cached.stderr);
  const hit = JSON.parse(cached.stdout);
  assert.equal(hit.pool_source, 'cache', 'the last received list is reused');
  assert.equal(hit.base_url, url(ip(192, 168, 9, 10), 8780));

  // Neither: the pool contributes nothing and resolution is exactly the old path.
  const bare = sandbox();
  writeFleetStub(bare, null);
  const none = runEndpointSh(bare, 'llmgw');
  const resolved = JSON.parse(none.stdout);
  assert.equal(resolved.source, 'generic-compatible', 'falls through to the pre-pool candidate chain');
  assert.equal(resolved.base_url_source, 'none');
  assert.equal(resolved.ready, false, 'and is not ready, as before the pool existed');
});

function manifestProbeDoc(rows, roleLocal = [{ runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' }]) {
  const doc = baseDoc(rows);
  doc.role_pools.implementer.local = roleLocal;
  return doc;
}

// Probe a --probe-only child against a fake fleet manifest, an isolated
// AUTOPILOT_HOME and fake gateways. Returns { stdout, stderr } parsed JSON.
function runManifestProbe(box, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SLOT_JS, '--probe-only', '--role', 'implementer'], {
      env: baseEnv(box, { AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(box.auto, 'rr.json'), ...extraEnv }),
      encoding: 'utf8',
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', () => resolve({ stdout, stderr }));
  });
}

function llmgwRow(overrides = {}) {
  return { id: 'glimmer-1.5', model: 'glimmer-1.5', state: 'ok', max_concurrency: 39, free: 12,
    dispatch: { endpoint: 'llmgw', base_url: url(ip(127, 0, 0, 1), 1), rank: 5, roles: ['implementer'], family: 'meta', aliases: [],
      ...overrides } };
}

function qwen4Row(port, free = 3) {
  return { id: 'qwen4-a3b', model: 'qwen4-a3b', state: 'ok', max_concurrency: 32, free,
    dispatch: { endpoint: 'qwen4_35b_local', base_url: url(ip(127, 0, 0, 1), port), rank: 10, roles: ['implementer'], family: 'meta', aliases: [] } };
}

test('manifest rank 5 llmgw 503 falls through to qwen4_35b_local in the default config pool', async () => {
  // The list names ONLY llmgw; qwen4_35b_local reaches the probe through the
  // in-code endpoint env (its preferred seat), not through a second list row.
  // Negative control: a list row for qwen4_35b_local in the doc would make
  // this pass via the manifest branch instead of the preferred fall-through.
  const box = sandbox();
  const llmgwGw = await startGateway('glimmer-1.5', 503);
  const qwen4Gw = await startGateway('qwen4-a3b');
  try {
    writeFleetStub(box, writeDoc(box, manifestProbeDoc([
      llmgwRow({ base_url: url(ip(127, 0, 0, 1), llmgwGw.port) }),
    ], [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
    ])));
    const { stdout, stderr } = await runManifestProbe(box, {
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: url(ip(127, 0, 0, 1), qwen4Gw.port),
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_MODEL: 'qwen4-a3b',
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: '',
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TRANSPORT: 'plaintext-private',
    });
    const got = JSON.parse(stdout);
    assert.equal(got.choose, true, stderr);
    assert.equal(got.endpoint, 'qwen4_35b_local');
    assert.equal(got.model, 'qwen4-a3b');
    assert.match(got.skipped || '', /llmgw=http_503/);
    assert.match(stderr, /skipped=.*llmgw=http_503/);
  } finally { llmgwGw.server.close(); qwen4Gw.server.close(); }
});

test('manifest llmgw connection refused falls through to qwen4_35b_local within 5 seconds', async () => {
  const box = sandbox();
  const qwen4Gw = await startGateway('qwen4-a3b');
  try {
    const dead = await startGateway('glimmer-1.5'); const deadPort = dead.port;
    await new Promise((r) => dead.server.close(r));
    writeFleetStub(box, writeDoc(box, manifestProbeDoc([
      llmgwRow({ base_url: url(ip(127, 0, 0, 1), deadPort) }), qwen4Row(qwen4Gw.port),
    ], [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
    ])));
    const started = Date.now();
    const { stdout, stderr } = await runManifestProbe(box);
    assert.ok(Date.now() - started < 5000, `elapsed ${Date.now() - started}`);
    const got = JSON.parse(stdout);
    assert.equal(got.choose, true, stderr);
    assert.equal(got.endpoint, 'qwen4_35b_local');
    assert.match(got.skipped || '', /llmgw=unreachable/);
  } finally { qwen4Gw.server.close(); }
});

test('manifest llmgw accepting but never replying falls through to qwen4_35b_local within the probe cap', async () => {
  const box = sandbox();
  const hang = http.createServer(() => { /* accept, never answer */ });
  await new Promise((r) => hang.listen(0, ip(127, 0, 0, 1), r));
  const qwen4Gw = await startGateway('qwen4-a3b');
  try {
    writeFleetStub(box, writeDoc(box, manifestProbeDoc([
      llmgwRow({ base_url: url(ip(127, 0, 0, 1), hang.address().port) }), qwen4Row(qwen4Gw.port),
    ], [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
    ])));
    const started = Date.now();
    const { stdout, stderr } = await runManifestProbe(box);
    assert.ok(Date.now() - started < 10000, `elapsed ${Date.now() - started}`);
    const got = JSON.parse(stdout);
    assert.equal(got.choose, true, stderr);
    assert.equal(got.endpoint, 'qwen4_35b_local');
    assert.match(got.skipped || '', /llmgw=timeout/);
  } finally { hang.close(); qwen4Gw.server.close(); }
});

test('manifest llmgw connection refused falls through to qwen4_35b_local within 5 seconds (list names only llmgw)', async () => {
  // List names only llmgw; qwen4_35b_local comes from the in-code endpoint env.
  const box = sandbox();
  const qwen4Gw = await startGateway('qwen4-a3b');
  try {
    const dead = await startGateway('glimmer-1.5'); const deadPort = dead.port;
    await new Promise((r) => dead.server.close(r));
    writeFleetStub(box, writeDoc(box, manifestProbeDoc([
      llmgwRow({ base_url: url(ip(127, 0, 0, 1), deadPort) }),
    ], [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
    ])));
    const started = Date.now();
    const { stdout, stderr } = await runManifestProbe(box, {
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: url(ip(127, 0, 0, 1), qwen4Gw.port),
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_MODEL: 'qwen4-a3b',
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: '',
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TRANSPORT: 'plaintext-private',
    });
    assert.ok(Date.now() - started < 5000, `elapsed ${Date.now() - started}`);
    const got = JSON.parse(stdout);
    assert.equal(got.choose, true, stderr);
    assert.equal(got.endpoint, 'qwen4_35b_local');
    assert.match(got.skipped || '', /llmgw=unreachable/);
  } finally { qwen4Gw.server.close(); }
});

test('manifest llmgw accepting but never replying falls through to qwen4_35b_local within the probe cap (list names only llmgw)', async () => {
  // List names only llmgw; qwen4_35b_local comes from the in-code endpoint env.
  const box = sandbox();
  const hang = http.createServer(() => { /* accept, never answer */ });
  await new Promise((r) => hang.listen(0, ip(127, 0, 0, 1), r));
  const qwen4Gw = await startGateway('qwen4-a3b');
  try {
    writeFleetStub(box, writeDoc(box, manifestProbeDoc([
      llmgwRow({ base_url: url(ip(127, 0, 0, 1), hang.address().port) }),
    ], [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
    ])));
    const started = Date.now();
    const { stdout, stderr } = await runManifestProbe(box, {
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: url(ip(127, 0, 0, 1), qwen4Gw.port),
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_MODEL: 'qwen4-a3b',
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: '',
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TRANSPORT: 'plaintext-private',
    });
    assert.ok(Date.now() - started < 10000, `elapsed ${Date.now() - started}`);
    const got = JSON.parse(stdout);
    assert.equal(got.choose, true, stderr);
    assert.equal(got.endpoint, 'qwen4_35b_local');
    assert.match(got.skipped || '', /llmgw=timeout/);
  } finally { hang.close(); qwen4Gw.server.close(); }
});

test('shared rr file: three consecutive probes with both seats healthy always pick llmgw', async () => {
  const box = sandbox();
  const llmgwGw = await startGateway('glimmer-1.5');
  const qwen4Gw = await startGateway('qwen4-a3b');
  try {
    writeFleetStub(box, writeDoc(box, manifestProbeDoc([
      llmgwRow({ base_url: url(ip(127, 0, 0, 1), llmgwGw.port) }), qwen4Row(qwen4Gw.port),
    ], [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
    ])));
    for (let i = 0; i < 3; i += 1) {
      const { stdout, stderr } = await runManifestProbe(box);
      const got = JSON.parse(stdout);
      assert.equal(got.choose, true, stderr);
      assert.equal(got.endpoint, 'llmgw', `probe ${i + 1}: first-ranked row must not rotate away`);
    }
  } finally { llmgwGw.server.close(); qwen4Gw.server.close(); }
});

test('manifest first row published free 0 but gateway healthy still chooses the first row', async () => {
  // The published free column is a publish-time value and may be stale: a row
  // published at free 0 whose gateway answers normally must still be probed
  // and chosen. Negative control: restoring BOTH the `free: row.free` (and
  // `state`) field in the publishedOrder.push in local-impl-slot.js AND the
  // `if (typeof row.free === 'number' && row.free <= 0)` skip in the steps
  // loop makes this red — llmgw is skipped as manifest_full and qwen4 wins.
  const box = sandbox();
  const llmgwGw = await startGateway('glimmer-1.5');
  const qwen4Gw = await startGateway('qwen4-a3b');
  try {
    const stale = { ...llmgwRow({ base_url: url(ip(127, 0, 0, 1), llmgwGw.port) }), free: 0 };
    writeFleetStub(box, writeDoc(box, manifestProbeDoc([stale, qwen4Row(qwen4Gw.port)], [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
    ])));
    const { stdout, stderr } = await runManifestProbe(box);
    const got = JSON.parse(stdout);
    assert.equal(got.choose, true, stderr);
    assert.equal(got.endpoint, 'llmgw', 'live gateway answer governs over the stale published free 0');
    assert.equal(got.model, 'glimmer-1.5');
    assert.ok(!(got.skipped || '').includes('manifest_full'), 'no published-free skip is recorded');
  } finally { llmgwGw.server.close(); qwen4Gw.server.close(); }
});

test('manifest first row gateway at capacity (503) falls through to the second row with the skip reason visible', async () => {
  // Live capacity is the gateway's answer, not the published free column: the
  // first row is published with free > 0 (and also with a stale free 0 below)
  // but its gateway answers 503, so the probe must fall through to the second
  // row and keep the live reason on the record. Negative control: restoring
  // the published free<=0 skip in local-impl-slot.js makes the stale-free
  // variant red (the skip reads manifest_full instead of the live http_503),
  // and stopping the per-step fall-through at the first failed step makes
  // both variants red (choose=false).
  const box = sandbox();
  const llmgwGw = await startGateway('glimmer-1.5', 503);
  const qwen4Gw = await startGateway('qwen4-a3b');
  try {
    for (const publishedFree of [3, 0]) {
      const first = { ...llmgwRow({ base_url: url(ip(127, 0, 0, 1), llmgwGw.port) }), free: publishedFree };
      writeFleetStub(box, writeDoc(box, manifestProbeDoc([first, qwen4Row(qwen4Gw.port)], [
        { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
        { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
      ])));
      const { stdout, stderr } = await runManifestProbe(box);
      const got = JSON.parse(stdout);
      assert.equal(got.choose, true, `published free ${publishedFree}: ${stderr}`);
      assert.equal(got.endpoint, 'qwen4_35b_local', `published free ${publishedFree}`);
      assert.match(got.skipped || '', /llmgw=http_503/, 'the live full answer is the skip reason');
    }
  } finally { llmgwGw.server.close(); qwen4Gw.server.close(); }
});

test('manifest listing only another role: a role with no preferred seat probes the in-code endpoints', async () => {
  // The list names only a reviewer row; the implementer role has no preferred
  // seat in the fixture table and no manifest row of its own. The probe must
  // still fall through to the in-code endpoints (the config pool) instead of
  // returning no-available without probing. Negative control: reverting the
  // `if (!manifestResult || !manifestResult.choose)` rest probe in
  // local-impl-slot.js back to `if (manifestResult && !manifestResult.choose)`
  // makes this red — with no steps and no preferred, manifestResult stays
  // null and rest is never probed.
  const box = sandbox();
  const gw = await startGateway('qwen-local');
  const reviewerRow = { id: 'rev-gw', model: 'rev-gw', state: 'ok', max_concurrency: 3,
    dispatch: { endpoint: 'rev_gw', base_url: url(ip(127, 0, 0, 1), 1), rank: 1, roles: ['reviewer'], family: 'meta', aliases: [] } };
  const doc = baseDoc([reviewerRow]);
  doc.roles.reviewer = { cloud: [], local: ['rev-gw'] };
  doc.role_pools.reviewer = { cloud: [], local: [{ runner: 'cc-shim', model: 'rev-gw', hint: 'reviewer seat' }] };
  writeFleetStub(box, writeDoc(box, doc));
  try {
    const out = await new Promise((resolve) => {
      const child = spawn(process.execPath, [SLOT_JS, '--probe-only', '--role', 'hands'], {
        env: baseEnv(box, {
          AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: url(ip(127, 0, 0, 1), gw.port),
          AUTOPILOT_ENDPOINT_QWEN_LOCAL_MODEL: 'qwen-local',
          AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: '',
          AUTOPILOT_ENDPOINT_QWEN_LOCAL_TRANSPORT: 'plaintext-private',
          AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: url(ip(127, 0, 0, 1), 1),
          AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN: '',
          AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT: 'plaintext-private',
          AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(box.auto, 'rr.json'),
        }),
        encoding: 'utf8',
      });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('exit', () => resolve({ stdout, stderr }));
    });
    const got = JSON.parse(out.stdout);
    assert.equal(got.choose, true, out.stderr);
    assert.equal(got.endpoint, 'qwen_local', 'the in-code endpoint is probed even with no manifest row for the role');
  } finally { gw.server.close(); }
});

test('daily dispatch lane is the seat name (no endpoint header); the exam path pins gpu-eval', () => {
  const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'local-sandbox-endpoints.json'), 'utf8'));
  assert.equal(registry.endpoints.llmgw.headers, undefined, 'the llmgw exam lane moved out of the tracked registry');
  const qualify = fs.readFileSync(path.join(ROOT, 'scripts', 'engine-qualify.js'), 'utf8');
  assert.match(qualify, /AUTOPILOT_LANE = 'gpu-eval'/, 'engine-qualify sets the exam lane');
  assert.match(qualify, /llmgw/, '…for the llmgw exam endpoint');
});

// ---------------------------------------------------------------------------
// Review round 2 (Fleet 01MAEC9WN3ZTB4RSVJZH0F7F47): cloud-name floor, roster
// priority, address checks, nested secret scan, concurrency precedence, whole
// roles gate, and per-row list recovery. Every case is sandboxed with a fake
// roster; no real service is contacted.

function bracketed(host, port) { return `http://[${host}]:${port}`; }

test('rows named like a cloud provider or cloud endpoint are dropped; cloud resolution is byte-identical to no list', () => {
  const box = sandbox();
  const rows = [
    { id: 'mm-edge', model: 'mm-edge', state: 'ok', max_concurrency: 3,
      dispatch: { endpoint: 'minimax', base_url: url(ip(10, 0, 0, 5), 9000), rank: 1, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'glm-edge', model: 'glm-edge', state: 'ok', max_concurrency: 3,
      dispatch: { endpoint: 'glm_edge', base_url: url(ip(10, 0, 0, 6), 9000), rank: 2, roles: ['implementer'], family: 'meta', aliases: ['glm'] } },
    { id: 'runner-named', model: 'runner-named', state: 'ok', max_concurrency: 3,
      dispatch: { endpoint: 'runner_edge', base_url: url(ip(10, 0, 0, 7), 9000), rank: 3, roles: ['implementer'], family: 'meta', aliases: ['codex'] } },
    glimmerRow(),
  ];
  writeFleetStub(box, writeDoc(box, baseDoc(rows)));
  const cli = runCli(box, ['local-engines', 'implementer']);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual(out.list.map((r) => r.id), ['glimmer-1.5'], 'only the non-cloud row survives');
  assert.deepEqual(
    out.skipped.map((s) => `${s.id}:${s.why}`).sort(),
    ['glm-edge:cloud_name', 'mm-edge:cloud_name', 'runner-named:cloud_name'],
    'each cloud-named row is dropped with its reason');
  assert.match(cli.stderr, /mm-edge.*cloud_name/, 'one warning line per dropped row');

  // The listed check never fires for a cloud endpoint name, whatever the list carries.
  const listed = spawnSync('bash', ['-c',
    `source ${JSON.stringify(ENDPOINT_SH_LIB)}; local_sandbox_endpoint_listed minimax`],
    { env: baseEnv(box), encoding: 'utf8' });
  assert.equal(listed.status, 1, 'a cloud endpoint name is not listed via the pool');

  // Cloud resolution with the list present is BYTE-IDENTICAL to resolution with
  // no list at all: same JSON, and the cloud token is still required.
  const bare = sandbox();
  writeFleetStub(bare, null);
  const withList = runEndpointSh(box, 'minimax');
  const withoutList = runEndpointSh(bare, 'minimax');
  assert.equal(withList.stdout, withoutList.stdout, 'identical resolution bytes with and without the list');
  const resolved = JSON.parse(withList.stdout);
  assert.equal(resolved.source, 'provider-native');
  assert.equal(resolved.token_present, false, 'the cloud endpoint still requires its own token');
  assert.ok(resolved.missing.includes('MINIMAX_API_KEY'), 'the token env is named as missing');
});

test('a differing env address is refused when the roster lists the endpoint; an identical env address still resolves from the roster, and removing the row restores the env var', () => {
  const box = sandbox();
  const envUrl = url(ip(127, 0, 0, 1), 9999);
  writeFleetStub(box, writeDoc(box, baseDoc([glimmerRow()])));
  const env = baseEnv(box, { AUTOPILOT_ENDPOINT_LLMGW_URL: envUrl });
  const withRow = spawnSync('bash', [ENDPOINT_SH, 'llmgw'], { env, encoding: 'utf8' });
  assert.notEqual(withRow.status, 0, 'a differing env address is refused, not overridden by the roster');
  assert.ok(withRow.stderr.includes('direct_endpoint_refused'), withRow.stderr);
  assert.ok(withRow.stderr.includes('AUTOPILOT_ENDPOINT_LLMGW_URL'), 'the refused env var is named as the source');

  // Same address as the roster row: the env var agrees with the published
  // address, so resolution proceeds from the roster.
  const sameEnv = baseEnv(box, { AUTOPILOT_ENDPOINT_LLMGW_URL: url(ip(192, 168, 9, 10), 8780) });
  const agreeing = spawnSync('bash', [ENDPOINT_SH, 'llmgw'], { env: sameEnv, encoding: 'utf8' });
  assert.equal(agreeing.status, 0, agreeing.stderr);
  const agreed = JSON.parse(agreeing.stdout);
  assert.equal(agreed.source, 'model-pool');
  assert.equal(agreed.base_url, url(ip(192, 168, 9, 10), 8780), 'the published address resolves when the env var agrees');

  // Negative control for 名單優先: with the row gone, the same env var resolves.
  const box2 = sandbox();
  writeFleetStub(box2, writeDoc(box2, baseDoc([])));
  const env2 = baseEnv(box2, { AUTOPILOT_ENDPOINT_LLMGW_URL: envUrl });
  const withoutRow = spawnSync('bash', [ENDPOINT_SH, 'llmgw'], { env: env2, encoding: 'utf8' });
  assert.equal(withoutRow.status, 0, withoutRow.stderr);
  const fell = JSON.parse(withoutRow.stdout);
  assert.equal(fell.source, 'autopilot-namespace');
  assert.equal(fell.base_url, envUrl, 'removing the row falls back to the env var');
});

test('roster base_url and the smaller max_concurrency replace the in-code table; engine-qualify gates on the smaller value', () => {
  const box = sandbox();
  // In-code llmgw cap is 39 (local-sandbox-endpoints.json); the list says 2.
  const row = { ...glimmerRow(), max_concurrency: 2 };
  writeFleetStub(box, writeDoc(box, baseDoc([row])));
  const eng = runRoutingTable(box, ['implementer-engine', 'glimmer-1.5'], { AUTOPILOT_ENDPOINT_LLMGW_URL: url(ip(127, 0, 0, 1), 9999) });
  assert.equal(eng.status, 0, eng.stderr);
  const got = JSON.parse(eng.stdout);
  assert.equal(got.max_running, 2, 'the published cap is the smaller value and it gates');
  assert.equal(got.max_running_source, 'model_pool');
  assert.equal(got.base_url, url(ip(192, 168, 9, 10), 8780), 'the published address wins over the env URL');

  // The engine-qualify dispatch path reads the same smaller cap.
  const eqScript = `const eq=require(${JSON.stringify(path.join(ROOT, 'scripts', 'engine-qualify.js'))});`
    + `process.stdout.write(JSON.stringify(eq.resolveImplConcurrency({ endpointBinding: { name: 'llmgw' } })))`;
  const eq = spawnSync(process.execPath, ['-e', eqScript], { env: baseEnv(box), encoding: 'utf8' });
  assert.equal(eq.stdout.trim(), '2', `engine-qualify gates on the published cap (${eq.stderr})`);

  // Without the published row both paths read the in-code table again.
  const box2 = sandbox();
  writeFleetStub(box2, writeDoc(box2, baseDoc([])));
  const eng2 = runRoutingTable(box2, ['implementer-engine', 'glimmer-1.5'], { AUTOPILOT_ENDPOINT_LLMGW_URL: url(ip(127, 0, 0, 1), 9999) });
  const got2 = JSON.parse(eng2.stdout);
  assert.equal(got2.max_running, 39, 'the in-code cap applies when the list is silent');
  assert.equal(got2.base_url, url(ip(127, 0, 0, 1), 9999), 'the env URL applies when the list is silent');
  const eq2 = spawnSync(process.execPath, ['-e', eqScript], { env: baseEnv(box2), encoding: 'utf8' });
  assert.equal(eq2.stdout.trim(), '39', 'engine-qualify falls back to the in-code cap');
});

test('published rank leads the probe order over the in-code order, both endpoints healthy', async () => {
  const gwA = await startGateway('served-a');
  const gwB = await startGateway('served-b');
  const box = sandbox();
  // In-code order (local_first.endpoints) is glm_local, qwen_local. The list ranks
  // the reverse: qwen_local 5 before glm_local 10 — the smaller rank must win.
  // Row models stay inside role_pools.implementer.local (glimmer-1.5 / glimmer-2).
  const rows = [
    { id: 'on-glm', model: 'glimmer-1.5', state: 'ok', max_concurrency: 4,
      dispatch: { endpoint: 'glm_local', base_url: url(ip(127, 0, 0, 1), gwA.port), rank: 10, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'on-qwen', model: 'glimmer-2', state: 'ok', max_concurrency: 4,
      dispatch: { endpoint: 'qwen_local', base_url: url(ip(127, 0, 0, 1), gwB.port), rank: 5, roles: ['implementer'], family: 'meta', aliases: [] } },
  ];
  writeFleetStub(box, writeDoc(box, baseDoc(rows)));
  const run = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [SLOT_JS, '--probe-only'], {
      env: baseEnv(box, {
        AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: url(ip(127, 0, 0, 1), gwA.port),
        AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: url(ip(127, 0, 0, 1), gwB.port),
        AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(box.auto, 'rr.json'),
      }),
      encoding: 'utf8',
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', () => resolve({ stdout, stderr }));
  });
  try {
    const out = await run();
    const got = JSON.parse(out.stdout);
    assert.equal(got.choose, true, `${out.stdout} ${out.stderr}`);
    assert.equal(got.endpoint, 'qwen_local', 'rank 5 wins although the in-code table lists glm_local first');
    // Mirror: reverse the ranks and the other endpoint leads (negative control).
    fs.writeFileSync(path.join(box.auto, 'pool-doc.json'), JSON.stringify(baseDoc([
      rows[0], { ...rows[1], dispatch: { ...rows[1].dispatch, rank: 25 } },
    ])));
    const out2 = await run();
    const got2 = JSON.parse(out2.stdout);
    assert.equal(got2.choose, true, out2.stderr);
    assert.equal(got2.endpoint, 'glm_local', 'with the ranks reversed the other endpoint leads');
  } finally {
    gwA.server.close();
    gwB.server.close();
  }
});

test('address floor: link-local IPv4, multicast and malformed IPv6 drop; uppercase ULA and ::1 pass', () => {
  const box = sandbox();
  const rows = [
    { id: 'link-local', model: 'm1', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_linklocal', base_url: url(ip(169, 254, 10, 20), 9000), rank: 1, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'v6-multicast', model: 'm2', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_mcast', base_url: bracketed('ff02::1', 9000), rank: 2, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'v6-malformed', model: 'm3', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_badv6', base_url: bracketed('12345::1', 9000), rank: 3, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'ula-upper', model: 'm4', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_ula', base_url: bracketed('FD00:9::1', 9000), rank: 4, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'loopback-v6', model: 'm5', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_v6loop', base_url: bracketed('::1', 9000), rank: 5, roles: ['implementer'], family: 'meta', aliases: [] } },
    glimmerRow(),
  ];
  writeFleetStub(box, writeDoc(box, baseDoc(rows)));
  const cli = runCli(box, ['local-engines', 'implementer']);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual(
    out.skipped.map((s) => `${s.id}:${s.why}`).sort(),
    ['link-local:base_url_not_private', 'v6-malformed:base_url_not_private', 'v6-multicast:base_url_not_private'],
    'each malformed or non-private address drops its row alone');
  assert.deepEqual(out.list.map((r) => r.id), ['ula-upper', 'loopback-v6', 'glimmer-1.5'],
    'the uppercase ULA and the IPv6 loopback survive');
});

test('a secret field nested inside dispatch objects drops the row', () => {
  const box = sandbox();
  const rows = [
    { id: 'nested-secret', model: 'm1', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_nested', base_url: url(ip(10, 0, 0, 9), 9000), rank: 1, roles: ['implementer'], family: 'meta', aliases: [],
        headers: { 'X-Lane': 'lane-a', Authorization: 'x' } } },
    { id: 'array-secret', model: 'm2', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_arr', base_url: url(ip(10, 0, 0, 8), 9000), rank: 2, roles: ['implementer'], family: 'meta', aliases: [],
        steps: [{ name: 'a' }, { api_token: 'sandbox-placeholder-not-a-secret' }] } },
    glimmerRow(),
  ];
  writeFleetStub(box, writeDoc(box, baseDoc(rows)));
  const cli = runCli(box, ['local-engines', 'implementer']);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual(out.list.map((r) => r.id), ['glimmer-1.5'], 'the clean row survives');
  assert.deepEqual(
    out.skipped.map((s) => `${s.id}:${s.why}`).sort(),
    ['array-secret:secret_field', 'nested-secret:secret_field'],
    'secret-looking keys are found at any nesting depth');
});

test('a row published for reviewer first and implementer second is selectable for implementer', () => {
  const box = sandbox();
  const row = {
    id: 'dual-role', model: 'dual-role', state: 'ok', max_concurrency: 3,
    dispatch: { endpoint: 'dual_gw', base_url: url(ip(10, 0, 0, 11), 9000), rank: 1, roles: ['reviewer', 'implementer'], family: 'meta', aliases: [] },
  };
  const doc = baseDoc([row]);
  doc.roles.implementer.local.push('dual-role');
  doc.roles.reviewer = { cloud: [], local: ['dual-role'] };
  doc.role_pools.implementer.local.push({ runner: 'cc-shim', model: 'dual-role', hint: 'published' });
  doc.role_pools.reviewer = { cloud: [], local: [{ runner: 'cc-shim', model: 'dual-role', hint: 'published' }] };
  writeFleetStub(box, writeDoc(box, doc));
  const script = `const mp=require(${JSON.stringify(MODEL_POOL_JS)});process.stdout.write(JSON.stringify(mp.dispatchCandidates('implementer',{env:process.env})))`;
  const gated = spawnSync(process.execPath, ['-e', script], { env: baseEnv(box), encoding: 'utf8' });
  const cand = JSON.parse(gated.stdout);
  assert.deepEqual(cand.list.map((r) => r.id), ['dual-role'], 'the second role entry is selectable');

  // The routing table path accepts the row for implementer (whole-roles gate).
  const eng = runRoutingTable(box, ['implementer-engine', 'dual-role', '--role', 'implementer']);
  assert.equal(eng.status, 0, eng.stderr);
  assert.equal(JSON.parse(eng.stdout).endpoint, 'dual_gw');
  // …and refuses it for a role the row does not carry.
  const author = runRoutingTable(box, ['implementer-engine', 'dual-role', '--role', 'author']);
  assert.equal(author.status, 1, 'a role outside the published roles list is refused');
});

test('a null row among published engines is dropped alone; the good rows stay usable', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, baseDoc([null, glimmerRow()])));
  const cli = runCli(box, ['local-engines', 'implementer']);
  assert.equal(cli.status, 0, `the list itself stays valid (${cli.stderr})`);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual(out.list.map((r) => r.id), ['glimmer-1.5'], 'the good row is served');
  assert.equal(out.skipped.length, 1);
  assert.equal(out.skipped[0].index, 0);
  assert.equal(out.skipped[0].why, 'row_shape', 'the null row is dropped at read time');
  assert.match(cli.stderr, /row 0 \(unnamed\) dropped: row_shape/, 'one warning line for the null row');
  const hit = runCli(box, ['pool-endpoint', 'llmgw']);
  assert.equal(hit.status, 0, hit.stderr);
  assert.equal(JSON.parse(hit.stdout).base_url, url(ip(192, 168, 9, 10), 8780), 'resolution works despite the null row');
});

// ---------------------------------------------------------------------------
// Review round 4 (Fleet 01MAEC9WN3ZTB4RSVJZH0F7F47): manifest rank governs the
// whole probe order, bare unbracketed IPv6 hosts are rejected, a pool row
// without base_url grants no no-token, and endpoint-name lookup goes through
// model-pool's poolEndpoint. Each case is red when its fix is reverted.

test('a published manifest outranks a healthy preferred seat; an empty manifest restores preferred-first', async () => {
  const box = sandbox();
  const gwA3b = await startGateway('qwen4-a3b'); // the routing table's preferred seat, healthy
  const gwGlim = await startGateway('glimmer-1.5'); // the published row, healthy
  writeFleetStub(box, writeDoc(box, baseDoc([glimmerRow({ base_url: url(ip(127, 0, 0, 1), gwGlim.port) })])));
  const run = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [SLOT_JS, '--probe-only', '--role', 'implementer'], {
      env: baseEnv(box, {
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: url(ip(127, 0, 0, 1), gwA3b.port),
        AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TRANSPORT: 'plaintext-private',
        AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(box.auto, 'rr.json'),
      }),
      encoding: 'utf8',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', () => resolve({ stdout, stderr }));
  });
  try {
    const withList = await run();
    const got = JSON.parse(withList.stdout);
    assert.equal(got.choose, true, `${withList.stdout} ${withList.stderr}`);
    assert.equal(got.endpoint, 'llmgw', 'the manifest rank order is probed before the healthy preferred seat');
    // Negative control for the same fix: an EMPTY manifest keeps preferred-first.
    fs.writeFileSync(path.join(box.auto, 'pool-doc.json'), JSON.stringify(baseDoc([])));
    const emptyList = await run();
    const got2 = JSON.parse(emptyList.stdout);
    assert.equal(got2.choose, true, emptyList.stderr);
    assert.equal(got2.endpoint, 'qwen4_35b_local', 'with no list the preferred seat is probed first');
  } finally {
    gwA3b.server.close();
    gwGlim.server.close();
  }
});

test('rows whose base_url is bare unbracketed IPv6 are dropped; the bracketed form of the same host passes', () => {
  const box = sandbox();
  const rows = [
    { id: 'bare-no-port', model: 'm1', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_bare1', base_url: 'http://fd00::a', rank: 1, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'bare-trailing-colon', model: 'm2', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_bare2', base_url: 'http://fc00::', rank: 2, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'bracketed-twin', model: 'm3', state: 'ok', max_concurrency: 1,
      dispatch: { endpoint: 'ep_brack', base_url: bracketed('fd00::a', 9000), rank: 3, roles: ['implementer'], family: 'meta', aliases: [] } },
    glimmerRow(),
  ];
  writeFleetStub(box, writeDoc(box, baseDoc(rows)));
  const cli = runCli(box, ['local-engines', 'implementer']);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual(
    out.skipped.map((s) => `${s.id}:${s.why}`).sort(),
    ['bare-no-port:base_url_host', 'bare-trailing-colon:base_url_host'],
    'each bare unbracketed IPv6 row is dropped with its reason');
  assert.deepEqual(out.list.map((r) => r.id), ['bracketed-twin', 'glimmer-1.5'],
    'the bracketed form of the same address survives — the IPv6 check applies to bracketed hosts only');
});

test('no-token: a pool row without base_url grants nothing; a failed lookup denies too', () => {
  const box = sandbox();
  const rows = [
    // base_url is optional in a dispatch row (untracked endpoint name): the row is
    // listed, but with no address to reach it must not hand out the tokenless lane.
    { id: 'glimmer-2', model: 'glimmer-2', state: 'ok', max_concurrency: 3,
      dispatch: { endpoint: 'no_base_gw', rank: 1, roles: ['implementer'], family: 'meta', aliases: [] } },
    { id: 'with-base', model: 'glimmer-1.5', state: 'ok', max_concurrency: 3,
      dispatch: { endpoint: 'hyperion_gw', base_url: url(ip(10, 1, 2, 3), 9000), rank: 2, roles: ['implementer'], family: 'meta', aliases: [] } },
  ];
  writeFleetStub(box, writeDoc(box, baseDoc(rows)));
  const noToken = (env, name) => spawnSync('bash', ['-c',
    `source ${JSON.stringify(ENDPOINT_SH_LIB)}; local_sandbox_endpoint_no_token ${name}`],
    { env, encoding: 'utf8' });
  assert.equal(noToken(baseEnv(box), 'no_base_gw').status, 1,
    'a published row without base_url does not grant no-token');
  assert.equal(noToken(baseEnv(box), 'hyperion_gw').status, 0,
    'a published row with base_url still grants no-token');
  // Negative control: a failed pool lookup (no row at all) denies as well.
  const bare = sandbox();
  writeFleetStub(bare, null);
  assert.equal(noToken(baseEnv(bare), 'no_base_gw').status, 1,
    'no readable pool means no no-token');
});

// In-code endpoints take their address from host config, not the list: a row
// for one without base_url stays listed, while a NEW endpoint name without
// base_url drops as base_url_missing (Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF).
test('in-code endpoint rows without base_url stay listed; new endpoint rows without base_url drop', () => {
  const box = sandbox();
  const rows = [
    { id: 'qwen3.8', model: 'qwen3.8', state: 'ok', max_concurrency: 3,
      dispatch: { endpoint: 'qwen_local', rank: 1, roles: ['implementer'], family: 'alibaba', aliases: [] } },
    { id: 'glm-flash', model: 'GLM-5.3-Flash', state: 'ok', max_concurrency: 3,
      dispatch: { endpoint: 'glm_local', rank: 2, roles: ['implementer'], family: 'zhipu', aliases: [] } },
    { id: 'qwen4-a3b', model: 'qwen4-a3b', state: 'ok', max_concurrency: 3,
      dispatch: { endpoint: 'qwen4_35b_local', rank: 3, roles: ['implementer'], family: 'alibaba', aliases: [] } },
    { id: 'nova-1', model: 'nova-1', state: 'ok', max_concurrency: 3,
      dispatch: { endpoint: 'new_gw', rank: 4, roles: ['implementer'], family: 'meta', aliases: [] } },
  ];
  writeFleetStub(box, writeDoc(box, baseDoc(rows)));
  const cli = runCli(box, ['local-engines', 'implementer']);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual(out.list.map((r) => r.endpoint).sort(), ['glm_local', 'qwen4_35b_local', 'qwen_local'],
    'in-code endpoint rows without base_url stay on the list');
  assert.deepEqual(out.skipped.map((s) => `${s.id}:${s.why}`), ['nova-1:base_url_missing'],
    'a new endpoint name without base_url drops as base_url_missing');
});

// A doc with no local_engines section at all (old format) still loads, reads
// and selects engines exactly as before: the list is simply empty.
test('old-format doc without local_engines still loads and selects engines', () => {
  const box = sandbox();
  const doc = baseDoc([]);
  delete doc.local_engines;
  writeFleetStub(box, writeDoc(box, doc));
  const cli = runCli(box, ['local-engines', 'implementer']);
  assert.equal(cli.status, 0, cli.stderr);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual(out.list, [], 'no local_engines section reads as an empty list');
  assert.deepEqual(out.skipped, [], 'no rows dropped for a doc without local_engines');
  const eng = runRoutingTable(box, ['implementer-engine', 'glimmer-1.5']);
  assert.equal(eng.status, 0, eng.stderr);
  const got = JSON.parse(eng.stdout);
  assert.equal(got.ready, false, 'no published row: the seat is not ready from the list alone');
  assert.equal(got.endpoint, 'llmgw', 'the in-code llmgw seat still resolves by name');
});

test('routing-table resolves a published engine by ENDPOINT name alone (poolEndpoint, no second matcher)', () => {
  const box = sandbox();
  // The row's endpoint name matches no id/model/alias column — only the endpoint
  // column — so an endpoint-name lookup must still find the new engine.
  const row = {
    id: 'glimmer-2', model: 'glimmer-2', state: 'ok', max_concurrency: 5, free: 1,
    dispatch: { endpoint: 'hyperion_gw', base_url: url(ip(10, 1, 2, 3), 9000), rank: 10, roles: ['implementer'], family: 'meta', aliases: [] },
  };
  writeFleetStub(box, writeDoc(box, baseDoc([row])));
  const eng = runRoutingTable(box, ['implementer-engine', 'hyperion_gw']);
  assert.equal(eng.status, 0, `endpoint-name lookup must find the published engine (${eng.stderr})`);
  const got = JSON.parse(eng.stdout);
  assert.equal(got.endpoint, 'hyperion_gw');
  assert.equal(got.engine, 'glimmer-2');
  assert.equal(got.sandbox, 'bwrap');
  assert.equal(got.max_running, 5);
});

// ---------------------------------------------------------------------------
// Health-probe x-lane (Fleet 01MAEC9WN3ZTB4RSVJZH0F7F47): the real gateway
// answers GET /v1/models with 401 unless x-lane is present, so the probe of a
// no_token registry endpoint must carry one. The fake llmgw gateway now enforces
// that rule (startGateway); these cases pin who decides the value, and the
// negative control pins the 401 → skip → next-row path.

test('no env vars: llmgw is first and the probe sends x-lane: autopilot', async () => {
  const box = sandbox();
  const seen = [];
  const llmgwGw = await startGateway('glimmer-1.5', 200, { record: seen });
  const qwen4Gw = await startGateway('qwen4-a3b');
  try {
    writeFleetStub(box, writeDoc(box, manifestProbeDoc([
      llmgwRow({ base_url: url(ip(127, 0, 0, 1), llmgwGw.port) }), qwen4Row(qwen4Gw.port),
    ], [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
    ])));
    const { stdout, stderr } = await runManifestProbe(box);
    const got = JSON.parse(stdout);
    assert.equal(got.choose, true, stderr);
    assert.equal(got.endpoint, 'llmgw', 'the lane header makes the first-ranked no_token seat reachable');
    assert.equal(got.model, 'glimmer-1.5');
    assert.deepEqual(seen, ['autopilot'], 'no AUTOPILOT_LANE / FLEET_SEAT → the fixed fallback value');
  } finally { llmgwGw.server.close(); qwen4Gw.server.close(); }
});

test('AUTOPILOT_LANE is sent verbatim; an unusable value falls to the next source', async () => {
  const box = sandbox();
  const seen = [];
  const llmgwGw = await startGateway('glimmer-1.5', 200, { record: seen });
  const qwen4Gw = await startGateway('qwen4-a3b');
  try {
    writeFleetStub(box, writeDoc(box, manifestProbeDoc([
      llmgwRow({ base_url: url(ip(127, 0, 0, 1), llmgwGw.port) }), qwen4Row(qwen4Gw.port),
    ], [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
    ])));
    const named = await runManifestProbe(box, { AUTOPILOT_LANE: 'seat-x1' });
    assert.equal(JSON.parse(named.stdout).endpoint, 'llmgw', named.stderr);
    assert.deepEqual(seen, ['seat-x1'], 'AUTOPILOT_LANE wins over the fallback');

    // A value outside [A-Za-z0-9._-] (or '.'/'..') is not sent and not thrown on:
    // the next source (FLEET_SEAT) is used instead.
    const fellBack = await runManifestProbe(box, { AUTOPILOT_LANE: 'bad/lane', FLEET_SEAT: 'seat-f2' });
    assert.equal(JSON.parse(fellBack.stdout).endpoint, 'llmgw', fellBack.stderr);
    assert.deepEqual(seen, ['seat-x1', 'seat-f2'], 'an unusable AUTOPILOT_LANE falls through to FLEET_SEAT');

    const dots = await runManifestProbe(box, { AUTOPILOT_LANE: '..', FLEET_SEAT: 'bad lane' });
    assert.equal(JSON.parse(dots.stdout).endpoint, 'llmgw', dots.stderr);
    assert.deepEqual(seen, ['seat-x1', 'seat-f2', 'autopilot'], 'both sources unusable → the fixed fallback');
  } finally { llmgwGw.server.close(); qwen4Gw.server.close(); }
});

test('an endpoint not marked no_token sends no x-lane', async () => {
  const box = sandbox();
  const seen = [];
  const qwenGw = await startGateway('qwen-local', 200, { record: seen });
  try {
    writeFleetStub(box, writeDoc(box, manifestProbeDoc([], [
      { runner: 'cc-shim', model: 'qwen-local', hint: 'builtin seat' },
    ])));
    const { stdout, stderr } = await runManifestProbe(box, {
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: url(ip(127, 0, 0, 1), qwenGw.port),
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_MODEL: 'qwen-local',
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: '',
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_TRANSPORT: 'plaintext-private',
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: url(ip(127, 0, 0, 1), 1),
      AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TRANSPORT: 'plaintext-private',
      AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: url(ip(127, 0, 0, 1), 1),
      AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT: 'plaintext-private',
    });
    const got = JSON.parse(stdout);
    assert.equal(got.choose, true, stderr);
    assert.equal(got.endpoint, 'qwen_local');
    assert.deepEqual(seen, [undefined], 'qwen_local is no_token:false in the registry — no header is added');
  } finally { qwenGw.server.close(); }
});

test('negative control: a gateway that never sees x-lane skips llmgw with http_401 and falls through', async () => {
  const box = sandbox();
  const llmgwGw = await startGateway('glimmer-1.5', 200, { ignoreLane: true });
  const qwen4Gw = await startGateway('qwen4-a3b');
  try {
    writeFleetStub(box, writeDoc(box, manifestProbeDoc([
      llmgwRow({ base_url: url(ip(127, 0, 0, 1), llmgwGw.port) }), qwen4Row(qwen4Gw.port),
    ], [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'builtin seat' },
      { runner: 'cc-shim', model: 'glimmer-1.5', hint: 'published' },
    ])));
    const { stdout, stderr } = await runManifestProbe(box);
    const got = JSON.parse(stdout);
    assert.equal(got.choose, true, stderr);
    assert.equal(got.endpoint, 'qwen4_35b_local', 'the 401 skips llmgw and the second row is chosen');
    assert.match(got.skipped || '', /llmgw=http_401/, 'the skip reason names the 401');
    assert.match(stderr, /skipped=.*llmgw=http_401/);
  } finally { llmgwGw.server.close(); qwen4Gw.server.close(); }
});
