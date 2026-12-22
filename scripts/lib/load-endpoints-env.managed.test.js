'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const loader = require('./load-endpoints-env.js');
const ROOT = path.resolve(__dirname, '..', '..');
const RESOLVE = path.join(ROOT, 'scripts', 'resolve-endpoint.sh');
const ACCOUNT = os.userInfo().username;
const MYUID = process.getuid();

function gitEnvClean() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^GIT_/.test(k)) delete env[k];
  }
  return env;
}
function gitIn(dir, args) {
  return spawnSync('git', ['-C', dir, ...args], { env: gitEnvClean(), encoding: 'utf8', timeout: 15000 });
}
const REPO_HEAD_BEFORE = gitIn(ROOT, ['rev-parse', 'HEAD']).stdout.trim();

const FAKE_GW_TOKEN = 'FAKE-NODE-MANAGED-TOKEN-3f91a2';
const FAKE_LEGACY_TOKEN = 'FAKE-NODE-LEGACY-TOKEN-8c02d4';
const FAKE_ENV_TOKEN = 'FAKE-NODE-OVERRIDE-TOKEN-5e77b1';
const ALL_FAKE_VALUES = [FAKE_GW_TOKEN, FAKE_LEGACY_TOKEN, FAKE_ENV_TOKEN];

const TMP_ROOTS = [];
function mkTmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-endpoints-'));
  TMP_ROOTS.push(d);
  return d;
}
function chmodTree(p) {
  let st;
  try { st = fs.lstatSync(p); } catch (_e) { return; }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try { fs.chmodSync(p, 0o755); } catch (_e) {}
    for (const e of fs.readdirSync(p)) chmodTree(path.join(p, e));
  }
}
process.on('exit', () => {
  for (const d of TMP_ROOTS) {
    chmodTree(d);
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_e) {}
  }
});

function sha8(v) {
  return crypto.createHash('sha256').update(String(v), 'utf8').digest('hex').slice(0, 8);
}

function makeFixture(name, opts = {}) {
  const dir = path.join(mkTmp(), name);
  const root = path.join(dir, 'root');
  const accountDir = path.join(root, ACCOUNT);
  const legacyDir = path.join(dir, 'home', '.autopilot');
  const legacy = path.join(legacyDir, 'endpoints.env');
  const managed = path.join(accountDir, 'endpoints.env');
  fs.mkdirSync(accountDir, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });
  const gwUrl = opts.gwUrl || 'https://gateway.managed.invalid/anthropic';
  const directUrl = opts.directUrl || 'https://direct.legacy.invalid/anthropic';
  if (opts.legacy !== false) {
    const legacyBody = opts.legacyBody !== undefined
      ? opts.legacyBody
      : `AUTOPILOT_ENDPOINT_GLM_URL=${directUrl}\nAUTOPILOT_ENDPOINT_GLM_TOKEN=${FAKE_LEGACY_TOKEN}\n`;
    fs.writeFileSync(legacy, legacyBody, { mode: 0o600 });
    fs.chmodSync(legacy, 0o600);
  }
  if (opts.managed !== false) {
    const body = opts.managedBody !== undefined
      ? opts.managedBody
      : `AUTOPILOT_ENDPOINT_GLM_URL=${gwUrl}\nAUTOPILOT_ENDPOINT_GLM_TOKEN=${FAKE_GW_TOKEN}\nAUTOPILOT_ENDPOINT_GLM_MODEL=gw-model\nAUTOPILOT_ENDPOINT_GLM_TRANSPORT=tls\n`;
    if (opts.managedSymlinkTarget) {
      const target = path.join(dir, 'target.env');
      fs.writeFileSync(target, body, { mode: 0o600 });
      fs.chmodSync(target, 0o600);
      fs.symlinkSync(target, managed);
    } else {
      fs.writeFileSync(managed, body, { mode: 0o600 });
      fs.chmodSync(managed, opts.managedMode === undefined ? 0o600 : opts.managedMode);
    }
  }
  if (!opts.parentWritable) {
    fs.chmodSync(accountDir, 0o555);
    fs.chmodSync(root, 0o555);
  }
  return { dir, root, accountDir, managed, legacy, legacyDir, gwUrl, directUrl };
}

function resolveCli(fx, extraEnv = {}, args = [], uid = MYUID) {
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(fx.dir, 'home'),
    AUTOPILOT_ENDPOINTS_ENV: fx.legacy,
    ...extraEnv,
  };
  const script = 'dir="$1"; root="$2"; uid="$3"; shift 3; export RESOLVE_ENDPOINT_FUNCS_ONLY=1; . "$dir/resolve-endpoint.sh"; endpoints_file_fallback "$root" "$uid" || true; resolve_single "$1"; rc=$?; emit_result_json; exit "$rc"';
  const r = spawnSync('bash', ['-c', script, '_', path.dirname(RESOLVE), fx.root, String(uid), 'glm', ...args], {
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  return r;
}

function resolveNamedCli(fx, name, extraEnv = {}, uid = MYUID) {
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(fx.dir, 'home'),
    AUTOPILOT_ENDPOINTS_ENV: fx.legacy,
    ...extraEnv,
  };
  const script = 'dir="$1"; root="$2"; uid="$3"; name="$4"; export RESOLVE_ENDPOINT_FUNCS_ONLY=1; . "$dir/resolve-endpoint.sh"; endpoints_file_fallback "$root" "$uid" || true; resolve_single "$name"; rc=$?; emit_result_json; exit "$rc"';
  return spawnSync('bash', ['-c', script, '_', path.dirname(RESOLVE), fx.root, String(uid), name], {
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
}

function startServer() {
  return new Promise((resolve) => {
    const state = { hits: 0 };
    const srv = http.createServer((req, res) => {
      state.hits += 1;
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
    srv.listen(0, '127.0.0.1', () => {
      state.port = srv.address().port;
      state.url = `http://127.0.0.1:${state.port}/endpoint`;
      state.close = () => new Promise((r) => srv.close(r));
      resolve(state);
    });
  });
}

function getUrl(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', resolve);
    req.setTimeout(2000, () => { req.destroy(); resolve(); });
  });
}

test('managed drift: gateway wins, drift reports key + sha256[:8], resolve JSON carries source/drift', () => {
  const gwUrl = 'https://gateway.managed.invalid/anthropic';
  const directUrl = 'https://direct.legacy.invalid/anthropic';
  const fx = makeFixture('drift', { gwUrl, directUrl });
  const warns = [];
  const env = {};
  const r = loader.loadEndpointsEnv({
    path: fx.legacy,
    env,
    managedRoot: fx.root,
    managedUid: MYUID,
    warn: (m) => warns.push(m),
  });
  assert.strictEqual(r.rejected, false);
  assert.strictEqual(r.endpointSource, 'managed');
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_URL, gwUrl);
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_TOKEN, FAKE_GW_TOKEN);
  assert.deepStrictEqual(r.drift, ['AUTOPILOT_ENDPOINT_GLM_TOKEN', 'AUTOPILOT_ENDPOINT_GLM_URL']);
  const diag = warns.join('\n');
  assert.match(diag, new RegExp(`DRIFT AUTOPILOT_ENDPOINT_GLM_URL managed=${sha8(gwUrl)} legacy=${sha8(directUrl)}`));
  for (const v of [gwUrl, directUrl, FAKE_GW_TOKEN, FAKE_LEGACY_TOKEN]) {
    assert.ok(!diag.includes(v), `drift diagnostics leaked a fake value: ${v}`);
  }
  const res = resolveCli(fx);
  assert.strictEqual(res.status, 0, res.stderr);
  const doc = JSON.parse(res.stdout);
  assert.strictEqual(doc.endpoint_source, 'managed');
  assert.strictEqual(doc.base_url, gwUrl);
  assert.deepStrictEqual(doc.drift, ['AUTOPILOT_ENDPOINT_GLM_TOKEN', 'AUTOPILOT_ENDPOINT_GLM_URL']);
  assert.match(res.stderr, /DRIFT AUTOPILOT_ENDPOINT_GLM_URL/);
  assert.ok(!res.stdout.includes(FAKE_GW_TOKEN) && !res.stdout.includes(FAKE_LEGACY_TOKEN));
  assert.ok(!res.stderr.includes(gwUrl) && !res.stderr.includes(directUrl));
});

test('managed overrides via env/overlay/--base-url refused before any request (fake servers get 0)', async () => {
  const gw = await startServer();
  const direct = await startServer();
  try {
    const fx = makeFixture('override', { gwUrl: gw.url, directUrl: direct.url });
    const warns = [];
    const env = {
      AUTOPILOT_ENDPOINT_GLM_URL: direct.url,
      AUTOPILOT_ENDPOINT_GLM_TOKEN: FAKE_ENV_TOKEN,
    };
    const r = loader.loadEndpointsEnv({
      path: fx.legacy,
      env,
      managedRoot: fx.root,
      managedUid: MYUID,
      warn: (m) => warns.push(m),
    });
    assert.strictEqual(r.rejected, true);
    assert.strictEqual(r.reason, 'endpoint_override_refused');
    assert.strictEqual(r.error, 'endpoint_override_refused');
    assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_URL, direct.url, 'refusal leaves caller env URL unchanged');
    assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_TOKEN, FAKE_ENV_TOKEN, 'refusal leaves caller env token unchanged');
    const diag = warns.join('\n');
    assert.match(diag, /endpoint_override_refused/);
    for (const v of [gw.url, direct.url, FAKE_ENV_TOKEN, FAKE_LEGACY_TOKEN, FAKE_GW_TOKEN]) {
      assert.ok(!diag.includes(v), `override diagnostics leaked fake value: ${v}`);
    }
    if (!r.rejected && env.AUTOPILOT_ENDPOINT_GLM_URL) await getUrl(env.AUTOPILOT_ENDPOINT_GLM_URL);

    // model + transport env override also refused
    const env2 = {
      AUTOPILOT_ENDPOINT_GLM_MODEL: 'direct-model',
      AUTOPILOT_ENDPOINT_GLM_TRANSPORT: 'plaintext-private',
    };
    const r2 = loader.loadEndpointsEnv({
      path: fx.legacy,
      env: env2,
      managedRoot: fx.root,
      managedUid: MYUID,
      warn: () => {},
    });
    assert.strictEqual(r2.rejected, true);
    assert.strictEqual(r2.reason, 'endpoint_override_refused');
    assert.strictEqual(env2.AUTOPILOT_ENDPOINT_GLM_MODEL, 'direct-model', 'refusal leaves model env unchanged');
    assert.strictEqual(env2.AUTOPILOT_ENDPOINT_GLM_TRANSPORT, 'plaintext-private', 'refusal leaves transport env unchanged');

    // --base-url / model override check (dispatch caller seam)
    const ov = loader.checkEndpointOverrides(
      { baseUrl: direct.url, model: 'direct-model', endpoint: 'glm' },
      { managedRoot: fx.root, managedUid: MYUID },
    );
    assert.strictEqual(ov.rejected, true);
    assert.strictEqual(ov.error, 'endpoint_override_refused');
    assert.ok(ov.keys.includes('AUTOPILOT_ENDPOINT_GLM_URL'));
    assert.ok(ov.keys.includes('AUTOPILOT_ENDPOINT_GLM_MODEL'));
    const allowed = loader.checkEndpointOverrides(
      { baseUrl: gw.url, model: 'gw-model', endpoint: 'glm' },
      { managedRoot: fx.root, managedUid: MYUID },
    );
    assert.strictEqual(allowed.rejected, false);
    if (!ov.rejected) await getUrl(direct.url);

    // overlay override for this repo's key
    const repo = path.join(fx.dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    gitIn(repo, ['init', '-q']);
    gitIn(repo, ['remote', 'add', 'origin', 'https://example.com/managed.git']);
    const key = loader.repoKey(repo);
    assert.ok(key, 'repo key resolved');
    const baseDir = path.join(fx.dir, 'overlay-base');
    fs.mkdirSync(path.join(baseDir, 'endpoints.d'), { recursive: true });
    const ovBase = path.join(baseDir, 'endpoints.env');
    fs.writeFileSync(ovBase, '', { mode: 0o600 });
    fs.chmodSync(ovBase, 0o600);
    const ovFile = path.join(baseDir, 'endpoints.d', `${key}.env`);
    fs.writeFileSync(ovFile, `AUTOPILOT_ENDPOINT_GLM_URL=${direct.url}\n`, { mode: 0o600 });
    fs.chmodSync(ovFile, 0o600);
    const env3 = {};
    const r3 = loader.loadEndpointsEnv({
      path: ovBase,
      env: env3,
      cwd: repo,
      managedRoot: fx.root,
      managedUid: MYUID,
      warn: () => {},
    });
    assert.strictEqual(r3.rejected, true);
    assert.strictEqual(r3.reason, 'endpoint_override_refused');
    if (!r3.rejected && env3.AUTOPILOT_ENDPOINT_GLM_URL) await getUrl(env3.AUTOPILOT_ENDPOINT_GLM_URL);

    assert.strictEqual(gw.hits, 0, 'fake gateway received 0 requests');
    assert.strictEqual(direct.hits, 0, 'fake direct server received 0 requests');
  } finally {
    await gw.close();
    await direct.close();
  }
});

test('unqualified managed file (writable / symlink / wrong owner / writable parent) refuses, no legacy fallback', () => {
  const cases = [
    ['writable', makeFixture('writable', { managedMode: 0o666 })],
    ['symlink', makeFixture('symlink', { managedSymlinkTarget: true })],
    ['wrong-owner', makeFixture('owner', { gwUrl: 'https://gw.owner.invalid', directUrl: 'https://direct.owner.invalid' })],
    ['writable-parent', makeFixture('parent', { parentWritable: true })],
  ];
  for (const [name, fx] of cases) {
    const warns = [];
    const env = {};
    const uid = name === 'wrong-owner' ? MYUID + 1 : MYUID;
    const r = loader.loadEndpointsEnv({
      path: fx.legacy,
      env,
      managedRoot: fx.root,
      managedUid: uid,
      warn: (m) => warns.push(m),
    });
    assert.strictEqual(r.rejected, true, `${name}: rejected`);
    assert.strictEqual(r.error, 'managed_endpoints_refused', `${name}: error code`);
    assert.strictEqual(r.endpointSource, 'managed');
    assert.ok(r.reason && r.reason.startsWith('managed_'), `${name}: reason ${r.reason}`);
    assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_URL, undefined, `${name}: no legacy URL loaded`);
    assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_TOKEN, undefined, `${name}: no legacy token loaded`);
    const diag = warns.join('\n');
    assert.match(diag, /refusing managed endpoints file/);
    for (const v of ALL_FAKE_VALUES) {
      assert.ok(!diag.includes(v), `${name}: diagnostics leaked ${v}`);
    }
    assert.ok(!diag.includes(fx.gwUrl) && !diag.includes(fx.directUrl), `${name}: diagnostics leaked a URL`);
    // resolve CLI also refuses and never falls back to the legacy direct endpoint
    const res = resolveCli(fx, {}, [], uid);
    assert.notStrictEqual(res.status, 0, `${name}: resolver refuses`);
    assert.ok(!res.stdout.includes(fx.directUrl) && !res.stdout.includes(fx.gwUrl), `${name}: resolver stdout has no fake URL`);
    assert.ok(!res.stdout.includes(FAKE_LEGACY_TOKEN) && !res.stdout.includes(FAKE_GW_TOKEN), `${name}: resolver stdout has no fake token`);
  }
});

test('no managed file: legacy output is identical except endpoint_source/drift', () => {
  const fx = makeFixture('legacy-only', { managed: false });
  const warns = [];
  const env = {};
  const r = loader.loadEndpointsEnv({
    path: fx.legacy,
    env,
    managedRoot: path.join(fx.dir, 'missing-root'),
    managedUid: MYUID,
    warn: (m) => warns.push(m),
  });
  assert.strictEqual(r.rejected, false);
  assert.strictEqual(r.endpointSource, 'legacy');
  assert.deepStrictEqual(r.drift, []);
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_URL, fx.directUrl);
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_TOKEN, FAKE_LEGACY_TOKEN);
  assert.strictEqual(warns.join(''), '');
  const a = resolveCli(fx, {}, []);
  assert.strictEqual(a.status, 0, a.stderr);
  const doc = JSON.parse(a.stdout);
  assert.strictEqual(doc.endpoint_source, 'legacy');
  assert.deepStrictEqual(doc.drift, []);
  assert.strictEqual(doc.base_url, fx.directUrl);
  assert.strictEqual(a.stderr, '');
  // Default (real) managed root is absent in the test sandbox; both paths must match.
  const b = spawnSync('bash', [RESOLVE, 'glm'], {
    env: { PATH: process.env.PATH, HOME: path.join(fx.dir, 'home'), AUTOPILOT_ENDPOINTS_ENV: fx.legacy },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.strictEqual(b.status, 0, b.stderr);
  assert.deepStrictEqual(JSON.parse(b.stdout), doc);
});

test('token overrides remain allowed and are never printed', () => {
  const fx = makeFixture('token-override');
  const warns = [];
  const env = { AUTOPILOT_ENDPOINT_GLM_TOKEN: FAKE_ENV_TOKEN };
  const r = loader.loadEndpointsEnv({
    path: fx.legacy,
    env,
    managedRoot: fx.root,
    managedUid: MYUID,
    warn: (m) => warns.push(m),
  });
  assert.strictEqual(r.rejected, false);
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_TOKEN, FAKE_ENV_TOKEN);
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_URL, fx.gwUrl);
  const diag = warns.join('\n');
  assert.ok(!diag.includes(FAKE_ENV_TOKEN));
  assert.ok(!diag.includes(FAKE_GW_TOKEN));
  assert.ok(!diag.includes(FAKE_LEGACY_TOKEN));
});

test('transition: managed qwen_local + legacy minimax/token coexist; overrides only managed endpoint', async () => {
  const gw = await startServer();
  const direct = await startServer();
  try {
    const fx = makeFixture('transition', {
      gwUrl: gw.url,
      directUrl: direct.url,
      managedBody: `AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=${gw.url}\n`,
      legacyBody: `AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=${direct.url}\n`
        + `AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=${FAKE_LEGACY_TOKEN}\n`
        + 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_MODEL=legacy-model\n'
        + 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_TRANSPORT=plaintext-private\n'
        + `AUTOPILOT_ENDPOINT_MINIMAX_URL=${gw.url}\n`
        + `AUTOPILOT_ENDPOINT_MINIMAX_TOKEN=${FAKE_LEGACY_TOKEN}\n`,
    });
    const warns = [];
    const env = {};
    const r = loader.loadEndpointsEnv({
      path: fx.legacy, env, managedRoot: fx.root, managedUid: MYUID, warn: (m) => warns.push(m),
    });
    assert.strictEqual(r.rejected, false);
    assert.strictEqual(r.endpointSource, 'managed');
    assert.strictEqual(env.AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL, gw.url, 'managed qwen URL wins');
    assert.strictEqual(env.AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN, FAKE_LEGACY_TOKEN, 'qwen token inherited from legacy');
    assert.strictEqual(env.AUTOPILOT_ENDPOINT_QWEN_LOCAL_MODEL, undefined, 'legacy protected MODEL not adopted');
    assert.strictEqual(env.AUTOPILOT_ENDPOINT_QWEN_LOCAL_TRANSPORT, undefined, 'legacy protected TRANSPORT not adopted');
    assert.strictEqual(env.AUTOPILOT_ENDPOINT_MINIMAX_URL, gw.url, 'legacy minimax URL loaded');
    assert.strictEqual(env.AUTOPILOT_ENDPOINT_MINIMAX_TOKEN, FAKE_LEGACY_TOKEN, 'legacy minimax token loaded');
    assert.deepStrictEqual(r.legacyOnly, ['minimax']);
    assert.deepStrictEqual(r.legacy_only, ['minimax']);
    assert.ok(r.drift.includes('AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL'));
    assert.ok(r.drift.includes('AUTOPILOT_ENDPOINT_QWEN_LOCAL_MODEL'));
    assert.ok(r.drift.includes('AUTOPILOT_ENDPOINT_QWEN_LOCAL_TRANSPORT'));
    assert.ok(!r.drift.includes('AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN'));
    const diag = warns.join('\n');
    for (const v of [gw.url, direct.url, FAKE_LEGACY_TOKEN, FAKE_GW_TOKEN]) {
      assert.ok(!diag.includes(v), `transition diagnostics leaked ${v}`);
    }

    const q = resolveNamedCli(fx, 'qwen_local');
    assert.strictEqual(q.status, 0, q.stderr);
    const qDoc = JSON.parse(q.stdout);
    assert.strictEqual(qDoc.endpoint_source, 'managed');
    assert.strictEqual(qDoc.base_url, gw.url);
    assert.strictEqual(qDoc.token_present, true);
    assert.deepStrictEqual(qDoc.legacy_only, ['minimax']);
    assert.ok(qDoc.drift.includes('AUTOPILOT_ENDPOINT_QWEN_LOCAL_MODEL'));
    const m = resolveNamedCli(fx, 'minimax');
    assert.strictEqual(m.status, 0, m.stderr);
    const mDoc = JSON.parse(m.stdout);
    assert.strictEqual(mDoc.base_url, gw.url);
    assert.strictEqual(mDoc.token_present, true);
    assert.deepStrictEqual(mDoc.legacy_only, ['minimax']);

    // env override of another (legacy-only) endpoint is not refused
    const env2 = { AUTOPILOT_ENDPOINT_MINIMAX_URL: direct.url };
    const r2 = loader.loadEndpointsEnv({
      path: fx.legacy, env: env2, managedRoot: fx.root, managedUid: MYUID, warn: () => {},
    });
    assert.strictEqual(r2.rejected, false, 'env minimax URL does not cause refusal');
    assert.strictEqual(env2.AUTOPILOT_ENDPOINT_MINIMAX_URL, direct.url);
    assert.strictEqual(env2.AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL, gw.url);
    assert.strictEqual(env2.AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN, FAKE_LEGACY_TOKEN);
    assert.deepStrictEqual(r2.legacyOnly, ['minimax']);

    // env override of managed endpoint refuses and leaves caller env untouched
    const env3 = {
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: direct.url,
      AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN: FAKE_ENV_TOKEN,
    };
    const before3 = { ...env3 };
    const r3 = loader.loadEndpointsEnv({
      path: fx.legacy, env: env3, managedRoot: fx.root, managedUid: MYUID, warn: () => {},
    });
    assert.strictEqual(r3.rejected, true);
    assert.strictEqual(r3.reason, 'endpoint_override_refused');
    assert.deepStrictEqual(env3, before3, 'refusal leaves caller env unchanged');
    assert.deepStrictEqual(r3.legacyOnly, ['minimax']);
    const res3 = resolveNamedCli(fx, 'qwen_local', { AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: direct.url });
    assert.notStrictEqual(res3.status, 0, 'resolver refuses qwen override');
    assert.strictEqual(gw.hits, 0, 'fake gateway got 0 requests');
    assert.strictEqual(direct.hits, 0, 'fake direct got 0 requests');
  } finally {
    await gw.close();
    await direct.close();
  }
});

test('negative control: dropping legacy read makes the transition minimax case red', () => {
  const fx = makeFixture('transition-mutant', {
    managedBody: 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=https://gw.transition.invalid\n',
    legacyBody: 'AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=legtok\n'
      + 'AUTOPILOT_ENDPOINT_MINIMAX_URL=https://mm.transition.invalid\n'
      + 'AUTOPILOT_ENDPOINT_MINIMAX_TOKEN=mmtok\n',
  });
  const src = fs.readFileSync(path.join(__dirname, 'load-endpoints-env.js'), 'utf8');
  const needle = 'const legacy = legacyEntriesForDrift(base) || {};';
  assert.ok(src.includes(needle));
  const mutant = src.replace(needle, 'const legacy = {};');
  const mutPath = path.join(fx.dir, 'load-endpoints-env.transition-mutant.js');
  fs.writeFileSync(mutPath, mutant);
  const mut = require(mutPath);
  const env = {};
  const r = mut.loadEndpointsEnv({
    path: fx.legacy, env, managedRoot: fx.root, managedUid: MYUID, warn: () => {},
  });
  assert.strictEqual(r.rejected, false);
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_MINIMAX_URL, undefined, 'NEG: minimax disappears without legacy read');
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN, undefined, 'NEG: qwen token fallback disappears');
});

test('negative control: removing managed gate rejection makes invalid managed file load', () => {
  const fx = makeFixture('mutant', { managedMode: 0o666 });
  const src = fs.readFileSync(path.join(__dirname, 'load-endpoints-env.js'), 'utf8');
  assert.ok(src.includes('if (!gate.ok) {'));
  const mutant = src.replace('if (!gate.ok) {', 'if (false) {');
  const mutPath = path.join(fx.dir, 'load-endpoints-env.mutant.js');
  fs.writeFileSync(mutPath, mutant);
  const mut = require(mutPath);
  const env = {};
  const r = mut.loadEndpointsEnv({
    path: fx.legacy,
    env,
    managedRoot: fx.root,
    managedUid: MYUID,
    warn: () => {},
  });
  assert.strictEqual(r.rejected, false, 'NEG: mutant accepts the invalid managed file');
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_URL, fx.gwUrl);
});

test('repo HEAD unchanged by these tests', () => {
  assert.strictEqual(gitIn(ROOT, ['rev-parse', 'HEAD']).stdout.trim(), REPO_HEAD_BEFORE);
});
