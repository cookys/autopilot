'use strict';
// engine-qualify-glimmer-exam.test.js — Glimmer 1.5 exam defects:
// endpoint env must reach the dispatch child when --endpoint is set, and
// every qualification role must headless-derive seat-preview identity.
// Fleet-Task: 01MAC3914AHBHSPDR3QZWADZG0
// Run: node --test scripts/engine-qualify-glimmer-exam.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runImplQualification } = require('./engine-qualify');
const { keyAllowed, loadEndpointsEnv } = require('./lib/load-endpoints-env');

const ROOT = path.join(__dirname, '..');
const QUALIFY = path.join(__dirname, 'engine-qualify.js');
const SEAT_DIR = path.join(ROOT, 'references', 'qualification-seats', 'glimmer-1.5');
const ROLES = ['implementer', 'reviewer', 'owner', 'verification_author', 'consult', 'discuss'];

const LAN_URL = 'http://10.0.0.8:8080/v1';
const TOKEN = 'glimmer-exam-token-must-not-leak';

// The endpoint resolution reads the published model pool through this process's
// env (resolve-endpoint.sh + poolEndpoint both inherit it). On a host that
// publishes a real manifest a pool row for llmgw would override the env URL and
// the token verdict, so every --endpoint case pins the pool to its own state:
// a fleet bin that cannot answer and a state dir with no cache — the pool
// contributes nothing (Fleet 01MAEC9WN3 round 4).
function isolatePublishedPool(env, dir) {
  env.AUTOPILOT_FLEET_BIN = path.join(dir, 'no-such-fleet');
  env.AUTOPILOT_HOME = path.join(dir, 'pool-state');
  return env;
}

function scratchRoot() {
  const root = process.env.TMPDIR || path.join(ROOT, '.scratch');
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function writeFakeBwrap(dir) {
  const bin = path.join(dir, 'fake-bwrap');
  fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(bin, 0o755);
  return bin;
}

function writeEnvStub(dir, seenFile) {
  const recorder = path.join(dir, 'record-env.js');
  fs.writeFileSync(recorder, `'use strict';
const fs = require('fs');
const token = ${JSON.stringify(TOKEN)};
const seen = ${JSON.stringify(seenFile)};
const keys = [
  'AUTOPILOT_ENDPOINT_LLMGW_URL',
  'AUTOPILOT_ENDPOINT_LLMGW_TOKEN',
  'AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT',
];
const out = {};
for (const k of keys) {
  if (k.endsWith('_TOKEN')) {
    out[k] = process.env[k] ? 'SET' : (Object.prototype.hasOwnProperty.call(process.env, k) ? 'EMPTY' : 'UNSET');
  } else {
    out[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : null;
  }
}
const blob = JSON.stringify(out);
if (blob.includes(token)) process.exit(3);
fs.writeFileSync(seen, blob);
process.stdout.write(JSON.stringify({ status: 'no_op' }) + '\\n');
`);
  const stub = path.join(dir, 'dispatch-stub.sh');
  fs.writeFileSync(stub, `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(recorder)} "$@"\n`);
  fs.chmodSync(stub, 0o755);
  return stub;
}

function runQualifyOrThrow(options) {
  try {
    return runImplQualification(options);
  } catch (error) {
    throw new Error(`runImplQualification failed before recording child env: ${error && error.message}`);
  }
}

function implOptions(store, stub, bwrap, extra = {}) {
  return {
    role: 'implementer',
    trials: 2,
    store,
    taskClasses: ['bounded_implementation'],
    domains: ['repository'],
    languages: ['en'],
    tools: ['git_commit'],
    engine: 'glimmer-1.5',
    model: 'glimmer-1.5',
    modelVersion: 'glimmer-1.5',
    versionSource: 'operator-asserted',
    runner: 'local',
    runnerVersion: '1',
    family: 'meta',
    harnessVersion: 'dispatch-hetero:7481ead3',
    effort: 'default',
    promptConfigHash: '16b45e1a0ed185e494a602fd84e249f12fd6f86be0ab2b18ba3d5a6c64db7a5a',
    semanticFingerprint: 'd8af529058764fa0276f57633d26eb8a7e61089b441982a7cf29ed3913029d0a',
    containmentFingerprint: '2c1042fc7187841565fa4c9fafa2f25fa7efda49f0ed911cd0363300e21738fd',
    dispatchBin: stub,
    panelReadOnlyBinds: [],
    panelEnvironment: [],
    providerEnvironment: [],
    testBwrapPath: bwrap,
    ...extra,
  };
}

test('engine-qualify --endpoint forwards LLMGW URL and TRANSPORT into the dispatch child', () => {
  const dir = fs.mkdtempSync(path.join(scratchRoot(), 'glim-ep-'));
  const seen = path.join(dir, 'seen.json');
  const stub = writeEnvStub(dir, seen);
  const bwrap = writeFakeBwrap(dir);
  const saved = {};
  const keys = [
    'AUTOPILOT_ENDPOINT_LLMGW_URL',
    'AUTOPILOT_ENDPOINT_LLMGW_TOKEN',
    'AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT',
    'AUTOPILOT_QUALIFY_SEED',
    'AUTOPILOT_FLEET_TASK',
    'AUTOPILOT_ENDPOINTS_ENV',
    'AUTOPILOT_FLEET_BIN',
    'AUTOPILOT_HOME',
  ];
  for (const k of keys) saved[k] = process.env[k];
  isolatePublishedPool(process.env, dir);
  process.env.AUTOPILOT_ENDPOINT_LLMGW_URL = LAN_URL;
  process.env.AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT = 'plaintext-private';
  process.env.AUTOPILOT_ENDPOINT_LLMGW_TOKEN = TOKEN;
  process.env.AUTOPILOT_QUALIFY_SEED = 'glim-ep-seed';
  process.env.AUTOPILOT_FLEET_TASK = '01MAC3914AHBHSPDR3QZWADZG0';
  process.env.AUTOPILOT_ENDPOINTS_ENV = path.join(dir, 'absent-endpoints.env');
  try {
    runQualifyOrThrow(implOptions(path.join(dir, 'store'), stub, bwrap, {
      endpoint: 'llmgw',
      testTruncateAfterCases: 1,
    }));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  assert.equal(fs.existsSync(seen), true, 'dispatch stub ran and recorded child env');
  const got = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.equal(got.AUTOPILOT_ENDPOINT_LLMGW_URL, LAN_URL);
  assert.equal(got.AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT, 'plaintext-private');
  assert.equal(got.AUTOPILOT_ENDPOINT_LLMGW_TOKEN, 'SET');
  const dumped = fs.readFileSync(seen, 'utf8');
  assert.equal(dumped.includes(TOKEN), false, 'token value is not written to the seen file');
});

test('negative control: without --endpoint the LLMGW vars stay out of the dispatch child', () => {
  const dir = fs.mkdtempSync(path.join(scratchRoot(), 'glim-noep-'));
  const seen = path.join(dir, 'seen.json');
  const stub = writeEnvStub(dir, seen);
  const bwrap = writeFakeBwrap(dir);
  const saved = {};
  const keys = [
    'AUTOPILOT_ENDPOINT_LLMGW_URL',
    'AUTOPILOT_ENDPOINT_LLMGW_TOKEN',
    'AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT',
    'AUTOPILOT_QUALIFY_SEED',
    'AUTOPILOT_FLEET_TASK',
    'AUTOPILOT_ENDPOINTS_ENV',
    'AUTOPILOT_FLEET_BIN',
    'AUTOPILOT_HOME',
  ];
  for (const k of keys) saved[k] = process.env[k];
  isolatePublishedPool(process.env, dir);
  process.env.AUTOPILOT_ENDPOINT_LLMGW_URL = LAN_URL;
  process.env.AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT = 'plaintext-private';
  process.env.AUTOPILOT_ENDPOINT_LLMGW_TOKEN = TOKEN;
  process.env.AUTOPILOT_QUALIFY_SEED = 'glim-noep-seed';
  process.env.AUTOPILOT_FLEET_TASK = '01MAC3914AHBHSPDR3QZWADZG0';
  process.env.AUTOPILOT_ENDPOINTS_ENV = path.join(dir, 'absent-endpoints.env');
  try {
    runQualifyOrThrow(implOptions(path.join(dir, 'store'), stub, bwrap, {
      testTruncateAfterCases: 1,
    }));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  assert.equal(fs.existsSync(seen), true, 'dispatch stub ran and recorded child env');
  const got = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.equal(got.AUTOPILOT_ENDPOINT_LLMGW_URL, null);
  assert.equal(got.AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT, null);
  assert.equal(got.AUTOPILOT_ENDPOINT_LLMGW_TOKEN, 'UNSET');
});

test('no-token plaintext LLMGW endpoint still reaches dispatch when --endpoint is set', () => {
  const dir = fs.mkdtempSync(path.join(scratchRoot(), 'glim-notok-'));
  const seen = path.join(dir, 'seen.json');
  const stub = writeEnvStub(dir, seen);
  const bwrap = writeFakeBwrap(dir);
  const saved = {};
  const keys = [
    'AUTOPILOT_ENDPOINT_LLMGW_URL',
    'AUTOPILOT_ENDPOINT_LLMGW_TOKEN',
    'AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT',
    'AUTOPILOT_QUALIFY_SEED',
    'AUTOPILOT_FLEET_TASK',
    'AUTOPILOT_ENDPOINTS_ENV',
    'AUTOPILOT_FLEET_BIN',
    'AUTOPILOT_HOME',
  ];
  for (const k of keys) saved[k] = process.env[k];
  isolatePublishedPool(process.env, dir);
  process.env.AUTOPILOT_ENDPOINT_LLMGW_URL = LAN_URL;
  process.env.AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT = 'plaintext-private';
  delete process.env.AUTOPILOT_ENDPOINT_LLMGW_TOKEN;
  process.env.AUTOPILOT_QUALIFY_SEED = 'glim-notok-seed';
  process.env.AUTOPILOT_FLEET_TASK = '01MAC3914AHBHSPDR3QZWADZG0';
  process.env.AUTOPILOT_ENDPOINTS_ENV = path.join(dir, 'absent-endpoints.env');
  try {
    runQualifyOrThrow(implOptions(path.join(dir, 'store'), stub, bwrap, {
      endpoint: 'llmgw',
      testTruncateAfterCases: 1,
    }));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  assert.equal(fs.existsSync(seen), true, 'no-token llmgw dispatch still ran');
  const got = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.equal(got.AUTOPILOT_ENDPOINT_LLMGW_URL, LAN_URL);
  assert.equal(got.AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT, 'plaintext-private');
});

test('negative control: token-requiring plaintext-private endpoint with empty token exits 2', () => {
  const dir = fs.mkdtempSync(path.join(scratchRoot(), 'glim-needtok-'));
  const stub = writeEnvStub(dir, path.join(dir, 'seen.json'));
  const bwrap = writeFakeBwrap(dir);
  const runner = path.join(dir, 'run-empty-token.js');
  const options = implOptions(path.join(dir, 'store'), stub, bwrap, {
    endpoint: 'examlan',
    testTruncateAfterCases: 1,
  });
  fs.writeFileSync(runner, `'use strict';
const { runImplQualification } = require(${JSON.stringify(QUALIFY)});
runImplQualification(${JSON.stringify(options)});
`);
  const env = { ...process.env };
  isolatePublishedPool(env, dir);
  env.AUTOPILOT_ENDPOINT_EXAMLAN_URL = LAN_URL;
  env.AUTOPILOT_ENDPOINT_EXAMLAN_TRANSPORT = 'plaintext-private';
  delete env.AUTOPILOT_ENDPOINT_EXAMLAN_TOKEN;
  env.AUTOPILOT_QUALIFY_SEED = 'glim-needtok-seed';
  env.AUTOPILOT_FLEET_TASK = '01MAC3914AHBHSPDR3QZWADZG0';
  env.AUTOPILOT_ENDPOINTS_ENV = path.join(dir, 'absent-endpoints.env');
  const res = spawnSync(process.execPath, [runner], {
    encoding: 'utf8',
    timeout: 30000,
    env,
  });
  assert.equal(res.status, 2, `stderr: ${res.stderr}`);
  assert.match(String(res.stderr || ''), /token env AUTOPILOT_ENDPOINT_EXAMLAN_TOKEN is empty/);
});

test('endpoints.env loader accepts AUTOPILOT_ENDPOINT_<NAME>_TRANSPORT', () => {
  assert.equal(keyAllowed('AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT'), true);
  assert.equal(keyAllowed('AUTOPILOT_ENDPOINT_LLMGW_URL'), true);
  const dir = fs.mkdtempSync(path.join(scratchRoot(), 'glim-epfile-'));
  const file = path.join(dir, 'endpoints.env');
  fs.writeFileSync(
    file,
    'AUTOPILOT_ENDPOINT_LLMGW_URL=http://10.0.0.8:8080/v1\nAUTOPILOT_ENDPOINT_LLMGW_TRANSPORT=plaintext-private\n',
    { mode: 0o600 },
  );
  const env = { HOME: dir, AUTOPILOT_ENDPOINTS_ENV: file };
  loadEndpointsEnv({ env, path: file });
  assert.equal(env.AUTOPILOT_ENDPOINT_LLMGW_URL, 'http://10.0.0.8:8080/v1');
  assert.equal(env.AUTOPILOT_ENDPOINT_LLMGW_TRANSPORT, 'plaintext-private');
});

test('negative control: endpoints.env rejects a lookalike TRANSPORT key', () => {
  assert.equal(keyAllowed('AUTOPILOT_ENDPOINT_LLMGW_TRANSPORTX'), false);
});

const { versionBinaryFor } = require('./lib/runner-binary');

// seat-preview derives --runner-version fail-closed from the runner's version
// binary (scripts/lib/runner-binary.js: missing_binary -> exit 2). A host
// without that binary cannot exercise the derivation at all, so the
// seat-preview cases skip (not pass) there; with the binary present they
// still assert exit 0 and the argv identity. PATH-only probe: never HOME.
// Returns true when the test was skipped (caller must return at once —
// t.skip() marks the test but does not stop the callback).
function skipIfRunnerBinaryMissing(t, seat) {
  let runner;
  try {
    runner = JSON.parse(fs.readFileSync(seat, 'utf8')).runner;
  } catch {
    return false; // unreadable seat must fail the assertion below, not skip
  }
  const binary = versionBinaryFor(runner);
  if (!binary) return false; // unknown runner must fail below, not skip
  const found = (process.env.PATH || '').split(path.delimiter).some((dir) => {
    try {
      fs.accessSync(path.join(dir, binary), fs.constants.X_OK);
      return fs.statSync(path.join(dir, binary)).isFile();
    } catch { return false; }
  });
  if (!found) {
    t.skip(`SKIP (not a pass): runner binary '${binary}' for runner '${runner}' is missing on this host (missing_binary)`);
    return true;
  }
  return false;
}

for (const role of ROLES) {
  test(`seat-preview ${role} glimmer-1.5 exits 0 and prints argv`, (t) => {
    const seat = path.join(SEAT_DIR, `${role}.json`);
    if (skipIfRunnerBinaryMissing(t, seat)) return;
    const res = spawnSync(process.execPath, [
      QUALIFY, 'seat-preview', '--role', role, '--seat-file', seat,
    ], { encoding: 'utf8', timeout: 30000 });
    assert.equal(res.status, 0, `${role} stderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout.trim());
    assert.equal(doc.role, role);
    assert.equal(typeof doc.argv['harness-version'], 'string');
    assert.match(doc.argv['semantic-fingerprint'], /^[a-f0-9]{64}$/);
    assert.match(doc.argv['containment-fingerprint'], /^[a-f0-9]{64}$/);
    assert.ok(doc.argv.engine);
  });
}

test('any two roles do not share the same semantic-fingerprint', (t) => {
  const prints = {};
  for (const role of ROLES) {
    const seat = path.join(SEAT_DIR, `${role}.json`);
    if (skipIfRunnerBinaryMissing(t, seat)) return;
    const res = spawnSync(process.execPath, [
      QUALIFY, 'seat-preview', '--role', role, '--seat-file', seat,
    ], { encoding: 'utf8', timeout: 30000 });
    assert.equal(res.status, 0, `${role} stderr: ${res.stderr}`);
    prints[role] = JSON.parse(res.stdout.trim()).argv['semantic-fingerprint'];
  }
  const values = Object.values(prints);
  assert.equal(new Set(values).size, values.length, `semantic fingerprints collided: ${JSON.stringify(prints)}`);
});
