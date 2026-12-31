#!/usr/bin/env node
'use strict';
// local-impl-slot.js — free-slot and context-fit decision for the implicit local implementer.
// operator via PM 01M7XHF4. Prints one JSON line:
//   {"choose":true,"local_slots":{...}} or {"choose":false,"reason":"...","detail":"...","local_slots":...}
// Cloud fallback reasons: no_free_slot | draining | context_too_large | local_ctx_over.
// A failed slot query falls back to cloud (slot_query_failed:*). It does not stop the dispatch.
// Config: local_slots_cmd, local_slots_url, local_context_bytes, local_context_tokens and
// local_output_reserve_tokens via configPath.
// AUTOPILOT_LOCAL_SLOTS_CMD, including an empty string, replaces the config command.
// AUTOPILOT_LOCAL_SLOTS_URL, including an empty string, replaces config local_slots_url.
// No command: HTTP GET <origin>/v1/local/slots (origin from qwen_local), 2s, carrying the
// endpoint's key (Bearer + x-api-key) — the key-carrying read is primary so an auth-gated
// gateway answers it (PM ruling 01MB32HSAFDVT5KP5W6M9Y79KF (B); the key value never leaves
// the process).
// Tokenless plaintext-private endpoints use GET /v1/models for health, rotating across healthy endpoints via the shared round-robin state file.
// Token-backed endpoints acquire a gateway lease.
// --switch-engine --model <id> --endpoint <ep> [--size S|M|...]: free-slot pre-check for an
// explicitly named local engine (Fleet-Task 01MAQ031YN7KN6CV80WHQQY7DN). Prints one JSON line:
//   {"switch":true,"from":{model,endpoint},"to":{model,endpoint,sandbox,family},"free":N,"slots":{...}}
// or {"switch":false,"from":{...},"to":null,"detail":"named_free|slot_query_failed|all_full|named_unresolved"}.
// Local engines only; the slot query is the existing /v1/local/slots (or AUTOPILOT_LOCAL_SLOTS_CMD);
// a failed query or an all-full chain keeps the named engine. The chain order lives in
// routing-table.json local_first.switch_order, M/L/XL never fall onto a3b.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { configPath } = require('./config-path');

const MAX_FILE_CONTEXT_BYTES = 120000;
const DEFAULT_BYTES = 400000;
const DEFAULT_CONTEXT_TOKENS = 262144;
const DEFAULT_OUTPUT_RESERVE_TOKENS = 32000;
const HTTP_TIMEOUT_MS = 2000;
const FAMILY_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/i;
const LOCAL_FAMILIES = Object.freeze([
  Object.freeze({ family: 'qwen', endpoint: 'qwen_local' }),
  Object.freeze({ family: 'glm', endpoint: 'glm_local' }),
  // Qwen4 35B-A3B (routing-table implementer_engines.qwen4-35b-a3b; PM 01M9F1Y0C6: the same probe must reach it).
  Object.freeze({ family: 'qwen4', endpoint: 'qwen4_35b_local' }),
]);
const DEFAULT_HEALTH_ENDPOINTS = Object.freeze([
  'glm_local',
  ...LOCAL_FAMILIES.map((entry) => entry.endpoint).filter((ep) => ep !== 'glm_local'),
]);

const VALID_SIZES = Object.freeze(['XS', 'S', 'S_compile', 'M', 'L', 'XL']);

// Only a listed size participates in size-based ordering; anything else
// (missing, L/XL, or a typo) behaves exactly as no size was given.
function normalizeSize(value) {
  return VALID_SIZES.includes(value) ? value : undefined;
}

// Alias-aware model match: resolve both names through the routing table's
// implementer-engine alias list (the file's existing matcher), so e.g.
// 'qwen4' and a published 'qwen4-a3b' row are the same engine. Falls back to
// a case-insensitive direct comparison of the row's model / endpoint.
// multiRowEndpoint: the row sits on an endpoint that carries 2+ published
// rows — then ONLY the row's own model / aliases count: the endpoint name is
// shared by every row on it, so the roster path below would pull EVERY row on
// a shared gateway into the size order via the endpoint's engine entry
// (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH).
function modelMatchesWanted(row, wanted, multiRowEndpoint = false) {
  if (!row || !wanted) return false;
  if (multiRowEndpoint) {
    return [row.model, ...(Array.isArray(row.aliases) ? row.aliases : [])].some(
      (v) => typeof v === 'string' && v.toLowerCase() === String(wanted).toLowerCase());
  }
  const direct = [row.model, row.endpoint].some(
    (v) => typeof v === 'string' && v.toLowerCase() === String(wanted).toLowerCase());
  if (direct) return true;
  try {
    const rt = require('./routing-table');
    const wantedEntry = rt.findImplementerEngine(wanted);
    if (!wantedEntry) return false;
    return [row.model, row.endpoint].some((v) => v && rt.findImplementerEngine(v) === wantedEntry);
  } catch { return false; }
}

// Stable size reorder of the published list: rows whose model matches the
// size's order move to the front in wanted-list order (stable within a
// wanted entry); all other rows keep their published rank order. No size or
// no order for it leaves the list untouched.
function reorderBySize(publishedOrder, size, orderMap) {
  const wanted = normalizeSize(size) && orderMap && typeof orderMap === 'object'
    ? (orderMap[normalizeSize(size)] || (normalizeSize(size) === 'S_compile' ? orderMap.S : null)) : null;
  if (!Array.isArray(wanted) || !wanted.length || !publishedOrder.length) return publishedOrder;
  // A row on an endpoint carrying 2+ published rows matches the size order by
  // its own model / aliases only, never through the shared endpoint name
  // (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH).
  const perEndpoint = new Map();
  for (const row of publishedOrder) perEndpoint.set(row.endpoint, (perEndpoint.get(row.endpoint) || 0) + 1);
  const matched = [];
  const rest = [];
  for (const row of publishedOrder) {
    const idx = wanted.findIndex((w) => modelMatchesWanted(row, w, (perEndpoint.get(row.endpoint) || 0) > 1));
    if (idx >= 0) matched.push({ row, idx });
    else rest.push(row);
  }
  matched.sort((a, b) => a.idx - b.idx); // Array.prototype.sort is stable
  return [...matched.map((m) => m.row), ...rest];
}

function childEnv(env) {
  const result = { ...process.env, ...env };
  delete result.AUTOPILOT_TOKEN_SEAT;
  return result;
}

// AUTOPILOT_LOCAL_MODEL_ALLOW (comma-separated, set by redo-dispatch from
// dispatch.redo_models): exact, case-insensitive model-name match. Unset/empty = no limit;
// a candidate with no model name is not in the list.
function parseModelAllowlist(env) {
  const raw = env && typeof env.AUTOPILOT_LOCAL_MODEL_ALLOW === 'string' ? env.AUTOPILOT_LOCAL_MODEL_ALLOW : '';
  const list = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return list.length ? new Set(list) : null;
}
function modelInAllowlist(allow, model) {
  return !!allow && typeof model === 'string' && allow.has(model.toLowerCase());
}

function readConfig(env) {
  const file = configPath({ env });
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function scopePaths(promptFile) {
  let text = '';
  try { text = fs.readFileSync(promptFile, 'utf8'); } catch { return []; }
  const lines = text.split(/\n/, 8).map((l) => l.replace(/\r$/, ''));
  const re = /(?:^|\|)[ \t]*Scope:[ \t]*([^|]*)/gi;
  const out = [];
  for (const line of lines) {
    for (const m of line.matchAll(re)) {
      for (const part of m[1].split(/[,\n]/)) {
        const p = part.trim();
        if (p) out.push(p);
      }
    }
  }
  return out;
}

function contextBytes(promptFile, cwd) {
  let n = 0;
  try { n += fs.statSync(promptFile).size; } catch { /* missing prompt is zero */ }
  for (const rel of scopePaths(promptFile)) {
    const target = path.isAbsolute(rel) ? rel : path.resolve(cwd, rel);
    try { n += Math.min(fs.statSync(target).size, MAX_FILE_CONTEXT_BYTES); } catch { /* absent scope file counts 0 */ }
  }
  return n;
}

function estimateLocalContext(promptFile, cwd) {
  let prompt = '';
  let promptBytes = 0;
  try {
    const data = fs.readFileSync(promptFile);
    prompt = data.toString('utf8');
    promptBytes = data.length;
  } catch { /* missing prompt is zero */ }
  const files = new Map();
  const candidates = prompt.match(/[^\s`"'<>()[\]{}|,;]+/g) || [];
  const directories = new Set();
  const bareNames = new Set();
  for (let candidate of candidates) {
    candidate = candidate.replace(/^[`"']+|[`"'.,;!?]+$/g, '');
    const match = candidate.match(/^(.+\/[^/]+\.[A-Za-z0-9]+)(?::\d+(?::\d+)?)?$/);
    if (!match) {
      if (/^[^/]+\.[A-Za-z0-9]+$/.test(candidate)) bareNames.add(candidate);
      else if (candidate.includes('/')) directories.add(candidate.replace(/^\.\//, '').replace(/\/$/, ''));
      continue;
    }
    const rel = match[1].replace(/^\.\//, '');
    if (path.isAbsolute(rel)) continue;
    const target = path.resolve(cwd, rel);
    const relative = path.relative(path.resolve(cwd), target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
    try {
      const stat = fs.statSync(target);
      if (stat.isFile()) files.set(relative, { path: relative, bytes: Math.min(stat.size, MAX_FILE_CONTEXT_BYTES) });
    } catch { /* missing references do not contribute */ }
  }
  // Resolve a basename only when the prompt also names one directory that contains it.
  // This handles prose such as "mods/live ... live.test.ts" without searching the tree.
  for (const basename of bareNames) {
    const matches = [];
    for (const directory of directories) {
      const rel = path.join(directory, basename);
      const target = path.resolve(cwd, rel);
      const relative = path.relative(path.resolve(cwd), target);
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
      try { if (fs.statSync(target).isFile()) matches.push(relative); } catch { /* absent pair */ }
    }
    if (matches.length === 1) {
      const target = path.resolve(cwd, matches[0]);
      files.set(matches[0], { path: matches[0], bytes: Math.min(fs.statSync(target).size, MAX_FILE_CONTEXT_BYTES) });
    }
  }
  const ordered = [...files.values()].sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  const totalBytes = promptBytes + ordered.reduce((sum, file) => sum + file.bytes, 0);
  return { est_tokens: Math.ceil(totalBytes / 3.5), total_bytes: totalBytes, files: ordered.slice(0, 5) };
}

// endpointFileMeta: the non-secret _MODEL and _TRANSPORT of one endpoint. resolve-endpoint.sh
// loads the endpoints env file in its own child process, so the caller's env alone misses keys
// that live only in that file; load the file into a throwaway copy (existing env wins) and read
// just these two keys. No value from the copy is returned except these two.
function endpointFileMeta(env, endpoint) {
  const up = endpoint.toUpperCase();
  const copy = { ...env };
  const file = env.AUTOPILOT_ENDPOINTS_ENV || path.join(env.HOME || os.homedir(), '.autopilot', 'endpoints.env');
  try {
    const loaded = require('./load-endpoints-env').loadEndpointsEnv({ path: file, env: copy, warn: () => {} });
    if (loaded && loaded.rejected && loaded.endpointSource === 'managed') {
      return { model: '', transport: '', rejected: true, error: loaded.error || loaded.reason || 'endpoints_env_rejected' };
    }
  } catch { /* unreadable file: env only */ }
  return { model: copy[`AUTOPILOT_ENDPOINT_${up}_MODEL`] || '', transport: copy[`AUTOPILOT_ENDPOINT_${up}_TRANSPORT`] || '' };
}

function endpointInfo(env, endpoint = 'qwen_local') {
  const r = spawnSync('bash', [path.join(__dirname, '..', 'resolve-endpoint.sh'), endpoint], {
    env: childEnv(env), encoding: 'utf8', timeout: 15000,
  });
  const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('{'));
  if (!line) return { ready: false, baseUrl: '', tokenEnv: '' };
  try {
    const o = JSON.parse(line);
    const meta = endpointFileMeta(env, endpoint);
    if (meta.rejected) return { ready: false, baseUrl: '', tokenEnv: '', rejected: true, error: meta.error };
    // Default model precedence: explicit _MODEL (env / endpoints file) > the registry's
    // first expected_model for this endpoint > family token. The registry order is the
    // endpoint's own declaration of which served id to prefer, so a gateway that still
    // lists a drained legacy alias first in /v1/models does not make the probe send it
    // (probeLocalHealth keeps the configured id when listed). Unreadable registry: fall
    // back to the family token, exactly as before.
    let registryModel = '';
    try {
      const doc = require('./local-model-names').load();
      const list = doc && doc.endpoint_meta && doc.endpoint_meta[endpoint] && doc.endpoint_meta[endpoint].expected_models;
      if (Array.isArray(list) && typeof list[0] === 'string' && list[0]) registryModel = list[0];
    } catch { /* registry unreadable: family token below */ }
    return { model: meta.model || registryModel || endpoint.replace(/_local$/, ''),
      health: !o.token_present && (o.transport_security === 'plaintext_private' ||
        (o.transport_security === 'loopback' && meta.transport === 'plaintext-private')),
      ready: !!(o && o.ready === true), baseUrl: o && typeof o.base_url === 'string' ? o.base_url : '', tokenEnv: o && typeof o.token_env === 'string' ? o.token_env : '' };
  } catch { return { ready: false, baseUrl: '', tokenEnv: '' }; }
}

function leaseUrl(baseUrl) {
  try { const u = new URL(baseUrl); return `${u.protocol}//${u.host}/v1/local/lease`; } catch { return ''; }
}

function leaseRequest(urlStr, method, token, body, timeoutMs = HTTP_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch { resolve({ error: 'unreachable' }); return; }
    if (!['http:', 'https:'].includes(u.protocol)) { resolve({ error: 'unreachable' }); return; }
    const lib = u.protocol === 'https:' ? require('https') : require('http');
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const req = lib.request({ protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => finish({ error: 'unreachable' }));
    });
    const timer = setTimeout(() => { req.destroy(); finish({ error: 'timeout' }); }, timeoutMs);
    req.on('error', () => finish({ error: 'unreachable' }));
    req.end(body || undefined);
  });
}

async function acquireLocalLease(opts = {}) {
  const env = opts.env || process.env;
  const cfg = opts.cfg || readConfig(env);
  const info = opts.endpoint || endpointInfo(env);
  const base = leaseUrl(info.baseUrl);
  const token = info.tokenEnv && env[info.tokenEnv] ? String(env[info.tokenEnv]) : '';
  const fail = (detail, status = null, reason = 'no_free_slot') => ({ choose: false, reason, detail, local_slots: null,
    local_lease: { id: null, granted: false, status, heartbeats: 0, released: false, detail } });
  if (!info.ready || !base || !token) return fail('lease_query_failed:unconfigured');
  const parsedTtl = Number.parseInt(env.AUTOPILOT_LOCAL_LEASE_TTL_S || '180', 10);
  const ttl = Number.isInteger(parsedTtl) && parsedTtl > 0 ? parsedTtl : 180;
  const body = { model: opts.family || 'qwen', ...(opts.backend ? { backend: opts.backend } : {}), est_context_tokens: 8192, ttl_s: ttl };
  const fleetTask = env.LOCAL_SLOT_FLEET_TASK_RAW !== undefined
    ? String(env.LOCAL_SLOT_FLEET_TASK_RAW).trim()
    : String(env.AUTOPILOT_FLEET_TASK || env.HETERO_FLEET_TASK_ID || '').trim();
  if (!fleetTask || fleetTask === 'none') return fail('fleet_task_missing', null, 'fleet_task_missing');
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(fleetTask)) {
    process.stderr.write(`dispatch-hetero: local slot skipped: Fleet-Task '${fleetTask}' is not a 26-char ULID (gateway requires it); write the full task id in the brief\n`);
    return fail(`fleet_task=${fleetTask}`, null, 'fleet_task_invalid');
  }
  body.fleet_task = fleetTask;
  const res = await leaseRequest(base, 'POST', token, JSON.stringify(body));
  if (res.error) return fail(`lease_query_failed:${res.error}`);
  if (res.status === 429 || res.status === 409) return fail(res.status === 429 ? 'lease_429' : 'lease_409', res.status);
  if (res.status !== 201) {
    let message = '';
    try {
      const doc = JSON.parse(res.body);
      const value = doc && (typeof doc.error === 'string' ? doc.error
        : doc.error && typeof doc.error.message === 'string' ? doc.error.message
          : doc.message || doc.detail);
      if (typeof value === 'string') message = value.slice(0, 200);
    } catch { /* response body may not be JSON */ }
    return fail(`lease_query_failed:http_${Number.isInteger(res.status) ? res.status : 'unknown'}${message ? `:${message}` : ''}`, res.status || null);
  }
  let doc; try { doc = JSON.parse(res.body); } catch { return fail('lease_query_failed:malformed', res.status); }
  if (!doc || typeof doc.lease_id !== 'string' || !doc.lease_id.trim()) return fail('lease_query_failed:malformed', res.status);
  return { choose: true, local_slots: null, local_lease: { id: doc.lease_id, granted: true, status: res.status, heartbeats: 0, released: false, detail: null }, lease_url: base, lease_token_env: info.tokenEnv };
}

function queryFailed(source, why) {
  const detail = `slot_query_failed:${why}`;
  return {
    local: false,
    backend: null,
    free: null,
    fallback: { reason: 'no_free_slot', detail },
    source,
    detail,
  };
}

function normalizeFamilies(families = LOCAL_FAMILIES) {
  const list = Array.isArray(families) && families.length ? families : LOCAL_FAMILIES;
  return list
    .map((entry) => {
      if (typeof entry === 'string') return { family: entry, endpoint: `${entry}_local` };
      if (entry && typeof entry.family === 'string') {
        return {
          family: entry.family,
          endpoint: typeof entry.endpoint === 'string' && entry.endpoint ? entry.endpoint : `${entry.family}_local`,
          match: entry.match instanceof RegExp ? entry.match : undefined,
        };
      }
      return null;
    })
    // A family named twice (built-in list plus a caller's list) keeps its first entry, so rotation never repeats it.
    .filter((entry, i, all) => entry && all.findIndex((e) => e && e.family === entry.family) === i);
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function familyPattern(family) {
  const escaped = escapeRegExp(family);
  const tail = /\d$/.test(family) ? '(?=$|[^a-z0-9])' : '';
  return new RegExp(`(?:^|[^a-z0-9])${escaped}${tail}`, 'i');
}

function modelIdentifiers(ep) {
  if (!ep || typeof ep !== 'object') return [];
  const out = [];
  const models = ep.models;
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    for (const k of Object.keys(models)) out.push(k);
  }
  if (Array.isArray(models)) {
    for (const m of models) {
      if (typeof m === 'string') out.push(m);
      else if (m && typeof m === 'object') {
        const id = m.id || m.name || m.alias;
        if (typeof id === 'string') out.push(id);
      }
    }
  }
  return out;
}

function namesFamily(ep, family, families = LOCAL_FAMILIES) {
  if (!ep || typeof ep !== 'object') return false;
  const name = typeof family === 'string' ? family : family && family.family;
  if (!name) return false;
  const pat = family && family.match instanceof RegExp ? family.match : familyPattern(name);
  const lower = name.toLowerCase();
  const moreSpecific = normalizeFamilies(families)
    .filter((entry) => entry.family.toLowerCase() !== lower && entry.family.toLowerCase().startsWith(lower))
    .map((entry) => entry.match || familyPattern(entry.family));
  const matchesOnlyThis = (id) => pat.test(id) && !moreSpecific.some((other) => other.test(id));
  const models = modelIdentifiers(ep);
  if (models.some(matchesOnlyThis)) return true;
  if (models.some((id) => moreSpecific.some((other) => other.test(id)))) return false;
  return typeof ep.id === 'string' && matchesOnlyThis(ep.id);
}

function integerFree(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

function freeOf(ep) {
  if (Object.prototype.hasOwnProperty.call(ep, 'free_for_caller')) {
    return integerFree(ep.free_for_caller);
  }
  return integerFree(ep.free);
}

function roundRobinFile(env) {
  if (env.AUTOPILOT_LOCAL_SLOT_RR_FILE) return env.AUTOPILOT_LOCAL_SLOT_RR_FILE;
  if (env.XDG_RUNTIME_DIR) return path.join(env.XDG_RUNTIME_DIR, 'autopilot', 'local-slot-rr.json');
  return path.join(os.tmpdir(), `autopilot-${typeof process.getuid === 'function' ? process.getuid() : 'unknown'}`, 'local-slot-rr.json');
}

function previousFamily(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return state && typeof state.family === 'string' && FAMILY_NAME_RE.test(state.family) ? state.family : null;
  } catch { return null; }
}

function recordFamily(file, family) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ family })}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* an unavailable state file behaves like no prior choice */ }
}

function interpretGateway(o, source, env = process.env, families = LOCAL_FAMILIES) {
  const endpoints = Array.isArray(o.endpoints) ? o.endpoints : null;
  if (!endpoints) return null;
  const familyList = normalizeFamilies(families);
  const familyResult = (entry) => {
    const { family, endpoint } = entry;
    const named = endpoints.filter((ep) => namesFamily(ep, entry, familyList));
    const ups = [];
    for (const ep of named) {
      if (ep.state !== 'up') continue;
      const free = freeOf(ep);
      if (free !== null) ups.push({ id: typeof ep.id === 'string' ? ep.id : null, free });
    }
    ups.sort((a, b) => b.free - a.free);
    if (ups.length && ups[0].free > 0) return { local: true, family, endpoint, backend: ups[0].id, free: ups[0].free, fallback: null, source, detail: 'free' };
    if (ups.length) return { local: false, family, backend: ups[0].id, free: 0, fallback: { reason: 'no_free_slot', detail: 'all_full' }, source, detail: 'all_full' };
    if (named.length && named.every((ep) => ep.state === 'draining')) return { local: false, family, backend: null, free: null, fallback: { reason: 'draining', detail: 'draining' }, source, detail: 'draining' };
    return null;
  };
  const results = familyList.map((entry) => familyResult(entry));
  const available = results.filter((result) => result && result.local);
  if (available.length > 1) {
    const maxFree = Math.max(...available.map((result) => result.free));
    const top = available.filter((result) => result.free === maxFree);
    if (top.length === 1) {
      const selected = top[0];
      selected.pick_reason = 'more_free';
      return selected;
    }
    const file = roundRobinFile(env);
    const topFamilies = new Set(top.map((result) => result.family));
    const rotated = rotateByPrevious(familyList, previousFamily(file), (entry) => entry.family);
    const nextEntry = rotated.find((entry) => topFamilies.has(entry.family));
    const selected = top.find((result) => result.family === (nextEntry ? nextEntry.family : top[0].family)) || top[0];
    selected.pick_reason = 'tie_round_robin';
    recordFamily(file, selected.family);
    return selected;
  }
  if (available.length === 1) {
    const selected = available[0];
    selected.pick_reason = 'only_free';
    const primary = results[0];
    if (primary && primary.family !== selected.family && primary.fallback) {
      selected.local_fallback_from = { family: primary.family, reason: primary.fallback.reason };
    }
    recordFamily(roundRobinFile(env), selected.family);
    return selected;
  }
  const firstFallback = results.find((result) => result && result.fallback);
  if (firstFallback) return firstFallback;
  return queryFailed(source, 'no_backend');
}

function interpretPayload(o, source, env = process.env, families = LOCAL_FAMILIES) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  if (Array.isArray(o.endpoints) || Array.isArray(o.models)) return interpretGateway(o, source, env, families);
  const free = o.free;
  if (typeof free === 'number' && Number.isInteger(free) && typeof o.draining === 'boolean') {
    if (o.draining) {
      return {
        local: false,
        backend: null,
        free,
        fallback: { reason: 'draining', detail: 'draining' },
        source,
        detail: 'draining',
      };
    }
    if (free > 0) {
      return { local: true, backend: null, free, fallback: null, source, detail: 'free' };
    }
    return {
      local: false,
      backend: null,
      free: 0,
      fallback: { reason: 'no_free_slot', detail: 'all_full' },
      source,
      detail: 'all_full',
    };
  }
  return null;
}

// Raw /v1/local/slots read through AUTOPILOT_LOCAL_SLOTS_CMD. Returns the parsed
// payload wrapped as { doc } or an error as { error } — never a bare doc, so a
// payload that itself carries an `error` field cannot read as a fetch failure.
function runSlotsCmd(cmd, env) {
  const r = spawnSync('timeout', ['--signal=KILL', '3', 'bash', '-c', cmd], {
    env: childEnv(env), encoding: 'utf8', timeout: 5000,
  });
  if (r.error || r.signal || r.status === 124 || r.status === 137 || r.status == null) return { error: 'timeout' };
  if (r.status !== 0) return { error: 'unreachable' };
  const line = String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).find((s) => s.startsWith('{'));
  if (!line) return { error: 'malformed' };
  let o;
  try { o = JSON.parse(line); } catch { return { error: 'malformed' }; }
  return { doc: o };
}

function slotsFromCmd(cmd, env, families = LOCAL_FAMILIES) {
  const run = runSlotsCmd(cmd, env);
  if (run.error) return queryFailed('cmd', run.error);
  return interpretPayload(run.doc, 'cmd', env, families) || queryFailed('cmd', 'malformed');
}

// Health probes for no_token endpoints carry x-lane (Fleet 01MAEC9WN3ZTB4RSVJZH0F7F47):
// the real gateway answers GET /v1/models without it with 401, while dispatch-hetero.sh
// always sends one for these seats. Value order: the registry record's headers.x-lane,
// then AUTOPILOT_LANE, then FLEET_SEAT, then 'autopilot'; an unusable value (not
// [A-Za-z0-9._-], or '.'/'..') falls through to the next source instead of throwing.
// Unreadable registry = no marking, exactly like the shell helpers' exit 1.
// No fleet child process is spawned: FLEET_SEAT is read from the env directly.
const LANE_VALUE_RE = /^[A-Za-z0-9._-]+$/;

function validLaneValue(value) {
  return typeof value === 'string' && LANE_VALUE_RE.test(value) && value !== '.' && value !== '..';
}

function probeLaneValue(endpoint, env = process.env) {
  let rec = null;
  try {
    const roster = require('./local-sandbox-roster');
    const doc = roster.load();
    const hit = doc ? roster.find(doc, endpoint) : null;
    rec = hit ? hit.rec : null;
  } catch { /* unreadable registry: treat as unmarked */ }
  if (rec && rec.no_token === true) {
    if (rec.headers && typeof rec.headers === 'object' && !Array.isArray(rec.headers)) {
      for (const [key, value] of Object.entries(rec.headers)) {
        if (String(key).toLowerCase() === 'x-lane') {
          const candidate = typeof value === 'string' ? value.trim() : '';
          if (validLaneValue(candidate)) return candidate.toLowerCase();
        }
      }
    }
    for (const key of ['AUTOPILOT_LANE', 'FLEET_SEAT']) {
      if (validLaneValue(env[key])) return env[key].toLowerCase();
    }
    return 'autopilot';
  }
  // A published local endpoint (shared judgment, Fleet-Task
  // 01MAF5TRCK0CETR6Q0D2DNC9CF D) carries x-lane the same way: the gateway
  // answers 401 without it. The in-code roster names above keep their own
  // precedence; a name in neither stays unmarked.
  try {
    if (require('./published-local').isPublishedLocalEndpoint(endpoint, '', { env })) {
      return require('./published-local').seatLaneValue(env).toLowerCase();
    }
  } catch { /* unpublished / unreadable pool: no marking */ }
  return '';
}

// Keep the query on this event loop so in-process gateway stubs and callers can
// continue servicing sockets while the decision waits for its response.
function httpGet(urlStr, timeoutMs, token, lane = '') {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch { resolve({ error: 'unreachable' }); return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      resolve({ error: 'unreachable' });
      return;
    }
    const lib = u.protocol === 'https:' ? require('https') : require('http');
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const headers = { accept: 'application/json' };
    // Token-backed reachability probe (Fleet 01M9K9EM79): a named token travels as Bearer
    // + x-api-key exactly like scripts/lib/endpoint-probe.js; the VALUE never leaves this
    // process (never printed, never returned).
    if (token) { headers.authorization = `Bearer ${token}`; headers['x-api-key'] = token; }
    // no_token health probes only: x-lane is the seat proof, like dispatch-hetero.sh's
    // local lane header. Other requests keep the exact header set they had.
    if (lane) headers['x-lane'] = lane;
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: (u.pathname || '/') + u.search,
      method: 'GET',
      headers,
    }, (res) => {
      // A 3xx is never followed (Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF D): a
      // redirect off this endpoint is not its answer.
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        finish({ error: `http_${res.statusCode}` });
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => finish({ error: 'unreachable' }));
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish({ error: 'timeout' });
    }, timeoutMs);
    req.on('socket', (socket) => {
      socket.setTimeout(timeoutMs);
      socket.on('timeout', () => {
        req.destroy();
        finish({ error: 'timeout' });
      });
    });
    req.on('error', () => finish({ error: 'unreachable' }));
    req.end();
  });
}

async function probeLocalHealth(info, token = '', timeoutMs = HTTP_TIMEOUT_MS, endpoint = '', env = process.env) {
  // Token-backed endpoints need the token on the health probe too: an unauthenticated
  // GET /v1/models against an auth-gated gateway answers 401 and the endpoint reads dead
  // (Fleet 01M9K9EM79). The value stays in-process; only the header carries it.
  const lane = endpoint ? probeLaneValue(endpoint, env) : '';
  const result = await httpGet(new URL('/v1/models', info.baseUrl).href, timeoutMs, token, lane);
  if (result.error) return { error: result.error };
  if (result.status < 200 || result.status >= 300) return { error: `http_${result.status}` };
  let models;
  try { models = JSON.parse(result.body)?.data; } catch {
    return { error: 'malformed' };
  }
  // Any listed model means reachable (PM 01M9BRXSMN 3): the configured id when it is listed,
  // otherwise the first served id, so a renamed model file does not take the slot down.
  const ids = Array.isArray(models) ? models.map(m => m?.id).filter(id => typeof id === 'string' && id) : [];
  if (ids.length === 0) return { error: 'model_missing' };
  if (ids.includes(info.model)) return { status: result.status, model: info.model };
  if (Array.isArray(info.aliases)) {
    for (const alias of info.aliases) {
      if (typeof alias === 'string' && alias && ids.includes(alias)) return { status: result.status, model: alias };
    }
  }
  // Configured id not listed: keep the family token when the gateway serves it
  // (the pre-registry fallback), then any registry expected_model the gateway
  // serves, and only then the first served id — so a drained legacy alias that
  // merely happens to be listed first does not win over the endpoint's declared
  // names, while an endpoint whose registry ids are all absent still answers.
  const family = endpoint ? endpoint.replace(/_local$/, '') : '';
  if (family && ids.includes(family)) return { status: result.status, model: family };
  try {
    const doc = require('./local-model-names').load();
    const list = doc && doc.endpoint_meta && doc.endpoint_meta[endpoint] && doc.endpoint_meta[endpoint].expected_models;
    if (Array.isArray(list)) {
      for (const id of list) if (typeof id === 'string' && ids.includes(id)) return { status: result.status, model: id };
    }
  } catch { /* registry unreadable: first served id below */ }
  return { status: result.status, model: ids[0] };
}

function endpointFamily(endpoint, families = LOCAL_FAMILIES) {
  const found = normalizeFamilies(families).find((entry) => entry.endpoint === endpoint);
  if (found) return found.family;
  return String(endpoint || '').split('_')[0];
}

function rotateByPrevious(items, prevFamily, getFamily) {
  if (!prevFamily || items.length <= 1) return items;
  const idx = items.findIndex((item) => getFamily(item) === prevFamily);
  if (idx < 0) return items;
  return [...items.slice(idx + 1), ...items.slice(0, idx + 1)];
}

// Capacity probe for the published list (Fleet-Task 01MAEC9WN3; gateway shape
// 01MAFQ6N7): one live /v1/local/slots read per candidate, taken BEFORE any
// health probe, so a full or unavailable first-ranked row drops out before its
// health probe runs. The gateway's live answer carries `used` (in-flight) and
// `max` (concurrency cap); when it does not, the cap falls back to the
// published row's max_concurrency, then the registry's max_running. The real
// gateway shape instead lists `endpoints` per backend: `model` picks the
// backends whose `models` object keys it (candidates may share one gateway and
// backend ids differ from endpoint names), used/max sum in_flight /
// cap.effective over `up` backends only, and fullness is the free_for_caller
// sum (0 = full even while in_flight stays below the cap); a model with no
// `up` backend is unavailable. Publish-time `free`/`state` never gate here —
// only this probe counts. Returns { used, max, error? }: 401, unreachable,
// timeout and 5xx keep the health probe's reason format on `error` so the
// candidate is skipped before any health probe; a direct server without a
// slot endpoint (404, malformed or non-slot body) is no cap data, not a
// failure.
async function probeCandidateCapacity(info, endpoint, env = process.env, model) {
  const base = info && info.baseUrl ? slotsUrl({}, env, info.baseUrl) : '';
  if (!base) return { used: null, max: null };
  // With AUTOPILOT_LOCAL_SLOTS_URL set the probe is skipped entirely — that
  // gateway is not a health candidate and decide()'s slots path owns it. Without
  // it the probe is the candidate's own /v1/local/slots read with its lane header.
  if (Object.prototype.hasOwnProperty.call(env, 'AUTOPILOT_LOCAL_SLOTS_URL')) return { used: null, max: null };
  const res = await httpGet(base, HTTP_TIMEOUT_MS, '', probeLaneValue(endpoint, env));
  if (res.error) return { used: null, max: null, error: res.error };
  if (res.status === 404) return { used: null, max: null };
  if (res.status !== 200) return { used: null, max: null, error: `http_${res.status}` };
  let doc;
  try { doc = JSON.parse(res.body); } catch { return { used: null, max: null }; }
  const cap = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
  const max = (n) => (Number.isSafeInteger(n) && n >= 1 ? n : null);
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
    if (Number.isSafeInteger(doc.used) || Number.isSafeInteger(doc.max)) {
      return { used: cap(doc.used), max: max(doc.max) };
    }
    // Gateway-shaped: pick the first endpoint entry matching this endpoint's
    // base (or the first entry when only one is listed).
    const eps = Array.isArray(doc.endpoints) ? doc.endpoints : null;
    if (eps && eps.length) {
      const hit = eps.find((ep) => ep && typeof ep === 'object'
        && (ep.base_url === info.baseUrl || ep.id === endpoint)) || (eps.length === 1 ? eps[0] : null);
      if (hit && (Number.isSafeInteger(hit.used) || Number.isSafeInteger(hit.max))) {
        return { used: cap(hit.used), max: max(hit.max) };
      }
      if (typeof model === 'string' && model) {
        const wanted = [...new Set([model, ...(Array.isArray(info.aliases) ? info.aliases : [])]
          .filter((v) => typeof v === 'string' && v))];
        for (const name of wanted) {
          const gw = gatewayCapacity(eps, name);
          if (gw) return gw;
        }
      }
    }
  }
  return { used: null, max: null };
}

// Aggregate one model over the real gateway's `endpoints` array: backends whose
// `models` object has this model as a key, `up` only for the numbers, every
// matched backend (any state) for availability. Returns { used, max, error }
// when the shape is recognized — fullness is free_for_caller summing to 0, no
// `up` backend is unavailable — and null when the model matches nothing or a
// field has the wrong type (no cap data, never a skip).
function gatewayCapacity(eps, model) {
  const matched = eps.filter((ep) => ep && typeof ep === 'object'
    && ep.models && typeof ep.models === 'object' && !Array.isArray(ep.models)
    && Object.prototype.hasOwnProperty.call(ep.models, model));
  if (!matched.length) return null;
  // A matched backend without a usable state is no cap data at all (not
  // unavailable): return null so the caller follows list order instead of
  // skipping the candidate on a guess.
  if (matched.some((ep) => typeof ep.state !== 'string' || !ep.state)) return null;
  const up = matched.filter((ep) => ep.state === 'up');
  if (!up.length) {
    const states = [...new Set(matched.map((ep) => (typeof ep.state === 'string' ? ep.state : 'unknown')))].join(',');
    return { used: null, max: null, error: `unavailable:state=${states}` };
  }
  let used = 0;
  let max = 0;
  let freeForCaller = 0;
  for (const ep of up) {
    if (!Number.isSafeInteger(ep.in_flight) || ep.in_flight < 0
      || !ep.cap || typeof ep.cap !== 'object' || Array.isArray(ep.cap)
      || !Number.isSafeInteger(ep.cap.effective) || ep.cap.effective < 0
      || !Number.isSafeInteger(ep.free_for_caller) || ep.free_for_caller < 0) return null;
    used += ep.in_flight;
    max += ep.cap.effective;
    freeForCaller += ep.free_for_caller;
  }
  if (freeForCaller === 0) return { used, max, error: 'full' };
  return { used, max };
}

// Effective cap: the gateway's live max when it answers with a positive safe
// integer, else the published list cap (row max_concurrency, else registry
// max_running); when neither answers, null. On a shared gateway each row's
// backends carry their own cap, so the live value governs and the publish-time
// table cap must not clamp a row whose backends report a larger cap
// (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH). Either side must be a safe integer >= 1.
function effectiveCap(liveMax, listCap) {
  const live = Number.isSafeInteger(liveMax) && liveMax >= 1 ? liveMax : null;
  const list = Number.isSafeInteger(listCap) && listCap >= 1 ? listCap : null;
  return live ?? list;
}

function candidateCap(env, endpoint, row) {
  if (row && Number.isSafeInteger(row.max_concurrency) && row.max_concurrency >= 1) return row.max_concurrency;
  try {
    const roster = require('./local-sandbox-roster');
    const doc = roster.load();
    const v = doc ? roster.maxRunning(doc, endpoint) : null;
    if (Number.isSafeInteger(v) && v >= 1) return v;
  } catch { /* no registry: no cap data */ }
  return null;
}

// Candidate order follows the published list (Fleet-Task 01MAFQ6N7): the
// first candidate that is not full and not unavailable wins, in list order —
// no utilization re-ranking. A full or unavailable probe result drops its
// candidate out of the ordering; the caller records it as skipped instead of
// probing it. Returns { ordered, skipped } where skipped is
// [{ endpoint, used, max, error }] in list order.
function filterFullSteps(steps, caps) {
  const ordered = [];
  const skipped = [];
  for (const step of steps) {
    const c = caps.get(step.key) || null;
    if (c && c.error) skipped.push({ endpoint: step.endpoint, used: c.used, max: c.max, error: c.error });
    else ordered.push(step);
  }
  return { ordered, skipped };
}

async function chooseEndpoint(env, endpoints, knownEndpoints = {}, leaseConfig, guard) {
  const rrFile = endpoints.length > 1 ? roundRobinFile(env) : null;
  const allow = parseModelAllowlist(env);
  const ordered = rrFile ? rotateByPrevious(endpoints, previousFamily(rrFile), endpointFamily) : endpoints;
  const failures = [];
  let leaseFailure;
  for (const endpoint of ordered) {
    const info = knownEndpoints[endpoint] || endpointInfo(env, endpoint);
    const family = endpointFamily(endpoint);
    // A ready token-backed endpoint has health=false by definition (token_present forces
    // the health flag off). With a leaseConfig it takes the lease branch; without one —
    // the --probe-only probe context has no fleet-task ULID — the token-backed endpoint
    // used to fall straight to endpoint_not_ready and the local seat never started
    // (Fleet 01M9K9EM79). Fix: probe it for reachability with the token, same auth
    // headers as endpoint-probe.js. The lease branch stays first.
    const token = info.ready && info.tokenEnv ? String(env[info.tokenEnv] || '') : '';
    if (allow && info.ready && !info.health && leaseConfig && !modelInAllowlist(allow, info.model)) {
      failures.push(`${family}=not_in_allowlist`);
      continue;
    }
    if (info.ready && !info.health && leaseConfig) {
      // A ready lease candidate used to take the lease with no liveness check, so
      // dispatch could be sent to an endpoint that was actually down (BL-0500,
      // Fleet-Task 01MATM9N9QED9CK59VGQ7T1CK0). Probe /v1/models first with the
      // same probe the health branch uses — HTTP_TIMEOUT_MS and the already
      // resolved candidate info, no new config and no new wait beyond the
      // existing probe — and on a failed probe follow the same skip-to-next
      // flow as below. Only when the endpoint answers does the lease go out;
      // a token-less candidate keeps the lease flow's own unreachable failure.
      if (token) {
        const health = await probeLocalHealth(info, token, HTTP_TIMEOUT_MS, endpoint, env);
        if (health.error) {
          failures.push(`${family}=${health.error}`);
          continue;
        }
      }
      const lease = await acquireLocalLease({ env, cfg: leaseConfig, endpoint: info, family });
      if (lease.choose) {
        if (rrFile) recordFamily(rrFile, family);
        return { ...lease, family, endpoint };
      }
      leaseFailure = lease;
      failures.push(`${family}=${lease.detail}`);
      continue;
    }
    const probeable = info.ready && (info.health || token);
    const result = probeable ? await probeLocalHealth(info, token, HTTP_TIMEOUT_MS, endpoint, env) : { error: 'endpoint_not_ready' };
    if (!result.error) {
      if (allow && !modelInAllowlist(allow, result.model)) {
        failures.push(`${family}=not_in_allowlist`);
        continue;
      }
      // An optional guard rejects a served model id the caller must not dispatch (e.g. a
      // fallback seat whose id cc-shim does not recognize); the rejection counts as a probe
      // failure and the next candidate is tried.
      const rejected = guard ? guard(endpoint, result.model) : null;
      if (rejected) {
        failures.push(`${family}=${rejected}`);
        continue;
      }
      if (rrFile) recordFamily(rrFile, family);
      return { choose: true, family, endpoint, model: result.model,
        // Provenance: candidates probed BEFORE this choice stay on the record even
        // when the call succeeds — the published list probes the preferred seat last,
        // so a chosen manifest row can follow real probe failures (Fleet 01MAEC9WN3).
        ...(failures.length ? { skipped: failures.join(';') } : {}),
        local_lease: { id: null, granted: false, mode: token ? 'token_reachability' : 'health', status: result.status,
          heartbeats: 0, released: false, detail: null } };
    }
    failures.push(`${family}=${result.error}`);
  }
  // Mixed failure (one probe, one lease): keep the lease fields and name every endpoint's error.
  const tried = failures.filter((f) => !f.endsWith('=endpoint_not_ready'));
  if (leaseFailure) return tried.length > 1 ? { ...leaseFailure, detail: tried.join(';') } : leaseFailure;
  // No endpoint ready means no probe ran: keep the endpoint_not_ready contract.
  if (failures.every((f) => f.endsWith('=endpoint_not_ready'))) {
    return { choose: false, reason: 'no_free_slot', detail: 'endpoint_not_ready', local_slots: null };
  }
  // An unconfigured endpoint (not ready) ran no probe: leave it out of the probe-failure detail.
  return { choose: false, reason: 'no_free_slot', detail: 'health_probe_failed:' + tried.join(';') };
}

async function slotsFromHttp(urlStr, env = process.env, families = LOCAL_FAMILIES) {
  // The key-carrying read is primary (PM ruling 01MB32HSAFDVT5KP5W6M9Y79KF (B),
  // Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C): an auth-gated gateway answers a
  // bare GET with 401, so the query carries the endpoint's own key — the
  // tokenEnv's env value, which stays in this process and is never printed —
  // plus the seat lane when the endpoint is marked no_token.
  // Origin gate (review 01MATKAC9X5G9PBB9PMWDXQ44C, MUST-FIX 2): the key
  // travels ONLY to the endpoint's own origin. The slots URL may come from
  // AUTOPILOT_LOCAL_SLOTS_URL / local_slots_url — an override can name a
  // foreign origin, and a Bearer / x-api-key sent there hands the key to it.
  // A cross-origin URL is queried BARE rather than failed: the read still
  // answers for an intentionally-different slots service, nothing secret
  // leaves for the foreign origin, and the baseUrl-derived default URL is
  // same-origin by construction, so the default path is untouched. Withholding
  // the key does not withhold trust from the answer either — a bare foreign
  // body is read exactly like a keyed one; the gate is about the credential,
  // not the data.
  const info = endpointInfo(env);
  const token = info && info.tokenEnv && env[info.tokenEnv] ? String(env[info.tokenEnv]) : '';
  const lane = info ? probeLaneValue(info.endpoint || '', env) : '';
  let queryToken = '';
  if (token && info && info.baseUrl) {
    try {
      queryToken = new URL(urlStr).origin === new URL(info.baseUrl).origin ? token : '';
    } catch { queryToken = ''; }
  }
  const res = await httpGet(urlStr, HTTP_TIMEOUT_MS, queryToken, lane);
  if (!res || res.error === 'timeout') return queryFailed('gateway', 'timeout');
  if (res.error) return queryFailed('gateway', 'unreachable');
  if (res.status !== 200) {
    const code = Number.isInteger(res.status) ? res.status : 0;
    return queryFailed('gateway', `http_${code}`);
  }
  let o;
  try { o = JSON.parse(res.body); } catch { return queryFailed('gateway', 'malformed'); }
  return interpretPayload(o, 'gateway', env, families) || queryFailed('gateway', 'malformed');
}

function slotsUrl(cfg, env, baseUrl) {
  const fromEnv = Object.prototype.hasOwnProperty.call(env, 'AUTOPILOT_LOCAL_SLOTS_URL');
  const raw = fromEnv ? String(env.AUTOPILOT_LOCAL_SLOTS_URL) : String(cfg.local_slots_url || '');
  const trimmed = raw.trim();
  if (fromEnv) return trimmed;
  if (trimmed) return trimmed;
  if (!baseUrl) return '';
  try {
    const u = new URL(baseUrl);
    return `${u.protocol}//${u.host}/v1/local/slots`;
  } catch { return ''; }
}

// One place a later lease (reserve / heartbeat / release) can replace the query.
async function acquireLocalSlot(opts = {}) {
  const env = opts.env || process.env;
  const cfg = opts.cfg || readConfig(env);
  const families = opts.families || LOCAL_FAMILIES;
  const cmd = (Object.prototype.hasOwnProperty.call(env, 'AUTOPILOT_LOCAL_SLOTS_CMD')
    ? String(env.AUTOPILOT_LOCAL_SLOTS_CMD)
    : String(cfg.local_slots_cmd || '')).trim();
  if (cmd) return slotsFromCmd(cmd, env, families);
  const info = opts.endpoint || endpointInfo(env);
  const url = slotsUrl(cfg, env, info.baseUrl);
  if (!url) return queryFailed('gateway', 'unreachable');
  return slotsFromHttp(url, env, families);
}

function slotView(slot) {
  return {
    source: slot.source,
    free: slot.free == null ? null : slot.free,
    backend: slot.backend || null,
    detail: slot.detail,
  };
}

async function decide(opts = {}) {
  const env = opts.env || process.env;
  const cwd = opts.cwd || process.cwd();
  const promptFile = opts.promptFile;
  const info = endpointInfo(env);
  const cfg = readConfig(env);
  const contextTokens = Number.isFinite(Number(cfg.local_context_tokens)) && Number(cfg.local_context_tokens) > 0
    ? Number(cfg.local_context_tokens) : DEFAULT_CONTEXT_TOKENS;
  const outputReserve = Number.isFinite(Number(cfg.local_output_reserve_tokens)) && Number(cfg.local_output_reserve_tokens) >= 0
    ? Number(cfg.local_output_reserve_tokens) : DEFAULT_OUTPUT_RESERVE_TOKENS;
  const tokenLimit = Math.max(0, contextTokens - outputReserve);
  const estimate = estimateLocalContext(promptFile, cwd);
  if (estimate.est_tokens > tokenLimit) {
    return { choose: false, reason: 'local_ctx_over', detail: `est_tokens=${estimate.est_tokens} limit=${tokenLimit}`,
      est_tokens: estimate.est_tokens, limit: tokenLimit, files: estimate.files, local_slots: null };
  }
  const limit = Number.isFinite(Number(cfg.local_context_bytes)) && Number(cfg.local_context_bytes) > 0
    ? Number(cfg.local_context_bytes) : DEFAULT_BYTES;
  const bytes = contextBytes(promptFile, cwd);
  if (bytes > limit) {
    return { choose: false, reason: 'context_too_large', detail: String(bytes), local_slots: null };
  }
  const cmd = Object.prototype.hasOwnProperty.call(env, 'AUTOPILOT_LOCAL_SLOTS_CMD') ? String(env.AUTOPILOT_LOCAL_SLOTS_CMD).trim() : String(cfg.local_slots_cmd || '').trim();
  const explicitSlotsUrl = Object.prototype.hasOwnProperty.call(env, 'AUTOPILOT_LOCAL_SLOTS_URL') || String(cfg.local_slots_url || '').trim();
  if (!cmd && !explicitSlotsUrl) {
    // Same seat selection as --probe-only, only while a published list has rows: without
    // one, the lease/health flow below stays as it was. An explicit endpoint list wins.
    // When a published list is present, the published path owns the probe
    // (selectByPool reads the feed itself); the env-driven health flow below
    // only runs when no published rows exist, so decide() and --probe-only
    // never disagree about which engine is first.
    let poolMiss = '';
    if (!(Array.isArray(opts.endpoints) && opts.endpoints.length)) {
      const picked = await selectByPool({ env, role: 'implementer', publishedOnly: true, size: opts.size });
      if (picked.publishedOrder.length) {
        process.stderr.write(modelPoolLine(picked.result, picked.poolDoc, picked.publishedOrder, opts.size));
        if (picked.result.choose) return { ...picked.result, local_slots: null };
        poolMiss = picked.result.detail || '';
      }
    }
    const endpoints = Array.isArray(opts.endpoints) && opts.endpoints.length ? opts.endpoints : DEFAULT_HEALTH_ENDPOINTS;
    const fallback = await chooseEndpoint(env, endpoints, { qwen_local: info }, cfg);
    // Leaving local: keep every published candidate's failure next to this flow's own.
    if (!fallback.choose && poolMiss) return { ...fallback, detail: `${poolMiss};${fallback.detail}` };
    // The published candidates' skip reasons stay on the record even when the
    // in-code fallback wins — the same convention the published path applies
    // on success (a preferred seat that is itself full/unavailable must not
    // lose its skip note just because a later candidate answered).
    if (poolMiss) {
      return { ...fallback, skipped: fallback.skipped ? `${fallback.skipped};${poolMiss}` : poolMiss };
    }
    return fallback;
  }
  const slot = await acquireLocalSlot({ env, cfg, endpoint: info, families: opts.families });
  if (!slot.local) return { choose: false, reason: slot.fallback.reason, detail: slot.fallback.detail, local_slots: slotView(slot), family: slot.family || null };
  const leaseInfo = slot.endpoint && slot.endpoint !== 'qwen_local' ? endpointInfo(env, slot.endpoint) : info;
  if (!leaseInfo.ready) return { choose: false, reason: 'no_free_slot', detail: 'endpoint_not_ready', family: slot.family, endpoint: slot.endpoint, local_slots: slotView(slot) };
  const lease = leaseInfo.health
    ? await chooseEndpoint(env, [slot.endpoint], { [slot.endpoint]: leaseInfo })
    : await acquireLocalLease({ env, cfg, endpoint: leaseInfo, family: slot.family, backend: slot.backend });
  return { ...lease, family: slot.family, endpoint: slot.endpoint, backend: slot.backend, free: slot.free,
    local_fallback_from: slot.local_fallback_from || null, local_slots: slotView(slot) };
}

// The --probe-only seat selection (published list, preferred seat, in-code pool), shared
// with decide() so both entries pick the same engine. `role` undefined = no --role given.
async function selectByPool({ env = process.env, role, publishedOnly = false, size } = {}) {
  const config = require('./routing-table').load().local_first;
  // Candidate order (Fleet 01M9TH43500T3NVNW7517GKB3V; priority re-fixed in round 4,
  // 01MAEC9WN3: 名單有寫就用名單，名單沒列到的程式內端點（含 preferred）排後面；
  // 名單是空的才維持 preferred 優先):
  // 1. With a published list, the list governs: its rows are probed ONE AT A TIME
  //    in rank order (smaller rank first), stopping at the first success, then
  //    the preferred seat (when the list does not name it), then the in-code
  //    endpoints the list does not name. Probing rows singly keeps the
  //    round-robin state from rotating a later row ahead of the first-ranked
  //    one; a merged multi-endpoint call would hand the whole list to
  //    chooseEndpoint, whose rotation moves the last-picked family to the back
  //    on the next run. Every failed step's reason accumulates into
  //    skipped/detail so the source line names each skipped candidate.
  // 2. With no list (or an empty one), the role row endpoint is the preferred seat
  //    and is probed FIRST, alone: the fallback pool is only consulted when the
  //    preferred seat is unreachable. Probing it as a separate single-endpoint call
  //    keeps the round-robin state (rotateByPrevious, only active for multi-endpoint
  //    lists) from rotating a fallback seat ahead of the preferred one.
  // 3. The config candidates are the fallback pool, in endpoints order: a role with
  //    role_endpoints considers only the intersection of its list with config.endpoints;
  //    without an entry every endpoint stays a candidate. An empty intersection falls
  //    back to every endpoint rather than probing nothing.
  const allEndpoints = Array.isArray(config?.endpoints) && config.endpoints.length ? config.endpoints : DEFAULT_HEALTH_ENDPOINTS;
  const roleEndpoints = role !== undefined && config?.role_endpoints && Array.isArray(config.role_endpoints[role]) ? config.role_endpoints[role] : null;
  const configCandidates = roleEndpoints ? allEndpoints.filter((ep) => roleEndpoints.includes(ep)) : allEndpoints;
  const pool = configCandidates.length ? configCandidates : allEndpoints;
  // Published local engines (fleet.model-pool/1 local_engines[].dispatch). Full/-
  // unreachable is the gateway's live answer plus the local concurrency count;
  // the published state/free columns are carry-through values and never gate here.
  let poolDoc = null;
  const publishedKnown = {};
  let publishedOrder = [];
  // One gateway can serve several published models: the dedupe key is the
  // endpoint AND the model, so every row on a shared gateway keeps its own
  // probe step instead of endpoint-level dedupe dropping the later models
  // (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH).
  const rowsPerEndpoint = new Map();
  try {
    const cand = require('./model-pool').dispatchCandidates(role !== undefined ? role : 'implementer', { env: env });
    poolDoc = { source: cand.source, version: cand.version, skipped: cand.skipped };
    for (const row of cand.list) {
      const key = `${row.endpoint}\n${row.model}`;
      if (publishedKnown[key]) continue;
      // Published state/free are publish-time values and never gate here; only the
      // endpoint, rank, model, aliases and cap travel into the probe order.
      publishedOrder.push({ endpoint: row.endpoint, rank: row.rank, model: row.model,
        max_concurrency: row.max_concurrency, aliases: Array.isArray(row.aliases) ? [...row.aliases] : [] });
      const info = endpointInfo(env, row.endpoint);
      if (row.model) info.model = row.model;
      if (Array.isArray(row.aliases)) info.aliases = [...row.aliases];
      publishedKnown[key] = info;
    }
    // Count every row on the endpoint in the loaded table, not only the
    // candidates dispatchCandidates kept: a row filtered by role or role pool
    // still shares the endpoint's served ids, so a single candidate row on a
    // multi-row endpoint must still get the per-row served check
    // (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH). dispatchCandidates' skipped
    // entries carry no endpoint, so count from the same memoized table.
    try {
      const doc = require('./model-pool').loadModelPool({ env }).doc;
      const rows = Array.isArray(doc && doc.local_engines) ? doc.local_engines : [];
      for (const r of rows) {
        if (r && r.dispatch && typeof r.dispatch.endpoint === 'string' && r.dispatch.endpoint)
          rowsPerEndpoint.set(r.dispatch.endpoint, (rowsPerEndpoint.get(r.dispatch.endpoint) || 0) + 1);
      }
    } catch { /* table unreadable: candidate count below */ }
    if (rowsPerEndpoint.size) {
      for (const row of publishedOrder) {
        if (!rowsPerEndpoint.has(row.endpoint)) rowsPerEndpoint.set(row.endpoint, 1);
      }
    } else {
      for (const row of publishedOrder) rowsPerEndpoint.set(row.endpoint, (rowsPerEndpoint.get(row.endpoint) || 0) + 1);
    }
  } catch { /* no readable pool: the in-code table alone, exactly as before */ }
  // Size preference (Fleet 01MAHKD57QE2GQD5DT809D976X): only the published
  // order is re-ranked here; capacity, health and guard checks below run in
  // the new order, so a full or unavailable preferred engine falls through.
  const normSize = normalizeSize(size);
  let engineConfig = null;
  if (normSize && publishedOrder.length) {
    // One entry point: seat override > dispatch_defaults > builtin size_model_order.
    // loadModelPool is memoized, so this adds no second hub call. Falls back to the
    // builtin order when dispatch-config cannot be read.
    let orderMap = null;
    try {
      const dc = require('./dispatch-config');
      const loaded = require('./model-pool').loadModelPool({ env });
      const repo = dc.resolveRepo(env);
      const picked = dc.orderForSize({ env, size: normSize, repo, poolDoc: loaded.doc });
      if (picked.order) { orderMap = { [normSize]: picked.order }; engineConfig = { source: picked.entry.source, version: picked.entry.version, key: picked.key }; }
    } catch { /* keep builtin order below */ }
    publishedOrder = reorderBySize(publishedOrder, normSize, orderMap || config?.size_model_order);
    if (!engineConfig) engineConfig = { source: 'builtin', version: null, key: `engine_by_size.${normSize}` };
  }
  // decide() asks for the published list only: with none, probe nothing (and leave the
  // round-robin state alone) so its own flow behaves exactly as before.
  if (publishedOnly && !publishedOrder.length) return { result: null, poolDoc, publishedOrder };
  const table = require('./routing-table').load();
  const roleRow = role !== undefined && table?.roles && typeof table.roles[role] === 'object' ? table.roles[role] : null;
  const preferred = roleRow && typeof roleRow.endpoint === 'string' && roleRow.endpoint ? roleRow.endpoint : null;
  // The published list leads while it has rows (dispatchCandidates already returns it
  // rank-ascending, smaller rank first); in-code endpoints it does not name — the
  // preferred seat included — follow in in-code order.
  const publishedRanked = publishedOrder.map((r) => r.endpoint);
  const manifestActive = publishedRanked.length > 0;
  const publishedSet = new Set(publishedRanked);
  const inCodeRest = pool.filter((ep) => !publishedSet.has(ep));
  let capacity = [];
  // The empty-list branch probes preferred first, then the rest of the pool.
  const fullPool = [...publishedRanked, ...inCodeRest];
  // A fallback seat is only chosen when cc-shim recognizes the served model id
  // (local-model-names.js roster over local-sandbox-endpoints.json — the same check
  // dispatch-hetero runs before it dispatches). An unrecognized id is exactly the
  // [claude-code:unrecognized_model] failure that burned a 40-minute hard timeout. A
  // roster that cannot judge the endpoint lets the id through (warning), mirroring
  // dispatch-hetero's preflight contract. The preferred seat carries the routing table's
  // qualified implementer model and is not roster-gated.
  let fallbackGuard;
  if (preferred) {
    try {
      const roster = require('./local-model-names').load();
      fallbackGuard = (endpoint, model) => {
        // A published model of an in-code endpoint (llmgw + kestrel-2): the
        // pool row names it and its base_url is private, so the roster's
        // in-code name list no longer has to know it (Fleet-Task
        // 01MAF5TRCK0CETR6Q0D2DNC9CF). The same published-local judgment the
        // data-class gate uses decides; a row that fails it falls through to
        // the roster check below.
        try {
          if (require('./published-local').isInCodePublishedLocalModel(endpoint, model, { env })) return null;
        } catch { /* unreadable pool: fall through to the roster judgment */ }
        const verdict = require('./local-model-names').check(roster, endpoint, model);
        if (verdict.applicable && !verdict.ok) {
          process.stderr.write(`local-impl-slot: ${endpoint} serves '${model}', which cc-shim does not recognize (roster names: ${require('./local-model-names').namesOf(roster, endpoint).join(', ') || '(none listed)'}); not choosing it\n`);
          return `unrecognized_model:${model}`;
        }
        return null;
      };
    } catch { /* unreadable roster: the guard is skipped, the id passes through */ }
  }
  // The table row names both the endpoint and its qualified model id; the row's model
  // overrides the env-derived id so the probe emits the gateway's qualified name when
  // it serves it (probeLocalHealth keeps the first served id when the id is renamed).
  let preferredInfo = null;
  let preferredGuard = null;
  if (preferred) {
    preferredInfo = endpointInfo(env, preferred);
    const configuredModel = typeof roleRow.model === 'string' && roleRow.model ? roleRow.model : preferredInfo.model;
    if (typeof roleRow.model === 'string' && roleRow.model) preferredInfo.model = roleRow.model;
    // The qualified id passes through unguarded (the routing table's own model); any
    // OTHER served id is a substitution — probeLocalHealth kept the first id the gateway
    // serves — and the roster must judge it like a fallback seat's id, otherwise the
    // preferred probe accepts it and skips a healthy fallback, exposing dispatch to
    // [claude-code:unrecognized_model].
    preferredGuard = fallbackGuard
      ? (endpoint, model) => (model === configuredModel ? null : fallbackGuard(endpoint, model))
      : null;
  }
  let result;
  if (preferred && !manifestActive) {
    // Empty list: the preferred seat is probed FIRST, alone. Single-endpoint call:
    // no rotation, no lease branch (probe context has no leaseConfig).
    result = await chooseEndpoint(env, [preferred], { [preferred]: preferredInfo }, undefined, preferredGuard);
    if (!result.choose && fullPool.length) {
      const preferredDetail = result.detail || '';
      const poolResult = await chooseEndpoint(env, fullPool.filter((ep) => ep !== preferred), publishedKnown, undefined, fallbackGuard);
      if (poolResult.choose) result = { ...poolResult, preferred_detail: preferredDetail || undefined };
      else result = { ...result, detail: `${preferredDetail || 'endpoint_not_ready'};fallback:${poolResult.detail || 'no_choice'}` };
    }
  } else {
    // Published list leads: probe each manifest row singly in rank order,
    // stopping at the first success. Each step carries its own row's info,
    // model and guard; the preferred seat keeps its qualified-model
    // pass-through, every other seat the roster gate. Each failure's reason is
    // carried forward so the final result names every skipped candidate.
    const seatGuard = (endpoint, model) => (
      endpoint === preferred && preferredGuard
        ? preferredGuard(endpoint, model)
        : fallbackGuard ? fallbackGuard(endpoint, model) : null);
    // A row on an endpoint that carries 2+ published rows is checked against
    // what the gateway actually serves FOR THAT ROW before the seat guard runs:
    // probeLocalHealth falls back to the first served id when the row's model
    // is absent, so without this check another row's model could ride this
    // step and be dispatched under the wrong name
    // (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH).
    const stepGuardFor = (row) => {
      if ((rowsPerEndpoint.get(row.endpoint) || 0) <= 1) return seatGuard;
      const wanted = [row.model, ...(Array.isArray(row.aliases) ? row.aliases : [])]
        .filter((v) => typeof v === 'string' && v)
        .map((v) => v.toLowerCase());
      return (endpoint, model) => (
        typeof model === 'string' && wanted.includes(model.toLowerCase())
          ? seatGuard(endpoint, model)
          : `model_not_served:${row.model}`);
    };
    const priorFailures = [];
    let steps = [];
    for (const row of publishedOrder) {
      // No published free/state gate: those columns are publish-time values and
      // may be stale. Capacity is decided only by the live probe and the local
      // concurrency count, so every manifest row is probed in rank order.
      const key = `${row.endpoint}\n${row.model}`;
      steps.push({ key, endpoint: row.endpoint, model: row.model, row,
        info: publishedKnown[key], guard: stepGuardFor(row) });
    }
    if (preferred && !publishedSet.has(preferred)) {
      // The preferred seat is probed even when config.endpoints does not list
      // it: the manifest branch must not silently drop the role row's seat.
      steps.push({ key: `${preferred}\n`, endpoint: preferred,
        model: preferredInfo && preferredInfo.model, row: null, info: preferredInfo, guard: seatGuard });
    }
    // List-order selection (Fleet-Task 01MAFQ6N7): probe each published
    // candidate's live capacity once, in list order. A full candidate
    // (free_for_caller summed to 0, or used >= max) or an unavailable one
    // (no `up` backend) is skipped with its counts recorded; the first
    // remaining candidate in list order is probed. The stderr line names
    // every candidate's used/max so the choice is auditable.
    const caps = new Map();
    const capacityRows = [];
    // A failed capacity probe (401, unreachable, timeout, 5xx) skips its
    // candidate before any health probe and keeps the reason in the live format;
    // unsupported (404/non-slot) is no cap data and never a skip reason. A
    // model with no `up` backend is unavailable and also skips its candidate.
    // On an endpoint carrying 2+ published rows the record names the row
    // (endpoint/model), since the endpoint alone no longer identifies it
    // (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH).
    const capacityErrors = new Map();
    for (const step of steps) {
      const live = await probeCandidateCapacity(step.info, step.endpoint, env, step.info.model);
      const cap = effectiveCap(live && Number.isSafeInteger(live.max) ? live.max : null, candidateCap(env, step.endpoint, step.row));
      // Fullness rides on `error` so the filter drops the candidate while
      // keeping its real used/max on the record and in the stderr line. A
      // gateway answer without `error` but used >= max is full by the same
      // rule, so normalize it here instead of re-deriving it downstream. The
      // gateway's own `error` (full / unavailable) takes precedence: a
      // draining backend has no `up` backend, so its used is null, and a
      // free_for_caller 0 answer is already full before any ratio check.
      const error = live && live.error
        ? live.error
        : (live && Number.isSafeInteger(live.used) && Number.isSafeInteger(cap) && live.used >= cap ? 'full' : null);
      caps.set(step.key, {
        used: live && Number.isSafeInteger(live.used) ? live.used : null,
        max: cap,
        ...(error ? { error } : {}),
      });
      const label = (rowsPerEndpoint.get(step.endpoint) || 0) > 1 && step.model ? `${step.endpoint}/${step.model}` : step.endpoint;
      const entry = caps.get(step.key);
      if (error) capacityErrors.set(step.key, `${label}=${error === 'full' ? `full:${entry.used}/${entry.max}` : error}`);
      capacityRows.push(`${label}:used=${entry.used ?? 'unknown'}/max=${cap ?? 'unknown'}`);
    }
    process.stderr.write(`local-impl-slot: capacity ${capacityRows.join(' ')}\n`);
    capacity = steps.map((step) => {
      const entry = caps.get(step.key);
      return { endpoint: step.endpoint,
        ...((rowsPerEndpoint.get(step.endpoint) || 0) > 1 && step.model ? { model: step.model } : {}),
        used: entry.used, max: entry.max };
    });
    steps = steps.filter((step) => !capacityErrors.has(step.key));
    const { ordered } = filterFullSteps(steps, caps);
    for (const err of capacityErrors.values()) priorFailures.push(err);
    // The remaining in-code endpoints keep the original multi-endpoint call,
    // whose round-robin rotation still applies within that last group.
    const rest = inCodeRest.filter((candidate) => candidate !== preferred);
    let manifestResult = null;
    for (const step of ordered) {
      const attempt = await chooseEndpoint(env, [step.endpoint],
        { [step.endpoint]: step.info }, undefined, step.guard);
      if (attempt.choose) {
        manifestResult = attempt;
        break;
      }
      priorFailures.push(attempt.detail || 'endpoint_not_ready');
      manifestResult = attempt;
    }
    if (!manifestResult || !manifestResult.choose) {
      // No step selected (every step failed, or there were no steps at all):
      // probe the in-code rest whenever it is non-empty, so a role with no
      // preferred seat and no manifest row for it still reaches the in-code
      // endpoints instead of returning 'no available' unprobed.
      if (rest.length) {
        const restResult = await chooseEndpoint(env, rest, publishedKnown, undefined, seatGuard);
        if (restResult.choose) manifestResult = restResult;
        else {
          if (!manifestResult) manifestResult = restResult;
          if (restResult.detail) priorFailures.push(restResult.detail);
        }
      }
    }
    if (!manifestResult) {
      // Every candidate was skipped before any health probe could produce a
      // result (all full, capacity 401/unreachable/timeout/5xx, or no `up`
      // backend) and there is no in-code rest: keep chooseEndpoint's not-chosen shape so the priorFailures
      // block below can still name every skipped candidate instead of throwing.
      manifestResult = { choose: false, reason: 'no_free_slot', detail: 'endpoint_not_ready', local_slots: null };
    }
    if (priorFailures.length) {
      const skippedNote = priorFailures.join(';');
      if (manifestResult.choose) {
        // The winning probe's own record comes first; the earlier failures
        // follow, so every skipped candidate stays visible on success too.
        manifestResult = { ...manifestResult, skipped: manifestResult.skipped ? `${manifestResult.skipped};${skippedNote}` : skippedNote };
      } else {
        manifestResult = { ...manifestResult, detail: skippedNote };
      }
    }
    result = manifestResult;
  }
  if (result && engineConfig) { result.engine_source = engineConfig.source; result.engine_config_version = engineConfig.version; result.engine_config_item = engineConfig.key; }
  return { result, poolDoc, publishedOrder, capacity };
}

// --switch-engine — free-slot pre-check for an explicitly named local engine
// (Fleet-Task 01MAQ031YN7KN6CV80WHQQY7DN). A `--runner local --model <engine>`
// dispatch used to queue at a full gateway while sibling local engines sat idle.
// The chain is local engines only, 27B (qwen_local) always last; a failed slot
// query or an all-full chain keeps the named engine. Concurrent picks rotate
// through the shared round-robin state file (roundRobinFile) so several lanes
// starting at once do not all land on the same engine.
const SWITCH_CHAIN_DEFAULTS = Object.freeze({
  // XS/S (and an unknown size) fall a3b -> Glimmer -> GLM -> 27B; M falls 27B -> Glimmer -> GLM,
  // L/XL fall Glimmer -> 27B -> GLM. Keys are endpoint names — model, sandbox and runner for each row
  // resolve at runtime from the routing table / sandbox registry, never hardcoded here.
  S: Object.freeze(['qwen4_35b_local', 'llmgw', 'glm_local', 'qwen_local']),
  M: Object.freeze(['qwen_local', 'llmgw', 'glm_local']),
});

function switchChainForSize(size, table) {
  const big = ['M', 'L', 'XL'].includes(String(size || '').toUpperCase());
  const configured = table && table.local_first && table.local_first.switch_order;
  const key = normalizeSize(size) || 'S';
  const list = configured && (configured[key] || (big ? configured.M : configured.S));
  const clean = Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x.trim()) : [];
  return clean.length ? clean : SWITCH_CHAIN_DEFAULTS[big ? 'M' : 'S'];
}

// One switch candidate: the routing-table implementer row when the name (alias,
// endpoint or model) matches one, else the sandbox registry record. Needles are
// every id the gateway may carry for this engine; the slots answer is matched
// against them, so nothing here hardcodes an endpoint's values.
function switchCandidate(name, env) {
  const needle = String(name || '').trim();
  if (!needle) return null;
  try {
    const rt = require('./routing-table');
    const entry = rt.findImplementerEngine(needle);
    if (entry && !rt.engineSelectable(entry)) return null;
    if (entry && entry.local === true && typeof entry.endpoint === 'string' && entry.endpoint.trim()) {
      const fromRoster = require('./local-sandbox-roster').aliasesOf(require('./local-sandbox-roster').load(), entry.endpoint);
      return {
        endpoint: entry.endpoint.trim(),
        model: typeof entry.model === 'string' && entry.model ? entry.model : entry.endpoint.trim(),
        sandbox: typeof entry.sandbox === 'string' && entry.sandbox ? entry.sandbox : 'bwrap',
        family: entry.key || needle,
        needles: [needle, entry.key, entry.model, entry.endpoint, ...(Array.isArray(entry.aliases) ? entry.aliases : []), ...fromRoster],
      };
    }
  } catch { /* unreadable table: the registry row below */ }
  try {
    const roster = require('./local-sandbox-roster');
    const doc = roster.load();
    const hit = roster.find(doc, needle);
    if (hit) {
      const models = Array.isArray(hit.rec.models) ? hit.rec.models.filter((x) => typeof x === 'string') : [];
      return {
        endpoint: hit.key,
        model: models[0] || hit.key,
        sandbox: 'bwrap',
        family: hit.key,
        needles: [needle, hit.key, ...(Array.isArray(hit.rec.aliases) ? hit.rec.aliases : []), ...models],
      };
    }
  } catch { /* unreadable registry: no row */ }
  return null;
}

// The named seat: resolved by the endpoint the dispatch already picked, with the
// caller's own model id kept (an alias spelling stays the running id).
function resolveNamedCandidate(model, endpoint, env) {
  const base = (endpoint ? switchCandidate(endpoint, env) : null) || (model ? switchCandidate(model, env) : null);
  if (!base) return null;
  const needles = [...new Set([model, endpoint, ...base.needles].filter((x) => typeof x === 'string' && x && x.trim()))];
  return { ...base, model: (typeof model === 'string' && model.trim()) || base.model, needles };
}

function endpointMatchesNeedle(ep, lowerNeedles) {
  const ids = [];
  if (typeof ep.id === 'string') ids.push(ep.id.toLowerCase());
  if (typeof ep.model === 'string') ids.push(ep.model.toLowerCase());
  const models = ep.models;
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    for (const k of Object.keys(models)) ids.push(k.toLowerCase());
  } else if (Array.isArray(models)) {
    for (const m of models) {
      if (typeof m === 'string') ids.push(m.toLowerCase());
      else if (m && typeof m === 'object') {
        const id = m.id || m.name || m.alias;
        if (typeof id === 'string') ids.push(id.toLowerCase());
      }
    }
  }
  return lowerNeedles.some((n) => ids.includes(n));
}

// State of one candidate out of a /v1/local/slots payload (Fleet-Task
// 01MAQ031YN7KN6CV80WHQQY7DN, the 503 "已暫停接單" incident): 停收 beats the full/free
// decision — a backend whose state is not `up` (paused / down / draining), or an engine
// the answer does not list at all, is unusable no matter what the free counts read, and
// only an `up` backend with free slots is pickable. Returns { state, free } where state
// is one of: free | full | paused | down | draining | <joined states> | absent | unknown
// (`absent` = not listed, `unknown` = no readable answer; a joined state like
// `paused+down` marks mixed backends). `free` keeps the freeFromSlotsDoc reading.
function candidateStateFromSlotsDoc(doc, needles) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { state: 'unknown', free: null };
  const lower = (needles || []).filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim().toLowerCase());
  if (!lower.length) return { state: 'unknown', free: null };
  if (!Array.isArray(doc.endpoints)) {
    if (doc.draining === true) return { state: 'draining', free: 0 };
    if (Number.isInteger(doc.free) && doc.free >= 0) return { state: doc.free > 0 ? 'free' : 'full', free: doc.free };
    return { state: 'unknown', free: null };
  }
  const hit = doc.endpoints.filter((ep) => ep && typeof ep === 'object' && !Array.isArray(ep) && endpointMatchesNeedle(ep, lower));
  if (!hit.length) return { state: 'absent', free: null };
  let free = 0;
  let sawUp = false;
  const downStates = [];
  for (const ep of hit) {
    if (typeof ep.state === 'string' && ep.state !== 'up') { downStates.push(ep.state); continue; }
    const f = freeOf(ep);
    if (f === null) continue;
    sawUp = true;
    free += f;
  }
  if (sawUp) return { state: free > 0 ? 'free' : 'full', free };
  if (downStates.length) {
    // Matched backends are all non-up: the engine is 停收, not full.
    return { state: [...new Set(downStates)].join('+'), free: 0 };
  }
  return { state: 'unknown', free: null };
}

// Free concurrency for one candidate out of a /v1/local/slots payload. Handles the
// single-endpoint shape ({free, draining}) and the gateway shape ({endpoints:[...]}),
// matching backends by the candidate's needles. Returns a free count, or null when
// the payload carries no answer for this candidate (unknown, never treated as full).
function freeFromSlotsDoc(doc, needles) {
  return candidateStateFromSlotsDoc(doc, needles).free;
}

// L/XL table rows (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH step 1b): when a
// dispatch_defaults / seat override writes engine_by_size.L or .XL, the switch
// chain walks the published rows in table order, per row on a shared gateway
// instead of per endpoint. Returns null (fall back to the existing chain)
// whenever no non-builtin order exists or no order name matches a row.
function tableRowMatchesName(row, wanted) {
  if (!row || typeof wanted !== 'string' || !wanted.trim()) return false;
  return [row.model, row.id, ...(Array.isArray(row.aliases) ? row.aliases : []),
    ...(Array.isArray(row.needles) ? row.needles : [])]
    .some((v) => typeof v === 'string' && v.toLowerCase() === wanted.trim().toLowerCase());
}

function tableRowsForSize(size, env = process.env) {
  try {
    const norm = String(size || '').toUpperCase();
    if (norm !== 'L' && norm !== 'XL') return null;
    const dc = require('./dispatch-config');
    const picked = dc.orderForSize({ env, size: norm, repo: dc.resolveRepo(env),
      poolDoc: require('./model-pool').loadModelPool({ env }).doc });
    if (!picked || !picked.order || !picked.entry || picked.entry.source === 'builtin') return null;
    const rows = require('./model-pool').dispatchCandidates('implementer', { env }).list;
    const used = new Set();
    const out = [];
    for (const name of picked.order) {
      const idx = rows.findIndex((r, i) => !used.has(i) && tableRowMatchesName(r, name));
      if (idx < 0) continue;
      used.add(idx);
      const row = rows[idx];
      out.push({ endpoint: row.endpoint, model: row.model, sandbox: 'bwrap', family: row.id,
        needles: [...new Set([row.model, row.id, ...(Array.isArray(row.aliases) ? row.aliases : [])]
          .filter((v) => typeof v === 'string' && v))] });
    }
    return out.length ? out : null;
  } catch { return null; }
}

async function switchEngineFor(opts = {}) {
  const env = opts.env || process.env;
  const cfg = opts.cfg || readConfig(env);
  const from = { model: String(opts.model || ''), endpoint: String(opts.endpoint || '') };
  const pinned = opts.pinned === true;
  const assumeDead = opts.assumeDead === true;
  const skip = new Set((Array.isArray(opts.skipEndpoints) ? opts.skipEndpoints : [])
    .flatMap((s) => String(s).split(',')).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const tableRows = tableRowsForSize(opts.size, env);
  if (tableRows) {
    // The same model may sit on two endpoints: a named endpoint picks its own row.
    const wantEndpoint = String(opts.endpoint || '').trim().toLowerCase();
    const rowNamed = tableRows.find((r) => tableRowMatchesName(r, opts.model)
      && (!wantEndpoint || String(r.endpoint || '').toLowerCase() === wantEndpoint)) || null;
    const named = rowNamed
      ? { ...rowNamed, model: (typeof opts.model === 'string' && opts.model.trim()) || rowNamed.model }
      : resolveNamedCandidate(opts.model, opts.endpoint, env);
    if (!named) return { switch: false, from, to: null, detail: 'named_unresolved' };
    let table = null;
    try { table = require('./routing-table').load(); } catch { /* in-code defaults */ }
    const keyOf = (c) => `${String(c.endpoint || '').toLowerCase()}\0${String(c.model || '').toLowerCase()}`;
    // Named by alias or id, `named` keeps the caller's string: its row must not come back as
    // another candidate, or a dead engine is switched to itself.
    const seen = new Set([keyOf(named), ...(rowNamed ? [keyOf(rowNamed)] : [])]);
    const rest = [];
    for (const row of tableRows) if (!seen.has(keyOf(row)) && seen.add(keyOf(row))) rest.push(row);
    for (const name of switchChainForSize(opts.size, table)) {
      const cand = switchCandidate(name, env);
      if (cand && cand.endpoint && !seen.has(keyOf(cand)) && seen.add(keyOf(cand))) rest.push(cand);
    }
    const candidates = [named, ...rest];
    const cmd = Object.prototype.hasOwnProperty.call(env, 'AUTOPILOT_LOCAL_SLOTS_CMD')
      ? String(env.AUTOPILOT_LOCAL_SLOTS_CMD).trim()
      : String(cfg.local_slots_cmd || '').trim();
    const docCache = { byUrl: new Map(), cmdDoc: undefined };
    const docFor = async (endpoint) => {
      if (cmd) {
        if (docCache.cmdDoc === undefined) docCache.cmdDoc = runSlotsCmd(cmd, env);
        return docCache.cmdDoc && docCache.cmdDoc.error ? null : (docCache.cmdDoc ? docCache.cmdDoc.doc : null);
      }
      const info = endpointInfo(env, endpoint);
      if (!info.ready || !info.baseUrl) return null;
      const url = slotsUrl(cfg, env, info.baseUrl);
      if (!url) return null;
      if (docCache.byUrl.has(url)) return docCache.byUrl.get(url);
      const res = await httpGet(url, HTTP_TIMEOUT_MS);
      let doc = null;
      if (res && !res.error && res.status === 200) {
        try { doc = JSON.parse(res.body); } catch { doc = null; }
      }
      docCache.byUrl.set(url, doc);
      return doc;
    };
    const state = new Map();
    for (const cand of candidates) {
      if (skip.has(String(cand.endpoint).toLowerCase())) {
        state.set(keyOf(cand), { state: 'tried', free: null });
        continue;
      }
      state.set(keyOf(cand), candidateStateFromSlotsDoc(await docFor(cand.endpoint), cand.needles));
    }
    const counts = new Map();
    for (const c of candidates) counts.set(String(c.endpoint).toLowerCase(), (counts.get(String(c.endpoint).toLowerCase()) || 0) + 1);
    const keyFor = (c) => ((counts.get(String(c.endpoint).toLowerCase()) || 0) > 1 && c.model ? `${c.endpoint}/${c.model}` : c.endpoint);
    const slots = Object.fromEntries(candidates.map((c) => [keyFor(c), (state.get(keyOf(c)) || {}).free ?? null]));
    const states = Object.fromEntries(candidates.map((c) => [keyFor(c), (state.get(keyOf(c)) || {}).state || 'unknown']));
    const namedState = state.get(keyOf(named)) || { state: 'unknown', free: null };
    const pauseLike = (s) => assumeDead || s === 'paused' || s === 'down' || s === 'draining' || s === 'absent'
      || (typeof s === 'string' && s.includes('+'));
    if (!assumeDead && namedState.state === 'unknown') {
      return { switch: false, from, to: null, detail: 'slot_query_failed', slots, states };
    }
    if (!assumeDead && !pauseLike(namedState.state) && namedState.state === 'full' && pinned) {
      return { switch: false, from, to: null, detail: 'named_pinned_full', slots, states };
    }
    if (!assumeDead && namedState.state === 'free') {
      return { switch: false, from, to: null, detail: 'named_free', slots, states };
    }
    const pick = candidates.find((c) => keyOf(c) !== keyOf(named)
      && !skip.has(String(c.endpoint).toLowerCase())
      && (state.get(keyOf(c)) || {}).state === 'free'
      && (state.get(keyOf(c)) || {}).free > 0) || null;
    return {
      switch: !!pick,
      from,
      to: pick ? { model: pick.model, endpoint: pick.endpoint, sandbox: pick.sandbox, family: pick.family } : null,
      free: pick ? state.get(keyOf(pick)).free : undefined,
      detail: pick ? (pauseLike(namedState.state) ? 'named_paused' : 'named_full')
        : (pauseLike(namedState.state) ? 'all_unavailable' : 'all_full'),
      slots,
      states,
    };
  }
  const named = resolveNamedCandidate(opts.model, opts.endpoint, env);
  if (!named) return { switch: false, from, to: null, detail: 'named_unresolved' };
  let table = null;
  try { table = require('./routing-table').load(); } catch { /* in-code defaults */ }
  const seen = new Set([named.endpoint.toLowerCase()]);
  const chain = switchChainForSize(opts.size, table)
    .map((name) => switchCandidate(name, env))
    .filter((c) => c && c.endpoint && !seen.has(c.endpoint.toLowerCase()) && seen.add(c.endpoint.toLowerCase()));
  const candidates = [named, ...chain];
  const cmd = Object.prototype.hasOwnProperty.call(env, 'AUTOPILOT_LOCAL_SLOTS_CMD')
    ? String(env.AUTOPILOT_LOCAL_SLOTS_CMD).trim()
    : String(cfg.local_slots_cmd || '').trim();
  const docCache = { byUrl: new Map(), cmdDoc: undefined };
  const docFor = async (endpoint) => {
    if (cmd) {
      if (docCache.cmdDoc === undefined) docCache.cmdDoc = runSlotsCmd(cmd, env);
      return docCache.cmdDoc && docCache.cmdDoc.error ? null : (docCache.cmdDoc ? docCache.cmdDoc.doc : null);
    }
    const info = endpointInfo(env, endpoint);
    if (!info.ready || !info.baseUrl) return null;
    const url = slotsUrl(cfg, env, info.baseUrl);
    if (!url) return null;
    if (docCache.byUrl.has(url)) return docCache.byUrl.get(url);
    const res = await httpGet(url, HTTP_TIMEOUT_MS);
    let doc = null;
    if (res && !res.error && res.status === 200) {
      try { doc = JSON.parse(res.body); } catch { doc = null; }
    }
    docCache.byUrl.set(url, doc);
    return doc;
  };
  const state = new Map();
  for (const cand of candidates) {
    if (skip.has(cand.endpoint.toLowerCase())) {
      state.set(cand.endpoint, { state: 'tried', free: null });
      continue;
    }
    state.set(cand.endpoint, candidateStateFromSlotsDoc(await docFor(cand.endpoint), cand.needles));
  }
  const slots = Object.fromEntries(candidates.map((c) => [c.endpoint, (state.get(c.endpoint) || {}).free ?? null]));
  const states = Object.fromEntries(candidates.map((c) => [c.endpoint, (state.get(c.endpoint) || {}).state || 'unknown']));
  const namedState = state.get(named.endpoint) || { state: 'unknown', free: null };
  const pauseLike = (s) => assumeDead || s === 'paused' || s === 'down' || s === 'draining' || s === 'absent'
    || (typeof s === 'string' && s.includes('+'));
  if (!assumeDead && namedState.state === 'unknown') {
    // No readable answer for the named seat: keep it, exactly like before.
    return { switch: false, from, to: null, detail: 'slot_query_failed', slots, states };
  }
  if (!assumeDead && !pauseLike(namedState.state) && namedState.state === 'full' && pinned) {
    return { switch: false, from, to: null, detail: 'named_pinned_full', slots, states };
  }
  if (!assumeDead && namedState.state === 'free') {
    return { switch: false, from, to: null, detail: 'named_free', slots, states };
  }
  // Named seat unusable (full, pause-like, or dead): the first free chain candidate in
  // chain order wins, rotated by the shared round-robin state so a burst of lanes
  // spreads over the free engines. Pause-like chain engines never pick.
  const freeCandidates = candidates.filter((c) => c.endpoint !== named.endpoint
    && !skip.has(c.endpoint.toLowerCase())
    && (state.get(c.endpoint) || {}).state === 'free'
    && (state.get(c.endpoint) || {}).free > 0);
  let pick = freeCandidates[0] || null;
  if (freeCandidates.length > 1) {
    const rrFile = roundRobinFile(env);
    pick = rotateByPrevious(freeCandidates, previousFamily(rrFile), (c) => c.endpoint)[0];
  }
  if (pick) recordFamily(roundRobinFile(env), pick.endpoint);
  return {
    switch: !!pick,
    from,
    to: pick ? { model: pick.model, endpoint: pick.endpoint, sandbox: pick.sandbox, family: pick.family } : null,
    free: pick ? state.get(pick.endpoint).free : undefined,
    detail: pick ? (pauseLike(namedState.state) ? 'named_paused' : 'named_full')
      : (pauseLike(namedState.state) ? 'all_unavailable' : 'all_full'),
    slots,
    states,
  };
}

function modelPoolLine(result, poolDoc, publishedOrder, size) {
  const skipNote = result.detail || result.preferred_detail || result.skipped || '';
  return `local-impl-slot: model-pool source=${poolDoc.source} version=${poolDoc.version == null ? 'unset' : poolDoc.version}`
    + ` published=${publishedOrder.map((r) => r.endpoint).join(',') || 'none'}`
    + ` chose=${result.choose ? `${result.endpoint}/${result.model}` : 'none'} size=${normalizeSize(size) || 'none'}`
    + `${skipNote ? ` skipped=${skipNote}` : ''}\n`;
}

// Append each candidate's live used/max to the model-pool line so the stderr
// record names why the choice was made (Fleet-Task 01MAEC9WN3). Only called
// when the capacity probe ran; without it the line is byte-identical to before.
function modelPoolCapacityLine(result, poolDoc, publishedOrder, capacity, size) {
  if (!capacity || !capacity.length) return '';
  return `local-impl-slot: model-pool capacity ${capacity.map((c) => `${c.endpoint}:used=${c.used ?? 'unknown'}/max=${c.max ?? 'unknown'}`).join(' ')} chose=${result.choose ? result.endpoint : 'none'} size=${normalizeSize(size) || 'none'}\n`;
}

async function main() {
  if (process.argv.includes('--switch-head')) {
    const i = process.argv.indexOf('--size');
    const rows = tableRowsForSize(i >= 0 ? process.argv[i + 1] : undefined, process.env);
    if (rows && rows.length) process.stdout.write(`${rows[0].model} ${rows[0].endpoint}\n`);
    return;
  }
  const swIdx = process.argv.indexOf('--switch-engine');
  if (swIdx >= 0) {
    const argOf = (name) => {
      const i = process.argv.indexOf(name);
      return i >= 0 ? process.argv[i + 1] : undefined;
    };
    const skipEndpoints = [];
    for (let i = swIdx + 1; i < process.argv.length; i++) {
      if (process.argv[i] === '--skip-endpoint' && i + 1 < process.argv.length) skipEndpoints.push(process.argv[i + 1]);
    }
    process.stdout.write(`${JSON.stringify(await switchEngineFor({ model: argOf('--model'), endpoint: argOf('--endpoint'), size: argOf('--size'),
      pinned: process.argv.includes('--pinned'), assumeDead: process.argv.includes('--assume-dead'), skipEndpoints }))}\n`);
    return;
  }
  if (process.argv.includes('--probe-only')) {
    // Load the endpoints env into process.env BEFORE probing, the same way dispatch-hetero.sh
    // does (autopilot_load_endpoints_env). resolve-endpoint.sh loads the file in its OWN child
    // and reports only token_present, never the value; without this load env[tokenEnv] is
    // undefined in the parent and a token-backed endpoint reads endpoint_not_ready (Fleet
    // 01M9K9EM79). An absent file is a no-op; a managed refusal stops the probe (exit 2) so no
    // dispatch proceeds with a caller-supplied override. The value never leaves this process.
    try {
      const loaded = require('./load-endpoints-env').loadEndpointsEnv({ env: process.env, warn: () => {} });
      if (loaded && loaded.rejected && loaded.endpointSource === 'managed') {
        process.stderr.write(`local-impl-slot: ${loaded.error || loaded.reason || 'endpoints_env_rejected'}\n`);
        process.exitCode = 2;
        return;
      }
    } catch { /* unreadable file: env only */ }
    const config = require('./routing-table').load().local_first;
    const roleArg = process.argv.indexOf('--role');
    const role = roleArg >= 0 ? process.argv[roleArg + 1] : undefined;
    if (roleArg >= 0) {
      // Refusal reasons go to stderr only: resolve-dispatch.sh treats non-empty probe
      // stdout as a local route, so stdout must stay empty (Fleet 01M9K9EM79).
      if (!config?.enabled) {
        process.stderr.write('local-impl-slot: local_first disabled\n');
        process.exitCode = 1;
        return;
      }
      const roles = Array.isArray(config?.roles) ? config.roles : [];
      if (!roles.includes(role)) {
        process.stderr.write(`local-impl-slot: role '${role}' not in local_first.roles (${roles.join(', ')})\n`);
        process.exitCode = 1;
        return;
      }
    }
    const sizeIdx = process.argv.indexOf('--size');
    const sizeArg = sizeIdx >= 0 ? process.argv[sizeIdx + 1] : undefined;
    const { result, poolDoc, publishedOrder, capacity } = await selectByPool({ env: process.env, role: roleArg >= 0 ? role : undefined, size: sizeArg });
    if (poolDoc) {
      // Source of the selection is visible: list version, what was chosen, and why each
      // earlier candidate was skipped (detail / preferred_detail name every probe failure).
      result.model_pool = {
        source: poolDoc.source,
        version: poolDoc.version,
        published: publishedOrder,
        skipped: poolDoc.skipped,
      };
      process.stderr.write(modelPoolLine(result, poolDoc, publishedOrder, sizeArg));
      process.stderr.write(modelPoolCapacityLine(result, poolDoc, publishedOrder, capacity, sizeArg));
    }
    console.log(JSON.stringify(result));
    // Not chosen exits 1, so resolve-dispatch keeps pool and load routing for this role.
    if (!result.choose) process.exitCode = 1;
    return;
  }
  const op = process.argv.indexOf('--lease-operation');
  if (op >= 0) {
    const operation = process.argv[op + 1];
    const urlArg = process.argv.indexOf('--lease-url');
    const idArg = process.argv.indexOf('--lease-id');
    const baseUrl = `${String(urlArg >= 0 ? process.argv[urlArg + 1] : '').replace(/\/$/, '')}/${encodeURIComponent(idArg >= 0 ? process.argv[idArg + 1] : '')}`;
    const tokenEnvArg = process.argv.indexOf('--token-env');
    const token = tokenEnvArg >= 0 ? String(process.env[process.argv[tokenEnvArg + 1]] || '') : '';
    const releasing = operation === 'release';
    const result = await leaseRequest(releasing ? baseUrl : `${baseUrl}/heartbeat`, releasing ? 'DELETE' : 'POST', token, null);
    process.exit(!result.error && (releasing ? result.status === 204 : result.status === 200) ? 0 : 1);
  }
  const i = process.argv.indexOf('--prompt-file');
  const promptFile = i >= 0 ? process.argv[i + 1] : '';
  const cwdIdx = process.argv.indexOf('--cwd');
  const cwd = cwdIdx >= 0 ? process.argv[cwdIdx + 1] : process.cwd();
  const sizeIdx = process.argv.indexOf('--size');
  process.stdout.write(`${JSON.stringify(await decide({ promptFile, cwd, size: sizeIdx >= 0 ? process.argv[sizeIdx + 1] : undefined }))}\n`);
}

if (require.main === module) main();

module.exports = {
  decide,
  contextBytes,
  estimateLocalContext,
  acquireLocalSlot,
  acquireLocalLease,
  leaseRequest,
  DEFAULT_BYTES,
  MAX_FILE_CONTEXT_BYTES,
  LOCAL_FAMILIES,
  DEFAULT_HEALTH_ENDPOINTS,
  namesFamily,
  previousFamily,
  recordFamily,
  chooseEndpoint,
  parseModelAllowlist,
  modelInAllowlist,
  effectiveCap,
  selectByPool,
  probeLocalHealth,
  probeLaneValue,
  switchEngineFor,
  tableRowsForSize,
  switchChainForSize,
  switchCandidate,
  candidateStateFromSlotsDoc,
  freeFromSlotsDoc,
  slotsFromCmd,
  slotsFromHttp,
  runSlotsCmd,
  readConfig,
  slotsUrl,
  endpointInfo,
};
