'use strict';
// published-local.js — the ONE shared judgment "is this published local_engines
// endpoint actually local?" (Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF).
//
// Used by cn-model-dispatch-gate, data-class-policy, supplier-preflight,
// local-impl-slot (probeLaneValue) and endpoint-probe so a published engine
// name is judged identically everywhere. A name counts as local only when ALL
// of these hold:
//   - a fleet.model-pool local_engines row has dispatch.endpoint equal to the
//     name (endpoint column only, never id/model/alias) and the row passed
//     model-pool's per-row format checks (localEngines drops bad rows);
//   - the row carries a base_url whose host is an IP literal (hostnames are
//     never local) in a private range or, with the test-sandbox rules below,
//     the loopback range;
//   - when the caller supplies the resolved base_url (resolve-endpoint's
//     answer), its host and port match the row's base_url exactly.
// Private ranges: 10/8, 172.16/12, 192.168/16, IPv6 fc00::/7. Loopback
// (127/8, ::1) is local only in a test sandbox (AUTOPILOT_TEST_POOL_LOOPBACK=1
// and HOME different from the user's real home), and never for restricted
// Chinese-family names. In-code endpoint names keep their existing behaviour
// and are not judged here.
//
// Address judgment looks at the PARSED address, never the spelling: decimal
// integers, hex, leading-zero (octal) and short dotted forms, 169.254/16 and
// IPv4-mapped IPv6 (::ffff:...) are all rejected.
//
// Node >= 20.10, built-ins only.

const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { familyOfEngine } = require('./stage-write');
const modelPool = require('./model-pool');

const RESTRICTED_FAMILIES = Object.freeze(['moonshot', 'zhipu', 'alibaba', 'deepseek', 'minimax', 'qoder']);
const RESTRICTED_KEYWORDS = /moonshot|zhipu|alibaba|deepseek|minimax|qoder/i;
const LOCAL_RUNNERS = Object.freeze(['cc-shim', 'local']);
const LANE_VALUE_RE = /^[A-Za-z0-9._-]+$/;

function isLocalRunner(runner) {
  return LOCAL_RUNNERS.includes(String(runner || '').trim().toLowerCase());
}

// http(s)://<authority>[/path] with no userinfo, query, fragment or
// whitespace. Returns { scheme, host, port } with the effective port
// (explicit, else 80/443), or null when the shape is unusable. A bare
// (unbracketed) IPv6 host is never a valid URL host here.
function parseBaseUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '' || /\s/.test(raw)
    || raw.includes('?') || raw.includes('#')) return null;
  const m = /^(https?):\/\/([^/]+)(\/.*)?$/.exec(raw);
  if (!m) return null;
  const authority = m[2];
  if (authority.includes('@')) return null;
  let host;
  let portStr = '';
  if (authority.startsWith('[')) {
    const bracket = /^(\[[0-9a-fA-F:]+\])(:(\d{1,5}))?$/.exec(authority);
    if (!bracket) return null;
    host = bracket[1].slice(1, -1);
    portStr = bracket[3] || '';
  } else {
    const withPort = /^(.*):(\d{1,5})$/.exec(authority);
    if (withPort) {
      host = withPort[1];
      portStr = withPort[2];
    } else {
      host = authority;
    }
    if (host.includes(':')) return null; // bare IPv6
  }
  if (!host) return null;
  if (portStr && !(Number(portStr) >= 1 && Number(portStr) <= 65535)) return null;
  return { scheme: m[1], host, port: portStr ? Number(portStr) : (m[1] === 'https' ? 443 : 80) };
}

function canonicalIpv4Parts(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1);
  if (parts.some((t) => (t.length > 1 && t.startsWith('0')) || Number(t) > 255)) return null;
  return parts.map(Number);
}

// Expand an IPv6 literal to its eight 16-bit groups, or null when it is not
// a well-formed literal. Embedded dotted-quad tails (e.g. ::ffff:127.0.0.1)
// are folded into the last two groups so mapped addresses are seen as such.
function expandIpv6(host) {
  const lower = String(host || '').trim().toLowerCase();
  if (!net.isIPv6(lower)) return null;
  let h = lower;
  const lastColon = h.lastIndexOf(':');
  const tail = h.slice(lastColon + 1);
  if (/^\d+\.\d{1,3}\.\d+\.\d{1,3}$/.test(tail)) {
    const parts = tail.split('.');
    if (parts.some((t) => (t.length > 1 && t.startsWith('0')) || Number(t) > 255)) return null;
    const nums = parts.map(Number);
    h = `${h.slice(0, lastColon + 1)}${((nums[0] << 8) | nums[1]).toString(16)}:${((nums[2] << 8) | nums[3]).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    const groups = left.map((g) => parseInt(g, 16));
    return groups.some(Number.isNaN) ? null : groups;
  }
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right].map((g) => parseInt(g, 16));
  return groups.some(Number.isNaN) ? null : groups;
}

// 'private' | 'loopback' | 'reject' — judged on the parsed address only.
function classifyHost(host) {
  const h = String(host || '').trim();
  const v4 = canonicalIpv4Parts(h);
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return 'loopback';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
    return 'reject'; // 169.254/16 link-local, public, and everything else
  }
  if (net.isIPv6(h)) {
    const groups = expandIpv6(h);
    if (!groups) return 'reject';
    // IPv4-mapped (::ffff:a.b.c.d, in dotted or hex form) is not an IPv6 local.
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return 'reject';
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return 'loopback';
    if ((groups[0] & 0xfe00) === 0xfc00) return 'private'; // fc00::/7 ULA
    return 'reject';
  }
  return 'reject'; // hostnames and every non-canonical spelling
}

function isPrivateHost(host) { return classifyHost(host) === 'private'; }
function isLoopbackHost(host) { return classifyHost(host) === 'loopback'; }

// Canonical comparison key: IPv4 as written (canonical only), IPv6 expanded.
function hostKey(host) {
  const h = String(host || '').trim();
  if (canonicalIpv4Parts(h)) return `v4:${h}`;
  const groups = expandIpv6(h);
  if (groups) return `v6:${groups.join(':')}`;
  return `name:${h.toLowerCase()}`;
}

// True when any identifying field (id, model, alias, endpoint) names a
// restricted Chinese family. A restricted name on loopback is never local.
function restrictedNameHit(row) {
  if (!row || typeof row !== 'object') return false;
  const candidates = [row.id, row.model, row.endpoint,
    ...(Array.isArray(row.aliases) ? row.aliases : [])];
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue;
    if (RESTRICTED_KEYWORDS.test(c)) return true;
    if (RESTRICTED_FAMILIES.includes(familyOfEngine(c))) return true;
  }
  return false;
}

// Test-sandbox proof for the loopback allowance: the explicit opt-in AND a
// HOME that is not the user's real home (a sandbox HOME). Pure in `env`;
// never reads or writes the real home directory.
function isTestSandbox(env = process.env) {
  if (String((env && env.AUTOPILOT_TEST_POOL_LOOPBACK) || '') !== '1') return false;
  const home = String((env && env.HOME) || '').trim();
  if (!home) return false;
  let real = '';
  try { real = os.userInfo().homedir || ''; } catch { return false; }
  return Boolean(real) && home !== real;
}

// The in-code local endpoint names (local-sandbox-endpoints.json
// local_sandbox_endpoints), case-insensitive. These keep their pre-pool
// behaviour in every gate; the shared judgment never decides them.
const LOCAL_ENDPOINTS_PATH = path.join(__dirname, 'local-sandbox-endpoints.json');
let inCodeCache = null;
function inCodeLocalEndpoints() {
  if (inCodeCache) return inCodeCache;
  let names = [];
  try {
    const doc = JSON.parse(fs.readFileSync(LOCAL_ENDPOINTS_PATH, 'utf8'));
    if (doc && Array.isArray(doc.local_sandbox_endpoints)) names = doc.local_sandbox_endpoints.map(String);
  } catch { /* unreadable registry: no in-code names */ }
  inCodeCache = names;
  return names;
}
function isInCodeLocalEndpoint(endpoint) {
  const needle = String(endpoint || '').trim().toLowerCase();
  return Boolean(needle) && inCodeLocalEndpoints().some((n) => n.toLowerCase() === needle);
}

// The published row serving <endpoint> by the endpoint column only, or null.
function publishedRow(endpoint, opts = {}) {
  const needle = String(endpoint || '').trim().toLowerCase();
  if (!needle) return null;
  try {
    const { list } = modelPool.localEngines('', opts);
    const hit = list.find((row) => String(row.endpoint).toLowerCase() === needle);
    return hit || null;
  } catch {
    return null;
  }
}

// The shared judgment. `resolvedBaseUrl` (resolve-endpoint's base_url) is
// compared against the row's base_url when supplied; name-only callers omit
// it and get the row + address-class judgment.
function isPublishedLocalEndpoint(endpoint, resolvedBaseUrl, opts = {}) {
  const env = (opts && opts.env) || process.env;
  // In-code endpoint names (local-sandbox-endpoints.json) keep their existing
  // behaviour everywhere: this shared judgment only judges published NEW
  // endpoint names, so an in-code name never rides a published row here.
  if (isInCodeLocalEndpoint(endpoint)) return false;
  const row = publishedRow(endpoint, opts);
  if (!row || !row.base_url) return false;
  const rowUrl = parseBaseUrl(row.base_url);
  if (!rowUrl) return false;
  const cls = classifyHost(rowUrl.host);
  if (cls === 'reject') return false;
  if (cls === 'loopback') {
    if (restrictedNameHit(row)) return false;
    if (!isTestSandbox(env)) return false;
  }
  if (typeof resolvedBaseUrl === 'string' && resolvedBaseUrl.trim() !== '') {
    const resolved = parseBaseUrl(resolvedBaseUrl);
    if (!resolved) return false;
    if (hostKey(resolved.host) !== hostKey(rowUrl.host) || resolved.port !== rowUrl.port) return false;
  }
  return true;
}

// Data-class-only release for a model name published on an IN-CODE endpoint
// (llmgw and friends), where isPublishedLocalEndpoint deliberately stays
// false. A name counts as a published local model of <endpoint> only when ALL
// hold:
//   - <endpoint> is an in-code local endpoint name;
//   - some validated local_engines row (all rows, not just the first) has
//     dispatch.endpoint equal to it AND model, id or alias equal to the name;
//   - that row's base_url host is private (loopback only under the
//     test-sandbox proof, via isTestSandbox);
//   - when AUTOPILOT_ENDPOINT_<NAME>_URL is set, its parsed host is private
//     too (loopback only under the test-sandbox proof) — a public override
//     never releases the name;
//   - neither the name nor the row hits a restricted family.
function isInCodePublishedLocalModel(endpoint, model, opts = {}) {
  const env = (opts && opts.env) || process.env;
  const name = String(endpoint || '').trim();
  const needle = String(model || '').trim().toLowerCase();
  if (!name || !needle) return false;
  if (!isInCodeLocalEndpoint(name)) return false;
  let list;
  try {
    list = modelPool.localEngines('', opts).list;
  } catch {
    return false;
  }
  if (!Array.isArray(list) || !list.length) return false;
  // The env override is judged once, before any row: a public override fails
  // every row of this endpoint.
  const override = env[`AUTOPILOT_ENDPOINT_${name.toUpperCase()}_URL`];
  let overrideClass = null;
  if (typeof override === 'string' && override.trim() !== '') {
    const parsed = parseBaseUrl(override);
    if (!parsed) return false;
    overrideClass = classifyHost(parsed.host);
    if (overrideClass === 'reject') return false;
    if (overrideClass === 'loopback' && !isTestSandbox(env)) return false;
  }
  for (const row of list) {
    if (String(row.endpoint || '').toLowerCase() !== name.toLowerCase()) continue;
    const rowName = String(row.model || '').toLowerCase() === needle
      || String(row.id || '').toLowerCase() === needle
      || (Array.isArray(row.aliases) && row.aliases.some((a) => String(a).toLowerCase() === needle));
    if (!rowName) continue;
    if (!row.base_url) continue;
    const rowUrl = parseBaseUrl(row.base_url);
    if (!rowUrl) continue;
    const cls = classifyHost(rowUrl.host);
    if (cls === 'reject') continue;
    if (cls === 'loopback' && !isTestSandbox(env)) continue;
    if (restrictedNameHit(row)) continue;
    // The model name itself must not name a restricted family either.
    if (RESTRICTED_KEYWORDS.test(needle) || RESTRICTED_FAMILIES.includes(familyOfEngine(needle))) continue;
    return true;
  }
  return false;
}

// x-lane seat value for published local probes: AUTOPILOT_LANE, then
// FLEET_SEAT, then the fixed fallback. Unusable values fall through.
function seatLaneValue(env = process.env) {
  for (const key of ['AUTOPILOT_LANE', 'FLEET_SEAT']) {
    const v = env && env[key];
    if (typeof v === 'string' && LANE_VALUE_RE.test(v) && v !== '.' && v !== '..') return v;
  }
  return 'autopilot';
}

module.exports = {
  RESTRICTED_FAMILIES,
  LOCAL_RUNNERS,
  parseBaseUrl,
  classifyHost,
  isPrivateHost,
  isLoopbackHost,
  hostKey,
  expandIpv6,
  restrictedNameHit,
  isInCodeLocalEndpoint,
  inCodeLocalEndpoints,
  isTestSandbox,
  isLocalRunner,
  publishedRow,
  isPublishedLocalEndpoint,
  isInCodePublishedLocalModel,
  seatLaneValue,
};
