'use strict';
// routing-table.js — single-source reader for scripts/lib/routing-table.json.
//
// Exports: load(), role(name), treeRole(name), implementerEngines(), implementerEngine(name, opts), trio(), seatPreference(), lanes(), pace(), poolMechRoute(), ROUTING_TABLE_PATH.
// CLI:     node scripts/lib/routing-table.js role <name>
//          node scripts/lib/routing-table.js tree-role <name>
//          node scripts/lib/routing-table.js implementer-engine <name> [--role <role>]
//          node scripts/lib/routing-table.js trio
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');

const DEFAULT_PATH = path.join(__dirname, 'routing-table.json');

let _cachedPath = null;
let _cachedData = null;

function resolvePath() {
  return process.env.AUTOPILOT_ROUTING_TABLE_PATH || DEFAULT_PATH;
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) {
      deepFreeze(obj[key]);
    }
  }
  return obj;
}

function load() {
  const target = resolvePath();
  if (_cachedData && _cachedPath === target) {
    return _cachedData;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (e) {
    const err = new Error(`routing-table: unreadable table (${e.message})`);
    err.code = 3;
    throw err;
  }
  const seats = (parsed.implementer_order?.tiers || []).flatMap(t => t.seats || []).filter(s => s.key !== 'claude');
  if (parsed.pace && parsed.implementer_order?.tiers) parsed.pace.implementer_tiers = parsed.implementer_order.tiers;
  if (parsed.pace && seats.length) {
    parsed.pace.priority ||= {};
    // Dedupe (first occurrence wins): implementer_order tiers may list the same
    // runner twice for different models (e.g. two kimi seats); the pace priority
    // is a runner order, so each runner gets one rung. role_models below still
    // sees every seat (last one wins, unchanged).
    parsed.pace.priority.implementer = [...new Set(seats.map(s => s.key))];
    parsed.pace.role_models ||= {};
    parsed.pace.role_models.implementer ||= {};
    for (const seat of seats) parsed.pace.role_models.implementer[seat.key] = seat.model;
  }
  _cachedPath = target;
  _cachedData = deepFreeze(parsed);
  return _cachedData;
}

function role(name) {
  const roles = load().roles || {};
  return Object.prototype.hasOwnProperty.call(roles, name) ? roles[name] : null;
}

function treeRole(name) {
  const treeRoles = load().tree_roles || {};
  return Object.prototype.hasOwnProperty.call(treeRoles, name) ? treeRoles[name] : null;
}

function resolveEndpointsPath(endpointsPath) {
  if (endpointsPath) return endpointsPath;
  const sibling = path.join(path.dirname(resolvePath()), 'local-sandbox-endpoints.json');
  if (fs.existsSync(sibling)) return sibling;
  return path.join(__dirname, 'local-sandbox-endpoints.json');
}

function endpointMaxRunning(endpoint, endpointsPath) {
  if (!endpoint || typeof endpoint !== 'string') return 1;
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(resolveEndpointsPath(endpointsPath), 'utf8'));
  } catch (e) {
    const err = new Error(`routing-table: unreadable local-sandbox-endpoints.json (${e.message})`);
    err.code = 3;
    throw err;
  }
  const roster = require('./local-sandbox-roster');
  const fromRecord = roster.maxRunning(doc, endpoint);
  const value = fromRecord == null
    ? (() => {
      const map = doc && doc.endpoint_max_running;
      if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
      const needle = endpoint.trim().toLowerCase();
      for (const [k, v] of Object.entries(map)) {
        if (String(k).toLowerCase() === needle) return v;
      }
      return null;
    })()
    : fromRecord;
  if (value == null) return 1;
  if (Number.isSafeInteger(value) && value >= 1) return value;
  const err = new Error(`routing-table: invalid endpoint_max_running for '${endpoint}': expected positive integer >= 1`);
  err.code = 3;
  throw err;
}

function implementerEngines() {
  const engines = load().implementer_engines;
  return engines && typeof engines === 'object' && !Array.isArray(engines) ? engines : {};
}

function engineStatus(entry) {
  return typeof entry.status === 'string' ? entry.status.trim() : '';
}

function engineSelectable(entry) {
  const status = engineStatus(entry);
  return !status || status === 'ready';
}

function readNamedEnv(env, name) {
  if (!name || typeof name !== 'string') return '';
  return String((env || process.env)[name] || '').trim();
}

// The published local engine row (fleet.model-pool/1 local_engines[].dispatch) that
// serves this engine. Lazy require: the model-pool reader owns the feed/cache/builtin
// load order (Fleet 01MAEC9WN3). Matching is delegated to model-pool's poolEndpoint —
// no second matcher here — so an ENDPOINT-name lookup finds a newly published engine
// whose id/model/alias differ (Fleet 01MAEC9WN3 round 4). The caller's env flows
// through, so a caller with a sandboxed env reads the same list every other rail in
// that env reads (review round 2).
function poolRowFor(needleName, endpoint, env) {
  let mp;
  try { mp = require('./model-pool'); } catch { return null; }
  const ep = String(endpoint || '').trim();
  const needle = String(needleName || '').trim();
  if (!needle && !ep) return null;
  let hit = null;
  try {
    hit = (ep && mp.poolEndpoint(ep, { env: env || process.env, matches: 'endpoint' }))
      || (needle && mp.poolEndpoint(needle, { env: env || process.env }))
      || null;
  } catch { return null; }
  return hit ? { row: hit, pool_source: hit.pool_source, pool_version: hit.pool_version } : null;
}

// A published engine the routing table does not carry: synthesized from the pool row,
// bwrap-sandboxed like every local seat. max_concurrency and base_url come from the list.
function poolImplementerEngine(name, opts = {}) {
  const hit = poolRowFor(name, '', opts.env);
  if (!hit) return null;
  const { row } = hit;
  // The role gate reads the WHOLE roles array, not just the first entry (review
  // round 2): a row published for ['reviewer', 'implementer'] serves either role.
  const wanted = opts.role ? String(opts.role).trim().toLowerCase() : '';
  if (wanted && !row.roles.some((r) => String(r).toLowerCase() === wanted)) return null;
  const entryRole = (wanted && row.roles.find((r) => String(r).toLowerCase() === wanted))
    || row.roles[0] || 'implementer';
  const foremanEntry = role('foreman');
  const out = {
    engine: row.id,
    model: row.model,
    mode: 'default',
    agent: '',
    runner: 'cc-shim',
    endpoint: row.endpoint,
    sandbox: 'bwrap',
    role: entryRole,
    foreman: (foremanEntry && foremanEntry.model) || 'gpt-6.1-terra',
    family: row.family || 'unknown',
    local: true,
    counts_toward_claude_subagent_cap: false,
    max_running: row.max_concurrency || 1,
    max_running_source: 'model_pool',
    provenance: `fleet.model-pool ${row.id} (source=${hit.pool_source} version=${hit.pool_version == null ? 'unset' : hit.pool_version})`,
  };
  if (row.base_url) out.base_url = row.base_url;
  return out;
}

function notReadyResult(matched, reason) {
  return {
    status: 'not ready',
    ready: false,
    reason,
    engine: matched.key || matched.model || '',
    runner: matched.runner || '',
    endpoint: matched.endpoint || '',
  };
}

function findImplementerEngine(name, opts = {}) {
  const needle = String(name || '').trim().toLowerCase();
  if (!needle) return null;
  const engines = implementerEngines();
  // Exact names first: an endpoint roster lists every model on that endpoint,
  // so a second model (inkling2 on llmgw) must not be claimed by the first row.
  for (const pass of ['exact', 'roster']) {
    for (const [entryName, entry] of Object.entries(engines)) {
      if (!entry || typeof entry !== 'object') continue;
      const own = [entryName, entry.key, entry.model, ...(Array.isArray(entry.aliases) ? entry.aliases : [])];
      const candidates = pass === 'exact' ? own : [entry.endpoint];
      const lower = candidates.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().toLowerCase());
      if (lower.includes(needle)) return entry;
      if (pass === 'roster' && entry.endpoint) {
        const roster = require('./local-sandbox-roster');
        const fromRoster = roster.aliasesOf(roster.load(resolveEndpointsPath(opts.endpointsPath)), entry.endpoint);
        if (fromRoster.some((x) => typeof x === 'string' && x.trim().toLowerCase() === needle)) return entry;
      }
    }
  }
  return null;
}

// localRouteForModel — the local seat a bare model name (no runner, no endpoint) belongs to:
// { runner: 'local', endpoint, engine } when the table (aliases included) lists the model as a
// LOCAL engine, else null. The offload sender and the build host both call this one lookup, so
// the two ends cannot pick differently (Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R). It reads the
// table only: whether THIS host can reach the endpoint is the caller's readiness check, and an
// unset URL must surface there, never read as "not a local model". For the same reason a table
// without an engine list, or a local row without an endpoint, throws (code 3) instead of null.
function localRouteForModel(name, opts = {}) {
  const invalid = (why) => Object.assign(new Error(`routing-table: ${why}`), { code: 3 });
  const engines = load().implementer_engines;
  if (!engines || typeof engines !== 'object' || Array.isArray(engines)) throw invalid('no implementer_engines object');
  const entry = findImplementerEngine(name, opts);
  if (!entry || entry.local !== true) return null;
  if (!engineSelectable(entry)) throw invalid(`local engine '${name}' is off (${engineStatus(entry)})`);
  if (typeof entry.endpoint !== 'string' || !entry.endpoint.trim()) throw invalid(`local engine '${name}' has no endpoint`);
  return { runner: 'local', endpoint: entry.endpoint, engine: entry.key || entry.model || '' };
}

function implementerEngine(name, opts = {}) {
  const matched = findImplementerEngine(name, opts);
  if (!matched) return poolImplementerEngine(name, opts);
  const entryRole = matched.role || 'implementer';
  if (opts.role && String(opts.role).trim().toLowerCase() !== String(entryRole).toLowerCase()) {
    return null;
  }
  const env = opts.env || process.env;
  if (!engineSelectable(matched)) {
    return opts.explicit ? notReadyResult(matched, engineStatus(matched)) : null;
  }
  const urlEnv = typeof matched.url_env === 'string' ? matched.url_env.trim() : '';
  const baseUrl = readNamedEnv(env, urlEnv);
  // Published list first (review round 2): a local_engines row with base_url (and,
  // in every dispatch path, max_concurrency) replaces the in-code endpoint table
  // (Fleet 01MAEC9WN3); the env URL only applies when the row carries none.
  const poolHit = poolRowFor(name, matched.endpoint, env);
  const poolRow = poolHit && poolHit.row;
  if (urlEnv && !baseUrl && !(poolRow && poolRow.base_url)) {
    return opts.explicit ? notReadyResult(matched, 'endpoint_unset') : null;
  }
  const modelEnv = typeof matched.model_env === 'string' ? matched.model_env.trim() : '';
  let envModel = readNamedEnv(env, modelEnv);
  // An explicit request names its model: a shared endpoint override (e.g.
  // AUTOPILOT_ENDPOINT_LLMGW_MODEL=glimmer-1.5 on llmgw) must not silently
  // substitute a different model for an explicitly named inkling2 (or vice
  // versa). Reject the override only when it names ANOTHER registered engine
  // (its entry name, key, model or alias); a variant name the gateway actually
  // serves (e.g. glimmer-1.5-q4) names no other engine and is kept.
  if (opts.explicit && envModel) {
    const otherNames = new Set();
    for (const [entryName, entry] of Object.entries(implementerEngines())) {
      if (!entry || typeof entry !== 'object' || entry === matched) continue;
      for (const x of [entryName, entry.key, entry.model, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]) {
        if (typeof x === 'string' && x.trim()) otherNames.add(x.trim().toLowerCase());
      }
    }
    if (otherNames.has(envModel.toLowerCase())) envModel = '';
  }
  const model = envModel || matched.model;
  const foremanEntry = role('foreman');
  const foreman = matched.foreman || (foremanEntry && foremanEntry.model) || 'gpt-6.1-terra';
  const maxRunningBase = poolRow && poolRow.max_concurrency
    ? poolRow.max_concurrency
    : (matched.endpoint ? endpointMaxRunning(matched.endpoint, opts.endpointsPath)
      : (Number.isSafeInteger(matched.max_running) && matched.max_running >= 1 ? matched.max_running : 1));
  // A per-engine cap (e.g. inkling2: one V100 backend) narrows the endpoint cap.
  const maxRunning = Number.isSafeInteger(matched.max_running) && matched.max_running >= 1
    ? Math.min(maxRunningBase, matched.max_running)
    : maxRunningBase;
  const out = {
    engine: matched.key || matched.model,
    model,
    mode: matched.mode || 'default',
    agent: matched.agent || '',
    runner: matched.runner,
    endpoint: matched.endpoint || '',
    sandbox: matched.sandbox || '',
    role: entryRole,
    foreman,
    family: matched.family || 'unknown',
    local: Boolean(matched.local),
    counts_toward_claude_subagent_cap: matched.counts_toward_claude_subagent_cap === true,
    max_running: maxRunning,
    max_running_source: poolRow && poolRow.max_concurrency
      ? 'model_pool'
      : (matched.max_running_source || 'endpoint_max_running'),
    provenance: matched.provenance || '',
  };
  if (engineStatus(matched)) out.serve_status = engineStatus(matched);
  if (poolRow && poolRow.base_url) out.base_url = poolRow.base_url;
  else if (baseUrl) out.base_url = baseUrl;
  return out;
}

function foremanOrder() {
  return load().foreman_order || [];
}

function trio() {
  const seats = load().trio;
  if (!Array.isArray(seats)) {
    const err = new Error('routing-table: missing trio list');
    err.code = 3;
    throw err;
  }
  return seats;
}

function seatPreference() {
  return load().seat_preference || [];
}

function lanes() {
  const l = load().lanes;
  if (!l || typeof l !== 'object' || Array.isArray(l)) {
    const err = new Error('routing-table: missing lanes map');
    err.code = 3;
    throw err;
  }
  return l;
}

function pace() {
  const p = load().pace;
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    const err = new Error('routing-table: missing pace config');
    err.code = 3;
    throw err;
  }
  return p;
}

function poolMechRoute() {
  const m = load().pool_mech_route;
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    const err = new Error('routing-table: missing pool_mech_route config');
    err.code = 3;
    throw err;
  }
  return m;
}

function main(argv) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    process.stdout.write('usage: routing-table.js role <name> | tree-role <name> | trio\n');
    return argv.length === 0 ? 2 : 0;
  }
  const cmd = argv[0];
  const name = argv[1];
  if (cmd === 'role') {
    if (!name) {
      process.stderr.write('routing-table: missing role name\n');
      return 2;
    }
    const entry = role(name);
    if (!entry) {
      const known = Object.keys(load().roles || {}).join(' ');
      process.stderr.write(`unknown role: ${name} (known: ${known})\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(entry)}\n`);
    return 0;
  }
  if (cmd === 'tree-role') {
    if (!name) {
      process.stderr.write('routing-table: missing tree-role name\n');
      return 2;
    }
    const entry = treeRole(name);
    if (!entry) {
      const known = Object.keys(load().tree_roles || {}).join(' ');
      process.stderr.write(`unknown tree role: ${name} (known: ${known})\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(entry)}\n`);
    return 0;
  }
  if (cmd === 'implementer-engine') {
    if (!name) {
      process.stderr.write('routing-table: missing implementer engine name\n');
      return 2;
    }
    let roleFilter = '';
    for (let i = 2; i < argv.length; i += 1) {
      if (argv[i] === '--role' && argv[i + 1]) {
        roleFilter = argv[i + 1];
        i += 1;
      }
    }
    const entry = implementerEngine(name, { role: roleFilter, explicit: true });
    if (!entry) {
      const known = Object.keys(implementerEngines()).join(' ');
      process.stderr.write(`unknown implementer engine: ${name}${roleFilter ? ` for role ${roleFilter}` : ''} (known: ${known || 'none'})\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(entry)}\n`);
    return 0;
  }
  if (cmd === 'local-route') {
    // stdout: the endpoint name, or nothing when the model is not a local engine. Non-zero = no answer.
    const route = localRouteForModel(name);
    if (route) process.stdout.write(`${route.endpoint}\n`);
    return 0;
  }
  if (cmd === 'foreman-order') {
    for (const row of foremanOrder()) process.stdout.write(`${row.runner}\t${row.model}\t${row.effort}\n`);
    return 0;
  }
  if (cmd === 'trio') {
    process.stdout.write(`${JSON.stringify(trio())}\n`);
    return 0;
  }
  process.stderr.write(`routing-table: unknown command ${cmd}\n`);
  return 2;
}

module.exports = {
  load,
  role,
  treeRole,
  implementerEngines,
  implementerEngine,
  findImplementerEngine,
  localRouteForModel,
  engineSelectable,
  endpointMaxRunning,
  trio,
  foremanOrder,
  seatPreference,
  lanes,
  pace,
  poolMechRoute,
  ROUTING_TABLE_PATH: DEFAULT_PATH,
};

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = e.code || 3;
  }
}
