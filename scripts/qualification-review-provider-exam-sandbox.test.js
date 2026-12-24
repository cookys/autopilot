#!/usr/bin/env node
// isolation-exempt: 資格考的考試沙箱會起 bwrap，隔離裡開不了第二層
'use strict';
require('../hooks/tests/isolate-self.js');
// Provider CLI candidates under the exam sandbox rule: login-bound engines are
// refused before spawn (counter stays 0); a proxy-capable claude CLI runs in
// the sealed sandbox with the real key only on the host proxy.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const PROVIDER = path.join(__dirname, 'qualification-review-provider.js');
const SCRIPT_PREFIX = path.join(__dirname, 'lib', 'exam-sandbox.js');
let n = 0;
const ok = (v, m) => { n += 1; assert.ok(v, m); };
const eq = (a, b, m) => { n += 1; assert.deepStrictEqual(a, b, m); };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function request(role = 'reviewer', content = '{"verdict":"pass","findings":[]}') {
  return { schema_version: 1, request_id: 'r-exam', role, payload: { format: 'case_content', content } };
}
function runProvider(env, req, input) {
  return spawnSync(process.execPath, [PROVIDER], {
    input: input !== undefined ? input : `${JSON.stringify(req)}\n`,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      HOME: env.HOME,
      TMPDIR: env.TMPDIR,
      AUTOPILOT_TEST_CN_GATE_OFF: '1',
      AUTOPILOT_DATA_CLASS_LANE_MODE: 'off',
      AUTOPILOT_ACCOUNTS_DIR: path.join(env.TMPDIR, 'no-accounts'),
      QRP_PROVIDER: 'fake-provider',
      QRP_MODEL: 'fake-model-exact',
      ...env,
    },
  });
}
// Capability probe, two steps (scripts/lib/exam-sandbox.test.js pins the same
// invariant): 1. reference probe — net-unshare + a read-only bind of the whole
// root; failing that means bwrap is unusable here (loud SKIP, real error).
// 2. product probe — the SAME base-mount-args the real sandbox launches with.
// A host where the reference starts but the product mounts do not is a
// defect: hard failure, never a skip.
function bwrapProbe(mountArgs) {
  const probe = spawnSync('bwrap', [
    '--die-with-parent', '--unshare-net', '--unshare-pid',
    ...mountArgs,
    '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--', 'true',
  ], { encoding: 'utf8', timeout: 10_000 });
  return {
    ok: !probe.error && probe.status === 0,
    error: probe.error ? probe.error.message : String(probe.stderr || '').trim(),
  };
}
function rootBindProbe() {
  return bwrapProbe(['--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp']);
}
function productMountProbe() {
  const emitted = spawnSync(process.execPath, [SCRIPT_PREFIX, 'base-mount-args'], {
    encoding: 'utf8', timeout: 10_000,
  });
  if (emitted.error || emitted.status !== 0) {
    return { ok: false, error: `base-mount-args failed: ${emitted.error ? emitted.error.message : String(emitted.stderr || '').trim()}` };
  }
  // The emitted args end with the product's own --proc/--dev/--tmpfs tail.
  const args = String(emitted.stdout || '').split('\0').filter((a) => a !== '');
  return bwrapProbe(args);
}

async function main() {
  ok(fs.existsSync(SCRIPT_PREFIX), 'exam-sandbox helper exists');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-exam-sbx-'));
  try {
    // ── refusal for every login-bound engine: executable is never started ─────
    for (const kind of ['codex', 'grok', 'cursor', 'agy', 'kimi']) {
      const dir = fs.mkdtempSync(path.join(tempRoot, `refuse-${kind}-`));
      const counter = path.join(dir, 'called');
      const bin = path.join(dir, 'stub');
      fs.writeFileSync(bin, `#!/usr/bin/env bash\necho called >> ${JSON.stringify(counter)}\nexit 0\n`, { mode: 0o755 });
      const r = runProvider({
        HOME: dir,
        TMPDIR: dir,
        QRP_TRANSPORT: 'cli',
        QRP_CLI_KIND: kind,
        QRP_CLI_BIN: bin,
      }, request());
      eq(r.status, 1, `${kind} provider exits 1`);
      ok(r.stderr.includes('這個引擎目前不能在隔離下考'), `${kind} refusal names the isolation rule`);
      ok(!fs.existsSync(counter), `${kind} stub was never called`);
    }
    {
      const dir = fs.mkdtempSync(path.join(tempRoot, 'refuse-claude-login-'));
      const counter = path.join(dir, 'called');
      const bin = path.join(dir, 'stub');
      fs.writeFileSync(bin, `#!/usr/bin/env bash\necho called >> ${JSON.stringify(counter)}\nexit 0\n`, { mode: 0o755 });
      const r = runProvider({
        HOME: dir, TMPDIR: dir,
        QRP_TRANSPORT: 'cli', QRP_CLI_KIND: 'claude', QRP_CLI_BIN: bin,
      }, request());
      eq(r.status, 1, 'login-only claude exits 1');
      ok(r.stderr.includes('這個引擎目前不能在隔離下考'), 'login-only claude refusal names the isolation rule');
      ok(!fs.existsSync(counter), 'login-only claude stub was never called');
    }
    {
      const dir = fs.mkdtempSync(path.join(tempRoot, 'refuse-opencode-provider-'));
      const counter = path.join(dir, 'called');
      const bin = path.join(dir, 'stub');
      fs.writeFileSync(bin, `#!/usr/bin/env bash\necho called >> ${JSON.stringify(counter)}\nexit 0\n`, { mode: 0o755 });
      const r = runProvider({
        HOME: dir,
        TMPDIR: dir,
        QRP_TRANSPORT: 'cli',
        QRP_CLI_KIND: 'opencode',
        QRP_CLI_BIN: bin,
        QRP_MODEL: 'other-vendor/some-model',
      }, request());
      eq(r.status, 1, 'opencode with a non-opencode-go provider exits 1');
      ok(r.stderr.includes('opencode-go'), 'opencode provider refusal names opencode-go');
      ok(!fs.existsSync(counter), 'opencode provider refusal never starts the engine or proxy');
    }
    {
      // Named endpoint without its own key, while other cloud credentials exist:
      // stop before proxy/engine and never forward the unrelated cloud key.
      const dir = fs.mkdtempSync(path.join(tempRoot, 'endpoint-pair-'));
      const counter = path.join(dir, 'called');
      const bin = path.join(dir, 'stub');
      fs.writeFileSync(bin, `#!/usr/bin/env bash\necho called >> ${JSON.stringify(counter)}\nexit 0\n`, { mode: 0o755 });
      const otherCloudMarker = `fake-other-cloud-marker-${require('crypto').randomBytes(4).toString('hex')}`;
      const hits = [];
      const upstream = http.createServer((req, res) => {
        hits.push(req.headers.authorization || req.headers['x-api-key'] || '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
      await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${upstream.address().port}`;
      let r;
      try {
        r = runProvider({
          HOME: dir,
          TMPDIR: dir,
          QRP_TRANSPORT: 'cli',
          QRP_CLI_KIND: 'claude',
          QRP_CLI_BIN: bin,
          QRP_ENDPOINT: 'qwen_local',
          AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: url,
          ANTHROPIC_BASE_URL: url,
          QRP_BASE_URL: url,
          QRP_AUTH_TOKEN: otherCloudMarker,
          ANTHROPIC_AUTH_TOKEN: otherCloudMarker,
        }, request());
      } finally {
        await new Promise((resolve) => upstream.close(resolve));
      }
      eq(r.status, 1, 'named endpoint without its own key exits 1');
      ok(r.stderr.includes('AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN'),
        'refusal names the endpoint-owned key variable');
      ok(!r.stderr.includes(otherCloudMarker) && !r.stdout.includes(otherCloudMarker),
        'unrelated cloud key is not echoed');
      eq(hits.length, 0, 'no upstream request is made without the endpoint-owned key');
      ok(!fs.existsSync(counter), 'stub engine is never started');
    }

    for (const [name, values] of [
      ['lane newline', { QRP_LANE: 'lane\n' }],
      ['model control', { QRP_MODEL: 'model\x7f' }],
    ]) {
      const dir = fs.mkdtempSync(path.join(tempRoot, 'invalid-input-'));
      const counter = path.join(dir, 'called');
      const bin = path.join(dir, 'stub');
      fs.writeFileSync(bin, `#!/usr/bin/env bash\necho called >> ${JSON.stringify(counter)}\n`, { mode: 0o755 });
      const r = runProvider({ HOME: dir, TMPDIR: dir, QRP_TRANSPORT: 'cli',
        QRP_CLI_KIND: 'claude', QRP_CLI_BIN: bin, QRP_BASE_URL: 'http://127.0.0.1:1',
        QRP_AUTH_TOKEN: 'fake-token', ...values }, request());
      eq(r.status, 1, `${name} rejected`);
      ok(r.stderr.includes('control characters'), `${name} reports control character refusal`);
      ok(!r.stderr.includes(Object.values(values)[0]), `${name} value not echoed`);
      ok(!fs.existsSync(counter), `${name} engine never started`);
    }

    const rootProbe = rootBindProbe();
    if (!rootProbe.ok) {
      console.log(`SKIP qualification-review-provider live sandbox: bwrap --unshare-net unavailable: ${rootProbe.error.slice(0, 300)}`);
      console.log(`PASS qualification-review-provider-exam-sandbox ${n}`);
      return;
    }
    // bwrap itself works here: the product's own mount set must start too.
    const productProbe = productMountProbe();
    ok(productProbe.ok,
      `bwrap starts with a read-only root bind but NOT with the product's base-mount-args: ${productProbe.error.slice(0, 600)}`);

    // ── proxy-capable claude CLI runs sealed and answers through the host proxy ─
    const dir = fs.mkdtempSync(path.join(tempRoot, 'sealed-'));
    const fakeHome = path.join(dir, 'home');
    const fakeRepo = path.join(dir, 'autopilot-repo');
    const otherExam = path.join(dir, 'other-exam');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(fakeRepo, { recursive: true });
    fs.mkdirSync(otherExam, { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, 'marker-repo'), 'x');
    fs.writeFileSync(path.join(otherExam, 'marker-exam'), 'x');
    fs.writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"key":"login-secret"}');
    const sentinel = 'fake-marker-provider-exam';
    const sentinelSha = require('crypto').createHash('sha256').update(sentinel).digest('hex');
    const portFile = path.join(dir, 'port');
    const upLog = path.join(dir, 'upstream.log');
    const serverFile = path.join(dir, 'server.js');
    fs.writeFileSync(serverFile, `
const http = require('http'), fs = require('fs');
const s = http.createServer((req, res) => {
  const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => {
    fs.appendFileSync(process.env.UP_LOG, JSON.stringify({ authorization: req.headers.authorization || '', lane: req.headers['x-lane'], body: Buffer.concat(c).toString() }) + '\\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});
s.listen(0, '127.0.0.1', () => fs.writeFileSync(process.env.PORT_FILE, String(s.address().port)));
`);
    const server = spawn(process.execPath, [serverFile], {
      env: { ...process.env, UP_LOG: upLog, PORT_FILE: portFile },
      stdio: 'ignore',
    });
    for (let i = 0; i < 200 && !fs.existsSync(portFile); i += 1) sleep(20);
    ok(fs.existsSync(portFile), 'local upstream started');
    const port = fs.readFileSync(portFile, 'utf8').trim();
    const stub = path.join(dir, 'fake-claude');
    fs.writeFileSync(stub, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const expected = ${JSON.stringify(sentinelSha)};
const report = {};
process.stdin.resume();
process.stdin.on('end', () => {
  const tokenRe = /[A-Za-z0-9_-]{16,}/g;
  const has = (t) => { for (const m of String(t || '').matchAll(tokenRe)) if (crypto.createHash('sha256').update(m[0]).digest('hex') === expected) return true; return false; };
  report.envHas = Object.values(process.env).some(has);
  report.argvHas = has(process.argv.join(' '));
  const markers = ${JSON.stringify([path.join(fakeHome, '.claude', '.credentials.json'), path.join(fakeRepo, 'marker-repo'), path.join(otherExam, 'marker-exam')])};
  report.markers = markers.some((p) => fs.existsSync(p));
  const rootNames = ['marker-repo', 'marker-exam'];
  function find(dirPath, depth) {
    if (depth > 4) return false;
    let ents = [];
    try { ents = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return false; }
    for (const e of ents) {
      if (rootNames.includes(e.name)) return true;
      if (e.isDirectory() && !['proc','sys','usr','etc','lib','lib64','bin','sbin','opt','dev'].includes(e.name)) {
        if (find(dirPath + '/' + e.name, depth + 1)) return true;
      }
    }
    return false;
  }
  report.rootMarker = find('/', 0);
  fs.writeFileSync('work-write.txt', 'kept');
  report.workWritable = fs.readFileSync('work-write.txt', 'utf8') === 'kept';
  report.customModel = process.env.ANTHROPIC_CUSTOM_MODEL_OPTION;
  report.customHeaders = process.env.ANTHROPIC_CUSTOM_HEADERS;
  const customHeaders = {};
  if (report.customHeaders) { const i = report.customHeaders.indexOf(':'); customHeaders[report.customHeaders.slice(0, i)] = report.customHeaders.slice(i + 1).trim(); }
  const req = http.request({ hostname: '127.0.0.1', port: 41999, path: '/v1/messages', method: 'POST',
    headers: { authorization: 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN, 'content-type': 'application/json', ...customHeaders } }, (res) => {
    res.resume();
    res.on('end', () => {
      report.proxyStatus = res.statusCode;
      process.stdout.write(JSON.stringify({ result: JSON.stringify(report), modelUsage: { 'fake-model-exact': { inputTokens: 1, outputTokens: 1 } } }));
    });
  });
  req.on('error', () => {
    report.proxyStatus = 0;
    process.stdout.write(JSON.stringify({ result: JSON.stringify(report), modelUsage: { 'fake-model-exact': { inputTokens: 1, outputTokens: 1 } } }));
  });
  req.end('{"model":"fake-model-exact"}');
});
`, { mode: 0o755 });
    const r = runProvider({
      HOME: fakeHome,
      TMPDIR: dir,
      QRP_TRANSPORT: 'cli',
      QRP_CLI_KIND: 'claude',
      QRP_CLI_BIN: stub,
      QRP_PROMPT_MODE: 'lead',
      QRP_BASE_URL: `http://127.0.0.1:${port}`,
      QRP_AUTH_TOKEN: sentinel,
      QRP_LANE: '  lane-alpha  ',
    }, request('lead', 'answer this'));
    eq(r.status, 0, `sealed claude provider succeeds (stderr ${r.stderr})`);
    const out = JSON.parse(r.stdout);
    const report = JSON.parse(out.output);
    eq(report.markers, false, 'fake home/repo/other-exam markers are invisible');
    eq(report.rootMarker, false, 'recursive root search finds no marker');
    eq(report.envHas, false, 'engine env has no real key');
    eq(report.argvHas, false, 'engine argv has no real key');
    eq(report.workWritable, true, 'workdir is writable');
    eq(report.proxyStatus, 200, 'engine reached the host proxy');
    eq(report.customModel, 'fake-model-exact', 'engine receives exact model');
    eq(report.customHeaders, 'x-lane: lane-alpha', 'engine receives trimmed lane header');
    const up = fs.readFileSync(upLog, 'utf8');
    eq(JSON.parse(up.trim()).lane, 'lane-alpha', 'upstream receives lane');
    ok(up.includes(`Bearer ${sentinel}`), 'upstream received the real bearer from the proxy');
    ok(!r.stdout.includes(sentinel) && !r.stderr.includes(sentinel), 'provider does not echo the real key');
    const noLane = runProvider({ HOME: fakeHome, TMPDIR: dir, QRP_TRANSPORT: 'cli',
      QRP_CLI_KIND: 'claude', QRP_CLI_BIN: stub, QRP_PROMPT_MODE: 'lead',
      QRP_BASE_URL: `http://127.0.0.1:${port}`, QRP_AUTH_TOKEN: sentinel }, request('lead', 'answer this'));
    eq(noLane.status, 0, `claude without lane succeeds: ${noLane.stderr}`);
    const noLaneReport = JSON.parse(JSON.parse(noLane.stdout).output);
    eq(noLaneReport.customHeaders, undefined, 'engine has no custom headers without lane');
    eq(JSON.parse(fs.readFileSync(upLog, 'utf8').trim().split('\n').pop()).lane, undefined,
      'upstream has no lane without lane');
    server.kill('SIGKILL');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log(`PASS qualification-review-provider-exam-sandbox ${n}`);
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exit(1);
});
