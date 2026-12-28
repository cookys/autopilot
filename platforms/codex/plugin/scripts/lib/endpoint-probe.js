#!/usr/bin/env node
'use strict';
// endpoint-probe.js — the pre-dispatch probe of a named local endpoint (--endpoint <name>).
//
// One GET <base>/models with a 2 second total budget, before any worker or worktree is opened, so a
// host that is gone costs 2 seconds, not the worker's connect timeout. Node built-ins only; the token
// is read from the env var the resolver names — or from the token FILE it names when that env var
// yields nothing — and is never printed.
//
//   node scripts/lib/endpoint-probe.js --endpoint <name> --model <id> [--timeout-ms 2000]
//
// Prints one JSON line: {endpoint, decision, class, status, ms, reason, url_host}.
//   decision ok            200 and the model id is listed
//   decision unreachable   no answer in time, refused, other non-200, 200 without the model id
//                          (class endpoint_unreachable), or 401/403 on a keyless probe that
//                          already carried x-lane (class endpoint_auth_refused: the gateway
//                          refused the lane identity, not reachability; the formal call fails the same way)
//   decision busy          503 or 429 (class endpoint_busy)
//   decision inconclusive  other 401/403 (key-carrying probe, or no x-lane): the probe cannot
//                          tell, the worker run classifies auth itself
//   decision skipped       TLS endpoints (hosted vendors, /models not part of their contract),
//                          or an endpoint the resolver does not call ready
// Exit 0 always when it printed a line; 2 on a usage error.
//
// The base is resolved like the other adapters: a trailing /v1 is kept, otherwise /v1 is added,
// then /models.

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// Parent dispatch holds DISPATCH_NOTE_FIFO open and, on this write, calls
// note_first_gateway_request before it acks. That is the moment just before the
// GET /models bytes leave. No fifos (consult, review, direct tests): no note.
function armFirstRequestNote() {
  const note = process.env.DISPATCH_NOTE_FIFO;
  const ack = process.env.DISPATCH_ACK_FIFO;
  if (!note || !ack || process.env.FIRST_GATEWAY_REQUEST_NOTED === '1') return;
  fs.writeFileSync(note, '1\n');
  fs.readFileSync(ack);
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function modelsUrl(base) {
  const clean = String(base).replace(/\/+$/, '');
  return clean.endsWith('/v1') ? `${clean}/models` : `${clean}/v1/models`;
}

function listedModels(body) {
  let doc;
  try { doc = JSON.parse(body); } catch { return null; }
  const rows = doc && Array.isArray(doc.data) ? doc.data : (doc && Array.isArray(doc.models) ? doc.models : null);
  if (!rows) return null;
  const ids = [];
  for (const row of rows) {
    if (typeof row === 'string') ids.push(row);
    else if (row && typeof row === 'object') {
      for (const k of ['id', 'name', 'model']) if (typeof row[k] === 'string') ids.push(row[k]);
    }
  }
  return ids;
}

function done(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
}

const endpoint = arg('endpoint');
const model = arg('model');
const strict = process.argv.includes('--strict-model');
const budget = Number(arg('timeout-ms') || 2000);
if (!endpoint || !model || !Number.isFinite(budget) || budget <= 0) {
  process.stderr.write('endpoint-probe: --endpoint and --model are required\n');
  process.exit(2);
}
const base = { endpoint, decision: 'skipped', class: '', status: null, ms: 0, reason: '', url_host: '' };

let resolved;
try {
  resolved = JSON.parse(execFileSync(path.join(__dirname, '..', 'resolve-endpoint.sh'), [endpoint], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
} catch (_error) {
  done({ ...base, reason: 'endpoint not ready (resolver)' });
}
if (!resolved || resolved.ready !== true || !resolved.base_url) done({ ...base, reason: 'endpoint not ready (resolver)' });
if (resolved.transport_security === 'tls') done({ ...base, reason: 'tls endpoint: probe skipped' });

const url = new URL(modelsUrl(resolved.base_url));
// The token: the env var the resolver names first; when that yields nothing and the resolver
// names a token FILE instead, the file's content (trimmed) is the token. Never printed, never
// logged — it only ever rides the request headers below.
let token = resolved.token_env ? (process.env[resolved.token_env] || '') : '';
if (!token && resolved.token_file) {
  try { token = fs.readFileSync(resolved.token_file, 'utf8').trim(); } catch { token = ''; }
}
const started = Date.now();
const result = (decision, cls, status, reason) => ({
  ...base, decision, class: cls, status, ms: Date.now() - started, reason, url_host: url.host,
});

const lib = url.protocol === 'https:' ? https : http;
const headers = { accept: 'application/json' };
if (token) { headers.authorization = `Bearer ${token}`; headers['x-api-key'] = token; }
// x-lane rides exactly like the formal call's header (Fleet-Task
// 01MAKTWEPZ85GNT0Z1P04M7VP0): the gateway answers 401 without it, and an
// inconclusive 401 would let an unusable seat through. Value order: PROBE_LANE
// (the caller's already-resolved LOCAL_LANE, passed by endpoint-probe.sh)
// verbatim, then local-impl-slot's shared probeLaneValue judgment (in-code
// no_token roster records, then published pool rows), then the published-local
// check that carried x-lane before this fix — either judgment true sends the
// header, so not one case that carried x-lane before loses it; a name in
// neither stays unmarked.
let lane = process.env.PROBE_LANE || '';
if (!lane) {
  try { lane = require('./local-impl-slot').probeLaneValue(endpoint, process.env) || ''; } catch { lane = ''; }
}
try {
  if (!lane) {
    const publishedLocal = require('./published-local');
    if (publishedLocal.isPublishedLocalEndpoint(endpoint, resolved.base_url, { env: process.env })) {
      lane = publishedLocal.seatLaneValue(process.env);
    }
  }
} catch { /* unpublished / unreadable pool: no marking */ }
// The gateway 401s an uppercase x-lane, so the probe sends it lowercased like
// the formal dispatch (resolve_local_lane) does.
if (lane) headers['x-lane'] = lane.toLowerCase();
const sentLane = Boolean(lane);
const req = lib.request(url, { method: 'GET', headers }, (res) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('error', (e) => done(result('unreachable', 'endpoint_unreachable', res.statusCode, `read error: ${e.code || e.message}`)));
  res.on('end', () => {
    const code = res.statusCode;
    // A 3xx is never followed: the redirect target is a different endpoint,
    // and this probe must not leak the request there.
    if (code >= 300 && code < 400) done(result('unreachable', 'endpoint_unreachable', code, `HTTP ${code} redirect not followed`));
    if (code === 503 || code === 429) {
      const retry = res.headers['retry-after'];
      done(result('busy', 'endpoint_busy', code, `HTTP ${code}${retry ? ` retry-after ${retry}` : ''}`));
    }
    if (code === 401 || code === 403) {
      // Lane auth refused a keyless request that already carried x-lane: the
      // formal call would send the same header set and fail the same way, so
      // the seat is unusable now (unreachable, the existing stop-or-switch
      // path), not inconclusive. A key-carrying probe keeps inconclusive —
      // the worker run classifies auth itself.
      if (sentLane && !token) done(result('unreachable', 'endpoint_auth_refused', code, `HTTP ${code} with x-lane on a no-token endpoint`));
      done(result('inconclusive', '', code, `HTTP ${code}: probe cannot tell`));
    }
    if (code !== 200) done(result('unreachable', 'endpoint_unreachable', code, `HTTP ${code} from /models`));
    const ids = listedModels(Buffer.concat(chunks).toString('utf8'));
    if (ids === null) done(result('unreachable', 'endpoint_unreachable', code, '200 but /models is not a model list'));
    if (ids.length === 0) done(result('unreachable', 'endpoint_unreachable', code, '/models lists no model'));
    // Reachability only (PM 01M9FJKVD9 #11). --strict-model (an explicit --model)
    // keeps the caller id. An unpinned caller may adopt the first served id.
    if (!ids.includes(model)) {
      if (strict) {
        done(result('ok', '', code, `model ${model} is not listed; request goes to the gateway as-is`));
        return; // strict-model keeps the caller id
      }
      done({ ...result('ok', '', code, `model ${model} is not listed; served ${ids[0]}`), served_model: ids[0] });
    }
    done(result('ok', '', code, ''));
  });
});
req.on('error', (e) => done(result('unreachable', 'endpoint_unreachable', null, `${e.code || e.message}`)));
setTimeout(() => {
  req.destroy();
  done(result('unreachable', 'endpoint_unreachable', null, `no answer within ${budget} ms`));
}, budget).unref();
armFirstRequestNote();
req.end();
