'use strict';
// no-redirect-relay.js — per-dispatch loopback relay for cc-shim named endpoints.
//
// Listens on 127.0.0.1:<random>, forwards every request to one fixed upstream
// address supplied at startup, and never follows redirects. Any 3xx from the
// upstream is refused with 502, its Location header is not forwarded, and the
// state file gets one "redirect_refused <status>" line; every later request
// gets 502 without contacting the upstream. Headers/body are streamed through
// and never logged. Upstream address comes from AUTOPILOT_NO_REDIRECT_UPSTREAM_URL
// (or the first stdin line); state path comes from --state <path>. The process
// exits by itself when its parent shell ends.
//
// --backend-file <path> (Fleet-Task 01MAY3M5MHDSBVBNB6X6K65ZMS): additionally record
// WHICH backend answered. A local gateway can name a stand-in behind the requested
// model, and the response header x-backend is the only trustworthy signal (served_model
// comes from the executor's own transcript and cannot be trusted). One line per
// INFERENCE response (POST .../messages): "x_backend <value>" when the header was
// present, "x_backend missing" when it was not. Only that header value is written —
// never a key, never an authorization header, never a body. Auxiliary requests the CLI
// makes around the call (GET /v1/models, POST .../messages/count_tokens, health) are
// not routed to a model backend, so the gateway does not stamp x-backend on them;
// recording their missing header as evidence would poison every dispatch that made
// one (Fleet-Task 01MB240NK9SYNX67G9RV28281Y: real backends qwen4-35-a3b_A /
// glimmer-cuda were recorded, yet x_backend_missing refused both reviews).
// Absent the flag the relay behaves exactly as before, so existing callers are unchanged.

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');

function parseArgs(argv) {
  let statePath = '';
  let backendPath = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--state' && i + 1 < argv.length) statePath = argv[++i];
    else if (a.startsWith('--state=')) statePath = a.slice('--state='.length);
    else if (a === '--backend-file' && i + 1 < argv.length) backendPath = argv[++i];
    else if (a.startsWith('--backend-file=')) backendPath = a.slice('--backend-file='.length);
    else if (!a.startsWith('-') && !statePath) statePath = a;
  }
  return { statePath, backendPath };
}

// Sanitize one x-backend header value for the record file. Visible ASCII only, whitespace
// collapsed — nothing else may ride along, and the value must stay on one line.
// NO length cap: a cap applied here cuts the tail off the recorded value, so a stand-in whose
// marker sits past the cut is recorded as a clean backend and the gate that exists to catch the
// substitution reads it as valid. The transport already bounds a header, and the reader matches
// the stand-in anywhere in the value. Returns '' when nothing usable remains.
function sanitizeBackendValue(raw) {
  const s = String(raw == null ? '' : raw).replace(/[\r\n\t]/g, ' ').trim();
  if (!s) return '';
  const clean = s.replace(/[^\x21-\x7e]/g, '');
  return clean || '';
}

// Only a model-answering request can be served by a stand-in, so only it is
// evidence about which backend answered. POST .../messages is the inference call;
// .../messages/count_tokens is a token estimate, and listings/health checks never
// touch a backend — none of them carries x-backend, and none of them may write a
// "missing" line that disqualifies the inference responses around them.
function isInferenceRequest(req) {
  if (!req || req.method !== 'POST' || typeof req.url !== 'string') return false;
  let pathname;
  try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch { return false; }
  return pathname.endsWith('/messages') && !pathname.endsWith('/messages/count_tokens');
}

function recordBackend(backendPath, req, responseHeaders) {
  if (!backendPath || !isInferenceRequest(req)) return;
  const value = sanitizeBackendValue(responseHeaders && responseHeaders['x-backend']);
  // One line per response so a caller can see disagreement between requests.
  const line = value ? `x_backend ${value}\n` : 'x_backend missing\n';
  try { fs.appendFileSync(backendPath, line); } catch {}
}

function readUpstreamFromStdin() {
  return new Promise((resolve) => {
    let buf = '';
    const stdin = process.stdin;
    stdin.setEncoding('utf8');
    const finish = (value) => { stdin.removeAllListeners('data'); stdin.removeAllListeners('end'); resolve(value); };
    stdin.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl !== -1) finish(buf.slice(0, nl).trim());
    });
    stdin.on('end', () => finish(buf.trim()));
    stdin.on('error', () => finish(''));
  });
}

async function upstreamFromEnvOrStdin() {
  const fromEnv = String(process.env.AUTOPILOT_NO_REDIRECT_UPSTREAM_URL || '').trim();
  if (fromEnv) return fromEnv;
  return readUpstreamFromStdin();
}

function joinPath(basePath, requestUrl) {
  let raw = typeof requestUrl === 'string' ? requestUrl : '/';
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      raw = `${parsed.pathname}${parsed.search}`;
    } catch {
      raw = '/';
    }
  }
  if (!raw.startsWith('/')) raw = `/${raw}`;
  let prefix = basePath || '/';
  prefix = prefix.replace(/\/+$/, '');
  return prefix ? `${prefix}${raw}` : raw;
}

function shortRefusal(status) {
  return JSON.stringify({ error: 'gateway_redirect_refused', status });
}

async function main() {
  const { statePath, backendPath } = parseArgs(process.argv.slice(2));
  if (!statePath) {
    process.stderr.write('no-redirect-relay: missing --state\n');
    process.exit(2);
  }
  const upstreamRaw = await upstreamFromEnvOrStdin();
  let base;
  try {
    base = new URL(upstreamRaw);
  } catch {
    process.stderr.write('no-redirect-relay: invalid upstream address\n');
    process.exit(2);
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    process.stderr.write('no-redirect-relay: unsupported upstream protocol\n');
    process.exit(2);
  }
  const transport = base.protocol === 'https:' ? https : http;
  const upstreamPort = base.port || (base.protocol === 'https:' ? 443 : 80);
  const basePath = base.pathname || '/';
  const upstreamHostHeader = base.host;
  let redirectStatus = 0;

  const server = http.createServer((req, res) => {
    if (redirectStatus) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(shortRefusal(redirectStatus));
      req.resume();
      return;
    }
    const headers = Object.assign({}, req.headers);
    if (upstreamHostHeader) headers.host = upstreamHostHeader;
    let upReq;
    let upRes;
    try {
      upReq = transport.request({
        protocol: base.protocol,
        hostname: base.hostname,
        port: upstreamPort,
        method: req.method,
        path: joinPath(basePath, req.url),
        headers,
      }, (response) => {
        upRes = response;
        const status = response.statusCode || 0;
        if (status >= 300 && status <= 399) {
          const refusedStatus = redirectStatus || status;
          if (!redirectStatus) {
            redirectStatus = status;
            try { fs.appendFileSync(statePath, `redirect_refused ${status}\n`); } catch {}
          }
          response.destroy();
          upReq.destroy();
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end(shortRefusal(refusedStatus));
          } else {
            res.destroy();
          }
          return;
        }
        recordBackend(backendPath, req, response.headers);
        res.writeHead(status, response.headers);
        res.flushHeaders();
        response.pipe(res);
        response.on('error', () => { if (!res.writableEnded) res.destroy(); });
        res.on('close', () => {
          if (!res.writableEnded) {
            response.destroy();
            upReq.destroy();
          }
        });
      });
    } catch {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'relay_upstream_error' }));
      } else {
        res.destroy();
      }
      req.resume();
      return;
    }
    upReq.on('error', () => {
      if (res.writableEnded || res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'relay_upstream_error' }));
      } else {
        res.destroy();
      }
    });
    req.on('error', () => upReq.destroy());
    req.on('aborted', () => {
      upReq.destroy();
      if (upRes) upRes.destroy();
    });
    req.on('close', () => {
      if (!req.complete) {
        upReq.destroy();
        if (upRes) upRes.destroy();
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        upReq.destroy();
        if (upRes) upRes.destroy();
      }
    });
    req.pipe(upReq);
  });

  server.on('clientError', (_err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
  });
  server.on('error', () => process.exit(1));

  const procFields = (pid) => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.replace(/^.*\) /, '').split(' ');
    } catch {
      return null;
    }
  };
  const procStart = (pid) => {
    const fields = procFields(pid);
    return fields ? (fields[19] || null) : null;
  };
  const procState = (pid) => {
    const fields = procFields(pid);
    return fields ? (fields[0] || null) : null;
  };
  const parentPid = process.ppid;
  const parentStart = parentPid > 1 ? procStart(parentPid) : null;
  const shutdown = () => {
    clearInterval(parentWatch);
    try { server.close(); } catch {}
    process.exit(0);
  };
  const parentWatch = setInterval(() => {
    if (parentPid <= 1) { shutdown(); return; }
    // A dead parent leaves us reparented; its pid may still exist as a zombie,
    // so compare our live ppid first before trusting the starttime probe.
    if (process.ppid !== parentPid) { shutdown(); return; }
    const state = procState(parentPid);
    if (state === null || state === 'Z' || state === 'X' || state === 'x') { shutdown(); return; }
    if (parentStart) {
      const current = procStart(parentPid);
      if (current === null || current !== parentStart) shutdown();
      return;
    }
    try { process.kill(parentPid, 0); } catch { shutdown(); }
  }, 500);
  parentWatch.unref();
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.stdout.on('error', () => {});

  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    process.stdout.write(`http://127.0.0.1:${address.port}\n`);
  });
}

main().catch(() => process.exit(1));
