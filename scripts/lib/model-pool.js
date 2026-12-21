#!/usr/bin/env node
'use strict';
// model-pool.js — single read point for fleet.model-pool (Fleet-Task 01MAC4Z0T6S33WG1TX86Z838WW).
//
// Load order:
//   1. timeout `fleet feed show fleet.model-pool --json` → parse stdout only; take the
//      entries[] item whose name is fleet.model-pool and read its payload (JSON string)
//   2. on success, atomic write ${AUTOPILOT_HOME:-$HOME/.autopilot}/model-pool.cache.json
//   3. feed miss / timeout / empty entries / no named item / bad format → cache
//   4. cache unusable → builtin (the three repo JSON files + empty exceptions + builtin role pools)
//
// A bad document is rejected as a whole (never applied in part). The source line
// (`model-pool: source=feed|cache|builtin`) is silent unless AUTOPILOT_MODEL_POOL_TRACE=1,
// and then at most once per process. Empty entries, or no item named fleet.model-pool,
// count as a missing feed (cache then builtin) and print no warn. A payload that was
// actually read but failed format/validate, or a cache file that exists but is unusable,
// prints one warn line per process.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCHEMA = 'fleet.model-pool/1';
const FEED_NAME = 'fleet.model-pool';
const CACHE_NAME = 'model-pool.cache.json';
const DEFAULT_TIMEOUT_MS = 8000;

const OPERATORS_PATH = path.join(__dirname, 'cloud-operators.json');
const POLICY_PATH = path.join(__dirname, 'data-class-policy.json');
const FAMILIES_PATH = path.join(__dirname, 'cn-repo-allowlist-families.json');

// Hard-closed data classes: a feed cannot open these, whatever the payload says.
const HARD_CLOSED_CLASSES = Object.freeze([
  'transcript',
  'credentials',
  'credential',
  'host_facts',
  'host-facts',
  'host_fact',
  'seat_screen',
  'seat-screen',
  'seat_screens',
  'seat_ui',
]);

const HARD_TRANSCRIPT_FAMILIES = Object.freeze(['anthropic', 'openai', 'google', 'xai']);
const HARD_DENY_FAMILIES = Object.freeze(['moonshot', 'zhipu', 'alibaba', 'deepseek', 'minimax', 'qoder', 'meituan']);
const HARD_DENY_NAMES = Object.freeze(['glm', 'zhipu', 'kimi', 'moonshot', 'minimax', 'abab', 'qwen', 'deepseek', 'longcat', 'qoder']);
const HARD_RESTRICTED_OPERATORS = Object.freeze(['moonshot', 'zhipu', 'alibaba_dashscope', 'deepseek', 'opencode', 'minimax', 'qoder']);

const BUILTIN_ROLE_POOLS = Object.freeze({
  implementer: {
    cloud: [
      { runner: 'grok', model: 'grok-4.7', hint: 'cloud implementer; not for transcript or private-repo Chinese-operator paths' },
      { runner: 'cursor', model: 'grok-4.7-low', hint: 'cursor implementer rung from the routing table' },
      { runner: 'agy', model: 'gemini-4-hydrogen-high', hint: 'agy implementer; Google family, private lanes allowed' },
      { runner: 'agy', model: 'gemini-4-hydrogen-low', hint: 'agy implementer routing-table default' },
      { runner: 'codex', model: 'gpt-6.1-terra', hint: 'codex implementer; OpenAI family, private lanes allowed' },
      { runner: 'claude-native', model: 'sonnet', hint: 'Claude implementer; private lanes allowed' },
      { runner: 'claude-native', model: 'opus', hint: 'Claude implementer; private lanes allowed' },
      { runner: 'claude-native', model: 'haiku', hint: 'Claude implementer; private lanes allowed' },
      { runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', hint: 'opencode deepseek; fleet/autopilot code only, never private repos' },
      { runner: 'opencode', model: 'opencode-go/kimi-k3', hint: 'opencode kimi; private-repo code only when the published pool lists this runner+id' },
    ],
    local: [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'local qwen4 implementer; stays on the host' },
    ],
  },
  reviewer: {
    cloud: [
      { runner: 'grok', model: 'grok-4.7', hint: 'default reviewer; stays off the Claude family' },
      { runner: 'agy', model: 'gemini-4-hydrogen-low', hint: 'agy reviewer' },
      { runner: 'codex', model: 'gpt-6.1-terra', hint: 'codex reviewer' },
      { runner: 'claude-native', model: 'sonnet', hint: 'Claude reviewer when the routing table or override names it' },
      { runner: 'claude-native', model: 'opus', hint: 'Claude reviewer when the routing table or override names it' },
      { runner: 'claude-native', model: 'haiku', hint: 'Claude reviewer when the routing table or override names it' },
    ],
    local: [
      { runner: 'cc-shim', model: 'glm-5.3-flash', hint: 'local GLM reviewer when the endpoint is local' },
    ],
  },
  author: {
    cloud: [
      { runner: 'grok', model: 'grok-4.7', hint: 'author fallback' },
      { runner: 'agy', model: 'gemini-4-hydrogen-low', hint: 'agy author' },
      { runner: 'codex', model: 'gpt-6.1-terra', hint: 'codex author' },
      { runner: 'claude-native', model: 'sonnet', hint: 'Claude author when the routing table or override names it' },
      { runner: 'claude-native', model: 'opus', hint: 'Claude author when the routing table or override names it' },
      { runner: 'claude-native', model: 'haiku', hint: 'Claude author when the routing table or override names it' },
    ],
    local: [],
  },
  foreman: {
    cloud: [
      { runner: 'grok', model: 'grok-4.7', hint: 'foreman first rung' },
      { runner: 'cursor', model: 'grok-4.7-low', hint: 'foreman cursor rung; skipped when the cursor broker is active' },
      { runner: 'codex', model: 'gpt-6.1-terra', hint: 'foreman table default when grok and cursor rungs are unavailable' },
      { runner: 'claude-native', model: 'sonnet', hint: 'Claude foreman when the routing table or override names it' },
      { runner: 'claude-native', model: 'opus', hint: 'Claude foreman when the routing table or override names it' },
      { runner: 'claude-native', model: 'haiku', hint: 'Claude foreman when the routing table or override names it' },
    ],
    local: [],
  },
});

let memo = null;
let sourceTracePrinted = false;
let degradeWarnPrinted = false;

function warn(line) {
  try { process.stderr.write(`${line}\n`); } catch { /* advisory */ }
}

function traceEnabled(env = process.env) {
  return String(env.AUTOPILOT_MODEL_POOL_TRACE || '') === '1';
}

function traceSource(source, env) {
  if (!traceEnabled(env) || sourceTracePrinted) return;
  sourceTracePrinted = true;
  warn(`model-pool: source=${source}`);
}

function warnDegrade(line) {
  if (degradeWarnPrinted) return;
  degradeWarnPrinted = true;
  warn(line);
}

function feedWasReadButBad(feed) {
  return Boolean(feed && !feed.ok && feed.why && feed.why !== 'timeout' && feed.why !== 'unreadable' && feed.why !== 'missing');
}

function stateDir(env = process.env) {
  if (env.AUTOPILOT_HOME && env.AUTOPILOT_HOME !== '') return env.AUTOPILOT_HOME;
  return path.join(env.HOME || os.homedir(), '.autopilot');
}

function cachePath(env = process.env) {
  return path.join(stateDir(env), CACHE_NAME);
}

function timeoutMs(env = process.env) {
  const n = Number(env.AUTOPILOT_MODEL_POOL_FEED_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isNonEmptyString(s) {
  return typeof s === 'string' && s.trim() !== '';
}

function isStringArray(a) {
  return Array.isArray(a) && a.every((x) => typeof x === 'string');
}

function builtinRestrictedFloor() {
  const inv = readJsonFile(OPERATORS_PATH);
  if (!inv || !Array.isArray(inv.operators)) return null;
  const byName = new Map();
  const endpoints = new Set();
  const suffixes = new Set();
  for (const row of inv.operators) {
    if (!row || row.restricted !== true) continue;
    const name = String(row.operator || '').trim().toLowerCase();
    if (!name || !isStringArray(row.endpoints) || !isStringArray(row.host_suffixes)) return null;
    byName.set(name, row);
    for (const e of row.endpoints) endpoints.add(String(e).toLowerCase());
    for (const s of row.host_suffixes) suffixes.add(String(s).toLowerCase());
  }
  return { byName, endpoints, suffixes };
}

function validate(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'not_object';
  if (doc.schema !== SCHEMA) return 'schema';
  const ops = doc.cloud_operators;
  if (!ops || !Array.isArray(ops.operators) || ops.operators.length === 0) return 'cloud_operators';
  const floor = builtinRestrictedFloor();
  if (!floor) return 'builtin_operators';
  const byName = new Map();
  const restrictedEndpoints = new Set(floor.endpoints);
  const restrictedSuffixes = new Set(floor.suffixes);
  for (const row of ops.operators) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return 'operator_row';
    if (!isNonEmptyString(row.operator) || typeof row.restricted !== 'boolean') return 'operator_row';
    if (!isStringArray(row.endpoints) || !isStringArray(row.host_suffixes)) return 'operator_row';
    if (row.model_patterns != null) {
      if (!isStringArray(row.model_patterns)) return 'model_patterns';
      for (const pat of row.model_patterns) {
        try { RegExp(pat); } catch { return 'model_patterns_regex'; }
      }
    }
    const name = String(row.operator).trim().toLowerCase();
    if (byName.has(name)) return 'duplicate_operator';
    byName.set(name, row);
    if (row.restricted === true) {
      for (const e of row.endpoints) restrictedEndpoints.add(String(e).toLowerCase());
      for (const s of row.host_suffixes) restrictedSuffixes.add(String(s).toLowerCase());
    }
  }
  for (const name of HARD_RESTRICTED_OPERATORS) {
    const row = byName.get(name);
    if (!row || row.restricted !== true) return 'restricted_operator';
    if (row.private_lane === true) return 'restricted_operator_private_lane';
  }
  for (const [name, builtin] of floor.byName) {
    const row = byName.get(name);
    if (!row || row.restricted !== true) return 'restricted_operator';
    const feedEnds = new Set(row.endpoints.map((e) => String(e).toLowerCase()));
    const feedSufs = new Set(row.host_suffixes.map((s) => String(s).toLowerCase()));
    for (const e of builtin.endpoints) {
      if (!feedEnds.has(String(e).toLowerCase())) return 'restricted_endpoint_missing';
    }
    for (const s of builtin.host_suffixes) {
      if (!feedSufs.has(String(s).toLowerCase())) return 'restricted_suffix_missing';
    }
  }
  for (const row of ops.operators) {
    if (row.restricted !== false) continue;
    for (const e of row.endpoints) {
      if (restrictedEndpoints.has(String(e).toLowerCase())) return 'restricted_endpoint_unrestricted';
    }
    for (const s of row.host_suffixes) {
      if (restrictedSuffixes.has(String(s).toLowerCase())) return 'restricted_suffix_unrestricted';
    }
  }
  const pol = doc.data_class_policy;
  if (!pol || typeof pol !== 'object' || Array.isArray(pol)) return 'data_class_policy';
  for (const key of Object.keys(pol)) {
    if (key !== 'transcript' && key !== 'deny_families' && key !== 'deny_names') return 'data_class_policy_extra_key';
  }
  if (!pol.transcript || pol.transcript.mode !== 'allow' || !isStringArray(pol.transcript.families)) return 'transcript';
  for (const f of pol.transcript.families) {
    if (!HARD_TRANSCRIPT_FAMILIES.includes(f)) return 'transcript_families_cap';
  }
  if (!isStringArray(pol.deny_families) || !isStringArray(pol.deny_names)) return 'deny_lists';
  for (const f of HARD_DENY_FAMILIES) {
    if (!pol.deny_families.includes(f)) return 'deny_families_barred';
  }
  for (const n of HARD_DENY_NAMES) {
    if (!pol.deny_names.includes(n)) return 'deny_names_barred';
  }
  const fam = doc.cn_repo_allowlist_families;
  if (!fam || !isStringArray(fam.repo_allowlist_families)) return 'cn_repo_allowlist_families';
  if (!Array.isArray(doc.private_code_exceptions)) return 'private_code_exceptions';
  for (const ex of doc.private_code_exceptions) {
    if (!ex || typeof ex !== 'object' || Array.isArray(ex)) return 'exception_row';
    if (!isNonEmptyString(ex.runner)) return 'exception_runner';
    if (!Array.isArray(ex.models) || ex.models.length === 0 || !ex.models.every(isNonEmptyString)) return 'exception_models';
    if (ex.data_class != null && String(ex.data_class) !== 'code') return 'exception_data_class';
  }
  if (!doc.role_pools || typeof doc.role_pools !== 'object' || Array.isArray(doc.role_pools)) return 'role_pools';
  for (const pool of Object.values(doc.role_pools)) {
    if (!pool || typeof pool !== 'object' || Array.isArray(pool)) return 'role_pool';
    for (const side of ['cloud', 'local']) {
      if (!Array.isArray(pool[side])) return 'role_pool_side';
      for (const row of pool[side]) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return 'role_pool_row';
        if (!isNonEmptyString(row.runner) || !isNonEmptyString(row.model) || !isNonEmptyString(row.hint)) return 'role_pool_row';
      }
    }
  }
  return '';
}

function builtinDoc() {
  const cloud_operators = readJsonFile(OPERATORS_PATH);
  const data_class_policy = readJsonFile(POLICY_PATH);
  const cn_repo_allowlist_families = readJsonFile(FAMILIES_PATH);
  const doc = {
    schema: SCHEMA,
    cloud_operators,
    data_class_policy,
    cn_repo_allowlist_families,
    private_code_exceptions: [],
    role_pools: JSON.parse(JSON.stringify(BUILTIN_ROLE_POOLS)),
  };
  const why = validate(doc);
  if (why) {
    const err = new Error(`model-pool: builtin document invalid (${why})`);
    err.code = 3;
    throw err;
  }
  return doc;
}

function parsePayload(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function findNamedFeedEntry(stdout) {
  let outer;
  try { outer = JSON.parse(String(stdout || '')); } catch { return { kind: 'unparsed' }; }
  if (!outer || typeof outer !== 'object' || Array.isArray(outer) || !Array.isArray(outer.entries)) {
    return { kind: 'unparsed' };
  }
  if (outer.entries.length === 0) return { kind: 'missing' };
  const entry = outer.entries.find((row) => row && String(row.name || '') === FEED_NAME);
  if (!entry) return { kind: 'missing' };
  return { kind: 'entry', payload: entry.payload };
}

function parseFeedStdout(stdout) {
  const found = findNamedFeedEntry(stdout);
  if (found.kind !== 'entry') return null;
  return parsePayload(found.payload);
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function fetchFeed(env = process.env) {
  const bin = env.AUTOPILOT_FLEET_BIN || 'fleet';
  const r = spawnSync(bin, ['feed', 'show', FEED_NAME, '--json'], {
    encoding: 'utf8',
    timeout: timeoutMs(env),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error || r.status !== 0) return { ok: false, doc: null, why: r.error && r.error.code === 'ETIMEDOUT' ? 'timeout' : 'unreadable' };
  const found = findNamedFeedEntry(r.stdout);
  if (found.kind === 'missing') return { ok: false, doc: null, why: 'missing' };
  const parsed = found.kind === 'entry' ? parsePayload(found.payload) : null;
  if (!parsed) return { ok: false, doc: null, why: 'bad_feed_json' };
  const why = validate(parsed);
  if (why) return { ok: false, doc: null, why };
  return { ok: true, doc: parsed, why: '' };
}

function loadCache(env = process.env) {
  const file = cachePath(env);
  if (!fs.existsSync(file)) return { ok: false, doc: null, why: 'missing' };
  const doc = readJsonFile(file);
  if (!doc) return { ok: false, doc: null, why: 'unreadable' };
  const why = validate(doc);
  if (why) return { ok: false, doc: null, why };
  return { ok: true, doc, why: '' };
}

function cacheBroken(cache) {
  return Boolean(cache && !cache.ok && cache.why && cache.why !== 'missing');
}

function memoKey(env) {
  return [env.AUTOPILOT_HOME || '', env.HOME || '', env.PATH || '', env.AUTOPILOT_FLEET_BIN || '', env.AUTOPILOT_MODEL_POOL_FEED_TIMEOUT_MS || ''].join('\0');
}

/**
 * @returns {{ doc: object, source: 'feed'|'cache'|'builtin', cache_path: string }}
 */
function loadModelPool(opts = {}) {
  const env = opts.env || process.env;
  const key = memoKey(env);
  if (!opts.fresh && memo && memo.key === key) {
    traceSource(memo.result.source, env);
    return memo.result;
  }

  const feed = fetchFeed(env);
  if (feed.ok) {
    try {
      atomicWrite(cachePath(env), `${JSON.stringify(feed.doc, null, 2)}\n`);
    } catch (e) {
      warn(`model-pool: cache write failed (${e.code || e.message})`);
    }
    const result = { doc: feed.doc, source: 'feed', cache_path: cachePath(env) };
    traceSource('feed', env);
    memo = { key, result };
    return result;
  }

  const cache = loadCache(env);
  if (cache.ok) {
    if (feedWasReadButBad(feed)) {
      warnDegrade(`model-pool: warn feed format invalid (${feed.why}); using cache`);
    }
    const result = { doc: cache.doc, source: 'cache', cache_path: cachePath(env) };
    traceSource('cache', env);
    memo = { key, result };
    return result;
  }

  if (feedWasReadButBad(feed) || cacheBroken(cache)) {
    const bits = [];
    if (feedWasReadButBad(feed)) bits.push(`feed format invalid (${feed.why})`);
    if (cacheBroken(cache)) bits.push(`cache unusable (${cache.why})`);
    warnDegrade(`model-pool: warn ${bits.join('; ')}; falling back to builtin`);
  }

  const result = { doc: builtinDoc(), source: 'builtin', cache_path: cachePath(env) };
  traceSource('builtin', env);
  memo = { key, result };
  return result;
}

function resetMemo() {
  memo = null;
}

function hardClosedClass(cls) {
  const c = String(cls || '').trim().toLowerCase();
  return HARD_CLOSED_CLASSES.includes(c);
}

function privateCodeAllowed({ runner, model, dataClass } = {}, opts = {}) {
  if (String(dataClass || 'code').trim().toLowerCase() !== 'code') return false;
  const r = String(runner || '').trim().toLowerCase();
  const m = String(model || '').trim();
  if (!r || !m) return false;
  const loaded = loadModelPool(opts);
  return (loaded.doc.private_code_exceptions || []).some((ex) =>
    String(ex.runner).trim().toLowerCase() === r && (ex.models || []).includes(m));
}

function rolePool(role, opts = {}) {
  const loaded = loadModelPool(opts);
  const key = String(role || '').trim();
  const pool = key && loaded.doc.role_pools ? loaded.doc.role_pools[key] : null;
  return { loaded, pool: pool || { cloud: [], local: [] } };
}

function roleAllows(role, runner, model, opts = {}) {
  const { pool } = rolePool(role, opts);
  const r = String(runner || '').trim().toLowerCase();
  const m = String(model || '').trim();
  const rows = [...(pool.cloud || []), ...(pool.local || [])];
  if (!rows.length) return true;
  return rows.some((row) => (r
    ? (String(row.runner).toLowerCase() === r && String(row.model) === m)
    : String(row.model) === m));
}

function cloudOperators(opts = {}) {
  return loadModelPool(opts).doc.cloud_operators;
}

function dataClassPolicy(opts = {}) {
  return loadModelPool(opts).doc.data_class_policy;
}

function repoAllowlistFamilies(opts = {}) {
  const listed = loadModelPool(opts).doc.cn_repo_allowlist_families.repo_allowlist_families;
  return Array.isArray(listed) ? listed.map(String) : [];
}

module.exports = {
  SCHEMA,
  FEED_NAME,
  CACHE_NAME,
  HARD_CLOSED_CLASSES,
  HARD_TRANSCRIPT_FAMILIES,
  HARD_DENY_FAMILIES,
  HARD_DENY_NAMES,
  HARD_RESTRICTED_OPERATORS,
  loadModelPool,
  resetMemo,
  validate,
  builtinDoc,
  cachePath,
  stateDir,
  hardClosedClass,
  privateCodeAllowed,
  rolePool,
  roleAllows,
  cloudOperators,
  dataClassPolicy,
  repoAllowlistFamilies,
  parseFeedStdout,
};

if (require.main === module) {
  const loaded = loadModelPool({ fresh: true });
  process.stdout.write(`${JSON.stringify({ source: loaded.source, schema: loaded.doc.schema })}\n`);
}
