'use strict';
// Fleet-Task 01MAY3M5MHDSBVBNB6X6K65ZMS — negative control for the local-gateway backend seal.
//
// A local gateway can answer a dispatch that named one model with a DIFFERENT backend behind it
// (2026-12-28 11:38–18:31: dispatches and reviews naming GLM-5.3-Flash were answered by
// glm-standin-glimmer, yet the result still read status=reviewed, endpoint=glm_local —
// undetectable). served_model is read back from the executor's OWN transcript and cannot be the
// criterion; the gateway response header x-backend is the only trustworthy signal, and the
// per-dispatch loopback relay is the only layer that can observe it, because cc-shim makes the
// HTTP call inside a subprocess.
//
// Three fake-gateway modes: real backend, stand-in, no header. The last two must NOT be reported
// as a valid review. Also pinned: the record never carries a key or an authorization header.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const REVIEW_SH = path.join(REPO, 'scripts/dispatch-review.sh');
const RELAY_JS = path.join(REPO, 'scripts/lib/no-redirect-relay.js');
const BACKEND_JS = path.join(REPO, 'scripts/lib/gateway-backend.js');

const REAL = 'GLM-5.3-Flash';
const STANDIN = 'glm-standin-glimmer';
// A fixture bearer. Never a real credential; asserted absent from every record below.
const BEARER = 'QkVBUkVSLEZJWFRVUkUtRE8tTk9ULExFQUstOT1QtMDE=';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function headersFor(mode) {
  if (mode === 'real') return { 'x-backend': REAL };
  if (mode === 'standin') return { 'x-backend': STANDIN };
  // `backend:<literal>` answers with an arbitrary backend id, so a case can name the family it
  // wants to land in (same-family-as-implementer, a second family, a long id).
  if (typeof mode === 'string' && mode.startsWith('backend:')) return { 'x-backend': mode.slice('backend:'.length) };
  return {}; // noheader — the unobservable case
}

// A fake local gateway. `mode` is a mode name or a per-request function returning one.
function startGateway(mode) {
  const seen = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const i = n++;
      seen.push({ url: req.url, auth: req.headers.authorization || '' });
      const m = typeof mode === 'function' ? mode(i, req) : mode;
      res.writeHead(200, Object.assign({ 'content-type': 'application/json' }, headersFor(m)));
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      seen,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

function startRelay(upstream, backendFile, stateFile) {
  const child = spawn(process.execPath, [RELAY_JS, '--state', stateFile, '--backend-file', backendFile], {
    env: { PATH: process.env.PATH, AUTOPILOT_ACCOUNTS_DIR: '/nonexistent/accounts', AUTOPILOT_NO_REDIRECT_UPSTREAM_URL: upstream },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('relay never announced a URL')), 10000);
    child.stdout.on('data', (c) => {
      buf += c;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(timer);
      resolve({ child, url: buf.slice(0, nl).trim() });
    });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

function hit(url, path = '/v1/messages') {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname, port: u.port, path, method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${BEARER}` },
    }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end('{}');
  });
}

function decide(backendFile) {
  const r = spawnSync(process.execPath, [BACKEND_JS, 'decide', '--file', backendFile], { encoding: 'utf8' });
  assert.equal(r.status, 0, `gateway-backend.js decide failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

// The engine stub stands in for the claude CLI. It makes ONE real call to whatever base URL it
// was handed — that is what puts a response through the relay for the relay to record — and then
// answers with a well-formed review frame.
function writeStubEngine(dir) {
  const file = path.join(dir, 'stub-engine');
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    "'use strict';",
    "const http = require('node:http');",
    "let buf = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (c) => { buf += c; });",
    "process.stdin.on('end', () => {",
    "  const begin = (buf.match(/^<<<AUTOPILOT-REVIEW-[0-9a-f]{32}>>>$/m) || [])[0] || '';",
    "  const end = (buf.match(/^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$/m) || [])[0] || '';",
    "  const finish = () => process.stdout.write([begin, 'VERDICT: SHIP-AS-IS', 'FINDINGS: none',",
    "    'NO-FINDING-PROOF: checked=fixture; evidence=fixture reaches runner; conclusion=fixture ok', end, ''].join('\\n'));",
    "  let u = null;",
    "  try { u = new URL(String(process.env.ANTHROPIC_BASE_URL || '')); } catch {}",
    "  if (!u) { finish(); return; }",
    "  const req = http.request({ hostname: u.hostname, port: u.port, path: '/v1/messages', method: 'POST',",
    "    headers: { 'content-type': 'application/json',",
    "      authorization: 'Bearer ' + String(process.env.ANTHROPIC_AUTH_TOKEN || 'local-no-auth') } },",
    "    (res) => { res.resume(); res.on('end', finish); });",
    "  req.on('error', finish);",
    "  req.end('{}');",
    "});",
    '',
  ].join('\n'), { mode: 0o755 });
  return file;
}

function runReview(gw, opts) {
  const o = opts || {};
  const dir = tmpDir('xbackend-review-');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(home, '.autopilot/config.json'), '{}\n');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const diff = path.join(dir, 'd.diff');
  fs.writeFileSync(diff, 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-x\n+y\n');
  const stub = writeStubEngine(dir);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: dir,
    AUTOPILOT_CONFIG_FILE: path.join(home, '.autopilot/config.json'),
    AUTOPILOT_ENDPOINT_PREPROBE: 'off',
    FLEET_SEAT: 'seat-one',
    DISPATCH_QUIET: '1',
    AUTOPILOT_SETTLE_MS: '0',
    AUTOPILOT_CONTEXT_WINDOW_GATE: 'off',
    AUTOPILOT_TEST_CN_GATE_OFF: '1',
    AUTOPILOT_DISPATCH_USAGE: 'off',
  };
  // Explicit ticket id: this env is built from scratch, and dispatch-review refuses a review without one.
  const args = ['--runner', 'cc-shim', '--model', REAL, '--diff-file', diff, '--timeout', '30s', '--bin', stub,
    '--fleet-task', '01TEST00000000000000000000'];
  if (o.localEndpoint === false) {
    // Not a listed local endpoint: the raw base URL path, no relay, no x_backend field.
    env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${gw.port}/anthropic`;
    env.ANTHROPIC_AUTH_TOKEN = BEARER;
  } else {
    const endpointsEnv = path.join(dir, 'endpoints.env');
    fs.writeFileSync(endpointsEnv,
      `AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://127.0.0.1:${gw.port}/anthropic\n`
      + `AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN=${BEARER}\n`);
    fs.chmodSync(endpointsEnv, 0o600);
    env.AUTOPILOT_ENDPOINTS_ENV = endpointsEnv;
    args.push('--endpoint', 'glm_local');
  }
  if (o.implementerFamily) args.push('--implementer-family', o.implementerFamily);
  // ASYNC on purpose: the fake gateway is an in-process server, and a synchronous wait would
  // block this event loop so the relay's forwarded request could never be accepted (deadlock).
  return new Promise((resolve) => {
    const child = spawn('bash', [REVIEW_SH, ...args], { cwd: repo, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (status) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { json = null; }
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ status, stdout, stderr, json });
    });
  });
}

test('the relay records which backend answered, and never a key', async () => {
  for (const mode of ['real', 'standin', 'noheader']) {
    const gw = await startGateway(mode);
    const dir = tmpDir('xbackend-relay-');
    const backendFile = path.join(dir, 'backend');
    const stateFile = path.join(dir, 'state');
    const { child, url } = await startRelay(`http://127.0.0.1:${gw.port}`, backendFile, stateFile);
    try {
      await hit(url);
      const record = fs.readFileSync(backendFile, 'utf8');
      const verdict = decide(backendFile);
      if (mode === 'real') {
        assert.equal(record, `x_backend ${REAL}\n`, 'real mode records the backend');
        assert.equal(verdict.valid, true);
        assert.equal(verdict.xBackend, REAL);
      } else if (mode === 'standin') {
        assert.equal(record, `x_backend ${STANDIN}\n`, 'stand-in mode records the stand-in');
        assert.equal(verdict.valid, false);
        assert.ok(verdict.reason.includes(STANDIN), `the reason must name the stand-in, got ${verdict.reason}`);
      } else {
        assert.equal(record, 'x_backend missing\n', 'a missing header is recorded as missing');
        assert.equal(verdict.valid, false);
        assert.equal(verdict.reason, 'x_backend_missing');
        assert.equal(verdict.xBackend, null);
      }
      // Keys and authorization headers never ride along — not in the record, not in the state file.
      assert.ok(!record.includes(BEARER), 'the bearer must never be written to the record');
      const state = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : '';
      assert.ok(!state.includes(BEARER), 'the bearer must never be written to the state file');
    } finally {
      child.kill('SIGTERM');
      await gw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('auxiliary requests without x-backend do not poison the inference record', async () => {
  // Fleet-Task 01MB240NK9SYNX67G9RV28281Y: the CLI makes model-listing and
  // count_tokens calls around the inference request. The gateway does not stamp
  // x-backend on those (they touch no backend), so the relay must not record
  // their missing header — otherwise every dispatch that made one read
  // x_backend_missing even though the inference response named a real backend.
  const gw = await startGateway((_i, req) => (
    req.url.includes('count_tokens') || req.url.includes('/models') ? 'noheader' : 'real'
  ));
  const dir = tmpDir('xbackend-aux-');
  const backendFile = path.join(dir, 'backend');
  const stateFile = path.join(dir, 'state');
  const { child, url } = await startRelay(`http://127.0.0.1:${gw.port}`, backendFile, stateFile);
  try {
    await hit(url, '/v1/models');
    await hit(url, '/v1/messages/count_tokens');
    await hit(url, '/v1/messages');
    const record = fs.readFileSync(backendFile, 'utf8');
    assert.equal(record, `x_backend ${REAL}\n`, `only the inference response is recorded: ${JSON.stringify(record)}`);
    const verdict = decide(backendFile);
    assert.equal(verdict.valid, true, `auxiliary missing headers must not invalidate: ${JSON.stringify(verdict)}`);
    assert.equal(verdict.xBackend, REAL);
  } finally {
    child.kill('SIGTERM');
    await gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('one stand-in response among several invalidates the whole dispatch', async () => {
  // Request 0 answers as the real backend, request 1 as a stand-in. Any single invalid response
  // disqualifies the dispatch — a majority-real record is not evidence the engine was asked for.
  const gw = await startGateway((i) => (i === 0 ? 'real' : 'standin'));
  const dir = tmpDir('xbackend-mixed-');
  const backendFile = path.join(dir, 'backend');
  const stateFile = path.join(dir, 'state');
  const { child, url } = await startRelay(`http://127.0.0.1:${gw.port}`, backendFile, stateFile);
  try {
    await hit(url);
    await hit(url);
    const verdict = decide(backendFile);
    assert.equal(verdict.valid, false);
    assert.ok(verdict.reason.includes(STANDIN), `a mixed record must be invalid, got ${verdict.reason}`);
  } finally {
    child.kill('SIGTERM');
    await gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A backend id long enough that a length-capped record would cut the stand-in token off the end.
// The stand-in marker sits past character 200, so a reader that truncates before matching reports
// this as a clean backend.
const LONG_STANDIN = `${'x'.repeat(210)}-glm-standin-glimmer`;

test('two responses from different families invalidate the dispatch', async () => {
  // One dispatch, two families. Neither answer is a stand-in and both carry a header, so nothing
  // but the family comparison can see that the engine that was asked for did not answer alone.
  const gw = await startGateway((i) => (i === 0 ? 'backend:GLM-5.3-Flash' : 'backend:gpt-5-codex'));
  const dir = tmpDir('xbackend-family-');
  const backendFile = path.join(dir, 'backend');
  const stateFile = path.join(dir, 'state');
  const { child, url } = await startRelay(`http://127.0.0.1:${gw.port}`, backendFile, stateFile);
  try {
    await hit(url);
    await hit(url);
    const record = fs.readFileSync(backendFile, 'utf8');
    assert.match(record, /x_backend GLM-5\.3-Flash/, `both backends must be recorded: ${record}`);
    assert.match(record, /x_backend gpt-5-codex/, `both backends must be recorded: ${record}`);
    const verdict = decide(backendFile);
    assert.equal(verdict.family, 'mixed', `two families must read as mixed, got ${verdict.family}`);
    assert.equal(verdict.valid, false, 'a mixed-family dispatch is not one engine answering');
    assert.match(verdict.reason, /x_backend_family_mixed/, `the reason must name the mixed family, got ${verdict.reason}`);
  } finally {
    child.kill('SIGTERM');
    await gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stand-in named past character 200 is still caught', async () => {
  // The record must keep the WHOLE header value: a cap applied before the stand-in match hides
  // the substitution the whole gate exists to catch.
  const gw = await startGateway(`backend:${LONG_STANDIN}`);
  const dir = tmpDir('xbackend-long-');
  const backendFile = path.join(dir, 'backend');
  const stateFile = path.join(dir, 'state');
  const { child, url } = await startRelay(`http://127.0.0.1:${gw.port}`, backendFile, stateFile);
  try {
    await hit(url);
    const record = fs.readFileSync(backendFile, 'utf8');
    assert.equal(record, `x_backend ${LONG_STANDIN}\n`, 'the record must not truncate the backend value');
    const verdict = decide(backendFile);
    assert.equal(verdict.valid, false, 'a truncated-away stand-in must still be refused');
    assert.match(verdict.reason, /standin/i, `the reason must name the stand-in, got ${verdict.reason}`);
  } finally {
    child.kill('SIGTERM');
    await gw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a real backend reviews, and the result names it', async () => {
  const gw = await startGateway('real');
  try {
    const r = await runReview(gw);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.status, 'reviewed');
    assert.equal(r.json.x_backend, REAL);
  } finally { await gw.close(); }
});

test('a stand-in backend is not a valid review, and the error names it', async () => {
  const gw = await startGateway('standin');
  try {
    const r = await runReview(gw);
    assert.notEqual(r.json.status, 'reviewed', `a stand-in must not read as reviewed: ${r.stdout}`);
    assert.equal(r.json.x_backend, STANDIN);
    assert.match(r.json.error, /glm-standin-glimmer/, 'the error must name the answering backend');
    assert.match(r.json.error, /x_backend/);
  } finally { await gw.close(); }
});

test('a backend in the implementer family is not a valid review', async () => {
  // Not a stand-in and it carries a header, so the stand-in rule passes it — but it answers in
  // the family that was excluded, which is the one thing the family gate exists to refuse.
  const gw = await startGateway('backend:GLM-5.3-Flash');
  try {
    const r = await runReview(gw, { implementerFamily: 'glm' });
    assert.notEqual(r.json.status, 'reviewed', `a same-family backend must not read as reviewed: ${r.stdout}`);
    assert.equal(r.json.x_backend, 'GLM-5.3-Flash');
    assert.match(r.json.error, /x_backend_family_conflict/, `the error must name the family conflict, got ${r.json.error}`);
    assert.match(r.json.error, /GLM-5\.3-Flash/, 'the error must write out the actual backend value');
  } finally { await gw.close(); }
});

test('a local gateway with no x-backend header is not a valid review', async () => {
  const gw = await startGateway('noheader');
  try {
    const r = await runReview(gw);
    assert.notEqual(r.json.status, 'reviewed', `an unobserved backend must not read as reviewed: ${r.stdout}`);
    assert.equal(r.json.x_backend, null);
    assert.match(r.json.error, /x_backend_missing/);
  } finally { await gw.close(); }
});

test('a non-local-gateway dispatch keeps its result shape', async () => {
  // No listed endpoint => no relay => no x_backend field at all. The field is additive exactly
  // where the header is obtainable, so every other caller's key set stays byte-identical.
  const gw = await startGateway('real');
  try {
    const r = await runReview(gw, { localEndpoint: false });
    if (r.json) {
      assert.equal(Object.prototype.hasOwnProperty.call(r.json, 'x_backend'), false,
        `a non-local dispatch must not gain x_backend: ${r.stdout}`);
    }
  } finally { await gw.close(); }
});

// ── temp hygiene (Fleet-Task 01MAY3M5MHDSBVBNB6X6K65ZMS) ──────────────────────────────────────
// The relay allocates three dispatch-gw-relay-* files per dispatch (state, ready, backend record).
// Each must be gone when the rail is done — on the normal path AND on a failed start — or every
// local-gateway dispatch leaves residue for the next sweep. The prefix is registered in
// scripts/lib/tmp-residue-registry.json for the age-sweep fallback; these cases prove the lib
// itself removes them, so the fallback is not the ordinary path.

const RELAY_SH = path.join(REPO, 'scripts/lib/local-gateway-relay.sh');
// SELF_DIR is what the lib resolves `lib/<script>` against — the rails pass their own scripts/
// dir. The first case passes the real one; the second passes a stub whose relay dies at once.
const SCRIPTS_DIR = path.join(REPO, 'scripts');

// Run the lib's lifecycle in one bash shell: source it, start the relay against `upstream`, run
// `body`, then report which dispatch-gw-relay-* files are still in `dir`.
// ASYNC on purpose, like runReview: the fake gateway is an in-process server, and a synchronous
// wait would block this event loop so the relay's forwarded request could never be accepted.
function runRelayLib(dir, selfDir, upstream, body) {
  const file = path.join(dir, 'lifecycle.sh');
  fs.writeFileSync(file, [
    'set -u',
    'cd "$1" || exit 1',
    'export SELF_DIR="$2"',
    '. "$3"',
    'shopt -s nullglob',
    'if local_gateway_relay_start "$4"; then',
    '  printf "started\\n"',
    body || '',
    'else',
    '  printf "start_failed\\n"',
    'fi',
    'relay_left=(dispatch-gw-relay-*)',
    'printf "left %s\\n" "${relay_left[*]}"',
  ].join('\n'), { mode: 0o755 });
  return new Promise((resolve, reject) => {
    // TMPDIR is the dir the residue is counted in: `mktemp -t` allocates there, so without this
    // the lib's files would land in the ambient temp root and the check would pass vacuously.
    const child = spawn('bash', [file, dir, selfDir, RELAY_SH, upstream],
      { env: { PATH: process.env.PATH, TMPDIR: dir, AUTOPILOT_ACCOUNTS_DIR: '/nonexistent/accounts' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('relay lifecycle timed out')); }, 30000);
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

function leftOf(out) {
  const m = /^left (.*)$/m.exec(out);
  return m ? m[1].trim() : null;
}

// One request through the relay, from inside the lifecycle shell: LGW_RELAY_URL is the address
// the child was handed, and the record is written by the relay — not by the caller.
const HIT_RELAY = [
  'node -e \'const http = require("node:http"); const u = new URL(process.argv[1]);',
  'const r = http.request({ hostname: u.hostname, port: u.port, path: "/v1/messages", method: "POST",',
  '  headers: { "content-type": "application/json" } },',
  '  (res) => { res.resume(); res.on("end", () => process.exit(0)); });',
  'r.on("error", () => process.exit(1)); r.end("{}")\' "$LGW_RELAY_URL" || printf "hit_failed\\n"',
].join('\n');

test('a finished dispatch leaves no dispatch-gw-relay-* file behind', async () => {
  const gw = await startGateway('real');
  const dir = tmpDir('xbackend-tmp-');
  try {
    // The rails' real order: serve a request, stop the relay, THEN read the record. Cleanup must
    // not consume the record before its only reader runs.
    const r = await runRelayLib(dir, SCRIPTS_DIR, `http://127.0.0.1:${gw.port}`, [
      HIT_RELAY,
      'local_gateway_relay_stop',
      'local_gateway_backend_verdict',
      'printf "verdict %s %s\\n" "$LGW_X_BACKEND" "$LGW_BACKEND_VALID"',
    ].join('\n'));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.includes('hit_failed'), false, `the request must reach the gateway: ${r.stdout}`);
    assert.equal(leftOf(r.stdout), '', `the relay left temp files behind: ${r.stdout}`);
    assert.match(r.stdout, new RegExp(`verdict ${REAL} true`),
      `stop must not consume the record verdict reads: ${r.stdout}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await gw.close();
  }
});

test('a relay that never announces leaves no dispatch-gw-relay-* file behind', async () => {
  // A start that fails at the URL guard has already allocated state, record and ready. All three
  // must go: a local-gateway dispatch whose relay cannot come up would otherwise leak them.
  const dir = tmpDir('xbackend-tmp-');
  const fakeSelf = path.join(dir, 'fake-self');
  fs.mkdirSync(path.join(fakeSelf, 'lib'), { recursive: true });
  // A relay that dies before announcing: the shape a refused sandbox start takes.
  fs.writeFileSync(path.join(fakeSelf, 'lib/no-redirect-relay.js'), "'use strict';\nprocess.exit(1);\n", { mode: 0o755 });
  try {
    const r = await runRelayLib(dir, fakeSelf, 'http://127.0.0.1:1', '');
    assert.match(r.stdout, /start_failed/, `the start must fail: ${r.stdout}`);
    assert.equal(leftOf(r.stdout), '', `a failed start left temp files behind: ${r.stdout}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
