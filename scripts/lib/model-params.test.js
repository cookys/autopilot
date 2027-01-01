'use strict';
// model-params.test.js — paramsFor / builtin fallbacks read from fleet.model-pool
// (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH). Fake fleet binary + isolated HOME;
// fake addresses are assembled at run time, no private-IP literal in this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isolateTmp } = require('./test-tmp');
isolateTmp('mp-');

const ROOT = path.resolve(__dirname, '..', '..');
const PARAMS_JS = path.join(ROOT, 'scripts', 'lib', 'model-params.js');

function ip(...octets) { return octets.join('.'); }
function url(host, port) { return `http://${host}:${port}`; }

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-home-'));
  const auto = path.join(home, '.autopilot');
  fs.mkdirSync(auto, { recursive: true });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-bin-'));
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
function fakeRow(overrides = {}) {
  return {
    id: 'fake-9', model: 'fake-9', state: 'ok', max_concurrency: 3, free: 1,
    dispatch: {
      endpoint: 'llmgw', base_url: url(ip(192, 168, 9, 11), 8781), rank: 5,
      roles: ['implementer'], family: 'meta', aliases: ['Fake-Nine'], ...overrides,
    },
  };
}
function docWith(rows) {
  return {
    schema: 'fleet.model-pool/1', version: 11, generated_at: '2027-01-01T08:00:00Z',
    roles: { implementer: { cloud: [], local: ['fake-9'] } },
    engine_rules: [], local_engines: rows,
    role_pools: { implementer: { cloud: [], local: [{ runner: 'cc-shim', model: 'fake-9', hint: 'published' }] } },
  };
}
function baseEnv(box) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('AUTOPILOT_ENDPOINT_')) delete env[k];
  delete env.AUTOPILOT_LANE; delete env.FLEET_SEAT; delete env.AUTOPILOT_ENDPOINTS_ENV; delete env.AUTOPILOT_MODEL_POOL_TRACE;
  return { ...env, HOME: box.home, AUTOPILOT_HOME: box.auto, AUTOPILOT_FLEET_BIN: path.join(box.bin, 'fleet'), TMPDIR: os.tmpdir() };
}
function paramsFor(box, name, endpoint) {
  const script = `const mp=require(${JSON.stringify(PARAMS_JS)});`
    + `process.stdout.write(JSON.stringify(mp.paramsFor(${JSON.stringify(name)}, { env: process.env, ${endpoint ? `endpoint: ${JSON.stringify(endpoint)}` : ''} })));`;
  const r = spawnSync(process.execPath, ['-e', script], { env: baseEnv(box), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
function cli(box, args) {
  return spawnSync(process.execPath, [PARAMS_JS, ...args], { env: baseEnv(box), encoding: 'utf8' });
}

test('a row carrying max_tokens/effort/timeout_ms is readable through paramsFor', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, docWith([fakeRow({ max_tokens: 4096, effort: 'high', timeout_ms: 60000 })])));
  assert.deepEqual(paramsFor(box, 'fake-9'), { readable: true, params: { max_tokens: 4096, effort: 'high', timeout_ms: 60000 } });
  assert.deepEqual(paramsFor(box, 'FAKE-NINE'), { readable: true, params: { max_tokens: 4096, effort: 'high', timeout_ms: 60000 } });
  assert.deepEqual(paramsFor(box, 'anything-else', 'llmgw'), { readable: true, params: { max_tokens: 4096, effort: 'high', timeout_ms: 60000 } });
});

test('a row without the new fields yields an empty params object', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, docWith([fakeRow()])));
  assert.deepEqual(paramsFor(box, 'fake-9'), { readable: true, params: {} });
  assert.deepEqual(paramsFor(box, 'no-such-model'), { readable: true, params: {} });
});

test('a readable qwen-local row without effort/timeout_ms falls back per key to the builtin', () => {
  const box = sandbox();
  const qwenRow = {
    id: 'qwen-local', model: 'qwen-local', state: 'ok', max_concurrency: 3, free: 1,
    dispatch: {
      endpoint: 'qwen_local', base_url: url(ip(192, 168, 9, 11), 8781), rank: 5,
      roles: ['implementer'], family: 'meta', aliases: ['Qwen-Local'], max_tokens: 4096,
    },
  };
  writeFleetStub(box, writeDoc(box, docWith([qwenRow])));
  assert.deepEqual(paramsFor(box, 'qwen-local'), {
    readable: true, params: { max_tokens: 4096, effort: 'medium', timeout_ms: 300000 },
  });
  assert.equal(cli(box, ['effort', '--model', 'qwen-local']).stdout.trim(), 'medium');
});

test('an unreadable table reports readable false', () => {
  const box = sandbox();
  writeFleetStub(box, null);
  assert.deepEqual(paramsFor(box, 'fake-9'), { readable: false, params: {} });
  const r = cli(box, ['effort', '--model', 'qwen-local']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'medium', 'builtin effort stands when the table is unreadable');
});

test('a row with an illegal effort is dropped alone: readable, empty params', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, docWith([fakeRow({ effort: 'turbo' })])));
  assert.deepEqual(paramsFor(box, 'fake-9'), { readable: true, params: {} });
});

test('max_tokens is not mistaken for a secret field', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, docWith([fakeRow({ max_tokens: 8192 })])));
  assert.deepEqual(paramsFor(box, 'fake-9'), { readable: true, params: { max_tokens: 8192 } });
});

test('CLI: effort from the table, empty line when absent; builtin-a3b lists the models', () => {
  const box = sandbox();
  writeFleetStub(box, writeDoc(box, docWith([fakeRow({ effort: 'xhigh' })])));
  const hit = cli(box, ['effort', '--model', 'fake-9']);
  assert.equal(hit.status, 0);
  assert.equal(hit.stdout.trim(), 'xhigh');
  const miss = cli(box, ['effort', '--model', 'fake-9', '--endpoint', 'other']);
  assert.equal(miss.stdout.trim(), 'xhigh', 'model match wins regardless of endpoint');
  const noValue = cli(box, ['effort', '--model', 'no-such-model']);
  assert.equal(noValue.status, 0);
  assert.equal(noValue.stdout.trim(), '');
  const a3b = cli(box, ['builtin-a3b']);
  assert.equal(a3b.status, 0);
  assert.deepEqual(a3b.stdout.trim().split('\n'), ['qwen4-a3b', 'Qwen4-35B-A3B', 'qwen4-35b']);
});
