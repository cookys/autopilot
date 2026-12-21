#!/usr/bin/env node
'use strict';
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
const REAL = 'SENTINEL-REAL-not-a-real-key-test';
let n = 0;
const eq = (a, b, m) => { n += 1; assert.strictEqual(a, b, m); };
const ok = (v, m) => { n += 1; assert.ok(v, m); };

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-key-proxy-'));
  fs.chmodSync(dir, 0o700);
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
    env: {
      PATH: process.env.PATH,
      AUTOPILOT_TEST_ALLOW_HETERO_SEAMS: '1',
      EXAM_KEY_PROXY_UPSTREAM: `http://127.0.0.1:${port}`,
      EXAM_KEY_PROXY_KEY_STDIN: '1',
    },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  child.stdin.end(REAL);
  const logs = [];
  child.stderr.on('data', (c) => logs.push(c.toString()));
  for (let i = 0; i < 50 && !fs.existsSync(sock); i += 1) await new Promise((r) => setTimeout(r, 20));
  ok(fs.existsSync(sock), 'socket exists');
  eq(fs.statSync(dir).mode & 0o777, 0o700, 'socket dir 0700');
  const fake = fs.readFileSync(fakeOut, 'utf8');
  ok(/^[0-9a-f]{64}$/.test(fake), 'fake key is 32 bytes hex');
  ok(!fake.includes(REAL) && fake !== REAL, 'fake key is not the real key');

  function call(method, urlPath, headers, body) {
    return new Promise((resolve) => {
      const req = http.request({ socketPath: sock, method, path: urlPath, headers }, (res) => {
        const chunks = [];
        const times = [];
        res.on('data', (c) => { chunks.push(c); times.push(Date.now()); });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString(), times }));
      });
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

  const okChat = await call('POST', '/v1/chat/completions', {
    authorization: `Bearer ${fake}`,
    cookie: 'a=b',
    'x-opencode-session': 'ses_test',
    connection: 'X-Private',
    'x-private': 'private-test-value',
    'accept-encoding': 'gzip',
  }, '{}');
  eq(okChat.status, 204, 'allowed chat path');
  eq(hits, 1, 'one upstream call');
  ok(seenAuth === `Bearer ${REAL}`, 'upstream sees the real key');
  eq(seenHeaders['x-api-key'], undefined, 'chat does not send x-api-key');
  eq(seenHeaders.cookie, undefined, 'cookie is removed');
  eq(seenHeaders['x-private'], undefined, 'connection-nominated header is removed');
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
  ok(!JSON.stringify(encoded).includes(REAL), 'encoded error does not expose key');
  const query = await call('GET', '/v1/models?query=1', { authorization: `Bearer ${fake}` });
  eq(query.status, 404, 'query is rejected');
  const method = await call('POST', '/v1/models', { authorization: `Bearer ${fake}` });
  eq(method.status, 404, 'wrong method is rejected');

  fs.writeFileSync(logPath, logs.join(''));
  const text = fs.readFileSync(logPath, 'utf8');
  ok(!text.includes(REAL), 'log has no real key');
  ok(!text.includes(fake), 'log has no fake key');
  for (const line of text.trim().split('\n')) {
    ok(/^\d{4}-\d{2}-\d{2}T\S+ (GET|POST) \/\S+ \d{3}$/.test(line), `log shape ${line}`);
  }

  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.local', 'share', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local', 'share', 'opencode', 'auth.json'), JSON.stringify({ 'opencode-go': { key: REAL } }));
  const pre = spawn(process.execPath, [proxyJs, 'preflight', '--home', home], {
    env: { PATH: process.env.PATH, HOME: home },
  });
  const preRc = await new Promise((resolve) => pre.on('exit', resolve));
  eq(preRc, 0, 'auth file preflight finds opencode-go');
  const none = spawn(process.execPath, [proxyJs, 'preflight', '--home', path.join(dir, 'empty')], {
    env: { PATH: process.env.PATH, HOME: path.join(dir, 'empty') },
  });
  const noneRc = await new Promise((resolve) => none.on('exit', resolve));
  eq(noneRc, 2, 'missing credential is exit 2');

  child.kill('SIGTERM');
  await new Promise((resolve) => child.on('exit', resolve));
  ok(!fs.existsSync(sock), 'SIGTERM removes the socket');
  upstream.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.stdout.write(`PASS exam-key-proxy ${n}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err}\n`);
  process.exit(1);
});
