#!/usr/bin/env node
'use strict';
require('../../hooks/tests/isolate-self.js');
// Proxy rules for scripts/lib/exam-key-proxy.js. No live opencode.ai call: the upstream
// is a local server reached only through the test seam.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');

const proxyJs = path.join(__dirname, 'exam-key-proxy.js');
const REAL = 'fake-marker-proxy-test';
let n = 0;
const eq = (a, b, m) => { n += 1; assert.strictEqual(a, b, m); };
const ok = (v, m) => { n += 1; assert.ok(v, m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-key-proxy-'));
  fs.chmodSync(dir, 0o700);
  const emptyHome = path.join(dir, 'empty-home');
  fs.mkdirSync(emptyHome, { recursive: true });
  const authHome = path.join(dir, 'home');
  fs.mkdirSync(path.join(authHome, '.local', 'share', 'opencode'), { recursive: true });
  const authFile = path.join(authHome, '.local', 'share', 'opencode', 'auth.json');
  fs.writeFileSync(authFile, JSON.stringify({ 'opencode-go': { key: REAL } }));
  const isolatedEnv = (extra = {}) => {
    const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: emptyHome, TMPDIR: dir };
    delete env.OPENCODE_API_KEY;
    delete env.XDG_DATA_HOME;
    delete env.XDG_CONFIG_HOME;
    return { ...env, ...extra };
  };

  const sock = path.join(dir, 'p.sock');
  const fakeOut = path.join(dir, 'fake');
  const logPath = path.join(dir, 'log');
  let hits = 0;
  let seenAuth = '';
  let seenHeaders = {};
  const upstream = http.createServer((req, res) => {
    hits += 1;
    seenHeaders = req.headers;
    seenAuth = req.headers.authorization || req.headers['x-api-key'] || '';
    if (req.headers['x-test-mode'] === 'redirect') {
      res.writeHead(302, { location: `http://127.0.0.1:${port}/v1/models`, 'content-type': 'text/plain' });
      res.end(`redirect ${REAL}`);
      return;
    }
    if (req.url.endsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-echo': REAL });
      res.write('ONE');
      setTimeout(() => res.end('TWO'), 150);
      return;
    }
    if (req.url.endsWith('/v1/responses')) {
      res.writeHead(401, { 'content-encoding': 'gzip', 'content-type': `text/plain; key=${REAL}` });
      res.end(zlib.gzipSync(`denied ${REAL}`));
      return;
    }
    if (req.url.endsWith('/v1/messages')) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end(`denied ${REAL}`);
      return;
    }
    res.writeHead(204);
    res.end();
  });
  const port = await once(upstream);

  const child = spawn(process.execPath, [proxyJs, 'serve', '--socket', sock, '--fake-out', fakeOut], {
    env: isolatedEnv({
      AUTOPILOT_TEST_ALLOW_HETERO_SEAMS: '1',
      EXAM_KEY_PROXY_UPSTREAM: `http://127.0.0.1:${port}`,
      EXAM_KEY_PROXY_KEY_STDIN: '1',
    }),
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  child.stdin.end(REAL);
  const logs = [];
  child.stderr.on('data', (c) => logs.push(c.toString()));
  for (let i = 0; i < 50 && !fs.existsSync(sock); i += 1) await sleep(20);
  ok(fs.existsSync(sock), 'socket exists');
  eq(fs.statSync(dir).mode & 0o777, 0o700, 'socket dir 0700');
  eq(fs.statSync(sock).mode & 0o777, 0o600, 'socket mode 0600');
  const fake = fs.readFileSync(fakeOut, 'utf8');
  ok(/^[0-9a-f]{64}$/.test(fake), 'fake key is 32 bytes hex');
  ok(!fake.includes(REAL) && fake !== REAL, 'fake key is not the real key');

  function call(method, urlPath, headers, body) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (r) => { if (!done) { done = true; resolve(r); } };
      const req = http.request({ socketPath: sock, method, path: urlPath, headers }, (res) => {
        const chunks = [];
        const times = [];
        res.on('data', (c) => { chunks.push(c); times.push(Date.now()); });
        res.on('end', () => finish({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString(), times, aborted: false }));
        res.on('close', () => finish({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString(), times, aborted: !res.complete }));
        res.on('error', () => finish({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString(), times, aborted: true }));
      });
      req.setTimeout(5000, () => { req.destroy(); finish({ status: 0, headers: {}, body: '', times: [], aborted: true, timeout: true }); });
      req.on('error', (e) => finish({ status: 0, headers: {}, body: '', times: [], aborted: true, error: e.code }));
      if (body) req.write(body);
      req.end();
    });
  }

  const badKey = await call('POST', '/v1/chat/completions', { authorization: 'Bearer not-the-fake' }, '{}');
  eq(badKey.status, 401, 'wrong fake key is 401');
  eq(hits, 0, 'wrong key does not reach upstream');
  const missing = await call('POST', '/v1/elsewhere', { authorization: `Bearer ${fake}` }, '{}');
  eq(missing.status, 404, 'path outside the list is 404');
  eq(hits, 0, 'unknown path does not reach upstream');

  const dual = await call('POST', '/v1/chat/completions', { authorization: `Bearer ${fake}`, 'x-api-key': fake }, '{}');
  eq(dual.status, 401, 'multiple credentials are rejected');
  eq(hits, 0, 'multiple credentials do not reach upstream');

  const okChat = await call('POST', '/v1/chat/completions', {
    authorization: `Bearer ${fake}`,
    cookie: 'a=b',
    'x-opencode-session': 'ses_test',
    connection: 'X-Private, X-Second, keep-alive',
    'x-private': 'private-test-value',
    'x-second': 'second-private-value',
    trailer: 'X-Checksum',
    'accept-encoding': 'gzip',
  }, '{}');
  eq(okChat.status, 204, 'allowed chat path');
  eq(hits, 1, 'one upstream call');
  ok(seenAuth === `Bearer ${REAL}`, 'upstream sees the real key');
  eq(seenHeaders['x-api-key'], undefined, 'chat does not send x-api-key');
  eq(seenHeaders.cookie, undefined, 'cookie is removed');
  eq(seenHeaders['x-private'], undefined, 'connection-nominated header is removed');
  eq(seenHeaders['x-second'], undefined, 'second connection-nominated header is removed');
  ok(!String(seenHeaders.connection || '').toLowerCase().includes('x-private'), 'incoming connection header is not forwarded');
  eq(seenHeaders.keepalive, undefined, 'keep-alive connection token is removed');
  eq(seenHeaders.trailer, undefined, 'singular Trailer header is removed');
  eq(seenHeaders['x-opencode-session'], 'ses_test', 'opencode header is preserved');
  eq(seenHeaders['accept-encoding'], 'identity', 'identity encoding requested');
  ok(!okChat.body.includes(REAL), 'client body has no real key');

  const streamed = await call('GET', '/v1/models', { authorization: `Bearer ${fake}` });
  eq(streamed.body, 'ONETWO', 'streamed body arrives in order');
  eq(streamed.times.length, 2, 'streamed body arrives in two chunks');
  ok(streamed.times[1] - streamed.times[0] >= 50, 'second chunk is not buffered with the first');
  ok(!JSON.stringify(streamed.headers).includes(REAL), 'success headers do not carry the real key');

  const echoed = await call('POST', '/v1/messages', { 'x-api-key': fake }, '{}');
  eq(echoed.status, 401, 'messages path');
  ok(echoed.body.includes('[redacted]'), 'upstream 401 body is redacted');
  ok(!echoed.body.includes(REAL), 'real key is not echoed');
  eq(hits, 3, 'messages was forwarded');
  eq(seenHeaders.authorization, undefined, 'messages does not send authorization');
  eq(seenHeaders['x-api-key'], REAL, 'messages sends x-api-key');

  const encoded = await call('POST', '/v1/responses', { authorization: `Bearer ${fake}` }, '{}');
  eq(encoded.status, 401, 'responses route is forwarded');
  eq(encoded.body, 'upstream error unavailable\n', 'encoded errors use fixed body');
  eq(encoded.headers['content-type'], 'text/plain', 'encoded error content type is sanitized');
  eq(encoded.headers['content-encoding'], undefined, 'encoded error encoding is not forwarded');
  ok(!JSON.stringify(encoded).includes(REAL), 'encoded error does not expose key');
  eq(hits, 4, 'responses was forwarded');

  const redirect = await call('POST', '/v1/chat/completions', {
    authorization: `Bearer ${fake}`,
    'x-test-mode': 'redirect',
  }, '{}');
  eq(redirect.status, 302, 'redirect status reaches the client without following');
  eq(redirect.headers.location, undefined, 'redirect location is not forwarded');
  ok(!redirect.body.includes(REAL), 'redirect body is redacted');
  eq(hits, 5, 'redirect is not followed');

  const query = await call('GET', '/v1/models?query=1', { authorization: `Bearer ${fake}` });
  eq(query.status, 404, 'query is rejected');
  const method = await call('POST', '/v1/models', { authorization: `Bearer ${fake}` });
  eq(method.status, 404, 'wrong method is rejected');
  const trailing = await call('GET', '/v1/models/', { authorization: `Bearer ${fake}` });
  eq(trailing.status, 404, 'non-exact path is rejected');
  eq(hits, 5, 'rejected routes do not reach upstream');

  const oversized = await call('POST', '/v1/chat/completions', { authorization: `Bearer ${fake}` },
    Buffer.alloc(32 * 1024 * 1024 + 1, 'a'));
  eq(oversized.status, 413, 'body over 32 MiB is rejected');
  eq(hits, 5, 'oversized body does not reach upstream');

  const home = authHome;
  const pre = spawn(process.execPath, [proxyJs, 'preflight', '--home', home], {
    env: isolatedEnv({ HOME: home }),
  });
  const preRc = await new Promise((resolve) => pre.on('exit', resolve));
  eq(preRc, 0, 'auth file preflight finds opencode-go');
  const noneHome = path.join(dir, 'empty');
  fs.mkdirSync(noneHome, { recursive: true });
  const none = spawn(process.execPath, [proxyJs, 'preflight', '--home', noneHome], {
    env: isolatedEnv({ HOME: noneHome }),
  });
  const noneRc = await new Promise((resolve) => none.on('exit', resolve));
  eq(noneRc, 2, 'missing credential is exit 2');

  // Anthropic service: never reads OPENCODE_API_KEY or the opencode login file
  // derived from --home. Only an explicit --key-file, stdin, or --no-auth counts.
  const anthropicUpstream = `http://127.0.0.1:${port}`;
  const anthropicPre = (extra, args = []) => new Promise((resolve) => {
    const c = spawn(process.execPath, [proxyJs, 'preflight', '--service', 'anthropic',
      '--upstream', anthropicUpstream, ...args], {
      env: isolatedEnv({ HOME: authHome, ...extra }),
    });
    c.on('exit', (code) => resolve(code));
  });
  eq(await anthropicPre({ OPENCODE_API_KEY: REAL }), 2, 'anthropic preflight ignores OPENCODE_API_KEY');
  eq(await anthropicPre({}), 2, 'anthropic preflight ignores the opencode login file in --home');
  const keyFile = path.join(dir, 'anthropic-key');
  fs.writeFileSync(keyFile, REAL, { mode: 0o600 });
  eq(await anthropicPre({}, ['--key-file', keyFile]), 0, 'anthropic preflight accepts an explicit key file');
  eq(await anthropicPre({}, ['--no-auth']), 0, 'anthropic preflight accepts --no-auth');
  const aSock = path.join(dir, 'a.sock');
  const aFake = path.join(dir, 'a-fake');
  const aChild = spawn(process.execPath, [proxyJs, 'serve', '--service', 'anthropic',
    '--upstream', anthropicUpstream, '--socket', aSock, '--fake-out', aFake], {
    env: isolatedEnv({ HOME: authHome, OPENCODE_API_KEY: REAL }), stdio: 'ignore',
  });
  const aExit = await Promise.race([
    new Promise((resolve) => aChild.on('exit', (code, signal) => resolve({ code, signal }))),
    sleep(1500).then(() => ({ code: null, signal: null })),
  ]);
  if (aExit.code === null) {
    aChild.kill('SIGKILL');
    await new Promise((resolve) => aChild.on('exit', resolve));
  }
  eq(aExit.code, 2, 'anthropic serve refuses OPENCODE_API_KEY as its key source');
  eq(fs.existsSync(aSock), false, 'refused anthropic serve creates no socket');
  const bSock = path.join(dir, 'b.sock');
  const bFake = path.join(dir, 'b-fake');
  const bChild = spawn(process.execPath, [proxyJs, 'serve', '--service', 'anthropic',
    '--upstream', anthropicUpstream, '--socket', bSock, '--fake-out', bFake, '--key-file', keyFile], {
    env: isolatedEnv({ HOME: authHome }), stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !fs.existsSync(bSock); i += 1) await sleep(20);
  ok(fs.existsSync(bSock), 'anthropic serve starts with an explicit key file');
  bChild.kill('SIGTERM');
  await new Promise((resolve) => bChild.on('exit', resolve));

  fs.writeFileSync(logPath, logs.join(''));
  const text = fs.readFileSync(logPath, 'utf8');
  ok(!text.includes(REAL), 'log has no real key');
  ok(!text.includes(fake), 'log has no fake key');
  for (const line of text.trim().split('\n')) {
    ok(/^\d{4}-\d{2}-\d{2}T\S+ (GET|POST) \/\S+ \d{3}$/.test(line), `log shape ${line}`);
  }

  child.kill('SIGTERM');
  await new Promise((resolve) => child.on('exit', resolve));
  ok(!fs.existsSync(sock), 'SIGTERM removes the socket');

  // Upstream interruption after response headers/partial body: the proxy terminates the
  // downstream response and writes the host-side environment-failure signal.
  let abortUpstream;
  const abortPort = await new Promise((resolve) => {
    abortUpstream = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('partial');
      setTimeout(() => res.socket.destroy(), 40);
    });
    abortUpstream.listen(0, '127.0.0.1', () => resolve(abortUpstream.address().port));
  });
  const abortDir = path.join(dir, 'abort');
  fs.mkdirSync(abortDir, { recursive: true, mode: 0o700 });
  const abortSock = path.join(abortDir, 'p.sock');
  const abortFakeOut = path.join(abortDir, 'fake');
  const abortEnvFail = path.join(abortDir, 'env-fail');
  const abortChild = spawn(process.execPath, [proxyJs, 'serve', '--socket', abortSock, '--fake-out', abortFakeOut,
    '--auth-file', authFile, '--env-fail', abortEnvFail], {
    env: isolatedEnv({
      AUTOPILOT_TEST_ALLOW_HETERO_SEAMS: '1',
      EXAM_KEY_PROXY_UPSTREAM: `http://127.0.0.1:${abortPort}`,
    }),
    stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !fs.existsSync(abortSock); i += 1) await sleep(20);
  ok(fs.existsSync(abortSock), 'abort proxy socket exists');
  const abortFake = fs.readFileSync(abortFakeOut, 'utf8');
  const aborted = await new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const req = http.request({ socketPath: abortSock, method: 'GET', path: '/v1/models',
      headers: { authorization: `Bearer ${abortFake}` } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks).toString(), aborted: false }));
      res.on('close', () => finish({ status: res.statusCode, body: Buffer.concat(chunks).toString(), aborted: !res.complete }));
      res.on('error', () => finish({ status: res.statusCode, body: Buffer.concat(chunks).toString(), aborted: true }));
    });
    req.setTimeout(3000, () => { req.destroy(); finish({ status: 0, body: '', aborted: true, timeout: true }); });
    req.on('error', () => finish({ status: 0, body: '', aborted: true }));
    req.end();
  });
  ok(aborted.aborted || aborted.status === 502, 'interrupted upstream terminates the downstream response');
  ok(!aborted.timeout, 'interrupted response does not hang until timeout');
  for (let i = 0; i < 50 && !fs.existsSync(abortEnvFail); i += 1) await sleep(20);
  ok(fs.existsSync(abortEnvFail) && fs.readFileSync(abortEnvFail, 'utf8').includes('1'), 'host env-failure signal written');
  abortChild.kill('SIGTERM');
  await new Promise((resolve) => abortChild.on('exit', resolve));
  abortUpstream.close();

  // Parent disappearance: the proxy shuts down and removes its socket when reparented.
  const parentDir = path.join(dir, 'parent');
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const pSock = path.join(parentDir, 'p.sock');
  const pFake = path.join(parentDir, 'fake');
  const pEnvFail = path.join(parentDir, 'env-fail');
  const wrapperCode = `
    const fs = require('fs');
    const { spawn } = require('child_process');
    const [proxy, sock, fake, auth, envFail, envJson] = process.argv.slice(1);
    const c = spawn(process.execPath, [proxy, 'serve', '--socket', sock, '--fake-out', fake, '--auth-file', auth, '--env-fail', envFail], {
      stdio: 'ignore', env: JSON.parse(envJson),
    });
    c.on('error', () => process.exit(3));
    c.unref();
    const deadline = Date.now() + 5000;
    const waitForSocket = () => {
      if (fs.existsSync(sock)) process.exit(0);
      if (c.exitCode !== null || c.signalCode !== null || Date.now() >= deadline) process.exit(2);
      setTimeout(waitForSocket, 10);
    };
    waitForSocket();
  `;
  const wrapper = spawn(process.execPath, ['-e', wrapperCode, proxyJs, pSock, pFake, authFile, pEnvFail,
    JSON.stringify(isolatedEnv())], { stdio: 'ignore', env: isolatedEnv() });
  const wrapperRc = await new Promise((resolve) => wrapper.on('exit', (code, signal) => resolve(code === null ? (signal ? 128 : 127) : code)));
  ok(wrapperRc === 0, `parent-test proxy started (wrapper saw its socket before exiting, rc=${wrapperRc})`);
  let gone = false;
  for (let i = 0; i < 80; i += 1) {
    if (!fs.existsSync(pSock)) { gone = true; break; }
    await sleep(50);
  }
  ok(gone, 'proxy removes its socket after the parent disappears');

  upstream.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.stdout.write(`PASS exam-key-proxy ${n}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err}\n`);
  process.exit(1);
});
