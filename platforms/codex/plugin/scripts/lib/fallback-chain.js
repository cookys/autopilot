#!/usr/bin/env node
'use strict';
// fallback-chain.js — single read point for the fleet's fallback engine chains
// (Fleet-Task 01MA7T8XHFTMCRT8N3CN52JA2B: the chains are data, not code).
//
// Load order (first existing file wins; a file that cannot be read falls through):
//   1. $AUTOPILOT_FALLBACK_CHAIN_FILE
//   2. ${AUTOPILOT_HOME:-$HOME/.autopilot}/fallback-chain.json
//   3. builtin — the seat chains verbatim from scripts/lib/routing-table.json `pace`
//      (fallback.reviewer rungs, priority.implementer, role_models.implementer, pools),
//      joined with the CP chains of scripts/lib/route-fallback.js.
//
// A file's rows are merged over the builtin per part (chains.reviewer, chains.implementer,
// chains.<cp type>, pools, role_models.implementer): a bad file, a missing field or a
// malformed part falls back to the builtin part with one stderr warn line and never blocks
// the dispatch. The returned `source` is `file:<path>` or `builtin`.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');

const RT_PATH = path.join(__dirname, 'routing-table.json');

// UTC calendar date (YYYY-MM-DD). opts.now is a Date, epoch ms, or ISO string;
// otherwise AUTOPILOT_NOW (ISO) replaces the clock; otherwise Date.now().
function utcToday(opts = {}) {
  const env = opts.env || process.env;
  let ms = Date.now();
  if (opts.now != null && opts.now !== '') {
    const raw = typeof opts.now === 'function' ? opts.now() : opts.now;
    const parsed = raw instanceof Date ? raw.getTime() : (typeof raw === 'number' ? raw : Date.parse(String(raw)));
    if (Number.isFinite(parsed)) ms = parsed;
  } else if (env.AUTOPILOT_NOW) {
    const parsed = Date.parse(env.AUTOPILOT_NOW);
    if (Number.isFinite(parsed)) ms = parsed;
  }
  return new Date(ms).toISOString().slice(0, 10);
}

function implementerEnginesDoc(opts = {}) {
  const env = opts.env || process.env;
  const tablePath = (env.AUTOPILOT_ROUTING_TABLE_PATH && env.AUTOPILOT_ROUTING_TABLE_PATH !== '')
    ? env.AUTOPILOT_ROUTING_TABLE_PATH
    : RT_PATH;
  try {
    const doc = JSON.parse(fs.readFileSync(tablePath, 'utf8'));
    return doc && doc.implementer_engines && typeof doc.implementer_engines === 'object' && !Array.isArray(doc.implementer_engines)
      ? doc.implementer_engines
      : {};
  } catch (_err) {
    return {};
  }
}

function zdrUntilForKey(key, opts = {}) {
  const needle = String(key || '').trim().toLowerCase();
  if (!needle) return '';
  const engines = implementerEnginesDoc(opts);
  for (const [name, entry] of Object.entries(engines)) {
    if (!entry || typeof entry !== 'object') continue;
    const candidates = [name, entry.key, entry.model, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]
      .filter((x) => typeof x === 'string' && x.trim())
      .map((x) => x.trim().toLowerCase());
    if (!candidates.includes(needle)) continue;
    return typeof entry.zdr_until === 'string' ? entry.zdr_until.trim() : '';
  }
  return '';
}

// True when the row carries zdr_until and today's UTC date is strictly later.
function chainKeyZdrExpired(key, opts = {}) {
  const until = zdrUntilForKey(key, opts);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) return false;
  return utcToday(opts) > until;
}

function engineRowForKey(key, opts = {}) {
  const needle = String(key || '').trim().toLowerCase();
  if (!needle) return null;
  const engines = implementerEnginesDoc(opts);
  for (const [name, entry] of Object.entries(engines)) {
    if (!entry || typeof entry !== 'object') continue;
    const candidates = [name, entry.key, entry.model, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]
      .filter((x) => typeof x === 'string' && x.trim())
      .map((x) => x.trim().toLowerCase());
    if (candidates.includes(needle)) return entry;
  }
  return null;
}

// pending_serve (or any status other than ready) is not selectable. A row that
// names url_env is also not selectable while that env is unset.
function chainKeyNotReady(key, opts = {}) {
  const entry = engineRowForKey(key, opts);
  if (!entry) return false;
  const status = typeof entry.status === 'string' ? entry.status.trim() : '';
  if (status && status !== 'ready') return true;
  const urlEnv = typeof entry.url_env === 'string' ? entry.url_env.trim() : '';
  if (!urlEnv) return false;
  const env = opts.env || process.env;
  return !String(env[urlEnv] || '').trim();
}

// CP chains: the same list route-fallback.js used before the externalization (the PM
// ruling order: first choice wins again as soon as its probe is up; no table edit).
// Kept as data here so this module owns the single read point.
const BUILTIN_CP_CHAINS = Object.freeze({
  implementation: Object.freeze(['glm', 'sonnet', 'astra']),
  tests: Object.freeze(['glm', 'sonnet', 'astra']),
  summary: Object.freeze(['local', 'sonnet']),
  research: Object.freeze(['neon', 'sonnet']),
});

function warn(message) {
  try {
    process.stderr.write(`${message}\n`);
  } catch (_err) {
    // stderr unwritable: the warn is advisory; never block the caller over it.
  }
}

function readJsonFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { status: err && err.code === 'ENOENT' ? 'missing' : 'unreadable', doc: null, error: err };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    return { status: 'invalid_json', doc: null, error: err };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { status: 'not_object', doc: null, error: new Error('fallback chain file must be a JSON object') };
  }
  return { status: 'ok', doc, error: null };
}

// Builtin seat chains, read fresh from the routing table so the file and the builtin
// never drift apart. An unreadable table yields empty parts (the caller merges over
// whatever it has; nothing is blocked).
function builtinChains() {
  let pace = {};
  try {
    pace = JSON.parse(fs.readFileSync(RT_PATH, 'utf8')).pace || {};
  } catch (_err) {
    pace = {};
  }
  const chains = {};
  if (Array.isArray(pace.fallback && pace.fallback.reviewer)) chains.reviewer = pace.fallback.reviewer;
  if (Array.isArray(pace.priority && pace.priority.implementer)) chains.implementer = pace.priority.implementer;
  for (const [key, value] of Object.entries(BUILTIN_CP_CHAINS)) chains[key] = value;
  const pools = pace.pools && typeof pace.pools === 'object' && !Array.isArray(pace.pools) ? pace.pools : {};
  const roleModels = pace.role_models && typeof pace.role_models.implementer === 'object' && pace.role_models.implementer !== null
    ? pace.role_models.implementer
    : {};
  return { chains, pools, roleModels };
}

// Merge one part: an array of strings (CP chain or implementer key list) replaces the
// builtin; an array of objects (reviewer rungs) replaces the builtin too; a pools/role
// object is merged key-wise. Anything else (missing, wrong shape, empty) keeps the
// builtin part and returns one warn line.
function mergePart(name, fileValue, builtinValue, warnings) {
  if (fileValue === undefined || fileValue === null) {
    warnings.push(`fallback-chain: ${name} missing; using builtin`);
    return builtinValue;
  }
  if (Array.isArray(fileValue)) {
    const valid = name === 'reviewer'
      ? fileValue.every((item) => item && typeof item === 'object' && !Array.isArray(item) && ['key', 'runner', 'model'].every((key) => typeof item[key] === 'string' && item[key].trim()))
      : name !== 'pools' && name !== 'role_models' && fileValue.every((item) => typeof item === 'string' && item.trim());
    if (fileValue.length === 0 || !valid) {
      warnings.push(`fallback-chain: chains.${name} malformed; using builtin`);
      return builtinValue;
    }
    return fileValue;
  }
  if (fileValue && typeof fileValue === 'object' && !Array.isArray(fileValue)) {
    if (name === 'pools' || name === 'role_models') return { ...(builtinValue || {}), ...fileValue };
    // An object under chains.<name> is not a chain; keep the builtin.
    warnings.push(`fallback-chain: chains.${name} is not a list; using builtin`);
    return builtinValue;
  }
  warnings.push(`fallback-chain: chains.${name} malformed; using builtin`);
  return builtinValue;
}

/**
 * Load the effective fallback chains.
 *
 * @param {{ env?: object, home?: string }} [opts] env defaults to process.env; home
 *   defaults to $AUTOPILOT_HOME or $HOME (the sandbox seam: tests point HOME at a
 *   fresh mktemp dir).
 * @returns {{ chains: object, pools: object, role_models: object, source: string, found: boolean, warnings: string[] }}
 */
function loadFallbackChain(opts = {}) {
  const env = opts.env || process.env;
  // ${AUTOPILOT_HOME:-$HOME/.autopilot}/fallback-chain.json: AUTOPILOT_HOME wins only
  // when set and non-empty (the `:-` shape the task names); it already names the
  // state root (dispatch-ticket's STATE_ROOT), so `.autopilot` is appended only when
  // falling back to $HOME. opts.home is the sandbox seam: a directory whose
  // .autopilot/ holds the file (tests point HOME at a fresh mktemp dir).
  const autoHome = env.AUTOPILOT_HOME && env.AUTOPILOT_HOME !== '' ? env.AUTOPILOT_HOME : '';
  let fileDir;
  if (autoHome) {
    fileDir = autoHome;
  } else if (opts.home) {
    fileDir = path.join(opts.home, '.autopilot');
  } else {
    fileDir = path.join(env.HOME || os.homedir(), '.autopilot');
  }
  const candidates = [];
  if (env.AUTOPILOT_FALLBACK_CHAIN_FILE) {
    candidates.push({ path: env.AUTOPILOT_FALLBACK_CHAIN_FILE, label: 'AUTOPILOT_FALLBACK_CHAIN_FILE' });
  }
  candidates.push({ path: path.join(fileDir, 'fallback-chain.json'), label: 'home' });

  const builtin = builtinChains();
  const warnings = [];
  for (const cand of candidates) {
    const res = readJsonFile(cand.path);
    if (res.status === 'missing') continue;
    if (res.status !== 'ok') {
      warnings.push(`fallback-chain: ${cand.path} ${res.status === 'invalid_json' ? 'is not valid JSON' : 'cannot be read'}; falling back to builtin`);
      continue;
    }
    const file = res.doc;
    const fileChains = file.chains && typeof file.chains === 'object' && !Array.isArray(file.chains) ? file.chains : {};
    const chains = { ...builtin.chains };
    for (const [name, builtinValue] of Object.entries(builtin.chains)) {
      chains[name] = mergePart(name, fileChains[name], builtinValue, warnings);
    }
    // Unknown chain names in the file are adopted too (a CP type may exist that the
    // builtin does not know; nothing is refused).
    for (const [name, value] of Object.entries(fileChains)) {
      if (name in chains) continue;
      chains[name] = mergePart(name, value, null, warnings);
    }
    const pools = mergePart('pools', file.pools, builtin.pools, warnings);
    const roleModels = mergePart('role_models', file.role_models && file.role_models.implementer, builtin.roleModels, warnings);
    if (warnings.length) warn(`warn: ${warnings.join('; ')}`);
    return attachModelPool({ chains, pools, role_models: roleModels, source: `file:${cand.path}`, found: true, warnings }, opts);
  }
  if (warnings.length) warn(`warn: ${warnings.join('; ')}`);
  return attachModelPool({ chains: builtin.chains, pools: builtin.pools, role_models: builtin.roleModels, source: 'builtin', found: false, warnings }, opts);
}

function attachModelPool(result, opts = {}) {
  try {
    const mp = require('./model-pool').loadModelPool(opts);
    result.role_pools = mp.doc.role_pools || {};
    result.model_pool_source = mp.source;
  } catch (_err) {
    result.role_pools = {};
    result.model_pool_source = 'builtin';
  }
  return result;
}

/**
 * The seat retreat plans from the loaded chains. Reviewer: ordered rungs from
 * chains.reviewer. Implementer: chains.implementer keys joined with the pools
 * (builtin pools merged with the file's) and chains.role_models.
 * Each plan carries `source` (`file:<path>` or `builtin`) so a dry-run can print it.
 */
function seatPlans(opts = {}) {
  const loaded = loadFallbackChain(opts);
  const reviewer = Array.isArray(loaded.chains.reviewer) ? loaded.chains.reviewer : [];
  const implementerKeys = Array.isArray(loaded.chains.implementer) ? loaded.chains.implementer : [];
  const pools = loaded.pools || {};
  const roleModels = loaded.role_models || {};
  return { loaded, reviewer, implementerKeys, pools, roleModels, role_pools: loaded.role_pools || {}, source: loaded.source };
}

module.exports = {
  loadFallbackChain,
  seatPlans,
  BUILTIN_CP_CHAINS,
  utcToday,
  chainKeyZdrExpired,
  chainKeyNotReady,
};

if (require.main === module) {
  const { chains, source, warnings } = loadFallbackChain();
  const out = { source, warnings, chains };
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
