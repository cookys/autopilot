'use strict';
require('../../hooks/tests/isolate-self.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { decide, contextBytes, estimateLocalContext, acquireLocalSlot, chooseEndpoint, parseModelAllowlist, modelInAllowlist } = require('./local-impl-slot');

function commonRepoRoot() {
  const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8' }).trim();
  return path.dirname(commonDir);
}

test('f53c prompt passes the token-window estimate and stays local-sized', async () => {
  const promptFile = path.join(__dirname, 'fixtures/local-ctx/f53c-prompt.md');
  const estimate = estimateLocalContext(promptFile, commonRepoRoot());
  assert.ok(estimate.est_tokens < 230144, `estimated ${estimate.est_tokens}`);
  const d = await decide({ env: readyEnv(), promptFile, cwd: commonRepoRoot() });
  assert.notEqual(d.reason, 'local_ctx_over');
});

test('context estimator counts a small named file and ignores missing paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ctx-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/small.ts'), 'small file');
  const prompt = path.join(dir, 'prompt.md');
  fs.writeFileSync(prompt, 'Inspect `src/small.ts:12` and src/missing.ts.');
  const estimate = estimateLocalContext(prompt, dir);
  assert.equal(estimate.files.length, 1);
  assert.equal(estimate.files[0].path, 'src/small.ts');
  assert.ok(estimate.est_tokens < 230144);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a 1.4 MB named file counts at most 120000 bytes and stays local-sized', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ctx-cap-'));
  fs.writeFileSync(path.join(dir, 'big.sh'), 'x'.repeat(1400000));
  const prompt = path.join(dir, 'prompt.md');
  fs.writeFileSync(prompt, 'Inspect scripts/big.sh.');
  // prompt mentions only big.sh by relative name below via a path form:
  fs.writeFileSync(prompt, 'Inspect `big.sh`.');
  const estimate = estimateLocalContext(prompt, dir);
  // bare name without a named directory does not resolve; use a directory form
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(path.join(dir, 'scripts', 'big.sh'), 'x'.repeat(1400000));
  fs.writeFileSync(prompt, 'Inspect `scripts/big.sh`.');
  const capped = estimateLocalContext(prompt, dir);
  assert.equal(capped.files[0].bytes, 120000);
  assert.ok(capped.est_tokens < 230144, `estimated ${capped.est_tokens}`);
  assert.ok(contextBytes(prompt, dir) < 400000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ten files each above 120000 bytes still exceed the local limit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ctx-cap-many-'));
  const names = [];
  for (let i = 0; i < 10; i += 1) {
    const name = `f${i}.ts`;
    names.push(name);
    fs.writeFileSync(path.join(dir, name), 'y'.repeat(130000));
  }
  const prompt = path.join(dir, 'prompt.md');
  fs.writeFileSync(prompt, `Scope: ${names.join(', ')}\nInspect ${names.map((n) => `\`${n}\``).join(' ')}`);
  // contextBytes uses Scope: header; estimate uses named paths with a directory:
  fs.mkdirSync(path.join(dir, 'src'));
  for (const name of names) fs.writeFileSync(path.join(dir, 'src', name), 'y'.repeat(130000));
  fs.writeFileSync(prompt, `Scope: ${names.join(', ')}\nInspect ${names.map((n) => `\`src/${n}\``).join(' ')}`);
  assert.ok(contextBytes(prompt, dir) > 400000);
  const estimate = estimateLocalContext(prompt, dir);
  assert.equal(estimate.total_bytes, fs.statSync(prompt).size + 10 * 120000);
  assert.ok(estimate.est_tokens > 230144, `estimated ${estimate.est_tokens}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ten files of exactly 120000 bytes each are rejected as local_ctx_over', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ctx-ten-cap-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'));
    const names = [];
    for (let i = 0; i < 10; i += 1) {
      const name = `f${i}.ts`;
      names.push(name);
      fs.writeFileSync(path.join(dir, 'src', name), 'y'.repeat(120000));
    }
    const prompt = path.join(dir, 'prompt.md');
    fs.writeFileSync(prompt, `Inspect ${names.map((n) => `\`src/${n}\``).join(' ')}`);
    const d = await decide({ env: readyEnv(), promptFile: prompt, cwd: dir });
    assert.equal(d.choose, false);
    assert.equal(d.reason, 'local_ctx_over');
    assert.equal(d.limit, 230144);
    assert.ok(d.est_tokens > 230144, `estimated ${d.est_tokens}`);
    assert.ok(Array.isArray(d.files));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('raising local_context_tokens lets the f53c prompt pass the estimate', async () => {
  const config = path.join(os.tmpdir(), `local-ctx-config-${process.pid}.json`);
  fs.writeFileSync(config, JSON.stringify({ local_context_tokens: 1000000 }));
  try {
    const d = await decide({ env: readyEnv({ AUTOPILOT_CONFIG_FILE: config }),
      promptFile: path.join(__dirname, 'fixtures/local-ctx/f53c-prompt.md'), cwd: commonRepoRoot() });
    assert.notEqual(d.reason, 'local_ctx_over');
  } finally { fs.unlinkSync(config); }
});

function fixtureDecision(endpoints, rrFile) {
  const env = readyEnv({ AUTOPILOT_LOCAL_SLOTS_CMD: `printf '%s\\n' '${JSON.stringify({ endpoints })}'`, ...(rrFile ? { AUTOPILOT_LOCAL_SLOT_RR_FILE: rrFile } : {}) });
  return require('./local-impl-slot').acquireLocalSlot({ env, cfg: {} });
}

test('gateway selection chooses family with more free slots', async () => {
  const d = await fixtureDecision([{ id: 'qwen-a', state: 'up', free: 1 }, { id: 'glm-a', models: ['GLM-4'], state: 'up', free: 3 }]);
  assert.equal(d.family, 'glm');
  assert.equal(d.endpoint, 'glm_local');
  assert.equal(d.pick_reason, 'more_free');
});

test('gateway selection alternates qwen and GLM on ties', async () => {
  const rrFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'slot-rr-')), 'state.json');
  const endpoints = [{ id: 'qwen-a', state: 'up', free: 2 }, { id: 'glm-a', models: ['GLM-4'], state: 'up', free: 2 }];
  const picks = [];
  for (let i = 0; i < 3; i += 1) picks.push(await fixtureDecision(endpoints, rrFile));
  assert.deepEqual(picks.map((d) => [d.family, d.pick_reason]), [
    ['qwen', 'tie_round_robin'], ['glm', 'tie_round_robin'], ['qwen', 'tie_round_robin'],
  ]);
});

test('gateway selection records only-free and fallback provenance', async () => {
  const d = await fixtureDecision([{ id: 'qwen-a', state: 'up', free: 0 }, { id: 'glm-a', models: ['GLM-4'], state: 'up', free: 2 }]);
  assert.equal(d.family, 'glm');
  assert.equal(d.endpoint, 'glm_local');
  assert.equal(d.pick_reason, 'only_free');
  assert.deepEqual(d.local_fallback_from, { family: 'qwen', reason: 'no_free_slot' });
});

test('gateway selection uses qwen when GLM is missing', async () => {
  const d = await fixtureDecision([{ id: 'qwen-a', state: 'up', free: 1 }]);
  assert.equal(d.family, 'qwen');
  assert.equal(d.pick_reason, 'only_free');
});

test('gateway selection preserves fallback object when both families are full', async () => {
  const d = await fixtureDecision([{ id: 'qwen-a', state: 'up', free: 0 }, { id: 'glm-a', models: ['GLM-4'], state: 'up', free: 0 }]);
  assert.deepEqual(d, {
    local: false, family: 'qwen', backend: 'qwen-a', free: 0,
    fallback: { reason: 'no_free_slot', detail: 'all_full' }, source: 'cmd', detail: 'all_full',
  });
});

test('gateway selection falls back to GLM when qwen is full', async () => {
  const d = await fixtureDecision([{ id: 'qwen-a', state: 'up', free: 0 }, { id: 'glm-a', models: ['GLM-4'], state: 'up', free: 2 }]);
  assert.equal(d.family, 'glm');
  assert.equal(d.endpoint, 'glm_local');
  assert.deepEqual(d.local_fallback_from, { family: 'qwen', reason: 'no_free_slot' });
});

test('gateway selection keeps no_free_slot when both families are full', async () => {
  const d = await fixtureDecision([{ id: 'qwen-a', state: 'up', free: 0 }, { id: 'glm-a', models: ['GLM-4'], state: 'up', free: 0 }]);
  assert.equal(d.fallback.reason, 'no_free_slot');
});

test('gateway selection accepts a free GLM endpoint when qwen is absent', async () => {
  const d = await fixtureDecision([{ id: 'glm-a', models: ['GLM-4'], state: 'up', free: 1 }]);
  assert.equal(d.family, 'glm');
  assert.equal(d.endpoint, 'glm_local');
});

test('decision reserves the GLM backend and preserves fallback provenance', async () => {
  const { srv, requests } = await leaseServer();
  try {
    const env = leaseEnv(srv.address().port, { AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: `http://127.0.0.1:${srv.address().port}/v1`, AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN: 'fake-test-token', AUTOPILOT_LOCAL_SLOTS_CMD: `printf '%s\\n' '${JSON.stringify({ endpoints: [{ id: 'qwen-a', state: 'up', free: 0 }, { id: 'glm-a', models: ['GLM-4'], state: 'up', free: 1 }] })}'` });
    const d = await decide({ env, promptFile: '', cwd: os.tmpdir() });
    assert.equal(d.choose, true);
    assert.equal(d.family, 'glm');
    assert.equal(d.endpoint, 'glm_local');
    assert.deepEqual(d.local_fallback_from, { family: 'qwen', reason: 'no_free_slot' });
    assert.equal(JSON.parse(requests[0].body).model, 'glm');
    assert.equal(JSON.parse(requests[0].body).backend, 'glm-a');
  } finally { srv.close(); }
});

// Drop every inherited AUTOPILOT_ENDPOINT_* key before any test: a dispatch tip-verify runs with the
// live endpoint exported (glm_local on 127.0.0.1:8010), and childEnv() layers process.env under each
// test's env, so an inherited key reached the real service instead of the stub
// (01M99NQP8Z, run hetero-1796764148 verify_failed).
for (const k of Object.keys(process.env)) if (k.startsWith('AUTOPILOT_ENDPOINT_')) delete process.env[k];

const NO_ENDPOINTS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-noep-'));
process.on('exit', () => { try { fs.rmSync(NO_ENDPOINTS_DIR, { recursive: true, force: true }); } catch { /* best effort */ } });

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

let rrSeq = 0;
function readyEnv(extra = {}) {
  const env = {
    ...hostFreeEnv(),
    // nor the host's home or model-pool feed (it can publish a live llmgw row)
    HOME: NO_ENDPOINTS_DIR,
    AUTOPILOT_HOME: NO_ENDPOINTS_DIR,
    AUTOPILOT_FLEET_BIN: path.join(NO_ENDPOINTS_DIR, 'absent-fleet'),
    AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: 'http://127.0.0.1:9/v1',
    AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: 'fake-test-token',
    AUTOPILOT_CONFIG_FILE: path.join(os.tmpdir(), 'local-impl-slot-missing-config.json'),
    // never read the real ~/.autopilot/endpoints.env (resolve-endpoint.sh and endpointFileMeta both load it):
    // an absent child of a fresh per-run directory, removed when the process exits
    AUTOPILOT_ENDPOINTS_ENV: path.join(NO_ENDPOINTS_DIR, 'absent-endpoints.env'),
    AUTOPILOT_LOCAL_SLOT_RR_FILE: path.join(NO_ENDPOINTS_DIR, `rr-${++rrSeq}.json`),
  };
  delete env.AUTOPILOT_LOCAL_SLOTS_CMD;
  delete env.AUTOPILOT_LOCAL_SLOTS_URL;
  delete env.AUTOPILOT_TOKEN_SEAT;
  return { ...env, ...extra };
}

test('scope header stops at the next pipe and counts absolute and dotdot names', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-scope-'));
  const big = path.join(dir, 'big.bin');
  const dotted = path.join(dir, 'big..bin');
  const outside = path.join(dir, 'outside.bin');
  fs.writeFileSync(big, 'x'.repeat(50));
  fs.writeFileSync(dotted, 'y'.repeat(40));
  fs.writeFileSync(outside, 'z'.repeat(30));
  const prompt = path.join(dir, 'prompt.txt');
  fs.writeFileSync(prompt, `Scope: big.bin | Size: M\nScope: ${outside}, big..bin\n`);
  const n = contextBytes(prompt, dir);
  const promptBytes = fs.statSync(prompt).size;
  assert.equal(n, promptBytes + 50 + 40 + 30);
});

async function slotDecision(opts = {}) {
  const slot = await acquireLocalSlot({ env: opts.env });
  return {
    choose: slot.local,
    reason: slot.fallback && slot.fallback.reason,
    detail: slot.fallback ? slot.fallback.detail : slot.detail,
    local_slots: { source: slot.source, free: slot.free, backend: slot.backend, detail: slot.detail },
  };
}

test('slot JSON must carry an integer free and a boolean draining', async () => {
  const env = readyEnv({ AUTOPILOT_LOCAL_SLOTS_CMD: 'printf %s \'{"free":1}\'' });
  const missing = await slotDecision({ env, promptFile: '', cwd: os.tmpdir() });
  assert.equal(missing.choose, false);
  assert.equal(missing.reason, 'no_free_slot');
  assert.equal(missing.detail, 'slot_query_failed:malformed');
  const typed = await slotDecision({
    env: readyEnv({ AUTOPILOT_LOCAL_SLOTS_CMD: 'printf %s \'{"free":1,"draining":"true"}\'' }),
    promptFile: '',
    cwd: os.tmpdir(),
  });
  assert.equal(typed.detail, 'slot_query_failed:malformed');
  assert.equal(typed.reason, 'no_free_slot');
});

test('a failing slot command falls back to cloud', async () => {
  const failed = await slotDecision({
    env: readyEnv({ AUTOPILOT_LOCAL_SLOTS_CMD: 'echo nope; exit 1' }),
    promptFile: '',
    cwd: os.tmpdir(),
  });
  assert.equal(failed.reason, 'no_free_slot');
  assert.equal(failed.detail, 'slot_query_failed:unreachable');
  assert.equal(failed.choose, false);
  assert.equal(failed.local_slots.source, 'cmd');
});

test('an empty AUTOPILOT_LOCAL_SLOTS_CMD selects the probe, not config.local_slots_cmd', async () => {
  const cfg = path.join(os.tmpdir(), `slot-cfg-${process.pid}.json`);
  fs.writeFileSync(cfg, JSON.stringify({ local_slots_cmd: 'printf %s \'{"free":0,"draining":false}\'' }));
  const decided = await slotDecision({
    env: readyEnv({
      AUTOPILOT_CONFIG_FILE: cfg,
      AUTOPILOT_LOCAL_SLOTS_CMD: '',
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: 'http://127.0.0.1:9/v1',
    }),
    promptFile: '',
    cwd: os.tmpdir(),
  });
  assert.equal(decided.reason, 'no_free_slot');
  assert.equal(decided.detail, 'slot_query_failed:unreachable');
  assert.equal(decided.local_slots.source, 'gateway');
  fs.unlinkSync(cfg);
});

test('a slot command that ignores SIGTERM still dies inside the deadline', { timeout: 8000 }, async () => {
  const started = Date.now();
  const decided = await slotDecision({
    env: readyEnv({ AUTOPILOT_LOCAL_SLOTS_CMD: "trap '' TERM; sleep 30" }),
    promptFile: '',
    cwd: os.tmpdir(),
  });
  const elapsed = Date.now() - started;
  assert.equal(decided.reason, 'no_free_slot');
  assert.equal(decided.detail, 'slot_query_failed:timeout');
  assert.ok(elapsed < 7000, `elapsed ${elapsed}`);
});

test('free 0 and draining true stay capacity fallbacks', async () => {
  const free0 = await slotDecision({
    env: readyEnv({ AUTOPILOT_LOCAL_SLOTS_CMD: 'printf %s \'{"free":0,"draining":false}\'' }),
    promptFile: '',
    cwd: os.tmpdir(),
  });
  assert.equal(free0.reason, 'no_free_slot');
  assert.equal(free0.detail, 'all_full');
  assert.equal(free0.local_slots.source, 'cmd');
  const draining = await slotDecision({
    env: readyEnv({ AUTOPILOT_LOCAL_SLOTS_CMD: 'printf %s \'{"free":2,"draining":true}\'' }),
    promptFile: '',
    cwd: os.tmpdir(),
  });
  assert.equal(draining.reason, 'draining');
});

function serve(status, body, delayMs) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (delayMs) {
        setTimeout(() => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(body);
        }, delayMs);
        return;
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function envAt(srv, extra = {}) {
  const port = srv.address().port;
  return readyEnv({
    AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: `http://127.0.0.1:${port}/v1`,
    ...extra,
  });
}

test('one up backend with free_for_caller 2 chooses local', async () => {
  const body = JSON.stringify({
    models: [{ alias: 'qwen' }],
    endpoints: [{
      id: 'gpu-a', state: 'up', cap: { effective: 2 }, in_flight: 0, queued: 0,
      free: 2, free_for_caller: 2, models: { qwen: {} },
    }],
  });
  const srv = await serve(200, body);
  try {
    const decided = await slotDecision({ env: envAt(srv), promptFile: '', cwd: os.tmpdir() });
    assert.equal(decided.choose, true);
    assert.equal(decided.local_slots.backend, 'gpu-a');
    assert.equal(decided.local_slots.free, 2);
    assert.equal(decided.local_slots.source, 'gateway');
  } finally { srv.close(); }
});

test('all up backends full fall back all_full', async () => {
  const body = JSON.stringify({
    endpoints: [
      { id: 'gpu-a', state: 'up', free_for_caller: 0, models: { qwen: {} } },
      { id: 'gpu-b', state: 'up', free_for_caller: 0, models: { qwen: {} } },
    ],
  });
  const srv = await serve(200, body);
  try {
    const decided = await slotDecision({ env: envAt(srv), promptFile: '', cwd: os.tmpdir() });
    assert.equal(decided.choose, false);
    assert.equal(decided.reason, 'no_free_slot');
    assert.equal(decided.detail, 'all_full');
  } finally { srv.close(); }
});

test('a slow slots server falls back within 3s', async () => {
  const srv = await serve(200, '{"endpoints":[]}', 5000);
  try {
    const started = Date.now();
    const decided = await slotDecision({ env: envAt(srv), promptFile: '', cwd: os.tmpdir() });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `elapsed ${elapsed}`);
    assert.equal(decided.reason, 'no_free_slot');
    assert.equal(decided.detail, 'slot_query_failed:timeout');
    assert.equal(decided.local_slots.source, 'gateway');
  } finally { srv.close(); }
});

test('malformed body and HTTP 500 are slot query failures', async () => {
  const bad = await serve(200, 'not-json');
  try {
    const decided = await slotDecision({ env: envAt(bad), promptFile: '', cwd: os.tmpdir() });
    assert.equal(decided.detail, 'slot_query_failed:malformed');
  } finally { bad.close(); }
  const err = await serve(500, '{"endpoints":[]}');
  try {
    const decided = await slotDecision({ env: envAt(err), promptFile: '', cwd: os.tmpdir() });
    assert.equal(decided.detail, 'slot_query_failed:http_500');
    assert.equal(decided.reason, 'no_free_slot');
  } finally { err.close(); }
});

test('only draining backends fall back draining', async () => {
  const body = JSON.stringify({
    endpoints: [{ id: 'gpu-a', state: 'draining', free_for_caller: 2, models: { qwen: {} } }],
  });
  const srv = await serve(200, body);
  try {
    const decided = await slotDecision({ env: envAt(srv), promptFile: '', cwd: os.tmpdir() });
    assert.equal(decided.reason, 'draining');
    assert.equal(decided.choose, false);
  } finally { srv.close(); }
});

test('a non-integer free_for_caller is not eligible or replaced by free', async () => {
  const body = JSON.stringify({
    endpoints: [
      { id: 'gpu-a', state: 'up', free_for_caller: '2', models: { qwen: {} } },
      { id: 'gpu-b', state: 'up', free_for_caller: null, free: 2, models: { qwen: {} } },
    ],
  });
  const srv = await serve(200, body);
  try {
    const decided = await slotDecision({ env: envAt(srv), promptFile: '', cwd: os.tmpdir() });
    assert.equal(decided.detail, 'slot_query_failed:no_backend');
  } finally { srv.close(); }
});

test('an explicitly empty slots URL disables the gateway query', async () => {
  const body = JSON.stringify({
    endpoints: [{ id: 'gpu-a', state: 'up', free_for_caller: 1, models: { qwen: {} } }],
  });
  const srv = await serve(200, body);
  try {
    const decided = await slotDecision({
      env: envAt(srv, { AUTOPILOT_LOCAL_SLOTS_URL: '' }), promptFile: '', cwd: os.tmpdir(),
    });
    assert.equal(decided.choose, false);
    assert.equal(decided.detail, 'slot_query_failed:unreachable');
  } finally { srv.close(); }
});

test('the slots query carries the endpoint key: 401 without it, the free count with it (PM 01MB32HSAFDVT5KP5W6M9Y79KF (B))', async () => {
  const TOKEN = 'slots-test-token';
  const requests = [];
  const srv = http.createServer((req, res) => {
    requests.push({ auth: req.headers.authorization || '', apiKey: req.headers['x-api-key'] || '' });
    const gated = req.headers.authorization === `Bearer ${TOKEN}` && req.headers['x-api-key'] === TOKEN;
    if (!gated) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"free":2,"draining":false}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const env = envAt(srv, { AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: TOKEN });
    const ok = await slotDecision({ env, promptFile: '', cwd: os.tmpdir() });
    assert.equal(ok.choose, true, 'the key-carrying read answers the auth-gated gateway');
    assert.equal(ok.local_slots.free, 2);
    assert.equal(ok.local_slots.source, 'gateway');
    assert.equal(requests[0].auth, `Bearer ${TOKEN}`, 'the query sent the key as Bearer');
    assert.equal(requests[0].apiKey, TOKEN, '...and as x-api-key');
    // Reverse: the named env var holds no key -> the query is a bare GET -> the
    // gateway's 401 is the query failure, not a free count.
    const noKey = { ...env };
    delete noKey.AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN;
    const denied = await slotDecision({ env: noKey, promptFile: '', cwd: os.tmpdir() });
    assert.equal(denied.choose, false);
    assert.equal(denied.reason, 'no_free_slot');
    assert.equal(denied.detail, 'slot_query_failed:http_401');
    assert.equal(denied.local_slots.free, null);
  } finally { srv.close(); }
});

test('a same-origin slots override still carries the endpoint key', async () => {
  // Review 01MATKAC9X5G9PBB9PMWDXQ44C: the key rides only to the endpoint's own origin.
  // An override that stays same-origin (path differs from baseUrl only) keeps the keyed read.
  const TOKEN = 'slots-same-origin-test-token';
  const requests = [];
  const srv = http.createServer((req, res) => {
    requests.push({ auth: req.headers.authorization || '', apiKey: req.headers['x-api-key'] || '' });
    const gated = req.headers.authorization === `Bearer ${TOKEN}` && req.headers['x-api-key'] === TOKEN;
    if (!gated) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"free":2,"draining":false}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const env = readyEnv({
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: `http://127.0.0.1:${port}/v1`,
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: TOKEN,
      AUTOPILOT_LOCAL_SLOTS_URL: `http://127.0.0.1:${port}/v1/local/slots`,
    });
    const decided = await slotDecision({ env, promptFile: '', cwd: os.tmpdir() });
    assert.equal(decided.choose, true, 'the same-origin override keeps the keyed read answering');
    assert.equal(decided.local_slots.free, 2);
    assert.equal(requests[0].auth, `Bearer ${TOKEN}`, 'the same-origin query sent the key as Bearer');
    assert.equal(requests[0].apiKey, TOKEN, '...and as x-api-key');
  } finally { srv.close(); }
});

test('a cross-origin slots URL never receives the endpoint key', async () => {
  // Review 01MATKAC9X5G9PBB9PMWDXQ44C (MUST-FIX 2): an AUTOPILOT_LOCAL_SLOTS_URL /
  // local_slots_url override naming a FOREIGN origin must not receive the endpoint key.
  // The read still goes out bare (the gate is about the key, not the query); the foreign
  // host's answer is not trusted with a credential it does not own. Fake token only.
  const TOKEN = 'slots-foreign-origin-test-token';
  const foreignRequests = [];
  const foreignSrv = http.createServer((req, res) => {
    foreignRequests.push({ auth: req.headers.authorization || '', apiKey: req.headers['x-api-key'] || '' });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"free":1,"draining":false}');
  });
  await new Promise((r) => foreignSrv.listen(0, '127.0.0.1', r));
  try {
    // readyEnv's endpoint origin is http://127.0.0.1:9/v1 — nothing listens there; the
    // slots override names a different origin (a live ephemeral port), so the origins differ.
    const env = readyEnv({
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: TOKEN,
      AUTOPILOT_LOCAL_SLOTS_URL: `http://127.0.0.1:${foreignSrv.address().port}/v1/local/slots`,
    });
    const decided = await slotDecision({ env, promptFile: '', cwd: os.tmpdir() });
    assert.equal(foreignRequests.length, 1, 'the foreign origin was queried exactly once');
    assert.equal(foreignRequests[0].auth, '', 'no Bearer key reached the foreign origin');
    assert.equal(foreignRequests[0].apiKey, '', 'no x-api-key reached the foreign origin');
    // The bare read still answers: withholding the key does not withhold the query.
    assert.equal(decided.choose, true);
    assert.equal(decided.local_slots.free, 1);
  } finally { foreignSrv.close(); }
});

test('local_slots_cmd may print the gateway JSON', async () => {
  const payload = JSON.stringify({
    endpoints: [{ id: 'gpu-cmd', state: 'up', free_for_caller: 1, models: { qwen: {} } }],
  });
  const decided = await slotDecision({
    env: readyEnv({ AUTOPILOT_LOCAL_SLOTS_CMD: `printf %s '${payload}'` }),
    promptFile: '',
    cwd: os.tmpdir(),
  });
  assert.equal(decided.choose, true);
  assert.equal(decided.local_slots.source, 'cmd');
  assert.equal(decided.local_slots.backend, 'gpu-cmd');
});

function leaseServer(status = 201, body = '{"lease_id":"lease-test"}', opts = {}) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
      // The lease branch health-probes GET /v1/models before taking the lease
      // (BL-0500), so the default fake endpoint serves a model list there;
      // { health: false } keeps the old answer-everything-alike shape for the
      // health-branch fixtures, which never enter the lease branch.
      const probe = opts.health !== false && req.method === 'GET' && req.url === '/v1/models';
      res.writeHead(probe ? 200 : status, { 'content-type': 'application/json' });
      res.end(probe ? '{"data":[{"id":"qwen"}]}' : body);
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, requests })));
}

function leaseEnv(port, extra = {}) {
  return readyEnv({ AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: `http://127.0.0.1:${port}/v1`, AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: 'fake-test-token', AUTOPILOT_FLEET_TASK: '01ARZ3NDEKTSV4RRFFQ69G5FAV', ...extra });
}

test('lease grant 201 chooses local and validates lease id without exposing token', async () => {
  const { srv, requests } = await leaseServer();
  try {
    const result = await decide({ env: leaseEnv(srv.address().port), promptFile: '', cwd: os.tmpdir() });
    assert.equal(result.choose, true);
    assert.equal(result.local_lease.id, 'lease-test');
    assert.equal(result.local_lease.granted, true);
    assert.equal(result.local_lease.status, 201);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].url, '/v1/models');
    assert.equal(requests[1].method, 'POST');
    assert.equal(requests[1].url, '/v1/local/lease');
    assert.equal(requests[1].auth, 'Bearer fake-test-token');
    assert.equal(JSON.stringify(result).includes('fake-test-token'), false);
  } finally { srv.close(); }
});

test('lease request requires a 26-character Crockford ULID before contacting gateway', async () => {
  for (const [task, expectedReason, detail, hasTask] of [[undefined, 'fleet_task_missing', 'fleet_task_missing', false], ['', 'fleet_task_missing', 'fleet_task_missing', true], ['none', 'fleet_task_missing', 'fleet_task_missing', true], ['12345678', 'fleet_task_invalid', 'fleet_task=12345678', true]]) {
    const { srv, requests } = await leaseServer();
    try {
      const env = leaseEnv(srv.address().port);
      delete env.AUTOPILOT_FLEET_TASK;
      delete env.HETERO_FLEET_TASK_ID;
      if (hasTask) env.AUTOPILOT_FLEET_TASK = task;
      const result = await require('./local-impl-slot').acquireLocalLease({ env, cfg: {}, endpoint: { ready: true, baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, tokenEnv: 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN' } });
      assert.equal(result.reason, expectedReason);
      assert.equal(result.detail, detail);
      assert.equal(requests.length, 0);
    } finally { srv.close(); }
  }
});

test('lease HTTP error detail includes a bounded response message', async () => {
  const { srv } = await leaseServer(400, '{"error":"bad fleet task"}');
  try {
    const result = await require('./local-impl-slot').acquireLocalLease({ env: leaseEnv(srv.address().port, { AUTOPILOT_FLEET_TASK: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }), cfg: {}, endpoint: { ready: true, baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, tokenEnv: 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN' } });
    assert.equal(result.detail, 'lease_query_failed:http_400:bad fleet task');
  } finally { srv.close(); }
});

test('lease HTTP error detail reads nested error.message', async () => {
  const message = 'gateway rejected lease';
  const { srv } = await leaseServer(400, JSON.stringify({ error: { message } }));
  try {
    const result = await require('./local-impl-slot').acquireLocalLease({ env: leaseEnv(srv.address().port), cfg: {}, endpoint: { ready: true, baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, tokenEnv: 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN' } });
    assert.equal(result.detail, `lease_query_failed:http_400:${message}`);
  } finally { srv.close(); }
});

test('lease capacity statuses fall back with stable detail', async () => {
  for (const [status, detail] of [[429, 'lease_429'], [409, 'lease_409']]) {
    const { srv } = await leaseServer(status, '{}');
    try {
      const result = await decide({ env: leaseEnv(srv.address().port), promptFile: '', cwd: os.tmpdir() });
      assert.equal(result.choose, false);
      assert.equal(result.reason, 'no_free_slot');
      assert.equal(result.detail, detail);
      assert.equal(result.local_lease.status, status);
    } finally { srv.close(); }
  }
});

test('malformed lease response fails closed', async () => {
  const { srv } = await leaseServer(201, '{"other":"value"}');
  try {
    const result = await decide({ env: leaseEnv(srv.address().port), promptFile: '', cwd: os.tmpdir() });
    assert.equal(result.choose, false);
    assert.equal(result.detail, 'lease_query_failed:malformed');
  } finally { srv.close(); }
});

test('gateway down returns quickly without blocking', async () => {
  const started = Date.now();
  const result = await decide({ env: leaseEnv(1), promptFile: '', cwd: os.tmpdir() });
  assert.equal(result.choose, false);
  // The pre-lease health probe fails first (BL-0500): the detail keeps the
  // health branch's probe-failure format instead of lease_query_failed.
  assert.match(result.detail, /^health_probe_failed:qwen=(unreachable|timeout)$/);
  assert.ok(Date.now() - started < 5000);
});

test('lease branch probes /v1/models before the lease and still leases a live endpoint', async () => {
  const { srv, requests } = await leaseServer();
  try {
    const result = await decide({ env: leaseEnv(srv.address().port), promptFile: '', cwd: os.tmpdir() });
    assert.equal(result.choose, true);
    assert.equal(result.local_lease.granted, true);
    assert.equal(result.local_lease.id, 'lease-test');
    // The health probe precedes the lease request on the same fake endpoint and
    // carries the token (Fleet 01M9K9EM79), so a live endpoint leases as before.
    assert.deepEqual(requests.map((r) => [r.method, r.url]), [['GET', '/v1/models'], ['POST', '/v1/local/lease']]);
    assert.equal(requests[0].auth, 'Bearer fake-test-token');
  } finally { srv.close(); }
});

test('lease branch skips a down endpoint without leasing it and takes the next candidate', async () => {
  // Negative control: a deliberately dead model endpoint (models probe 503) must
  // be blocked from the lease — red while the lease went out unprobed, because
  // the POST landed on the dead server first.
  const down = await leaseServer(503, '{}', { health: false });
  const up = await leaseServer();
  try {
    // glm_local is the first default candidate; its models probe fails, so no
    // lease is requested there and qwen_local (next candidate) is taken.
    const env = leaseEnv(up.srv.address().port, {
      AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: `http://127.0.0.1:${down.srv.address().port}/v1`,
      AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN: 'fake-test-token',
    });
    const result = await decide({ env, promptFile: '', cwd: os.tmpdir() });
    assert.equal(result.choose, true);
    assert.equal(result.endpoint, 'qwen_local');
    assert.equal(result.local_lease.granted, true);
    assert.deepEqual(down.requests.map((r) => [r.method, r.url]), [['GET', '/v1/models']]);
    assert.deepEqual(up.requests.map((r) => [r.method, r.url]), [['GET', '/v1/models'], ['POST', '/v1/local/lease']]);
  } finally { down.srv.close(); up.srv.close(); }
});

for (const [label, glmStatus, qwenStatus, family] of [
  ['healthy GLM wins without a lease', 200, 200, 'glm'],
  ['unavailable GLM falls back to qwen', 503, 200, 'qwen'],
  ['both health probes fail', 503, 502, null],
]) {
  test(label, async (t) => {
    const env = readyEnv();
    const requests = [];
    for (const [name, status] of [['glm', glmStatus], ['qwen', qwenStatus]]) {
      const server = http.createServer((req, res) => {
        requests.push([name, req.method, req.url, req.headers.authorization]);
        res.writeHead(status).end(JSON.stringify({ data: [{ id: name }] }));
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      t.after(() => server.close());
      const prefix = 'AUTOPILOT_ENDPOINT_' + name.toUpperCase() + '_LOCAL_';
      Object.assign(env, { [prefix+'URL']: 'http://127.0.0.1:'+server.address().port+'/v1',
        [prefix+'MODEL']: name, [prefix+'TOKEN']: '', [prefix+'TRANSPORT']: 'plaintext-private' });
    }
    const got = await decide({ env });
    assert.equal(got.choose, !!family);
    if (family) {
      assert.equal(got.family, family);
      assert.equal(got.endpoint, family+'_local');
      assert.deepEqual(got.local_lease, { id: null, granted: false, mode: 'health', status: 200,
        heartbeats: 0, released: false, detail: null });
    } else {
      assert.equal(got.reason, 'no_free_slot');
      assert.match(got.detail, /^health_probe_failed:.*503;.*502$/);
    }
    assert.deepEqual(requests, (family === 'glm' ? ['glm'] : ['glm','qwen'])
      .map(name => [name, 'GET', '/v1/models', undefined]));
  });
}

// --- Fleet 01M9K9EM79: local_first implementer + refusal reasons on stderr ---
// Negative controls for each case below:
// - role gate: with the same fake table but roles ["hands","implementer"], the probe
//   proceeds and prints JSON on stdout (covered by the next three tests); removing the
//   roles check entirely would make these tests fail on non-empty stdout.
// - disabled: the same table with enabled true reaches the probe; only enabled false
//   prints "local_first disabled".
// - preferred-seat order (Fleet 01M9TH43500T3NVNW7517GKB3V): the implementer probe reads
//   the routing table's implementer row first (roles.implementer.endpoint/model). Without
//   that lookup the candidate list stays role_endpoints-only and qwen_local wins even when
//   qwen4_35b_local is reachable — reverting the table-row lookup makes the both-reachable
//   test red (it picks qwen_local). Without the roster gate the unrecognized-fallback test
//   is red: cc-shim answers [claude-code:unrecognized_model] for a fallback model id its
//   roster does not name, so the probe must not choose it.
function fakeLocalFirstTable(extra, extraTop) {
  // Live shape: the roles section carries the implementer row (endpoint/model) the probe
  // reads for its preferred seat; the fixture table mirrors routing-table.json's role row.
  const table = {
    roles: {
      implementer: { model: 'qwen4-a3b', endpoint: 'qwen4_35b_local', runner: 'cc-shim' },
      ...(extraTop && extraTop.roles),
    },
    local_first: {
      enabled: true,
      roles: ["hands", "implementer"],
      role_endpoints: { implementer: ["qwen_local"] },
      endpoints: ["glm_local", "qwen_local"],
      ...extra,
    },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lis-table-"));
  const file = path.join(dir, "routing-table.json");
  fs.writeFileSync(file, JSON.stringify(table));
  return { file, dir };
}

function spawnProbe(tableFile, env, role) {
  const { spawn } = require("child_process");
  const args = [path.join(__dirname, "local-impl-slot.js"), "--probe-only"];
  if (role) args.push("--role", role);
  const child = spawn(process.execPath, args, { env: { ...env, AUTOPILOT_ROUTING_TABLE_PATH: tableFile } });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, out, err })));
}

// A throwaway fleet binary publishing an EMPTY local_engines list into a
// throwaway AUTOPILOT_HOME, so a probe child never reads the host's real
// model-pool feed or cache (which would activate the manifest branch and
// rotate the preferred seat away).
function emptyPoolEnv(dir, env) {
  const docFile = path.join(dir, "pool-doc.json");
  fs.writeFileSync(docFile, JSON.stringify({
    schema: "fleet.model-pool/1", version: 1, generated_at: "2026-12-22T08:00:00Z",
    roles: { implementer: { cloud: [], local: ['qwen4-a3b'] } }, engine_rules: [], local_engines: [],
    role_pools: { implementer: { cloud: [], local: [{ runner: "cc-shim", model: "qwen4-a3b", hint: "empty list" }] } },
  }));
  const fleet = path.join(dir, "fleet");
  fs.writeFileSync(fleet, `#!/usr/bin/env bash\nnode -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(d)}]}))' "${docFile}"\n`);
  fs.chmodSync(fleet, 0o755);
  return { ...env, AUTOPILOT_HOME: dir, AUTOPILOT_FLEET_BIN: fleet };
}

async function fakeHealthEndpoints(t) {
  const env = readyEnv();
  const servers = {};
  for (const name of ["glm", "qwen"]) {
    const server = http.createServer((req, res) => {
      (servers[name] = servers[name] || []).push(req.url);
      res.writeHead(200).end(JSON.stringify({ data: [{ id: name }] }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const prefix = "AUTOPILOT_ENDPOINT_" + name.toUpperCase() + "_LOCAL_";
    Object.assign(env, {
      [prefix + "URL"]: "http://127.0.0.1:" + server.address().port + "/v1",
      [prefix + "MODEL"]: name,
      [prefix + "TOKEN"]: "",
      [prefix + "TRANSPORT"]: "plaintext-private",
    });
  }
  return { env, servers };
}

test("--probe-only refuses a role outside local_first.roles on stderr with empty stdout", async (t) => {
  const { file, dir } = fakeLocalFirstTable({ roles: ["hands"] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = readyEnv();
  const got = await spawnProbe(file, env, "implementer");
  assert.equal(got.code, 1);
  assert.equal(got.out, "");
  assert.match(got.err, /not in local_first.roles/);
  assert.match(got.err, /role .implementer. not in local_first.roles \(hands\)/);
});

test("--probe-only refuses when local_first is disabled on stderr with empty stdout", async (t) => {
  const { file, dir } = fakeLocalFirstTable({ enabled: false });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const got = await spawnProbe(file, readyEnv(), "hands");
  assert.equal(got.code, 1);
  assert.equal(got.out, "");
  assert.match(got.err, /local_first disabled/);
});

// Fleet 01M9TH43500T3NVNW7517GKB3V: the probe-only implementer order. The routing table's
// implementer row (roles.implementer.endpoint/model) is the preferred seat and is probed
// FIRST; role_endpoints stays the fallback pool. qwen_local (the fallback seat) is only
// chosen when cc-shim recognizes the model id the endpoint serves (local-sandbox-endpoints.json
// roster via local-model-names.js) — an unrecognized id is exactly what produced
// [claude-code:unrecognized_model] and the 40-minute hard timeout.
function endpointEnv(name, url, servedId, extra = {}) {
  const prefix = "AUTOPILOT_ENDPOINT_" + name.toUpperCase() + "_LOCAL_";
  return {
    [prefix + "URL"]: url,
    [prefix + "MODEL"]: servedId,
    [prefix + "TOKEN"]: "",
    [prefix + "TRANSPORT"]: "plaintext-private",
    ...extra,
  };
}

function startServing(t, name, servedId, status = 200, opts = {}) {
  const requests = [];
  const servedIds = opts.servedIds || [servedId];
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') requests.push(req.url);
    res.writeHead(status).end(status === 200 ? JSON.stringify({ data: servedIds.map((id) => ({ id })) }) : "{}");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      t.after(() => server.close());
      resolve({ env: endpointEnv(name, `http://127.0.0.1:${server.address().port}/v1`, servedId), server, requests });
    });
  });
}

test("--probe-only implementer prefers the routing-table seat when both endpoints are reachable", async (t) => {
  const qwen4 = await startServing(t, "qwen4_35b", "qwen4-a3b");
  const qwen = await startServing(t, "qwen", "qwen-local");
  const env = readyEnv({ ...qwen4.env, ...qwen.env });
  const { file, dir } = fakeLocalFirstTable({ endpoints: ["qwen4_35b_local", "qwen_local"] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const got = await spawnProbe(file, env, "implementer");
  assert.equal(got.code, 0, got.err);
  const parsed = JSON.parse(got.out);
  assert.equal(parsed.choose, true);
  assert.equal(parsed.endpoint, "qwen4_35b_local");
  assert.equal(parsed.model, "qwen4-a3b");
});

test("--probe-only implementer falls back to qwen_local when the table seat is unreachable", async (t) => {
  const dead = await startServing(t, "qwen4_35b", "qwen4-a3b", 503);
  const qwen = await startServing(t, "qwen", "qwen-local");
  const env = readyEnv({ ...dead.env, ...qwen.env });
  const { file, dir } = fakeLocalFirstTable({ endpoints: ["qwen4_35b_local", "qwen_local"] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const got = await spawnProbe(file, env, "implementer");
  assert.equal(got.code, 0, got.err);
  const parsed = JSON.parse(got.out);
  assert.equal(parsed.choose, true);
  assert.equal(parsed.endpoint, "qwen_local");
  assert.equal(parsed.model, "qwen-local");
});

test("--probe-only implementer refuses an unrecognized fallback model (cc-shim roster gate)", async (t) => {
  // The fallback endpoint serves an id outside the roster's accepted names for it:
  // cc-shim would answer [claude-code:unrecognized_model], so the seat is not chosen.
  const dead = await startServing(t, "qwen4_35b", "qwen4-a3b", 503);
  const qwen = await startServing(t, "qwen", "totally-unknown-model");
  const env = readyEnv({ ...dead.env, ...qwen.env });
  const { file, dir } = fakeLocalFirstTable({ endpoints: ["qwen4_35b_local", "qwen_local"] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const got = await spawnProbe(file, env, "implementer");
  assert.equal(got.code, 1);
  const parsed = JSON.parse(got.out);
  assert.equal(parsed.choose, false);
  assert.match(got.err, /unrecognized|not a name|roster/i);
});

test("--probe-only implementer falls back to the role_endpoints seat when the table seat is not ready", async (t) => {
  // The role_endpoints intersection (qwen_local) stays the fallback pool: the table seat
  // (qwen4_35b_local) has no URL in this env, so it reads endpoint_not_ready and the
  // role_endpoints candidate wins — the pre-fix single-candidate behavior, now as a fallback.
  // The reachable glm_local is outside role_endpoints.implementer: negative control —
  // removing the role filter makes the probe choose glm_local (endpoints order) and the
  // request assertions below go red.
  const qwen = await startServing(t, "qwen", "qwen-local");
  const glm = await startServing(t, "glm", "glm");
  const env = readyEnv({ ...qwen.env, ...glm.env });
  const { file, dir } = fakeLocalFirstTable();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const got = await spawnProbe(file, env, "implementer");
  assert.equal(got.code, 0, got.err);
  const parsed = JSON.parse(got.out);
  assert.equal(parsed.choose, true);
  assert.equal(parsed.endpoint, "qwen_local");
  assert.equal(parsed.model, "qwen-local");
  assert.deepEqual(glm.requests, []);
  assert.deepEqual(qwen.requests, ["/v1/models"]);
});

test("--probe-only implementer prefers the table seat even when the preferred seat was the last round-robin pick", async (t) => {
  // Negative control for the isolated preferred probe (local-impl-slot.js --probe-only):
  // the rr state file seeds the PREFERRED endpoint's family (qwen4) while the fallback seat
  // (qwen_local) keeps its own distinct family (qwen). A naive merged candidate list rotates
  // on the recorded family: with "qwen4" recorded, rotation moves qwen_local ahead of
  // qwen4_35b_local, so merging the candidates picks the fallback and this test goes red —
  // removing the isolated probe must fail here. Seeding the fallback family instead would
  // rotate the preferred seat to the front and let a merged list pass (ineffective control).
  // Fleet 01M9TH43500T3NVNW7517GKB3V.
  const qwen4 = await startServing(t, "qwen4_35b", "qwen4-a3b");
  const qwen = await startServing(t, "qwen", "qwen-local");
  const rrDir = fs.mkdtempSync(path.join(os.tmpdir(), "lis-rr-pref-"));
  t.after(() => fs.rmSync(rrDir, { recursive: true, force: true }));
  const rrFile = path.join(rrDir, "rr.json");
  fs.writeFileSync(rrFile, JSON.stringify({ family: "qwen4" }));
  const env = emptyPoolEnv(rrDir, readyEnv({ ...qwen4.env, ...qwen.env, AUTOPILOT_LOCAL_SLOT_RR_FILE: rrFile }));
  const { file, dir } = fakeLocalFirstTable({ endpoints: ["qwen4_35b_local", "qwen_local"] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const got = await spawnProbe(file, env, "implementer");
  assert.equal(got.code, 0, got.err);
  const parsed = JSON.parse(got.out);
  assert.equal(parsed.choose, true);
  assert.equal(parsed.endpoint, "qwen4_35b_local");
  assert.equal(parsed.model, "qwen4-a3b");
});

test("--probe-only implementer keeps the routing-table model override against a different env model", async (t) => {
  // Negative control for the roles-row model override (local-impl-slot.js --probe-only):
  // the env names a DIFFERENT model id and the server advertises BOTH ids with the
  // table-qualified one second, so ids[0] (the env model) wins whenever the probe lets
  // the env-derived id stand. Removing the override line must flip parsed.model to the
  // env id and go red.
  const envModel = "qwen4-env";
  const tableModel = "qwen4-a3b";
  const qwen4 = await startServing(t, "qwen4_35b", envModel, 200, { servedIds: [envModel, tableModel] });
  const qwen = await startServing(t, "qwen", "qwen-local");
  const env = readyEnv({ ...qwen4.env, ...qwen.env });
  const { file, dir } = fakeLocalFirstTable({ endpoints: ["qwen4_35b_local", "qwen_local"] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const got = await spawnProbe(file, env, "implementer");
  assert.equal(got.code, 0, got.err);
  const parsed = JSON.parse(got.out);
  assert.equal(parsed.choose, true);
  assert.equal(parsed.endpoint, "qwen4_35b_local");
  assert.notEqual(parsed.model, envModel);
  assert.equal(parsed.model, tableModel);
});

test("--probe-only implementer rejects a preferred seat whose served id the roster does not recognize", async (t) => {
  // Negative control for the preferred-seat roster guard (local-impl-slot.js --probe-only):
  // the preferred endpoint answers 200 but serves ONLY an id the roster rejects for it —
  // not the env model, not the table-qualified model. probeLocalHealth keeps that first
  // served id (the rename path), so without the guard the unguarded preferred probe
  // accepts it and skips the healthy qwen_local fallback: dispatch would hit
  // [claude-code:unrecognized_model]. Removing the guard makes this test red — the probe
  // exits 0 and chooses qwen4_35b_local with the rejected id.
  const rejected = "some-unknown-preferred-id";
  const qwen4 = await startServing(t, "qwen4_35b", rejected);
  const qwen = await startServing(t, "qwen", "qwen-local");
  const env = readyEnv({ ...qwen4.env, ...qwen.env });
  const { file, dir } = fakeLocalFirstTable({ endpoints: ["qwen4_35b_local", "qwen_local"] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const got = await spawnProbe(file, env, "implementer");
  assert.equal(got.code, 0, got.err);
  const parsed = JSON.parse(got.out);
  assert.equal(parsed.choose, true);
  assert.equal(parsed.endpoint, "qwen_local");
  assert.equal(parsed.model, "qwen-local");
  assert.match(got.err, /some-unknown-preferred-id/);
});

test("--probe-only hands without role_endpoints still probes every endpoint", async (t) => {
  const { env, servers } = await fakeHealthEndpoints(t);
  const { file, dir } = fakeLocalFirstTable();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const got = await spawnProbe(file, env, "hands");
  assert.equal(got.code, 0, got.err);
  const parsed = JSON.parse(got.out);
  assert.equal(parsed.choose, true);
  // endpoints order is [glm_local, qwen_local]; glm comes first and wins the health probe.
  assert.equal(parsed.endpoint, "glm_local");
  assert.ok(servers.glm && servers.glm.length >= 1, "glm_local was probed");
});

// Fleet 01M9K9EM79: a token-backed loopback endpoint (the live shape: URL/MODEL in the env,
// TOKEN only in the endpoints file) must be probed WITH its token and chosen, so
// resolve-dispatch --role implementer reaches the local seat. RED before the fix: the probe
// context never loaded the endpoints file, env[tokenEnv] stayed undefined, and the endpoint
// read endpoint_not_ready (the "補位 started 永遠 0" symptom). Negative control: revert the
// --probe-only env load and the token reachability probe in local-impl-slot.js and this goes
// red (choose=false, endpoint_not_ready). The served id is a roster name for qwen_local
// (Fleet 01M9TH43500T3NVNW7517GKB3V's recognition gate), so the token-backed seat is chosen.
test('--probe-only picks a token-backed endpoint and authenticates the health probe', async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ auth: req.headers.authorization, api: req.headers['x-api-key'], url: req.url });
    res.writeHead(200).end(JSON.stringify({ data: [{ id: 'qwen-local' }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-tokenprobe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The token lives ONLY in the endpoints file, mirroring live; URL/MODEL in the env.
  const file = path.join(dir, 'endpoints.env');
  fs.writeFileSync(file, 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-file-token\n', { mode: 0o600 });
  const env = readyEnv({
    AUTOPILOT_ENDPOINTS_ENV: file,
    AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: 'http://127.0.0.1:' + server.address().port + '/v1',
    AUTOPILOT_ENDPOINT_QWEN_LOCAL_MODEL: 'qwen-local',
  });
  delete env.AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN; // token must come from the file, not the env
  const { file: tableFile, dir: tableDir } = fakeLocalFirstTable();
  t.after(() => fs.rmSync(tableDir, { recursive: true, force: true }));
  const got = await spawnProbe(tableFile, env, 'implementer');
  assert.equal(got.code, 0, got.err);
  const parsed = JSON.parse(got.out);
  assert.equal(parsed.choose, true);
  assert.equal(parsed.endpoint, 'qwen_local');
  assert.equal(parsed.model, 'qwen-local');
  assert.equal(parsed.local_lease.mode, 'token_reachability');
  // The probe carried the token as Bearer + x-api-key (endpoint-probe.js shape), and the
  // token VALUE never appears in the result JSON.
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1/models');
  assert.equal(requests[0].auth, 'Bearer fake-file-token');
  assert.equal(requests[0].api, 'fake-file-token');
  assert.equal(got.out.includes('fake-file-token'), false);
});

// Negative control: remove the deletions in hostFreeEnv() and this goes red (the probe
// child inherits the parent's llmgw URL and contacts the fake server).
test('--probe-only env does not inherit the parent llmgw endpoint or seat', async (t) => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(200).end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const parent = {
    AUTOPILOT_ENDPOINT_LLMGW_URL: 'http://127.0.0.1:' + server.address().port + '/v1',
    AUTOPILOT_ENDPOINT_LLMGW_MODEL: 'fake-model',
    AUTOPILOT_ENDPOINT_LLMGW_TOKEN: '',
    AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT: 'plaintext-private',
    FLEET_SEAT: 'seat-fake',
  };
  const saved = Object.fromEntries(Object.keys(parent).map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  Object.assign(process.env, parent);
  const env = readyEnv();
  const { file, dir } = fakeLocalFirstTable({ endpoints: ['llmgw'] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await spawnProbe(file, env, 'hands');
  assert.equal(env.FLEET_SEAT, undefined);
  assert.equal(hits, 0);
});

test('--probe-only exits 1 when no local endpoint is healthy', async (t) => {
  const env = readyEnv();
  const server = http.createServer((req, res) => res.writeHead(503).end('{}'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  for (const name of ['glm', 'qwen']) {
    const prefix = 'AUTOPILOT_ENDPOINT_' + name.toUpperCase() + '_LOCAL_';
    Object.assign(env, { [prefix+'URL']: 'http://127.0.0.1:'+server.address().port+'/v1',
      [prefix+'MODEL']: name, [prefix+'TOKEN']: '', [prefix+'TRANSPORT']: 'plaintext-private' });
  }
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, [require('path').join(__dirname, 'local-impl-slot.js'), '--probe-only', '--role', 'hands'], { env });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 1);
  assert.equal(JSON.parse(out).choose, false);
});

test('_MODEL and _TRANSPORT that live only in the endpoints env file reach the health probe (fix/endpoints-model-key)', async (t) => {
  // RED before the fix: the caller env lacked both keys, so the probe expected id "glm"
  // (model_missing) and a loopback URL was never health-eligible (endpoint_not_ready).
  const served = 'GLM-5.3-Flash-NVFP4';
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.url]);
    res.writeHead(200).end(JSON.stringify({ data: [{ id: served }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-epfile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'endpoints.env');
  fs.writeFileSync(file, 'AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://127.0.0.1:' + server.address().port + '/v1\n'
    + 'AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT=plaintext-private\n'
    + 'AUTOPILOT_ENDPOINT_GLM_LOCAL_MODEL=' + served + '\n', { mode: 0o600 });
  const env = readyEnv({ AUTOPILOT_ENDPOINTS_ENV: file });
  for (const k of Object.keys(env)) if (/^AUTOPILOT_ENDPOINT_GLM_LOCAL_/.test(k)) delete env[k];
  const got = await decide({ env });
  assert.equal(got.choose, true, JSON.stringify(got));
  assert.equal(got.endpoint, 'glm_local');
  assert.equal(got.model, served);
  assert.deepEqual(requests, [['GET', '/v1/models']]);
});

async function healthFixture(t, name, body) {
  const { srv, requests } = await leaseServer(200, body, { health: false });
  t.after(() => srv.close());
  const prefix = 'AUTOPILOT_ENDPOINT_' + name.toUpperCase() + '_LOCAL_';
  return { requests, env: {
    [prefix + 'URL']: 'http://127.0.0.1:' + srv.address().port,
    [prefix + 'TOKEN']: '', [prefix + 'TRANSPORT']: 'plaintext-private',
    [prefix + 'MODEL']: '',
  } };
}

test('health-model-match', async t => {
  // PM 01M9BRXSMN 3: any listed model is reachable; the configured id wins when listed, else the first id.
  for (const [body, expected, model] of [
    ['{"data":[]}', false], ['invalid', false], ['{"data":[{"id":"glm-other"}]}', true, 'glm-other'],
    ['{"data":[{"id":"glm-other"},{"id":"glm"}]}', true, 'glm'],
  ]) {
    const glm = await healthFixture(t, 'glm', body);
    const result = await decide({ env: readyEnv({ ...glm.env, AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: '' }) });
    assert.equal(result.choose, expected, body);
    if (expected) assert.equal(result.model, model, body);
  }
});

test('mixed-endpoint-selection', async t => {
  const glm = await healthFixture(t, 'glm', '{"data":[{"id":"glm"}]}');
  const qwen = await leaseServer(429);
  t.after(() => qwen.srv.close());
  const result = await decide({ env: leaseEnv(qwen.srv.address().port, glm.env) });
  assert.equal(result.family, 'glm');
  assert.equal(result.local_lease.mode, 'health');
  assert.equal(qwen.requests.length, 0);
});

test('slot-selection-discarded', async t => {
  const glm = await healthFixture(t, 'glm', '{"data":[{"id":"glm"}]}');
  const qwen = await healthFixture(t, 'qwen', '{"data":[{"id":"qwen"}]}');
  const result = await decide({ env: readyEnv({ ...glm.env, ...qwen.env,
    AUTOPILOT_LOCAL_SLOTS_CMD: `echo '{"endpoints":[{"id":"qwen-a","state":"up","free":2}]}'`,
  }) });
  assert.equal(result.endpoint, 'qwen_local');
  assert.equal(result.local_slots.free, 2);
  assert.equal(result.backend, 'qwen-a');
  assert.equal(result.local_lease.mode, 'health');
  assert.equal(glm.requests.length, 0);
});

test('no ready endpoint keeps endpoint_not_ready without probing', async () => {
  const env = readyEnv();
  for (const name of ['GLM', 'QWEN']) {
    env['AUTOPILOT_ENDPOINT_' + name + '_LOCAL_URL'] = '';
    env['AUTOPILOT_ENDPOINT_' + name + '_LOCAL_TRANSPORT'] = 'plaintext-private';
  }
  const got = await decide({ env });
  assert.equal(got.choose, false);
  assert.equal(got.reason, 'no_free_slot');
  assert.equal(got.detail, 'endpoint_not_ready');
  assert.equal(got.local_slots, null);
});

test('mixed-failure-detail', async t => {
  // glm is a health-branch fixture: every answer is 503, models probe included.
  const glmSrv = await leaseServer(503, '{}', { health: false });
  t.after(() => glmSrv.srv.close());
  const glm = { env: { AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: 'http://127.0.0.1:' + glmSrv.srv.address().port,
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN: '', AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT: 'plaintext-private',
    AUTOPILOT_ENDPOINT_GLM_LOCAL_MODEL: 'glm' } };
  const qwen = await leaseServer(429);
  t.after(() => qwen.srv.close());
  const result = await decide({ env: leaseEnv(qwen.srv.address().port, glm.env) });
  assert.equal(result.choose, false);
  assert.equal(result.reason, 'no_free_slot');
  assert.equal(result.local_lease.status, 429);
  assert.equal(result.local_lease.granted, false);
  assert.equal(result.detail, 'glm=http_503;qwen=lease_429');
  // qwen (lease branch) is health-probed before the 429 lease answer: GET + POST.
  assert.equal(qwen.requests.length, 2);
});

async function startHealthEndpoints(t, specs) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-rr-home-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const rrFile = path.join(tmpHome, 'local-slot-rr.json');
  const env = readyEnv({ HOME: tmpHome, AUTOPILOT_LOCAL_SLOT_RR_FILE: rrFile });
  const requests = [];
  for (const { endpoint, status, model } of specs) {
    const server = http.createServer((req, res) => {
      requests.push([endpoint, req.method, req.url]);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: model }] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const prefix = `AUTOPILOT_ENDPOINT_${endpoint.toUpperCase()}_`;
    Object.assign(env, {
      [`${prefix}URL`]: `http://127.0.0.1:${server.address().port}/v1`,
      [`${prefix}MODEL`]: model,
      [`${prefix}TOKEN`]: '',
      [`${prefix}TRANSPORT`]: 'plaintext-private',
    });
  }
  return { env, rrFile, requests };
}

test('health mode alternates glm and qwen via rrFile when both are healthy', async (t) => {
  const { env, rrFile } = await startHealthEndpoints(t, [
    { endpoint: 'glm_local', status: 200, model: 'glm' },
    { endpoint: 'qwen_local', status: 200, model: 'qwen' },
  ]);
  const first = await decide({ env });
  const second = await decide({ env });
  const third = await decide({ env });
  assert.deepEqual(
    [first, second, third].map((r) => [r.choose, r.family, r.endpoint, r.local_lease.mode]),
    [
      [true, 'glm', 'glm_local', 'health'],
      [true, 'qwen', 'qwen_local', 'health'],
      [true, 'glm', 'glm_local', 'health'],
    ],
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(rrFile, 'utf8')), { family: 'glm' });
});

test('health mode negative control: picks glm twice when only glm is healthy', async (t) => {
  const { env, rrFile } = await startHealthEndpoints(t, [
    { endpoint: 'glm_local', status: 200, model: 'glm' },
    { endpoint: 'qwen_local', status: 503, model: 'qwen' },
  ]);
  const first = await decide({ env });
  const second = await decide({ env });
  assert.deepEqual(
    [first, second].map((r) => [r.choose, r.family, r.endpoint, r.local_lease.mode]),
    [
      [true, 'glm', 'glm_local', 'health'],
      [true, 'glm', 'glm_local', 'health'],
    ],
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(rrFile, 'utf8')), { family: 'glm' });
});

test('health mode rotates across a third registered family (qwen4_35b_local)', async (t) => {
  const { env, rrFile } = await startHealthEndpoints(t, [
    { endpoint: 'glm_local', status: 200, model: 'GLM-5.3-Flash-NVFP4' },
    { endpoint: 'qwen_local', status: 200, model: 'Qwen3.8-27B-QUASAR-NVFP4' },
    { endpoint: 'qwen4_35b_local', status: 200, model: 'Qwen4-35B-A3B' },
  ]);
  const endpoints = ['glm_local', 'qwen_local', 'qwen4_35b_local'];
  const picks = [];
  for (let i = 0; i < 4; i += 1) picks.push(await decide({ env, endpoints }));
  assert.deepEqual(
    picks.map((r) => [r.choose, r.family, r.endpoint, r.local_lease.mode]),
    [
      [true, 'glm', 'glm_local', 'health'],
      [true, 'qwen', 'qwen_local', 'health'],
      [true, 'qwen4', 'qwen4_35b_local', 'health'],
      [true, 'glm', 'glm_local', 'health'],
    ],
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(rrFile, 'utf8')), { family: 'glm' });
});

test('extensible family list: previousFamily, namesFamily separation, and 3-family gateway round-robin', async (t) => {
  const mod = require('./local-impl-slot');
  assert.ok(Array.isArray(mod.LOCAL_FAMILIES), 'LOCAL_FAMILIES constant must be exported');
  assert.deepEqual(mod.LOCAL_FAMILIES.map((f) => f.family), ['qwen', 'glm', 'qwen4']);
  const threeFamilies = [...mod.LOCAL_FAMILIES, { family: 'qwen4', endpoint: 'qwen4_35b_local' }];

  const qwen4Ep = { id: 'qwen4-a', models: ['Qwen4-35B-A3B'], state: 'up', free: 2 };
  const qwen27bEp = { id: 'qwen-a', models: ['Qwen3.8-27B-QUASAR-NVFP4'], state: 'up', free: 2 };
  const glmEp = { id: 'glm-a', models: ['GLM-5.3-Flash-NVFP4'], state: 'up', free: 2 };

  assert.equal(mod.namesFamily(qwen4Ep, 'qwen4', threeFamilies), true);
  assert.equal(mod.namesFamily(qwen4Ep, 'qwen', threeFamilies), false);
  assert.equal(mod.namesFamily(qwen27bEp, 'qwen', threeFamilies), true);
  assert.equal(mod.namesFamily(qwen27bEp, 'qwen4', threeFamilies), false);
  assert.equal(mod.namesFamily({ id: 'qwen4_35b_local' }, 'qwen', threeFamilies), false);
  assert.equal(mod.namesFamily({ id: 'qwen4_35b_local' }, 'qwen4', threeFamilies), true);
  assert.equal(mod.namesFamily({ id: 'qwen-gpu', models: ['Qwen4-35B-A3B'] }, 'qwen', threeFamilies), false);
  assert.equal(mod.namesFamily({ id: 'qwen-gpu', models: ['Qwen4-35B-A3B'] }, 'qwen4', threeFamilies), true);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lis-rr3-home-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const rrFile = path.join(tmpHome, 'local-slot-rr.json');
  fs.writeFileSync(rrFile, JSON.stringify({ family: 'qwen4' }));
  assert.equal(mod.previousFamily(rrFile), 'qwen4');
  fs.writeFileSync(rrFile, JSON.stringify({ family: 'bad family' }));
  assert.equal(mod.previousFamily(rrFile), null);
  fs.unlinkSync(rrFile);

  const env = readyEnv({
    HOME: tmpHome,
    AUTOPILOT_LOCAL_SLOT_RR_FILE: rrFile,
    AUTOPILOT_LOCAL_SLOTS_CMD: `printf '%s\\n' '${JSON.stringify({ endpoints: [qwen27bEp, glmEp, qwen4Ep] })}'`,
  });
  const picks = [];
  for (let i = 0; i < 4; i += 1) {
    picks.push(await mod.acquireLocalSlot({ env, cfg: {}, families: threeFamilies }));
  }
  assert.deepEqual(
    picks.map((d) => [d.family, d.endpoint, d.pick_reason]),
    [
      ['qwen', 'qwen_local', 'tie_round_robin'],
      ['glm', 'glm_local', 'tie_round_robin'],
      ['qwen4', 'qwen4_35b_local', 'tie_round_robin'],
      ['qwen', 'qwen_local', 'tie_round_robin'],
    ],
  );

  const moreFreeEnv = readyEnv({
    HOME: tmpHome,
    AUTOPILOT_LOCAL_SLOT_RR_FILE: rrFile,
    AUTOPILOT_LOCAL_SLOTS_CMD: `printf '%s\\n' '${JSON.stringify({ endpoints: [qwen27bEp, glmEp, { ...qwen4Ep, free: 5 }] })}'`,
  });
  const picked = await mod.acquireLocalSlot({ env: moreFreeEnv, cfg: {}, families: threeFamilies });
  assert.equal(picked.family, 'qwen4');
  assert.equal(picked.endpoint, 'qwen4_35b_local');
  assert.equal(picked.pick_reason, 'more_free');
});

test('model allowlist: exact case-insensitive match, missing name is out', () => {
  assert.equal(parseModelAllowlist({}), null);
  assert.equal(parseModelAllowlist({ AUTOPILOT_LOCAL_MODEL_ALLOW: '' }), null);
  const allow = parseModelAllowlist({ AUTOPILOT_LOCAL_MODEL_ALLOW: 'qwen4-a3b, glimmer-1.5' });
  assert.equal(modelInAllowlist(allow, 'QWEN4-A3B'), true);
  assert.equal(modelInAllowlist(allow, 'qwen4'), false);
  assert.equal(modelInAllowlist(allow, ''), false);
  assert.equal(modelInAllowlist(allow, undefined), false);
});

test('effectiveCap prefers the gateway max, falling back to the published max_concurrency', () => {
  const { effectiveCap } = require('./local-impl-slot');
  assert.equal(effectiveCap(14, 10), 14); // gateway 14, list 10 -> 14 (the live cap governs)
  assert.equal(effectiveCap(8, 10), 8); // gateway 8, list 10 -> 8
  assert.equal(effectiveCap(48, 16), 48); // gateway 48, list 16 -> 48 (a shared gateway's per-row cap is not clamped by the table)
  assert.equal(effectiveCap(14, null), 14); // only gateway
  assert.equal(effectiveCap(null, 10), 10); // only list
  assert.equal(effectiveCap(null, null), null);
  assert.equal(effectiveCap('14', 10), 10); // non-integer gateway ignored
});

test('chooseEndpoint filters a served model outside AUTOPILOT_LOCAL_MODEL_ALLOW', async () => {
  const srv = await serve(200, JSON.stringify({ data: [{ id: 'qwen4-a3b' }] }));
  try {
    const info = { ready: true, health: true, baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, tokenEnv: '', model: 'qwen4-a3b' };
    const env = readyEnv({ AUTOPILOT_LOCAL_MODEL_ALLOW: 'glimmer-1.5' });
    const denied = await chooseEndpoint(env, ['qwen4_35b_local'], { qwen4_35b_local: info });
    assert.equal(denied.choose, false);
    assert.match(denied.detail || '', /not_in_allowlist/);
    const allowed = await chooseEndpoint(readyEnv({ AUTOPILOT_LOCAL_MODEL_ALLOW: 'QWEN4-A3B' }), ['qwen4_35b_local'], { qwen4_35b_local: info });
    assert.equal(allowed.choose, true);
    assert.equal(allowed.model, 'qwen4-a3b');
  } finally { srv.close(); }
});
