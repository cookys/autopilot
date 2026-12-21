#!/usr/bin/env node
'use strict';
// Host-side key proxy and in-sandbox bridge for opencode --sandbox bwrap.
// The real credential is read from stdin or an auth file, never from argv.
// Contract: dispatch-hetero.sh opencode sealed sandbox; tests: exam-key-proxy.test.js.

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');

const DEFAULT_UPSTREAM = 'https://opencode.ai/zen/go';
const MAX_BODY = 32 * 1024 * 1024;
const ALLOWED = new Set([
  'POST /v1/chat/completions',
  'POST /v1/messages',
  'POST /v1/responses',
  'GET /v1/models',
]);
const DROP_HEADERS = new Set([
  'authorization', 'x-api-key', 'cookie', 'host', 'connection',
  'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailers', 'transfer-encoding', 'upgrade', 'content-length',
]);

function fail(msg, code) {
  process.stderr.write(`exam-key-proxy: ${msg}\n`);
  process.exit(code);
}

function upstreamBase() {
  const seam = process.env.AUTOPILOT_TEST_ALLOW_HETERO_SEAMS === '1'
    ? process.env.EXAM_KEY_PROXY_UPSTREAM
    : '';
  return new URL(seam || DEFAULT_UPSTREAM);
}

function readRealKey(authFile) {
  if (process.env.EXAM_KEY_PROXY_KEY_STDIN === '1') {
    const raw = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
    return raw || null;
  }
  if (process.env.OPENCODE_API_KEY) return process.env.OPENCODE_API_KEY;
  if (!authFile) return null;
  let doc;
  try { doc = JSON.parse(fs.readFileSync(authFile, 'utf8')); } catch { return null; }
  const entry = doc && doc['opencode-go'];
  if (typeof entry === 'string') return entry || null;
  if (entry && typeof entry === 'object') {
    const k = entry.key || entry.apiKey || entry.token;
    if (typeof k === 'string' && k) return k;
  }
  return null;
}

function authPathFromHome(home) {
  const data = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(data, 'opencode', 'auth.json');
}

function logLine(method, urlPath, status) {
  process.stderr.write(`${new Date().toISOString()} ${method} ${urlPath} ${status}\n`);
}

function redact(buf, secret) {
  if (!secret || !buf || !buf.length) return buf;
  const src = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
  const key = Buffer.from(secret);
  const out = [];
  let i = 0;
  while (i < src.length) {
    const at = src.indexOf(key, i);
    if (at < 0) { out.push(src.subarray(i)); break; }
    out.push(src.subarray(i, at));
    out.push(Buffer.from('[redacted]'));
    i = at + key.length;
  }
  return Buffer.concat(out);
}

function keysMatch(presented, fake) {
  const a = Buffer.from(presented);
  const b = Buffer.from(fake);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function presentedKey(req) {
  const auth = req.headers.authorization || '';
  const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
  if (m) return m[1];
  const x = req.headers['x-api-key'];
  if (typeof x === 'string' && x) return x;
  return '';
}

function forwardHeaders(req, real, urlPath) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (DROP_HEADERS.has(name)) continue;
    if (name.startsWith('x-opencode-')) headers[name] = value;
    else if (!name.startsWith('x-api-key')) headers[name] = value;
  }
  if (urlPath === '/v1/messages') headers['x-api-key'] = real;
  else headers.authorization = `Bearer ${real}`;
  return headers;
}

function serve(opts) {
  const real = readRealKey(opts.authFile);
  if (!real) fail('no opencode credential (OPENCODE_API_KEY or opencode-go login entry)', 2);
  const fake = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(opts.fakeOut, fake, { mode: 0o600 });
  fs.mkdirSync(path.dirname(opts.socketPath), { recursive: true, mode: 0o700 });
  try { fs.chmodSync(path.dirname(opts.socketPath), 0o700); } catch { /* already */ }
  try { fs.unlinkSync(opts.socketPath); } catch { /* absent */ }

  const upstream = upstreamBase();
  const transport = upstream.protocol === 'https:' ? https : http;
  const parent = process.ppid;

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '').split('?')[0];
    const exact = `${req.method} ${urlPath}`;
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        rejected = true;
        res.writeHead(413);
        res.end();
        logLine(req.method, urlPath, 413);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (rejected || res.writableEnded) return;
      if (req.url !== urlPath || !ALLOWED.has(exact)) {
        res.writeHead(404);
        res.end();
        logLine(req.method, urlPath, 404);
        return;
      }
      if (!keysMatch(presentedKey(req), fake)) {
        res.writeHead(401);
        res.end();
        logLine(req.method, urlPath, 401);
        return;
      }
      const body = Buffer.concat(chunks);
      const headers = forwardHeaders(req, real, urlPath);
      if (body.length) headers['content-length'] = String(body.length);
      const ureq = transport.request({
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
        path: `${upstream.pathname.replace(/\/$/, '')}${urlPath}`,
        method: req.method,
        headers,
      }, (ures) => {
        const status = ures.statusCode || 502;
        if (status >= 200 && status < 300) {
          const outHeaders = { ...ures.headers };
          for (const [name, value] of Object.entries(outHeaders)) {
            const flat = Array.isArray(value) ? value.join(',') : String(value ?? '');
            if (flat.includes(real)) delete outHeaders[name];
          }
          delete outHeaders['transfer-encoding'];
          res.writeHead(status, outHeaders);
          ures.on('data', (c) => { res.write(c); });
          ures.on('end', () => { res.end(); logLine(req.method, urlPath, status); });
          return;
        }
        const errChunks = [];
        ures.on('data', (c) => errChunks.push(c));
        ures.on('end', () => {
          const cleaned = redact(Buffer.concat(errChunks), real);
          res.writeHead(status, { 'content-type': ures.headers['content-type'] || 'text/plain', 'content-length': cleaned.length });
          res.end(cleaned);
          logLine(req.method, urlPath, status);
        });
      });
      ureq.on('error', () => {
        const msg = Buffer.from('upstream unreachable');
        if (!res.headersSent) res.writeHead(502, { 'content-length': msg.length });
        res.end(msg);
        process.stderr.write('exam-key-proxy: environment error upstream unreachable\n');
        logLine(req.method, urlPath, 502);
      });
      if (body.length) ureq.write(body);
      ureq.end();
    });
  });

  function shutdown() {
    clearInterval(watch);
    server.close();
    try { fs.unlinkSync(opts.socketPath); } catch { /* gone */ }
    process.exit(0);
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  const watch = setInterval(() => {
    if (process.ppid !== parent) shutdown();
  }, 400);
  watch.unref();

  server.listen(opts.socketPath, () => {
    try { fs.chmodSync(opts.socketPath, 0o600); } catch { /* best effort */ }
  });
}

function bridge(socketPath, port) {
  const probe = net.connect(socketPath);
  probe.once('connect', () => {
    probe.end();
    const server = http.createServer((req, res) => {
      const preq = http.request({
        socketPath,
        path: req.url,
        method: req.method,
        headers: req.headers,
      }, (pres) => {
        res.writeHead(pres.statusCode || 502, pres.headers);
        pres.pipe(res);
      });
      preq.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(preq);
    });
    server.listen(port, '127.0.0.1');
  });
  probe.once('error', () => {
    fail('bridge cannot reach exam socket', 2);
  });
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : '';
}

const cmd = process.argv[2];
if (cmd === 'serve') {
  const socketPath = arg('--socket');
  const fakeOut = arg('--fake-out');
  if (!socketPath || !fakeOut) fail('serve needs --socket and --fake-out', 2);
  const home = arg('--home') || process.env.HOME || '';
  const authFile = process.env.EXAM_KEY_PROXY_KEY_STDIN === '1'
    ? ''
    : (arg('--auth-file') || (home ? authPathFromHome(home) : ''));
  serve({ socketPath, fakeOut, authFile });
} else if (cmd === 'bridge') {
  const socketPath = arg('--socket');
  const port = Number(arg('--port') || 41999);
  if (!socketPath) fail('bridge needs --socket', 2);
  bridge(socketPath, port);
} else if (cmd === 'preflight') {
  const home = arg('--home') || process.env.HOME || '';
  const authFile = process.env.EXAM_KEY_PROXY_KEY_STDIN === '1'
    ? ''
    : (arg('--auth-file') || (home ? authPathFromHome(home) : ''));
  if (!readRealKey(authFile)) fail('no opencode credential (OPENCODE_API_KEY or opencode-go login entry)', 2);
  process.exit(0);
} else {
  fail('usage: exam-key-proxy.js serve|bridge|preflight', 2);
}
