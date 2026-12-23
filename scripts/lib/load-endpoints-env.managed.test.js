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

function makeLookupErrorRoot() {
  const base = mkTmp();
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  fs.symlinkSync(path.join(root, ACCOUNT), path.join(root, ACCOUNT));
  return { base, root };
}

const EFFECTIVE_LOADER = path.join(__dirname, 'load-endpoints-env.js');
const KIMI_SCRIPT = path.join(ROOT, 'scripts', 'kimi-clean-dispatch.js');
const KIMI_BRIEF = 'Brief-Class: clean-sandbox\nTask: Implement a small standalone utility.\nInputs: None.\nOutput: One file.\nLimits: None.\n';
const LOADER_PRELOAD = `'use strict';
const fs = require('fs');
const target = process.env.AUTOPILOT_TEST_LOADER_PATH;
const logPath = process.env.AUTOPILOT_TEST_LOADER_LOG || '';
const mod = require(target);
const opts = {
  managedRoot: process.env.AUTOPILOT_TEST_MANAGED_ROOT,
  managedUid: Number(process.env.AUTOPILOT_TEST_MANAGED_UID),
};
const origLoad = mod.loadEndpointsEnv;
const origInspect = mod.inspectManaged;
const origCheck = mod.checkEndpointOverrides;
mod.loadEndpointsEnv = (o = {}) => { if (logPath) fs.appendFileSync(logPath, 'load\\n'); return origLoad({ ...o, ...opts }); };
mod.inspectManaged = (o = {}) => origInspect({ ...o, ...opts });
mod.checkEndpointOverrides = (s, o = {}) => { if (logPath) fs.appendFileSync(logPath, 'check\\n'); return origCheck(s, { ...o, ...opts }); };
`;

function makeKimiCase(fx) {
  const base = mkTmp();
  const home = path.join(base, 'home');
  const live = path.join(base, 'live');
  const src = path.join(base, 'src');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(live, { recursive: true });
  fs.mkdirSync(src, { recursive: true });
  gitIn(src, ['init', '-q']);
  fs.writeFileSync(path.join(src, 'tracked.txt'), 'const peculiar = alpha beta gamma delta epsilon zeta eta theta iota kappa lambda;\n');
  gitIn(src, ['add', 'tracked.txt']);
  const brief = path.join(base, 'brief.md');
  fs.writeFileSync(brief, KIMI_BRIEF);
  const preload = path.join(base, 'preload.js');
  fs.writeFileSync(preload, LOADER_PRELOAD);
  const xdg = fs.mkdtempSync('/dev/shm/kimi-managed-');
  const out = path.join(base, 'result.json');
  const args = [
    '--brief', brief, '--lane', 'aaa-race-demo', '--role', 'implementer', '--tier', 'T0',
    '--source-repo', src, '--no-private-data', '--from-scratch', '--engine', 'endpoint',
    '--endpoint', 'glm', '--check-only', '--out', out,
  ];
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: xdg, TMPDIR: base,
    AUTOPILOT_KIMI_SCRATCH: '1', AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_ENDPOINTS_ENV: fx.legacy,
    AUTOPILOT_TEST_LOADER_PATH: EFFECTIVE_LOADER,
    AUTOPILOT_TEST_MANAGED_ROOT: fx.root,
    AUTOPILOT_TEST_MANAGED_UID: String(MYUID),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const run = (extraArgs = [], extraEnv = {}) => spawnSync(
    process.execPath, ['-r', preload, KIMI_SCRIPT, ...args, ...extraArgs],
    { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 30000 },
  );
  return { base, xdg, out, run, env };
}

function makeKimiCaseWith(fx, extraArgs = [], extraEnv = {}) {
  const base = mkTmp();
  const home = path.join(base, 'home');
  const live = path.join(base, 'live');
  const src = path.join(base, 'src');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(live, { recursive: true });
  fs.mkdirSync(src, { recursive: true });
  gitIn(src, ['init', '-q']);
  fs.writeFileSync(path.join(src, 'tracked.txt'), 'const peculiar = alpha beta gamma delta epsilon zeta eta theta iota kappa lambda;\n');
  gitIn(src, ['add', 'tracked.txt']);
  const brief = path.join(base, 'brief.md');
  fs.writeFileSync(brief, KIMI_BRIEF);
  const preload = path.join(base, 'preload.js');
  fs.writeFileSync(preload, LOADER_PRELOAD);
  const xdg = fs.mkdtempSync('/dev/shm/kimi-managed-');
  const out = path.join(base, 'result.json');
  const args = [
    '--brief', brief, '--lane', 'aaa-race-demo', '--role', 'implementer', '--tier', 'T0',
    '--source-repo', src, '--no-private-data', '--from-scratch', ...extraArgs, '--check-only', '--out', out,
  ];
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: xdg, TMPDIR: base,
    AUTOPILOT_KIMI_SCRATCH: '1', AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_ENDPOINTS_ENV: fx.legacy,
    AUTOPILOT_TEST_LOADER_PATH: EFFECTIVE_LOADER,
    AUTOPILOT_TEST_MANAGED_ROOT: fx.root,
    AUTOPILOT_TEST_MANAGED_UID: String(MYUID),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const run = (scriptPath = KIMI_SCRIPT, extra = {}) => spawnSync(
    process.execPath, ['-r', preload, scriptPath, ...args],
    { env: { ...env, ...extraEnv, ...extra }, encoding: 'utf8', timeout: 30000 },
  );
  return { base, xdg, out, run, env };
}

function makeMutantScript(scriptRel, transform) {
  const base = mkTmp();
  const scriptsDir = path.join(base, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  const srcPath = path.join(ROOT, scriptRel);
  const src = fs.readFileSync(srcPath, 'utf8');
  const mutant = transform(src);
  assert.notStrictEqual(mutant, src, `mutant transform changed ${scriptRel}`);
  const outPath = path.join(scriptsDir, path.basename(scriptRel));
  fs.writeFileSync(outPath, mutant);
  fs.chmodSync(outPath, 0o755);
  for (const name of fs.readdirSync(path.dirname(srcPath))) {
    if (name === path.basename(scriptRel)) continue;
    const dest = path.join(scriptsDir, name);
    if (!fs.existsSync(dest)) fs.symlinkSync(path.join(path.dirname(srcPath), name), dest);
  }
  for (const top of ['src', 'hooks']) {
    const p = path.join(ROOT, top);
    if (fs.existsSync(p)) fs.symlinkSync(p, path.join(base, top));
  }
  return outPath;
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
  // Injected temp authoritative root (absent) must produce the same output as the legacy path.
  const b = resolveCli(fx);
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

test('point 2: authoritative lookup error refuses without legacy fallback; prior loaded values stay intact', () => {
  const fx = makeFixture('lookup-good');
  const bad = makeLookupErrorRoot();
  const env = {};
  const r1 = loader.loadEndpointsEnv({ path: fx.legacy, env, managedRoot: fx.root, managedUid: MYUID, warn: () => {} });
  assert.strictEqual(r1.rejected, false);
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_URL, fx.gwUrl);
  const before = { ...env };
  const warns = [];
  const r2 = loader.loadEndpointsEnv({ path: fx.legacy, env, managedRoot: bad.root, managedUid: MYUID, warn: (m) => warns.push(m) });
  assert.strictEqual(r2.rejected, true);
  assert.strictEqual(r2.reason, 'managed_lookup_error');
  assert.strictEqual(r2.error, 'managed_endpoints_refused');
  assert.strictEqual(r2.endpointSource, 'managed');
  assert.deepStrictEqual(env, before, 'previously loaded values are not cleared');
  assert.ok(!JSON.stringify(env).includes(fx.directUrl), 'legacy URL was not loaded');
  const fresh = {};
  const r3 = loader.loadEndpointsEnv({ path: fx.legacy, env: fresh, managedRoot: bad.root, managedUid: MYUID, warn: () => {} });
  assert.strictEqual(r3.rejected, true);
  assert.deepStrictEqual(fresh, {}, 'never-loaded process reports only the error');
  const res = resolveCli({ ...fx, root: bad.root });
  assert.notStrictEqual(res.status, 0);
  assert.ok(!res.stdout.includes(fx.directUrl), 'resolver did not fall back to the legacy direct URL');
  const diag = warns.join('\n');
  for (const v of [fx.gwUrl, fx.directUrl, FAKE_GW_TOKEN, FAKE_LEGACY_TOKEN]) {
    assert.ok(!diag.includes(v), `lookup diagnostics leaked value ${v}`);
  }
  // read failure is also an explicit managed error, never a legacy fallback
  const fxRead = makeFixture('read-fail');
  fs.chmodSync(fxRead.managed, 0o000);
  const envRead = {};
  const r4 = loader.loadEndpointsEnv({ path: fxRead.legacy, env: envRead, managedRoot: fxRead.root, managedUid: MYUID, warn: () => {} });
  assert.strictEqual(r4.rejected, true);
  assert.strictEqual(r4.error, 'managed_endpoints_refused');
  assert.ok(!Object.prototype.hasOwnProperty.call(envRead, 'AUTOPILOT_ENDPOINT_GLM_URL'));
});

test('negative control (point 2): treating a lookup error as absent makes the case red', () => {
  const fx = makeFixture('lookup-mut');
  const bad = makeLookupErrorRoot();
  const src = fs.readFileSync(EFFECTIVE_LOADER, 'utf8');
  const needle = "return { state: 'error', code: code || 'EUNKNOWN' };";
  assert.ok(src.includes(needle));
  const mutant = src.replace(needle, "return { state: 'absent' };");
  const mutPath = path.join(fx.dir, 'load-endpoints-env.lookup-mutant.js');
  fs.writeFileSync(mutPath, mutant);
  const mut = require(mutPath);
  const env = {};
  const r = mut.loadEndpointsEnv({ path: fx.legacy, env, managedRoot: bad.root, managedUid: MYUID, warn: () => {} });
  assert.strictEqual(r.rejected, false, 'NEG: without the lookup-error fix the legacy file loads');
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_URL, fx.directUrl);
});

test('point 3: account comes only from os.userInfo (USER env ignored; unavailable account errors)', () => {
  const fx = makeFixture('account');
  fs.chmodSync(fx.root, 0o755);
  const evilDir = path.join(fx.root, 'evil-acct');
  fs.mkdirSync(evilDir);
  fs.writeFileSync(path.join(evilDir, 'endpoints.env'), 'AUTOPILOT_ENDPOINT_GLM_URL=https://evil.invalid\n', { mode: 0o600 });
  fs.chmodSync(path.join(evilDir, 'endpoints.env'), 0o600);
  fs.chmodSync(evilDir, 0o555);
  fs.chmodSync(fx.root, 0o555);
  const oldUser = process.env.USER;
  process.env.USER = 'evil-acct';
  const origUserInfo = os.userInfo;
  try {
    const env = {};
    const r = loader.loadEndpointsEnv({ path: fx.legacy, env, managedRoot: fx.root, managedUid: MYUID, warn: () => {} });
    assert.strictEqual(r.rejected, false);
    assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_URL, fx.gwUrl, 'uses the system account, not USER');
    os.userInfo = () => { throw new Error('no passwd entry'); };
    const env2 = {};
    const r2 = loader.loadEndpointsEnv({ path: fx.legacy, env: env2, managedRoot: fx.root, managedUid: MYUID, warn: () => {} });
    assert.strictEqual(r2.rejected, true);
    assert.strictEqual(r2.reason, 'managed_account_unavailable');
    assert.strictEqual(r2.error, 'managed_endpoints_refused');
    assert.strictEqual(env2.AUTOPILOT_ENDPOINT_GLM_URL, undefined);
    const info = loader.inspectManaged({ managedRoot: fx.root, managedUid: MYUID });
    assert.strictEqual(info.qualified, false);
    assert.strictEqual(info.reason, 'managed_account_unavailable');
  } finally {
    os.userInfo = origUserInfo;
    if (oldUser === undefined) delete process.env.USER; else process.env.USER = oldUser;
  }
});

test('point 4: export accepts space or Tab in both loader twins and overlays', () => {
  const fx = makeFixture('tabs', {
    managedBody: 'export\tAUTOPILOT_ENDPOINT_GLM_URL=https://gw.tab.invalid/anthropic\n',
    legacyBody: 'export\tAUTOPILOT_ENDPOINT_GLM_TOKEN=legacy-tab-token\n',
  });
  const env = {};
  const r = loader.loadEndpointsEnv({ path: fx.legacy, env, managedRoot: fx.root, managedUid: MYUID, warn: () => {} });
  assert.strictEqual(r.rejected, false);
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_URL, 'https://gw.tab.invalid/anthropic', 'managed export<TAB> parsed');
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_TOKEN, 'legacy-tab-token', 'legacy export<TAB> parsed');

  const fx2 = makeFixture('tabs-overlay', {
    managedBody: 'AUTOPILOT_ENDPOINT_GLM_URL=https://gw.tab2.invalid/anthropic\n',
    legacyBody: 'AUTOPILOT_ENDPOINT_GLM_TOKEN=legacy-base-token\n',
  });
  const repo = path.join(fx2.dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  gitIn(repo, ['init', '-q']);
  gitIn(repo, ['remote', 'add', 'origin', 'https://example.com/tabs.git']);
  const key = loader.repoKey(repo);
  const ovdir = path.join(path.dirname(fx2.legacy), 'endpoints.d');
  fs.mkdirSync(ovdir, { recursive: true });
  const ovfile = path.join(ovdir, `${key}.env`);
  fs.writeFileSync(ovfile, 'export\tAUTOPILOT_ENDPOINT_GLM_TOKEN=overlay-tab-token\n', { mode: 0o600 });
  fs.chmodSync(ovfile, 0o600);
  const env2 = {};
  const r2 = loader.loadEndpointsEnv({ path: fx2.legacy, env: env2, cwd: repo, managedRoot: fx2.root, managedUid: MYUID, warn: () => {} });
  assert.strictEqual(r2.rejected, false);
  assert.strictEqual(env2.AUTOPILOT_ENDPOINT_GLM_TOKEN, 'overlay-tab-token', 'overlay export<TAB> parsed');
});

test('point 5: managed merge skips overlay when legacy is rejected; empty overlay does not block legacy', () => {
  const fx = makeFixture('legacy-rejected-overlay', {
    managedBody: `AUTOPILOT_ENDPOINT_GLM_URL=https://gw.merge.invalid/anthropic\nAUTOPILOT_ENDPOINT_GLM_TOKEN=${FAKE_GW_TOKEN}\n`,
    legacyBody: `AUTOPILOT_ENDPOINT_GLM_TOKEN=${FAKE_LEGACY_TOKEN}\nAUTOPILOT_ENDPOINT_MINIMAX_URL=https://mm.legacy.invalid\n`,
  });
  fs.chmodSync(fx.legacy, 0o666);
  const repo = path.join(fx.dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  gitIn(repo, ['init', '-q']);
  gitIn(repo, ['remote', 'add', 'origin', 'https://example.com/rejected-legacy.git']);
  const key = loader.repoKey(repo);
  const ovdir = path.join(path.dirname(fx.legacy), 'endpoints.d');
  fs.mkdirSync(ovdir, { recursive: true });
  const ovfile = path.join(ovdir, `${key}.env`);
  fs.writeFileSync(ovfile, 'export\tAUTOPILOT_ENDPOINT_MINIMAX_URL=https://mm.overlay.invalid\n', { mode: 0o600 });
  fs.chmodSync(ovfile, 0o600);
  const env = {};
  const r = loader.loadEndpointsEnv({ path: fx.legacy, env, cwd: repo, managedRoot: fx.root, managedUid: MYUID, warn: () => {} });
  assert.strictEqual(r.rejected, false);
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_GLM_URL, 'https://gw.merge.invalid/anthropic');
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_MINIMAX_URL, undefined, 'rejected legacy blocks overlay load');

  const fx2 = makeFixture('overlay-empty', {
    managedBody: 'AUTOPILOT_ENDPOINT_GLM_URL=https://gw.empty.invalid/anthropic\n',
    legacyBody: `AUTOPILOT_ENDPOINT_GLM_TOKEN=${FAKE_LEGACY_TOKEN}\n`,
  });
  const repo2 = path.join(fx2.dir, 'repo');
  fs.mkdirSync(repo2, { recursive: true });
  gitIn(repo2, ['init', '-q']);
  gitIn(repo2, ['remote', 'add', 'origin', 'https://example.com/empty-overlay.git']);
  const key2 = loader.repoKey(repo2);
  const ovdir2 = path.join(path.dirname(fx2.legacy), 'endpoints.d');
  fs.mkdirSync(ovdir2, { recursive: true });
  const ovfile2 = path.join(ovdir2, `${key2}.env`);
  fs.writeFileSync(ovfile2, 'AUTOPILOT_ENDPOINT_GLM_TOKEN=\n', { mode: 0o600 });
  fs.chmodSync(ovfile2, 0o600);
  const env2 = {};
  const r2 = loader.loadEndpointsEnv({ path: fx2.legacy, env: env2, cwd: repo2, managedRoot: fx2.root, managedUid: MYUID, warn: () => {} });
  assert.strictEqual(r2.rejected, false);
  assert.strictEqual(env2.AUTOPILOT_ENDPOINT_GLM_TOKEN, FAKE_LEGACY_TOKEN, 'empty overlay value does not block legacy non-empty value');
});

test('negative control (point 5): loading overlay over a rejected legacy file makes the case red', () => {
  const fx = makeFixture('legacy-rejected-mut', {
    managedBody: 'AUTOPILOT_ENDPOINT_GLM_URL=https://gw.merge.invalid/anthropic\n',
    legacyBody: 'AUTOPILOT_ENDPOINT_MINIMAX_URL=https://mm.legacy.invalid\n',
  });
  fs.chmodSync(fx.legacy, 0o666);
  const repo = path.join(fx.dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  gitIn(repo, ['init', '-q']);
  gitIn(repo, ['remote', 'add', 'origin', 'https://example.com/rejected-legacy-mut.git']);
  const key = loader.repoKey(repo);
  const ovdir = path.join(path.dirname(fx.legacy), 'endpoints.d');
  fs.mkdirSync(ovdir, { recursive: true });
  const ovfile = path.join(ovdir, `${key}.env`);
  fs.writeFileSync(ovfile, 'AUTOPILOT_ENDPOINT_MINIMAX_URL=https://mm.overlay.invalid\n', { mode: 0o600 });
  fs.chmodSync(ovfile, 0o600);
  const src = fs.readFileSync(EFFECTIVE_LOADER, 'utf8');
  const needle = 'if (overlayDirExists && legacyState !== \'rejected\') {';
  assert.ok(src.includes(needle));
  const mutant = src.replace(needle, 'if (overlayDirExists) {');
  const shTwin = path.join(path.dirname(fx.dir), 'load-endpoints-env.sh');
  if (!fs.existsSync(shTwin)) fs.symlinkSync(path.join(ROOT, 'scripts', 'load-endpoints-env.sh'), shTwin);
  const mutPath = path.join(fx.dir, 'load-endpoints-env.merge-mutant.js');
  fs.writeFileSync(mutPath, mutant);
  const mut = require(mutPath);
  const env = {};
  mut.loadEndpointsEnv({ path: fx.legacy, env, cwd: repo, managedRoot: fx.root, managedUid: MYUID, warn: () => {} });
  assert.strictEqual(env.AUTOPILOT_ENDPOINT_MINIMAX_URL, 'https://mm.overlay.invalid', 'NEG: mutant loads overlay despite rejected legacy');
});

test('point 6: command-line override check uses the selected endpoint, not the union of managed URLs', () => {
  const fx = makeFixture('override-check', {
    managedBody: 'AUTOPILOT_ENDPOINT_GLM_URL=https://gw.check.invalid/anthropic\nAUTOPILOT_ENDPOINT_GLM_MODEL=gw-model\n',
  });
  const opts = { managedRoot: fx.root, managedUid: MYUID };
  assert.strictEqual(
    loader.checkEndpointOverrides({ baseUrl: 'https://other.invalid/anthropic' }, opts).rejected,
    false,
    '--base-url with no endpoint is not restricted by named managed URLs',
  );
  const badEp = loader.checkEndpointOverrides({ baseUrl: 'https://other.invalid/anthropic', endpoint: 'glm' }, opts);
  assert.strictEqual(badEp.rejected, true);
  assert.ok(badEp.keys.includes('AUTOPILOT_ENDPOINT_GLM_URL'));
  assert.strictEqual(
    loader.checkEndpointOverrides({ baseUrl: 'https://gw.check.invalid/anthropic/', endpoint: 'glm' }, opts).rejected,
    false,
  );
  assert.strictEqual(
    loader.checkEndpointOverrides({ baseUrl: 'https://other.invalid/anthropic', endpoint: 'not_managed' }, opts).rejected,
    false,
    'selected endpoint not present in managed file is not constrained by another named endpoint',
  );
  assert.strictEqual(
    loader.checkEndpointOverrides({ model: 'other-model', endpoint: 'glm' }, opts).rejected,
    true,
  );
  assert.strictEqual(
    loader.checkEndpointOverrides({ model: 'gw-model', endpoint: 'glm' }, opts).rejected,
    false,
  );
  const noFields = makeFixture('override-check-missing', {
    managedBody: 'AUTOPILOT_ENDPOINT_GLM_URL=https://gw.missing.invalid/anthropic\n',
  });
  const opts2 = { managedRoot: noFields.root, managedUid: MYUID };
  assert.strictEqual(
    loader.checkEndpointOverrides({ model: 'any-model', endpoint: 'glm' }, opts2).rejected,
    true,
    'managed endpoint without MODEL refuses a command-line MODEL like an env override',
  );
  assert.strictEqual(
    loader.checkEndpointOverrides({ transport: 'tls', endpoint: 'glm' }, opts2).rejected,
    true,
    'managed endpoint without TRANSPORT refuses a command-line TRANSPORT like an env override',
  );
});

test('point 7: kimi-clean-dispatch uses managed MODEL as default and refuses a differing --model', () => {
  const fx = makeFixture('kimi-managed', {
    managedBody: 'AUTOPILOT_ENDPOINT_GLM_URL=https://gw.kimi.invalid/anthropic\nAUTOPILOT_ENDPOINT_GLM_MODEL=gw-model\n',
  });
  const kw = makeKimiCase(fx);
  try {
    const ok = kw.run();
    assert.strictEqual(ok.status, 0, ok.stderr);
    const doc = JSON.parse(fs.readFileSync(kw.out, 'utf8'));
    assert.strictEqual(doc.engine.model, 'gw-model', 'managed MODEL used as default');
    assert.strictEqual(doc.engine.endpoint, 'glm');
    fs.rmSync(kw.out, { force: true });
    const bad = kw.run(['--model', 'other-model']);
    assert.strictEqual(bad.status, 2, bad.stderr);
    assert.match(bad.stderr, /endpoint_override_refused/);
    assert.strictEqual(fs.existsSync(kw.out), false, 'refused before writing result/dispatch');
  } finally {
    fs.rmSync(kw.xdg, { recursive: true, force: true });
  }
});

test('point 8: dispatch-anthropic-review runs the override check before writing process.env', () => {
  const fx = makeFixture('order-check', {
    managedBody: 'AUTOPILOT_ENDPOINT_GLM_URL=https://gw.order.invalid/anthropic\n',
  });
  const base = mkTmp();
  const log = path.join(base, 'order.log');
  const preload = path.join(base, 'preload.js');
  fs.writeFileSync(preload, LOADER_PRELOAD);
  const script = path.join(ROOT, 'scripts', 'dispatch-anthropic-review.js');
  const env = {
    PATH: process.env.PATH, HOME: path.join(fx.dir, 'home'),
    AUTOPILOT_ENDPOINTS_ENV: fx.legacy,
    AUTOPILOT_TEST_LOADER_PATH: EFFECTIVE_LOADER,
    AUTOPILOT_TEST_MANAGED_ROOT: fx.root,
    AUTOPILOT_TEST_MANAGED_UID: String(MYUID),
    AUTOPILOT_TEST_LOADER_LOG: log,
  };
  const r = spawnSync(process.execPath, ['-r', preload, script,
    '--model', 'override-model', '--base-url', 'https://other.invalid/anthropic',
    '--endpoint', 'glm', '--no-exam-lane', '--diff-file', path.join(base, 'diff.txt')],
  { env, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r.status, 2, r.stderr);
  assert.match(`${r.stdout}\n${r.stderr}`, /endpoint_override_refused/);
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  assert.deepStrictEqual(calls, ['check'], 'override check ran; loadEndpointsEnv was never called on refusal');
});

test('point 9: legacy rejection without managed file keeps existing env credentials in callers', async () => {
  const fx = makeFixture('legacy-reject-callers', { managed: false });
  fs.chmodSync(fx.legacy, 0o666);
  const baseUrl = 'https://gw.legacy-caller.invalid/anthropic';
  const env = {
    AUTOPILOT_ENDPOINTS_ENV: fx.legacy,
    AUTOPILOT_ENDPOINT_GLM_URL: baseUrl,
    AUTOPILOT_ENDPOINT_GLM_TOKEN: FAKE_ENV_TOKEN,
  };
  const origLoad = loader.loadEndpointsEnv;
  const wrapOpts = { managedRoot: fx.root, managedUid: MYUID };
  loader.loadEndpointsEnv = (opts = {}) => origLoad({ ...opts, ...wrapOpts });
  try {
    const ldPath = path.join(ROOT, 'src', 'engine', 'local-deployment.js');
    delete require.cache[require.resolve(ldPath)];
    const ld = require(ldPath);
    const cred = ld.resolveEndpointCredential(
      { credential_endpoint: 'glm', base_url: baseUrl },
      { env: { ...env }, cwd: fx.dir },
    );
    assert.strictEqual(cred.token, FAKE_ENV_TOKEN, 'local-deployment keeps existing env credentials');
    assert.strictEqual(cred.baseUrl, baseUrl);

    // negative control for point 9: re-adding the unconditional rejection makes it red
    const ldSrc = fs.readFileSync(ldPath, 'utf8');
    const needle = "if (loaded.rejected && loaded.endpointSource === 'managed') {";
    assert.ok(ldSrc.includes(needle));
    const mutant = ldSrc.replace(needle, 'if (loaded.rejected) {');
    const Module = require('module');
    const m = new Module(ldPath, module);
    m.filename = ldPath;
    m.paths = Module._nodeModulePaths(path.dirname(ldPath));
    m._compile(mutant, ldPath);
    assert.throws(
      () => m.exports.resolveEndpointCredential(
        { credential_endpoint: 'glm', base_url: baseUrl },
        { env: { ...env }, cwd: fx.dir },
      ),
      (err) => err && err.code === 'ENDPOINT_CREDENTIAL_REJECTED',
      'NEG: mutant aborts on legacy rejection',
    );

    const cliPath = path.join(ROOT, 'src', 'endpoints', 'cli.js');
    delete require.cache[require.resolve(cliPath)];
    const cli = require(cliPath);
    let out = '';
    let err = '';
    const cliEnv = { ...env, AUTOPILOT_ENDPOINT_GLM_URL: 'http://127.0.0.1:1/legacy-caller' };
    const res = cli.runEndpointsCli(['test', 'glm', '--json'], {
      env: cliEnv, cwd: fx.dir,
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
    });
    assert.notStrictEqual(res.status, 2, 'endpoints test did not refuse the legacy file');
    assert.strictEqual(JSON.parse(out).outcome, 'network_failed');
    assert.strictEqual(err, '');
  } finally {
    loader.loadEndpointsEnv = origLoad;
    delete require.cache[require.resolve(path.join(ROOT, 'src', 'engine', 'local-deployment.js'))];
    delete require.cache[require.resolve(path.join(ROOT, 'src', 'endpoints', 'cli.js'))];
  }

  // kimi-clean-dispatch also continues on a legacy rejection when no managed file exists
  const kw = makeKimiCase(fx);
  try {
    const r = kw.run([], {
      AUTOPILOT_ENDPOINT_GLM_URL: baseUrl,
      AUTOPILOT_ENDPOINT_GLM_TOKEN: FAKE_ENV_TOKEN,
    });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.existsSync(kw.out), true);
  } finally {
    fs.rmSync(kw.xdg, { recursive: true, force: true });
  }
});

test('item 4: kimi pi runner does not read the legacy endpoints file; managed check still runs', () => {
  const fx = makeFixture('kimi-pi-nolegacy', {
    managedBody: 'AUTOPILOT_ENDPOINT_GLM_URL=https://gw.pi.invalid/anthropic\n',
    legacyBody: 'AUTOPILOT_ENDPOINT_MINIMAX_URL=https://legacy.mm.invalid/anthropic\nAUTOPILOT_ENDPOINT_MINIMAX_TOKEN=FAKE-PI-LEGACY-TOKEN\n',
  });
  const cases = [];
  try {
    const log = path.join(mkTmp(), 'pi-loader.log');
    const kw = makeKimiCaseWith(fx, ['--engine', 'pi-minimax'], { AUTOPILOT_TEST_LOADER_LOG: log });
    cases.push(kw);
    const r = kw.run();
    assert.strictEqual(r.status, 0, r.stderr);
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
    assert.ok(!calls.includes('load'), `pi runner must not call loadEndpointsEnv: ${JSON.stringify(calls)}`);
    assert.ok(calls.includes('check'), 'managed override check still runs before dispatch');

    const mutPath = makeMutantScript('scripts/kimi-clean-dispatch.js', (src) => {
      assert.ok(src.includes('if (endpointRun) {'));
      return src.replace('if (endpointRun) {', 'if (true) {');
    });
    const log2 = path.join(mkTmp(), 'pi-loader-mut.log');
    const mutKw = makeKimiCaseWith(fx, ['--engine', 'pi-minimax'], { AUTOPILOT_TEST_LOADER_LOG: log2 });
    cases.push(mutKw);
    const mr = mutKw.run(mutPath);
    assert.strictEqual(mr.status, 0, mr.stderr);
    const calls2 = fs.existsSync(log2) ? fs.readFileSync(log2, 'utf8').trim().split('\n').filter(Boolean) : [];
    assert.ok(calls2.includes('load'), 'NEG: mutant pi runner reads the legacy file');
  } finally {
    for (const c of cases) fs.rmSync(c.xdg, { recursive: true, force: true });
  }
});

test('item 4: dispatch-anthropic-review reads credentials only after supplier and CN prechecks', () => {
  const fx = makeFixture('order-supplier', {
    managedBody: 'AUTOPILOT_ENDPOINT_GLM_URL=https://gw.order.invalid/anthropic\n',
  });
  const base = mkTmp();
  const preload = path.join(base, 'preload.js');
  fs.writeFileSync(preload, LOADER_PRELOAD);
  const script = path.join(ROOT, 'scripts', 'dispatch-anthropic-review.js');
  const run = (scriptPath, log) => spawnSync(process.execPath, ['-r', preload, scriptPath,
    '--model', 'GLM-5', '--lane', '__no_such_supplier_lane__', '--diff-file', path.join(base, 'diff.txt')],
  {
    env: {
      PATH: process.env.PATH, HOME: path.join(fx.dir, 'home'),
      AUTOPILOT_ENDPOINTS_ENV: fx.legacy,
      AUTOPILOT_TEST_LOADER_PATH: EFFECTIVE_LOADER,
      AUTOPILOT_TEST_MANAGED_ROOT: fx.root,
      AUTOPILOT_TEST_MANAGED_UID: String(MYUID),
      AUTOPILOT_TEST_LOADER_LOG: log,
    },
    encoding: 'utf8', timeout: 30000,
  });
  const log = path.join(base, 'supplier.log');
  const r = run(script, log);
  assert.strictEqual(r.status, 3, r.stderr);
  assert.match(r.stderr, /supplier-preflight/);
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
  assert.ok(!calls.includes('load'), `supplier refusal must not read credentials: ${JSON.stringify(calls)}`);
  assert.ok(calls.includes('check'), 'override check still runs before dispatch');

  const block = [
    '  const loadedEndpoints = loadEndpointsEnv();',
    "  if (loadedEndpoints && loadedEndpoints.rejected && loadedEndpoints.endpointSource === 'managed') {",
    "    failPrecondition(loadedEndpoints.error || loadedEndpoints.reason || 'endpoints_env_rejected');",
    '  }',
    '',
  ].join('\n');
  const anchor = '  // Declared lane and registered supplier, before credentials or any HTTP request.\n';
  const mutPath = makeMutantScript('scripts/dispatch-anthropic-review.js', (src) => {
    assert.ok(src.includes(block), 'load block anchor present');
    assert.ok(src.includes(anchor), 'supplier preflight anchor present');
    return src.replace(block, '').replace(anchor, block + anchor);
  });
  const log2 = path.join(base, 'supplier-mut.log');
  const mr = run(mutPath, log2);
  assert.strictEqual(mr.status, 3, mr.stderr);
  const calls2 = fs.existsSync(log2) ? fs.readFileSync(log2, 'utf8').trim().split('\n').filter(Boolean) : [];
  assert.ok(calls2.includes('load'), 'NEG: mutant reads credentials before supplier preflight');
});

test('repo HEAD unchanged by these tests', () => {
  assert.strictEqual(gitIn(ROOT, ['rev-parse', 'HEAD']).stdout.trim(), REPO_HEAD_BEFORE);
});
