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
  'trailer', 'trailers', 'transfer-encoding', 'upgrade', 'content-length',
  'accept-encoding',
]);
const FIXED_ERROR = Buffer.from('upstream error unavailable\n');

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

function readKeyFile(file) {
  if (!file) return '';
  try { return fs.readFileSync(file, 'utf8').replace(/\r?\n$/, ''); } catch { return ''; }
}

function readRealKey(authFile, service) {
  if (process.env.EXAM_KEY_PROXY_KEY_STDIN === '1') {
    const raw = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
    return raw || null;
  }
  // Keys never cross services: the anthropic service may only take an explicit
  // key-file (read by the caller) or stdin — never OPENCODE_API_KEY and never
  // the opencode login file derived from the home directory.
  if (service === 'anthropic') return null;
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

function bearer(req) {
  const auth = req.headers.authorization || '';
  const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
  return m ? m[1] : '';
}

function presentedKey(req) {
  const fromAuth = bearer(req);
  const x = req.headers['x-api-key'];
  const fromX = typeof x === 'string' ? x : '';
  if (fromAuth && fromX) return null;
  return fromAuth || fromX;
}

function hopDrop(req) {
  const drop = new Set(DROP_HEADERS);
  const raw = req.headers.connection;
  const parts = Array.isArray(raw) ? raw : [raw || ''];
  for (const part of parts) {
    for (const token of String(part).split(',')) {
      const name = token.trim().toLowerCase();
      if (name) drop.add(name);
    }
  }
  return drop;
}

function upstreamForService(service, upstreamArg) {
  if (service === 'anthropic') {
    if (!upstreamArg) fail('anthropic service requires --upstream <url>', 2);
    let parsed;
    try { parsed = new URL(upstreamArg); } catch { fail('invalid --upstream url', 2); }
    if (!['http:', 'https:'].includes(parsed.protocol)) fail('--upstream must be http or https', 2);
    return parsed;
  }
  return upstreamBase();
}

function forwardHeaders(req, real, urlPath, service) {
  const drop = hopDrop(req);
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (drop.has(name)) continue;
    if (name === 'authorization' || name === 'cookie' || name === 'x-api-key') continue;
    if (name.startsWith('x-opencode-')) headers[name] = value;
    else if (!name.startsWith('x-api-key')) headers[name] = value;
  }
  if (service === 'anthropic') {
    if (real) headers.authorization = `Bearer ${real}`;
  } else if (urlPath === '/v1/messages') headers['x-api-key'] = real;
  else headers.authorization = `Bearer ${real}`;
  headers['accept-encoding'] = 'identity';
  return headers;
}

function encodedError(headers) {
  return headers['content-encoding'] !== undefined;
}

function sanitizeContentType(raw, secret) {
  const value = Array.isArray(raw) ? raw.join(', ') : String(raw || '');
  if (/[\r\n\0]/.test(value)) return 'text/plain';
  if (secret && value.includes(secret)) return 'text/plain';
  const media = value.split(';')[0].trim().toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(media)) return 'text/plain';
  return value.trim();
}

function serve(opts) {
  const service = opts.service || 'opencode';
  // Anthropic never derives an opencode login path from the home directory.
  const authFile = service === 'anthropic' ? '' : opts.authFile;
  const real = opts.noAuth ? '' : (opts.keyFile ? readKeyFile(opts.keyFile) : readRealKey(authFile, service));
  if (!opts.noAuth && !real) {
    fail(service === 'anthropic'
      ? 'no anthropic credential (--no-auth not set)'
      : 'no opencode credential (OPENCODE_API_KEY or opencode-go login entry)', 2);
  }
  const fake = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(opts.fakeOut, fake, { mode: 0o600 });
  fs.mkdirSync(path.dirname(opts.socketPath), { recursive: true, mode: 0o700 });
  try { fs.chmodSync(path.dirname(opts.socketPath), 0o700); } catch { /* already */ }
  try { fs.unlinkSync(opts.socketPath); } catch { /* absent */ }
  process.umask(0o177);
  let envMarked = false;
  function markEnvFail() {
    if (envMarked || !opts.envFail) return;
    envMarked = true;
    try { fs.writeFileSync(opts.envFail, '1\n', { mode: 0o600 }); } catch { /* host signal best effort */ }
  }

  const upstream = upstreamForService(service, opts.upstream);
  const transport = upstream.protocol === 'https:' ? https : http;
  // An https upstream (a remote endpoint) is always certificate-verified: the option is
  // set explicitly so an ambient NODE_TLS_REJECT_UNAUTHORIZED=0 in the caller's
  // environment cannot turn the proxy's one outbound connection into an unverified one.
  // The proxy never follows an upstream redirect (the response is relayed without its
  // location header), so the sandbox can only ever reach this one endpoint.
  const tlsVerify = upstream.protocol === 'https:' ? { rejectUnauthorized: true } : {};
  const parent = process.ppid;

  const server = http.createServer((req, res) => {
    const rawUrl = req.url || '';
    const urlPath = rawUrl.split('?')[0];
    const exact = `${req.method} ${urlPath}`;
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on('data', (c) => {
      size += c.length;
      if (rejected) return;
      if (size > MAX_BODY) {
        rejected = true;
        chunks.length = 0;
        res.writeHead(413, { 'content-type': 'text/plain', 'content-length': '0' });
        res.end();
        logLine(req.method, urlPath, 413);
        req.resume();
        return;
      }
      if (!rejected) chunks.push(c);
    });
    req.on('end', () => {
      if (rejected || res.writableEnded) return;
      if ((service !== 'anthropic' && rawUrl !== urlPath) || !ALLOWED.has(exact)) {
        res.writeHead(404);
        res.end();
        logLine(req.method, urlPath, 404);
        return;
      }
      const presented = presentedKey(req);
      if (presented === null || !keysMatch(presented, fake)) {
        res.writeHead(401);
        res.end();
        logLine(req.method, urlPath, 401);
        return;
      }
      const body = Buffer.concat(chunks);
      const headers = forwardHeaders(req, real, urlPath, service);
      if (body.length) headers['content-length'] = String(body.length);
      let settled = false;
      function failTransport() {
        if (settled) return;
        settled = true;
        markEnvFail();
        const msg = Buffer.from('upstream unreachable');
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'text/plain', 'content-length': String(msg.length) });
          if (!res.writableEnded) res.end(msg);
        } else if (!res.writableEnded) {
          res.destroy();
        }
        logLine(req.method, urlPath, 502);
      }
      const ureq = transport.request({
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
        path: `${upstream.pathname.replace(/\/$/, '')}${service === 'anthropic' ? rawUrl : urlPath}`,
        method: req.method,
        headers,
        ...tlsVerify,
      }, (ures) => {
        const status = ures.statusCode || 502;
        ures.on('error', failTransport);
        ures.on('aborted', failTransport);
        if (status >= 200 && status < 300) {
          const outHeaders = { ...ures.headers };
          for (const [name, value] of Object.entries(outHeaders)) {
            const flat = Array.isArray(value) ? value.join(',') : String(value ?? '');
            if (real && flat.includes(real)) delete outHeaders[name];
          }
          delete outHeaders['transfer-encoding'];
          res.writeHead(status, outHeaders);
          ures.on('data', (c) => { if (!res.writableEnded) res.write(c); });
          ures.on('end', () => {
            if (settled) return;
            settled = true;
            res.end();
            logLine(req.method, urlPath, status);
          });
          ures.on('close', () => { if (!settled) failTransport(); });
          return;
        }
        if (encodedError(ures.headers)) {
          ures.resume();
          ures.on('end', () => {
            if (settled) return;
            settled = true;
            res.writeHead(status, { 'content-type': 'text/plain', 'content-length': String(FIXED_ERROR.length) });
            res.end(FIXED_ERROR);
            logLine(req.method, urlPath, status);
          });
          ures.on('close', () => { if (!settled) failTransport(); });
          return;
        }
        const errChunks = [];
        ures.on('data', (c) => errChunks.push(c));
        ures.on('end', () => {
          if (settled) return;
          settled = true;
          const cleaned = redact(Buffer.concat(errChunks), real);
          const ct = sanitizeContentType(ures.headers['content-type'], real);
          res.writeHead(status, { 'content-type': ct, 'content-length': String(cleaned.length) });
          res.end(cleaned);
          logLine(req.method, urlPath, status);
        });
        ures.on('close', () => { if (!settled) failTransport(); });
      });
      ureq.on('error', failTransport);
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

  server.on('error', (e) => { markEnvFail(); fail(`server error: ${e.message}`, 2); });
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
        pres.on('error', () => { if (!res.writableEnded) res.destroy(); });
        pres.on('aborted', () => { if (!res.writableEnded) res.destroy(); });
        pres.on('close', () => { if (!pres.complete && !res.writableEnded) res.destroy(); });
        pres.pipe(res);
      });
      preq.on('error', () => {
        if (res.headersSent) {
          if (!res.writableEnded) res.destroy();
        } else {
          res.writeHead(502, { 'content-type': 'text/plain' });
          if (!res.writableEnded) res.end();
        }
      });
      req.on('aborted', () => preq.destroy());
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
  const envFail = arg('--env-fail');
  const home = arg('--home') || process.env.HOME || '';
  const service = arg('--service') || 'opencode';
  if (!['opencode', 'anthropic'].includes(service)) fail('unknown --service', 2);
  const noAuth = process.argv.includes('--no-auth');
  const keyFile = arg('--key-file');
  // Anthropic: no home-derived opencode login file, ever. Explicit key file
  // or stdin only (or --no-auth, handled by serve).
  const authFile = service === 'anthropic' || noAuth || keyFile || process.env.EXAM_KEY_PROXY_KEY_STDIN === '1'
    ? ''
    : (arg('--auth-file') || (home ? authPathFromHome(home) : ''));
  serve({
    socketPath, fakeOut, authFile, envFail, service, noAuth, keyFile,
    upstream: arg('--upstream'),
  });
} else if (cmd === 'bridge') {
  const socketPath = arg('--socket');
  const port = Number(arg('--port') || 41999);
  if (!socketPath) fail('bridge needs --socket', 2);
  bridge(socketPath, port);
} else if (cmd === 'preflight') {
  const home = arg('--home') || process.env.HOME || '';
  const service = arg('--service') || 'opencode';
  if (process.argv.includes('--no-auth')) process.exit(0);
  const keyFile = arg('--key-file');
  const authFile = service === 'anthropic' || keyFile || process.env.EXAM_KEY_PROXY_KEY_STDIN === '1'
    ? ''
    : (arg('--auth-file') || (home ? authPathFromHome(home) : ''));
  const real = keyFile ? readKeyFile(keyFile) : readRealKey(authFile, service);
  if (!real) {
    fail(service === 'anthropic'
      ? 'no anthropic credential (--no-auth not set)'
      : 'no opencode credential (OPENCODE_API_KEY or opencode-go login entry)', 2);
  }
  process.exit(0);
} else {
  fail('usage: exam-key-proxy.js serve|bridge|preflight', 2);
}
