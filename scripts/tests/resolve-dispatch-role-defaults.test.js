'use strict';
// Unset engine → implementer (and --tree) is local qwen4-a3b, fallback qwen-local;
// foreman is grok-4.7 low. --model stays a data-class probe. A project row still wins.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const RESOLVE = path.join(ROOT, 'scripts', 'resolve-dispatch.sh');

function run(args, extraEnv = {}) {
  const out = execFileSync('bash', [RESOLVE, ...args], {
    cwd: ROOT,
    env: { ...process.env, AUTOPILOT_POOL_MECH_ROUTE: '0', ...HERMETIC, ...extraEnv },
    encoding: 'utf8',
  });
  const line = out.trim().split(/\n/).reverse().find((l) => l.trim().startsWith('{'));
  return JSON.parse(line);
}

// This file pins the DEFAULT table/ladder behavior. Keep the newer seams (quota-skip
// fleet read, time-limited role order) pinned to inert values so the tests here are
// hermetic and pass on hosts whose live `fleet` quota reports grok exhausted.
// AUTOPILOT_CONFIG_FILE pins the operator-config seam (dispatch.engine_exclude) to a
// path that does not exist, so engine-exclude.js never reads the host's real
// $HOME/.autopilot/config.json. Tests that need a config pass AUTOPILOT_CONFIG_FILE
// through extraEnv, which is merged after HERMETIC and wins.
const HERMETIC = {
  AUTOPILOT_FLEET_QUOTA_CMD: path.join(os.tmpdir(), 'no-such-fleet-quota-cmd'),
  ENGINE_CAPABILITY_FILE: path.join(os.tmpdir(), 'no-such-capability.jsonl'),
  AUTOPILOT_ROLE_ORDER_TEMP_FILE: path.join(os.tmpdir(), 'no-such-role-order.json'),
  AUTOPILOT_CONFIG_FILE: path.join(os.tmpdir(), 'no-such-autopilot-config.json'),
};

test('unset engine: implementer and --tree resolve to local Qwen4, fallback qwen-local', () => {
  for (const args of [['--role', 'implementer'], ['--role', 'implementer', '--tree']]) {
    const got = run(args);
    assert.equal(got.model, 'qwen4-a3b', args.join(' '));
    assert.equal(got.runner, 'cc-shim', args.join(' '));
    assert.equal(got.endpoint, 'qwen4_35b_local', args.join(' '));
    assert.equal(got.sandbox, 'bwrap', args.join(' '));
    assert.equal(got.source, 'default');
    assert.equal(got.fallback.model, 'qwen-local', args.join(' '));
    assert.equal(got.fallback.endpoint, 'qwen_local', args.join(' '));
    assert.equal(got.fallback.effort, 'medium', args.join(' '));
  }
});

test('foreman selects available rungs and falls through when removed or skipped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-'));
  const grok = path.join(dir, 'grok');
  const cursor = path.join(dir, 'cursor-agent');
  const codex = path.join(dir, 'codex');
  const claude = path.join(dir, 'claude');
  const cfg = path.join(dir, 'cfg.json');
  fs.writeFileSync(cfg, '{}\n');
  const env = { GROK_BIN: grok, CURSOR_AGENT_BIN: cursor, CODEX_BIN: codex, CLAUDE_BIN: claude, MODEL_ROUTING_CONFIG_OVERRIDE: '/dev/null',
    AUTOPILOT_FOREMAN_SKIP: '', AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_LOCAL_FIRST: '0' };
  const expect = (runner, model, skip = '') => {
    const got = run(['--role', 'foreman'], { ...env, AUTOPILOT_FOREMAN_SKIP: skip });
    assert.equal(got.runner, runner);
    assert.equal(got.model, model);
    // Ladder picks carry source default; grok rungs are effort low, the
    // codex and claude-native (last) rungs are effort medium.
    assert.equal(got.effort, (runner === 'grok' || runner === 'cursor') ? 'low' : 'medium');
    assert.equal(got.source, 'default');
  };
  try {
    fs.writeFileSync(grok, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(cursor, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(codex, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(claude, '#!/bin/sh\n', { mode: 0o755 });
    expect('grok', 'grok-4.7');
    expect('cursor', 'grok-4.7-low', 'grok');
    // Combined skip runs while all binaries still exist: ignoring the skip list
    // must produce a grok rung here, so this case fails without skip handling.
    expect('codex', 'gpt-6.1-terra', 'grok,cursor');
    fs.unlinkSync(grok);
    expect('cursor', 'grok-4.7-low');
    expect('codex', 'gpt-6.1-terra', 'cursor');
    fs.unlinkSync(cursor);
    expect('codex', 'gpt-6.1-terra');
    // Without the codex binary either, the last rung (claude-native) takes over.
    fs.unlinkSync(codex);
    expect('claude-native', 'claude-sonnet-5-6');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// astra foreman-broker-route negative control: the cursor rung serves grok-4.7-low, but
// with the broker socket present dispatch-hetero takes the broker arm, which requires a
// composer model (cursor_is_broker_model: ^composer-) — the rung would die_precondition
// at dispatch time. The ladder must skip the cursor rung while the socket exists.
test('foreman: cursor rung is skipped while the broker socket exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-broker-'));
  const grok = path.join(dir, 'grok');
  const cursor = path.join(dir, 'cursor-agent');
  const codex = path.join(dir, 'codex');
  const claude = path.join(dir, 'claude');
  const sock = path.join(dir, 'broker.sock');
  fs.writeFileSync(grok, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(cursor, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(codex, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(claude, '#!/bin/sh\n', { mode: 0o755 });
  const env = { GROK_BIN: grok, CURSOR_AGENT_BIN: cursor, CODEX_BIN: codex, CLAUDE_BIN: claude, MODEL_ROUTING_CONFIG_OVERRIDE: '/dev/null',
    AUTOPILOT_FOREMAN_SKIP: 'grok', AUTOPILOT_LOCAL_FIRST: '0' };
  try {
    // No socket: the cursor rung is eligible (the baseline the fix must not break).
    const noSock = run(['--role', 'foreman'], { ...env, AUTOPILOT_CURSOR_BROKER_SOCK: path.join(dir, 'absent.sock') });
    assert.equal(noSock.runner, 'cursor');
    assert.equal(noSock.model, 'grok-4.7-low');
    // Socket present: the cursor rung must be skipped — the next rung
    // (codex, gpt-6.1-terra) takes over.
    // Negative control: remove the broker-socket check in resolve-dispatch.sh and this
    // case gets runner=cursor again (red).
    fs.writeFileSync(sock, '');
    const withSock = run(['--role', 'foreman'], { ...env, AUTOPILOT_CURSOR_BROKER_SOCK: sock });
    assert.equal(withSock.runner, 'codex');
    assert.equal(withSock.model, 'gpt-6.1-terra');
    assert.equal(withSock.effort, 'medium');
    assert.equal(withSock.source, 'default');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('foreman: excluded-but-installed grok falls to the cursor rung, not the table default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-excl-'));
  const grok = path.join(dir, 'grok');
  const cursor = path.join(dir, 'cursor-agent');
  const cfg = path.join(dir, 'cfg.json');
  fs.writeFileSync(grok, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(cursor, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(cfg, JSON.stringify({ dispatch: { engine_exclude: ['grok'] } }) + '\n');
  try {
    // Negative control first: without the exclusion the grok rung wins.
    const plain = run(['--role', 'foreman'], { GROK_BIN: grok, CURSOR_AGENT_BIN: cursor,
      MODEL_ROUTING_CONFIG_OVERRIDE: '/dev/null', AUTOPILOT_FOREMAN_SKIP: '',
      AUTOPILOT_CONFIG_FILE: path.join(dir, 'missing.json'), AUTOPILOT_LOCAL_FIRST: '0' });
    assert.equal(plain.runner, 'grok');
    // With grok excluded and both binaries installed, the cursor rung must be eligible.
    const got = run(['--role', 'foreman'], { GROK_BIN: grok, CURSOR_AGENT_BIN: cursor,
      MODEL_ROUTING_CONFIG_OVERRIDE: '/dev/null', AUTOPILOT_FOREMAN_SKIP: '',
      AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_LOCAL_FIRST: '0' });
    assert.equal(got.runner, 'cursor');
    assert.equal(got.model, 'grok-4.7-low');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('unset engine: reviewer is not a Claude-family model', () => {
  const got = run(['--role', 'reviewer']);
  assert.equal(got.model, 'grok-4.7');
  assert.equal(got.runner, 'grok');
  assert.doesNotMatch(got.model, /sonnet|opus|haiku|claude-/i);
});

test('--model probe does not replace the resolved engine', () => {
  const got = run(['--role', 'implementer', '--model', 'opus']);
  assert.equal(got.model, 'qwen4-a3b');
  assert.equal(got.source, 'default');
  assert.notEqual(got.model, 'opus');
});

test('project override still wins over the implementer default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-ov-'));
  const file = path.join(dir, 'routing.md');
  fs.writeFileSync(file, '| Role | Model | Mode |\n|------|-------|------|\n| implementer | opus | plan |\n');
  try {
    const got = run(['--role', 'implementer'], { MODEL_ROUTING_CONFIG_OVERRIDE: file });
    assert.equal(got.model, 'opus');
    assert.equal(got.mode, 'plan');
    assert.equal(got.source, 'project');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hands uses healthy local model and falls back to haiku', async (t) => {
  let status = 200;
  const server = require('node:http').createServer((req, res) => {
    res.writeHead(status).end(JSON.stringify({ data: [{ id: 'glm-fixture' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  // The routing-table implementer seat (qwen4_35b_local/qwen4-a3b) reachable, so the
  // implementer probe has a preferred endpoint to choose (Fleet 01M9TH43500T3NVNW7517GKB3V).
  const qwen4Server = require('node:http').createServer((req, res) => {
    res.writeHead(200).end(JSON.stringify({ data: [{ id: 'qwen4-a3b' }] }));
  });
  await new Promise(resolve => qwen4Server.listen(0, '127.0.0.1', resolve));
  t.after(() => qwen4Server.close());
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const env = { ...process.env, AUTOPILOT_POOL_MECH_ROUTE: '0', AUTOPILOT_LOCAL_FIRST: '1',
    MODEL_ROUTING_CONFIG_OVERRIDE: '/dev/null',
    // Load routing never fires (strict >, max 100): the haiku asserts must not depend on host quota.
    AUTOPILOT_CLAUDE_LOAD_THRESHOLD: '100', AUTOPILOT_CLAUDE_LOAD_THRESHOLD_7D: '100', AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: 'http://127.0.0.1:9',
    AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: '', AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN: '',
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT: 'plaintext-private', AUTOPILOT_ENDPOINT_GLM_LOCAL_MODEL: 'glm-fixture',
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: 'http://127.0.0.1:'+server.address().port,
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TOKEN: '', AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_TRANSPORT: 'plaintext-private',
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_MODEL: 'qwen4-a3b',
    AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL: 'http://127.0.0.1:'+qwen4Server.address().port };
  async function role(name) {
    const { stdout } = await exec('bash', [RESOLVE, '--role', name], { env, cwd: ROOT });
    const line = stdout.trim().split(/\n/).reverse().find((l) => l.trim().startsWith('{'));
    return JSON.parse(line);
  }
  const got = await role('hands');
  assert.equal(got.runner, 'local');
  assert.equal(got.model, 'glm-fixture');
  // Fleet 01M9TH43500T3NVNW7517GKB3V: the implementer probe now prefers the routing-table
  // implementer endpoint (qwen4_35b_local/qwen4-a3b) over the role_endpoints fallback
  // (qwen_local/qwen-local), so the probe chooses it directly (source local-first) instead
  // of falling through to the table default.
  const impl = await role('implementer');
  assert.equal(impl.model, 'qwen4-a3b');
  assert.equal(impl.source, 'local-first');
  assert.equal(impl.endpoint, 'qwen4_35b_local');
  env.AUTOPILOT_LOCAL_FIRST = '0';
  assert.equal((await role('hands')).model, 'haiku');
  // Model-override control (negative control for the routing-table model override): the
  // env names a DIFFERENT implementer model id and the qwen4 server advertises BOTH ids
  // with the table-qualified one second. Without the roles-row model override the probe
  // emits the env id (ids[0]) and this goes red.
  env.AUTOPILOT_LOCAL_FIRST = '1';
  env.AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_MODEL = 'qwen4-env';
  qwen4Server.removeAllListeners('request');
  qwen4Server.on('request', (req, res) => {
    res.writeHead(200).end(JSON.stringify({ data: [{ id: 'qwen4-env' }, { id: 'qwen4-a3b' }] }));
  });
  const impl2 = await role('implementer');
  assert.equal(impl2.model, 'qwen4-a3b');
  assert.equal(impl2.source, 'local-first');
  assert.equal(impl2.endpoint, 'qwen4_35b_local');
  // Unavailable-local coverage (restored original assertion): with BOTH implementer endpoints
  // unreachable — the preferred qwen4_35b_local serving 503 and the qwen_local fallback dead —
  // the probe misses and resolve-dispatch falls through to the routing-table default. A
  // regression in default selection (wrong model or a non-default source) goes red here.
  // Negative control: pointing the default tail at a different model flips impl3.model red.
  qwen4Server.removeAllListeners('request');
  qwen4Server.on('request', (req, res) => res.writeHead(503).end('{}'));
  env.AUTOPILOT_ALLOW_CLOUD_FALLBACK = '1';
  const impl3 = await role('implementer');
  assert.equal(impl3.model, 'qwen4-a3b');
  assert.equal(impl3.source, 'default');
  delete env.AUTOPILOT_ALLOW_CLOUD_FALLBACK;
  status = 503;
  await assert.rejects(role('hands'));
  let failed = '';
  try { await role('hands'); } catch (err) { failed = `${err.stdout || ''}`; }
  assert.match(failed, /^engine_unavailable: /);
  env.AUTOPILOT_ALLOW_CLOUD_FALLBACK = '1';
  const fell = await exec('bash', [RESOLVE, '--role', 'hands'], { env, cwd: ROOT });
  const fellBody = JSON.parse(fell.stdout.trim().split(/\n/).reverse().find((l) => l.trim().startsWith('{')));
  const fellRunner = fellBody.runner || 'cloud';
  assert.ok(fell.stdout.startsWith(`actual_engine: ${fellRunner}/${fellBody.model} `), fell.stdout.split('\n')[0]);
  assert.equal(fellBody.model, 'haiku');
});

async function probedHands(t, extraEnv, args = []) {
  const model = extraEnv.AUTOPILOT_ENDPOINT_GLM_LOCAL_MODEL || 'glm-5.3-flash';
  const server = require('node:http').createServer((req, res) =>
    res.end(JSON.stringify({ data: [{ id: model }] })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  return exec('bash', [RESOLVE, '--role', 'hands', ...args], { cwd: ROOT, env: {
    ...process.env, MODEL_ROUTING_CONFIG_OVERRIDE: '/dev/null',
    // Load routing never fires (strict >, max 100): the haiku asserts must not depend on host quota.
    AUTOPILOT_CLAUDE_LOAD_THRESHOLD: '100', AUTOPILOT_CLAUDE_LOAD_THRESHOLD_7D: '100', AUTOPILOT_LOCAL_FIRST: '1',
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN: '', AUTOPILOT_ENDPOINT_GLM_LOCAL_MODEL: model,
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT: 'plaintext-private',
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: 'http://127.0.0.1:' + server.address().port,
    ...extraEnv,
  } });
}

async function capture(promise) {
  try { return await promise; }
  catch (err) { return err; }
}

test('local-route-gate-input', async t => {
  // The endpoint is barred for transcript even when the caller supplies a different endpoint.
  const result = await capture(probedHands(t, { AUTOPILOT_POOL_MECH_ROUTE: '0', AUTOPILOT_LANE: 'private-demo' },
    ['--endpoint', 'opus', '--data-class', 'transcript']));
  assert.match(result.stderr, /refused glm-5\.3-flash/);
  assert.match(result.stdout, /^engine_unavailable: /);
  const allowedCloud = await probedHands(t, { AUTOPILOT_POOL_MECH_ROUTE: '0', AUTOPILOT_LANE: 'private-demo', AUTOPILOT_ALLOW_CLOUD_FALLBACK: '1' },
    ['--endpoint', 'opus', '--data-class', 'transcript', '--allow-cloud-fallback']);
  assert.match(allowedCloud.stdout, /^actual_engine: /);
  assert.equal(JSON.parse(allowedCloud.stdout.trim().split(/\n/).reverse().find((l) => l.startsWith('{'))).model, 'haiku');
  const endpointCheck = await capture(probedHands(t, { AUTOPILOT_POOL_MECH_ROUTE: '0',
    AUTOPILOT_ENDPOINT_GLM_LOCAL_MODEL: 'opus' }, ['--endpoint', 'opus', '--data-class', 'transcript']));
  assert.match(endpointCheck.stderr, /refused endpoint glm_local/);
  assert.match(endpointCheck.stdout, /^engine_unavailable: /);
  const allowed = await probedHands(t, { AUTOPILOT_POOL_MECH_ROUTE: '0', AUTOPILOT_LANE: 'private-demo' });
  assert.equal(JSON.parse(allowed.stdout).model, 'glm-5.3-flash');
});

test('rejected-local-fallback', async t => {
  const result = await capture(probedHands(t, { AUTOPILOT_POOL_MECH_ROUTE: '1',
    AUTOPILOT_ACCOUNT: 'singularaion', AUTOPILOT_LANE: 'private-demo' }, ['--data-class', 'transcript']));
  assert.match(result.stderr, /refused glm-5\.3-flash/);
  assert.match(result.stdout, /^engine_unavailable: /);
  const opted = await capture(probedHands(t, { AUTOPILOT_POOL_MECH_ROUTE: '1',
    AUTOPILOT_ACCOUNT: 'singularaion', AUTOPILOT_LANE: 'private-demo', AUTOPILOT_ALLOW_CLOUD_FALLBACK: '1' },
    ['--data-class', 'transcript', '--allow-cloud-fallback']));
  assert.equal(opted.code, 3, 'pool-route non-Claude engine is refused for transcript');
  assert.match(opted.stderr, /family=google/);
  assert.match(opted.stderr, /only Claude allowed/);
});

test('fast-worker and test-runner: healthy local first, table value when local is unavailable', async (t) => {
  let status = 200;
  const server = require('node:http').createServer((req, res) => {
    res.writeHead(status).end(JSON.stringify({ data: [{ id: 'glm-fixture' }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const env = { ...process.env, AUTOPILOT_POOL_MECH_ROUTE: '0', AUTOPILOT_LOCAL_FIRST: '1',
    MODEL_ROUTING_CONFIG_OVERRIDE: '/dev/null',
    AUTOPILOT_CLAUDE_LOAD_THRESHOLD: '100', AUTOPILOT_CLAUDE_LOAD_THRESHOLD_7D: '100',
    AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: 'http://127.0.0.1:9', AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: '',
    AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN: '', AUTOPILOT_ENDPOINT_GLM_LOCAL_TRANSPORT: 'plaintext-private',
    AUTOPILOT_ENDPOINT_GLM_LOCAL_MODEL: 'glm-fixture',
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: 'http://127.0.0.1:' + server.address().port };
  async function role(name, extra = {}) {
    const { stdout } = await exec('bash', [RESOLVE, '--role', name], { env: { ...env, ...extra }, cwd: ROOT });
    return JSON.parse(stdout.trim().split(/\n/).reverse().find((l) => l.trim().startsWith('{')));
  }
  for (const name of ['fast-worker', 'test-runner']) {
    const got = await role(name);
    assert.equal(got.runner, 'local', `${name} healthy local`);
    assert.equal(got.model, 'glm-fixture', name);
    assert.equal(got.source, 'local-first', name);
  }
  status = 503; // local unavailable: with cloud fallback allowed, the table value stands
  assert.equal((await role('fast-worker', { AUTOPILOT_ALLOW_CLOUD_FALLBACK: '1' })).model, 'sonnet');
  assert.equal((await role('test-runner', { AUTOPILOT_ALLOW_CLOUD_FALLBACK: '1' })).model, 'haiku');
  await assert.rejects(role('fast-worker')); // fail-closed without the fallback flag, as hands
});
