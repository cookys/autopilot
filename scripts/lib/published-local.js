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
//   - the address the dispatch would actually send to is an IP literal (hostnames
//     are never local) in a private range or, with the test-sandbox rules below,
//     the loopback range. BOTH addresses are judged: the host-config override
//     (AUTOPILOT_ENDPOINT_<NAME>_URL in the env or the endpoints env file) AND
//     the address resolve-endpoint.sh returns (the resolver takes the published
//     list first). When the caller supplies its own resolved base_url, that
//     address is judged too. Either address that is loopback is judged by the
//     loopback rules below; an override pointing somewhere the list does not
//     describe stays refused. A resolution that fails or yields no address on
//     any of the sources fails closed;
//   - when the caller supplies the resolved address, its host and port must match
//     one of the endpoint's published rows exactly.
// Private ranges: 10/8, 172.16/12, 192.168/16, IPv6 fc00::/7. Loopback
// (127/8, ::1) is local only in a test sandbox (AUTOPILOT_TEST_POOL_LOOPBACK=1
// and HOME different from the user's real home), and never for restricted
// Chinese-family names on any row of the endpoint or on any dispatched model
// name; a restricted name on a private (non-loopback) address stays local by
// the address alone. In-code endpoint names keep their existing behaviour and
// are not judged here.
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
// The endpoint names resolve-endpoint.sh accepts (its NAME_RE). A name outside
// it resolves to nothing, so a caller would have to fail closed.
const ENDPOINT_NAME_RE = /^[A-Za-z0-9_]+$/;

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

// resolveEndpointAddress(name, env): the SAME endpoint resolution
// cn-model-dispatch-gate.js runs (scripts/resolve-endpoint.sh in a child), so a
// caller that has no address of its own still judges where the dispatch would
// actually send. The child_process require is deferred to the first call:
// cn-model-dispatch-gate requires this module at load, so a top-level require
// back through it would cycle. Unusable name, failing spawn or unparseable
// JSON all give null — the caller then fails closed.
function resolveEndpointAddress(name, env) {
  const endpoint = String(name || '').trim();
  if (!ENDPOINT_NAME_RE.test(endpoint)) return null;
  try {
    const { spawnSync } = require('child_process');
    const script = path.join(__dirname, '..', 'resolve-endpoint.sh');
    const r = spawnSync('bash', [script, endpoint], {
      cwd: process.cwd(),
      env: { ...(env || process.env) },
      encoding: 'utf8',
      timeout: 15000,
    });
    if (!r || r.error) return null;
    const line = String(r.stdout || '').split('\n').find((s) => s.startsWith('{'));
    if (!line) return null;
    const doc = JSON.parse(line);
    return doc && typeof doc.base_url === 'string' ? doc.base_url : null;
  } catch {
    return null;
  }
}

// The host-config sources an endpoint name can be pointed at: the process env
// AUTOPILOT_ENDPOINT_<NAME>_URL, then the endpoints env file
// (AUTOPILOT_ENDPOINTS_ENV, else <HOME>/.autopilot/endpoints.env — same file and
// precedence resolve-endpoint.sh's own fallback uses, existing env wins).
// Returns { url } when a host setting names the endpoint with a non-empty URL,
// otherwise null. This is the address the host ACTUALLY sends to when it
// dispatches that name, independent of what the published list says.
function hostOverrideUrl(name, env) {
  const up = String(name || '').trim().toUpperCase();
  if (!up) return null;
  const key = `AUTOPILOT_ENDPOINT_${up}_URL`;
  const copy = { ...(env || process.env) };
  const file = copy.AUTOPILOT_ENDPOINTS_ENV || path.join(copy.HOME || os.homedir(), '.autopilot', 'endpoints.env');
  try {
    require('./load-endpoints-env').loadEndpointsEnv({ path: file, env: copy, warn: () => {} });
  } catch { /* unreadable file: env only */ }
  const url = copy[key];
  if (typeof url !== 'string' || url.trim() === '') return null;
  return { url };
}

// The published rows serving <endpoint> by the endpoint column only (all of
// them, rank order), or an empty list. A row for one endpoint can carry any
// number of model ids; a name-only judgment must see every one, not just the
// first.
function publishedRows(endpoint, opts = {}) {
  const needle = String(endpoint || '').trim().toLowerCase();
  if (!needle) return [];
  try {
    const { list } = modelPool.localEngines('', opts);
    return list.filter((row) => String(row.endpoint).toLowerCase() === needle);
  } catch {
    return [];
  }
}

// The published row serving <endpoint> by the endpoint column only, or null.
function publishedRow(endpoint, opts = {}) {
  return publishedRows(endpoint, opts)[0] || null;
}

// True when ANY identifying field of ANY row of <endpoint> — or any of the
// names the dispatch carries — names a restricted Chinese family. <model> is a
// name or a list of names, each judged on its own: joining them into one string
// would let a general name earlier in the list hide a restricted name later in
// it. A restricted name on loopback is never released by the test-sandbox
// allowance; on a private (non-loopback) address the restriction is not this
// judgment's business.
function endpointRestrictedHit(endpoint, model, opts = {}) {
  for (const row of publishedRows(endpoint, opts)) {
    if (restrictedNameHit(row)) return true;
  }
  const names = Array.isArray(model) ? model : [model];
  for (const raw of names) {
    const needle = String(raw || '').trim();
    if (needle && (RESTRICTED_KEYWORDS.test(needle) || RESTRICTED_FAMILIES.includes(familyOfEngine(needle)))) return true;
  }
  return false;
}

// The shared judgment. `resolvedBaseUrl` is an address the dispatch could send
// to when the caller supplies one (it is judged with the same rules). The
// judgment ALWAYS looks at BOTH host-config sources on its own, never at one
// alone: the override (AUTOPILOT_ENDPOINT_<NAME>_URL in the process env or the
// endpoints env file) names where the host can point the endpoint, and the
// endpoint resolves through resolve-endpoint.sh — the same path
// cn-model-dispatch-gate runs, published list first. Either address that is
// loopback is judged by the loopback rules (the test-sandbox proof, never a
// restricted name), so an override to a private address cannot mask a loopback
// list address; an override pointing somewhere the list does not describe stays
// refused (the dispatch sends to the override, which the rows never describe).
// A source that resolves to no address is not judged by itself; a NON-EMPTY
// source that does not parse refuses the endpoint outright (never dropped as
// "no source"). When NO source yields an address the judgment fails closed
// (false): an unresolved endpoint is never released as local.
function isPublishedLocalEndpoint(endpoint, resolvedBaseUrl, opts = {}) {
  const env = (opts && opts.env) || process.env;
  // In-code endpoint names (local-sandbox-endpoints.json) keep their existing
  // behaviour everywhere: this shared judgment only judges published NEW
  // endpoint names, so an in-code name never rides a published row here.
  if (isInCodeLocalEndpoint(endpoint)) return false;
  const rows = publishedRows(endpoint, opts);
  if (!rows.length) return false;
  // Every address source, each parsed with parseBaseUrl (bracketed IPv6 host
  // included); null when the source yields no usable address. A NON-EMPTY
  // source that does not parse is refused outright, not dropped: it names
  // somewhere the dispatch could send to that no row describes.
  const callerAddress = typeof resolvedBaseUrl === 'string' ? resolvedBaseUrl.trim() : '';
  const callerUrl = callerAddress ? parseBaseUrl(callerAddress) : null;
  const override = hostOverrideUrl(endpoint, env);
  const overrideRaw = override && typeof override.url === 'string' ? override.url.trim() : '';
  const overrideUrl = overrideRaw ? parseBaseUrl(overrideRaw) : null;
  const resolvedRaw = String(resolveEndpointAddress(endpoint, env) || '').trim();
  const resolvedUrl = resolvedRaw ? parseBaseUrl(resolvedRaw) : null;
  if ((callerAddress && !callerUrl) || (overrideRaw && !overrideUrl) || (resolvedRaw && !resolvedUrl)) return false;
  // The override is the address the host ACTUALLY sends to when it is set, so
  // it must match a published row's host and port exactly: a host override that
  // points the name somewhere the list does not describe is not the published
  // local seat. The resolver's answer is the list's own address (roster
  // priority), so it needs no match check.
  if (overrideUrl) {
    let matched = false;
    for (const row of rows) {
      if (!row.base_url) continue;
      const rowUrl = parseBaseUrl(row.base_url);
      if (!rowUrl) continue;
      if (hostKey(overrideUrl.host) === hostKey(rowUrl.host) && overrideUrl.port === rowUrl.port) { matched = true; break; }
    }
    if (!matched) return false;
  }
  const clsOf = (url) => (url ? classifyHost(url.host) : '');
  const callerCls = clsOf(callerUrl);
  const overrideCls = clsOf(overrideUrl);
  const resolvedCls = clsOf(resolvedUrl);
  // Fail closed when no source yielded an address at all.
  if (!callerCls && !overrideCls && !resolvedCls) return false;
  // A public (reject) address on any source is never local.
  if (callerCls === 'reject' || overrideCls === 'reject' || resolvedCls === 'reject') return false;
  // Loopback on ANY source is judged by the loopback rules: the test-sandbox
  // proof, and never a restricted name anywhere on the endpoint (any row's
  // identity, or any name the caller carries) — even with the proof. A
  // private (non-loopback) address is not restricted here — the address, not
  // the name, decides that seat.
  if (callerCls === 'loopback' || overrideCls === 'loopback' || resolvedCls === 'loopback') {
    if (endpointRestrictedHit(endpoint, opts && opts.model, opts)) return false;
    if (!isTestSandbox(env)) return false;
  }
  // A caller-supplied address must still match a published row of this endpoint
  // exactly (host and port): the dispatch would send there, not to the listed
  // seat.
  if (callerUrl) {
    let matched = false;
    for (const row of rows) {
      if (!row.base_url) continue;
      const rowUrl = parseBaseUrl(row.base_url);
      if (!rowUrl) continue;
      if (hostKey(callerUrl.host) === hostKey(rowUrl.host) && callerUrl.port === rowUrl.port) { matched = true; break; }
    }
    if (!matched) return false;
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
//   - BOTH host-config addresses are judged (the shared judgment's rule, same
//     parseBaseUrl parsing): the host-config override (AUTOPILOT_ENDPOINT_<NAME>_URL
//     in the process env or in the endpoints env file) AND the address
//     resolveEndpointAddress returns (resolve-endpoint.sh, published list first).
//     A non-empty address that does not parse refuses the name outright (never
//     dropped as "no source"); a source that resolves to nothing, is public, or
//     is loopback without the test-sandbox proof also fails the name; so does
//     having neither address. This
//     judgment does NOT require an address to equal the row's base_url (an
//     in-code endpoint's address may legitimately come from host config alone).
//   - neither the name nor the row hits a restricted family.
function isInCodePublishedLocalModel(endpoint, model, opts = {}) {
  const env = (opts && opts.env) || process.env;
  const name = String(endpoint || '').trim();
  const needle = String(model || '').trim().toLowerCase();
  if (!name || !needle) return false;
  if (!isInCodeLocalEndpoint(name)) return false;
  const rows = publishedRows(name, opts);
  if (!rows.length) return false;
  // The model name itself must not name a restricted family either.
  if (RESTRICTED_KEYWORDS.test(needle) || RESTRICTED_FAMILIES.includes(familyOfEngine(needle))) return false;
  // The actual addresses first: BOTH the override and the resolver's answer are
  // judged. A non-empty address that does not parse refuses the name outright
  // (never dropped as "no source"); a source that resolves to nothing usable is
  // not judged by itself; with neither address there is nothing to release the
  // name on.
  const override = hostOverrideUrl(name, env);
  const overrideRaw = override && typeof override.url === 'string' ? override.url.trim() : '';
  const overrideUrl = overrideRaw ? parseBaseUrl(overrideRaw) : null;
  const resolvedRaw = String(resolveEndpointAddress(name, env) || '').trim();
  const resolvedUrl = resolvedRaw ? parseBaseUrl(resolvedRaw) : null;
  if ((overrideRaw && !overrideUrl) || (resolvedRaw && !resolvedUrl)) return false;
  if (!overrideUrl && !resolvedUrl) return false;
  for (const url of [overrideUrl, resolvedUrl]) {
    if (!url) continue;
    const cls = classifyHost(url.host);
    if (cls === 'reject') return false;
    if (cls === 'loopback' && !isTestSandbox(env)) return false;
  }
  for (const row of rows) {
    const rowName = String(row.model || '').toLowerCase() === needle
      || String(row.id || '').toLowerCase() === needle
      || (Array.isArray(row.aliases) && row.aliases.some((a) => String(a).toLowerCase() === needle));
    if (!rowName) continue;
    if (restrictedNameHit(row)) continue;
    return true;
  }
  return false;
}

// x-lane seat value for published local probes: AUTOPILOT_LANE, then
// FLEET_SEAT, then the fixed fallback. Unusable values fall through.
function seatLaneValue(env = process.env) {
  for (const key of ['AUTOPILOT_LANE', 'FLEET_SEAT']) {
    const v = env && env[key];
    if (typeof v === 'string' && LANE_VALUE_RE.test(v) && v !== '.' && v !== '..') return v.toLowerCase();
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
  publishedRows,
  endpointRestrictedHit,
  resolveEndpointAddress,
  hostOverrideUrl,
  isPublishedLocalEndpoint,
  isInCodePublishedLocalModel,
  seatLaneValue,
};
