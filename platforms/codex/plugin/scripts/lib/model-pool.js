#!/usr/bin/env node
'use strict';
// model-pool.js — single read point for fleet.model-pool (Fleet-Task 01MAC4Z0T6S33WG1TX86Z838WW).
//
// Load order:
//   1. timeout `fleet feed show fleet.model-pool --json` → parse stdout only; take the
//      entries[] item whose name is fleet.model-pool and read its payload (JSON string)
//   2. per section, assemble the document: cloud_operators, data_class_policy,
//      cn_repo_allowlist_families, private_code_exceptions, role_pools, trio and
//      local_engines come from the feed when that key is present, otherwise from the
//      builtin section; unknown keys are ignored. The assembled document is then
//      validated as a whole with the same rules (a missing section can never be laxer
//      than builtin). A section that is present but null or malformed rejects the whole
//      feed (no per-section substitution).
//   3. when at least one section came from the feed, atomic write
//      ${AUTOPILOT_HOME:-$HOME/.autopilot}/model-pool.cache.json as
//      { cache_schema: 'model-pool-cache/2', section_sources, doc }. The cached doc
//      stores only feed-sourced sections; on read, builtin-sourced sections are
//      refreshed from the current builtinSection and a feed-sourced section missing
//      from doc rejects the cache. Older raw-document caches remain readable (their
//      present sections count as feed).
//   4. feed miss / timeout / empty entries / no named item / bad format → cache
//      state=no_source or an empty named payload is not a format error: a valid cache
//      is reused and marked stale with its age (warning "沿用上一份" once per process);
//      without a valid cache the fallback reason is no_source.
//   5. cache unusable → builtin (the three repo JSON files + empty exceptions + builtin
//      role pools + builtin trio from routing-table.json)
//
// Every result carries `section_sources` ({ section: 'feed'|'builtin' }). When no section
// came from the feed, `source` stays 'builtin' even though the feed was read. The source
// line (`model-pool: source=feed|cache|builtin`) is silent unless AUTOPILOT_MODEL_POOL_TRACE=1,
// and then at most once per process. Empty entries, no item named fleet.model-pool, or a
// feed that only carries sections this program does not use count as a missing feed and
// print no warn. A payload that was actually read but failed format/validate, or a cache
// file that exists but is unusable, prints one warn line per process.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { familyOfEngine } = require('./stage-write');

const SCHEMA = 'fleet.model-pool/1';
const FEED_NAME = 'fleet.model-pool';
const CACHE_NAME = 'model-pool.cache.json';
const CACHE_FORMAT = 'model-pool-cache/2';
const DEFAULT_TIMEOUT_MS = 8000;

// The sections this program consumes. Each is merged independently from the feed, with
// the builtin section filling an absent key. Any present key is validated with the full
// document, so null/malformed values reject the whole feed.
const SECTION_KEYS = Object.freeze([
  'cloud_operators',
  'data_class_policy',
  'cn_repo_allowlist_families',
  'private_code_exceptions',
  'role_pools',
  'trio',
  'local_engines',
  'runner_defaults',
  'model_renames',
  'dispatch_defaults',
]);

// Cache-forward compat: sections added after the cache format was published. An older
// cache carries no section_sources entry for them; a missing key reads as builtin so
// the cache stays usable (same rule local_engines got at its launch, Fleet 01MAEC9WN3).
const CACHE_BUILTIN_MISSING = Object.freeze(['local_engines', 'runner_defaults', 'model_renames', 'dispatch_defaults']);

// fleet.model-pool/1 local_engines[].dispatch — the published local-engine row
// (Fleet-Task 01MAEC9WN3ZTB4RSVJZH0F7F47). endpoint is a resolve-endpoint name
// (env-var safe); base_url, when present, must be an http(s) URL at an IP literal
// in a private range or the loopback range, with no userinfo, query or fragment.
const LOCAL_ENGINE_ENDPOINT_RE = /^[A-Za-z0-9_]+$/;
const LOCAL_ENGINE_SECRET_FIELD_RE = /token|key|secret|authorization/i;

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

// Transcript content is Claude only. A feed cannot widen this hard cap; published pool
// bytes may only narrow it (empty or anthropic).
const HARD_TRANSCRIPT_FAMILIES = Object.freeze(['anthropic']);
const HARD_DENY_FAMILIES = Object.freeze(['moonshot', 'zhipu', 'alibaba', 'deepseek', 'minimax', 'qoder', 'meituan']);
const HARD_DENY_NAMES = Object.freeze(['glm', 'zhipu', 'kimi', 'moonshot', 'minimax', 'abab', 'qwen', 'deepseek', 'longcat', 'qoder']);
const HARD_RESTRICTED_OPERATORS = Object.freeze(['moonshot', 'zhipu', 'alibaba_dashscope', 'deepseek', 'opencode', 'minimax', 'qoder']);

const BUILTIN_ROLE_POOLS = Object.freeze({
  implementer: {
    cloud: [
      { runner: 'grok', model: 'grok-4.7', hint: 'cloud implementer; not for transcript or private-repo Chinese-operator paths' },
      { runner: 'cursor', model: 'grok-4.7-low', hint: 'cursor implementer rung from the routing table' },
      { runner: 'agy', model: 'gemini-helium-high', hint: 'agy implementer; Google family, private lanes allowed' },
      { runner: 'agy', model: 'gemini-helium-low', hint: 'agy implementer routing-table default' },
      { runner: 'codex', model: 'gpt-6.1-terra', hint: 'codex implementer; OpenAI family, private lanes allowed' },
      { runner: 'claude-native', model: 'sonnet', hint: 'Claude implementer; private lanes allowed' },
      { runner: 'claude-native', model: 'opus', hint: 'Claude implementer; private lanes allowed' },
      { runner: 'claude-native', model: 'haiku', hint: 'Claude implementer; private lanes allowed' },
      { runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', hint: 'opencode deepseek; code-only from cookys/fleet or cookys/autopilot repo origins; no other private repo' },
      { runner: 'opencode', model: 'opencode-go/kimi-k3', hint: 'opencode kimi; private-repo code only when the published pool lists this runner+id; cookys/fleet and cookys/autopilot origins are code-only allowed' },
      { runner: 'opencode', model: 'opencode-go/kimi-k3.2-flash', hint: 'opencode kimi k3.2 flash (id confirmed via opencode models 2026-12-29, real dispatch proof 39fdeacf9ea); private-repo code only when the published pool lists this runner+id; cookys/fleet and cookys/autopilot origins are code-only allowed' },
      { runner: 'claude-native', model: 'claude-sonnet-5-6', hint: 'Claude Sonnet implementer' },
      { runner: 'cc-shim', model: 'MiniMax-M4', hint: 'MiniMax implementer; fleet/autopilot pure-code tasks only' },
      { runner: 'kimi', model: 'kimi-code/k3.2-flash', hint: 'Kimi implementer; fleet/autopilot pure-code tasks only' },
    ],
    local: [
      { runner: 'cc-shim', model: 'qwen4-a3b', hint: 'local qwen4 implementer; stays on the host' },
    ],
  },
  reviewer: {
    cloud: [
      { runner: 'agy', model: 'gemini-4-neon-high', hint: 'default reviewer' },
      { runner: 'codex', model: 'gpt-6.1-terra', hint: 'codex reviewer' },
      { runner: 'grok', model: 'grok-4.7', hint: 'reviewer; stays off the Claude family' },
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
      { runner: 'agy', model: 'gemini-4-neon-high', hint: 'agy author' },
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

// runner_defaults / model_renames (Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ): the fleet's
// per-runner default model per role, and the published rename table. These two sections
// degrade PER SECTION: a section that is present but broken (wrong type, an illegal model
// id, a `from` pattern with a `*` in the middle) falls back to the builtin section with
// one warning line and never rejects the whole feed — so neither key adds a
// whole-document rejection condition to validate().
const BUILTIN_RUNNER_DEFAULTS = Object.freeze({
  agy: Object.freeze({
    implementer: 'gemini-helium-low',
    reviewer: 'gemini-4-neon-high',
    author: 'gemini-4-neon-high',
    research: 'gemini-4-neon-high',
    'plan-review': 'gemini-4-neon-high',
    default: 'gemini-helium-low',
  }),
});

// `from` is either a full id or a prefix ending in exactly one `*`. First match
// top-down wins; the rename is applied once and never chained.
const BUILTIN_MODEL_RENAMES = Object.freeze({
  agy: Object.freeze([
    { from: 'gemini-4-carbon*', to: 'gemini-4-neon-high' },
    { from: 'gemini-4-argon*', to: 'gemini-4-neon-high' },
    { from: 'gemini-4-hydrogen-low', to: 'gemini-helium-low' },
    { from: 'gemini-4-hydrogen-medium', to: 'gemini-helium-medium' },
    { from: 'gemini-4-hydrogen-high', to: 'gemini-helium-high' },
    { from: 'gemini-4-hydrogen-xhigh', to: 'gemini-helium-xhigh' },
    { from: 'gemini-flash*', to: 'gemini-4-neon-high' },
  ]),
});

function builtinRunnerDefaults() {
  return JSON.parse(JSON.stringify(BUILTIN_RUNNER_DEFAULTS));
}

function builtinModelRenames() {
  return JSON.parse(JSON.stringify(BUILTIN_MODEL_RENAMES));
}

let memo = null;
let sourceTracePrinted = false;
let degradeWarnPrinted = false;
let staleWarnPrinted = false;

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

function warnStale(line) {
  if (staleWarnPrinted) return;
  staleWarnPrinted = true;
  warn(line);
}

function feedWasReadButBad(feed) {
  return Boolean(feed && !feed.ok && feed.why && feed.why !== 'timeout' && feed.why !== 'unreadable' && feed.why !== 'missing' && feed.why !== 'no_source');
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

// Names a published local_engines row may NOT take: the cloud providers and cloud
// endpoints this repo already routes to. Derived from the existing tables — the
// operator/endpoint inventory (cloud-operators.json) and the builtin role pools'
// cloud runners — never hand-written here (Fleet 01MAEC9WN3 review round 2).
let cloudNameCache = null;
function cloudNameSet() {
  if (cloudNameCache) return cloudNameCache;
  const names = new Set();
  const inv = readJsonFile(OPERATORS_PATH);
  if (inv && Array.isArray(inv.operators)) {
    for (const op of inv.operators) {
      if (!op || typeof op !== 'object') continue;
      if (isNonEmptyString(op.operator)) names.add(op.operator.trim().toLowerCase());
      if (Array.isArray(op.endpoints)) {
        for (const e of op.endpoints) {
          if (isNonEmptyString(e)) names.add(String(e).trim().toLowerCase());
        }
      }
    }
  }
  for (const pool of Object.values(BUILTIN_ROLE_POOLS)) {
    for (const row of pool.cloud || []) {
      if (row && isNonEmptyString(row.runner)) names.add(String(row.runner).trim().toLowerCase());
    }
  }
  names.delete('');
  cloudNameCache = names;
  return names;
}

// True when any of the row's identifying fields (id, endpoint, model, aliases)
// equals a known cloud provider or cloud endpoint name.
function rowCloudNamed(row) {
  const names = cloudNameSet();
  const candidates = [row.id, row.model, row.dispatch && row.dispatch.endpoint, ...(Array.isArray(row.dispatch && row.dispatch.aliases) ? row.dispatch.aliases : [])];
  return candidates.some((v) => typeof v === 'string' && names.has(v.trim().toLowerCase()));
}

// The builtin role pools' CLOUD-side model ids. A published local row whose
// id, model or alias equals one of them would re-label a cloud engine as a
// local one, so the row is dropped (Fleet 01MAF5TRCK0CETR6Q0D2DNC9CF B).
let cloudModelCache = null;
function cloudModelSet() {
  if (cloudModelCache) return cloudModelCache;
  const ids = new Set();
  for (const pool of Object.values(BUILTIN_ROLE_POOLS)) {
    for (const row of pool.cloud || []) {
      if (row && isNonEmptyString(row.model)) ids.add(String(row.model).trim().toLowerCase());
    }
  }
  cloudModelCache = ids;
  return ids;
}

function rowCloudModelNamed(row) {
  const ids = cloudModelSet();
  const candidates = [row.id, row.model, ...(Array.isArray(row.dispatch && row.dispatch.aliases) ? row.dispatch.aliases : [])];
  return candidates.some((v) => typeof v === 'string' && ids.has(v.trim().toLowerCase()));
}

// Endpoint labels published in scripts/endpoints.env.example. A row whose
// dispatch.endpoint is one of those labels, but is not one of the in-code
// local endpoint names, would turn a cloud endpoint label local; drop it.
// The in-code local names (local-sandbox-endpoints.json) keep their behaviour.
const ENDPOINTS_EXAMPLE_PATH = path.join(__dirname, '..', 'endpoints.env.example');
const LOCAL_ENDPOINTS_PATH = path.join(__dirname, 'local-sandbox-endpoints.json');
let endpointLabelCache = null;
function cloudEndpointLabels() {
  if (endpointLabelCache) return endpointLabelCache;
  const set = new Set();
  try {
    const text = fs.readFileSync(ENDPOINTS_EXAMPLE_PATH, 'utf8');
    for (const m of text.matchAll(/AUTOPILOT_ENDPOINT_([A-Za-z0-9_]+)_URL/g)) set.add(m[1].toLowerCase());
  } catch { /* unreadable example: no labels to protect */ }
  endpointLabelCache = set;
  return set;
}

function inCodeLocalEndpoints() {
  const doc = readJsonFile(LOCAL_ENDPOINTS_PATH);
  return Array.isArray(doc && doc.local_sandbox_endpoints) ? doc.local_sandbox_endpoints.map(String) : [];
}

function rowCloudEndpointLabel(row) {
  const ep = String(row.dispatch && row.dispatch.endpoint || '').trim().toLowerCase();
  if (!ep || !cloudEndpointLabels().has(ep)) return false;
  return !inCodeLocalEndpoints().some((n) => String(n).toLowerCase() === ep);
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
  // Fleet-Task 01MB0MQNVDX8DP426Y0H8AJ656: the slug allowlist and the private-lane code
  // families are optional keys (an older feed may lack them; the readers fall back to
  // the builtin file), but a present-but-malformed value is rejected.
  if (fam.repo_allowlist_slugs !== undefined && !isStringArray(fam.repo_allowlist_slugs)) return 'cn_repo_allowlist_slugs';
  if (fam.private_lane_code_families !== undefined && !isStringArray(fam.private_lane_code_families)) return 'private_lane_code_families';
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
  // Structural floor only: the list must be an array. A row that is null or not a
  // plain object is dropped at read time (one warning each) and the rest of the
  // list stays usable — a single bad row never invalidates the whole list.
  if (doc.local_engines != null) {
    if (!Array.isArray(doc.local_engines)) return 'local_engines';
  }
  if (Object.prototype.hasOwnProperty.call(doc, 'dispatch_defaults') && doc.dispatch_defaults != null
    && (typeof doc.dispatch_defaults !== 'object' || Array.isArray(doc.dispatch_defaults))) return 'dispatch_defaults';
  if (Object.prototype.hasOwnProperty.call(doc, 'trio')) {
    const block = validateTrioBlock(doc.trio);
    if (typeof block === 'string') return block;
  }
  return '';
}

function builtinSection(key) {
  switch (key) {
    case 'cloud_operators': return readJsonFile(OPERATORS_PATH);
    case 'data_class_policy': return readJsonFile(POLICY_PATH);
    case 'cn_repo_allowlist_families': return readJsonFile(FAMILIES_PATH);
    case 'private_code_exceptions': return [];
    case 'role_pools': return JSON.parse(JSON.stringify(BUILTIN_ROLE_POOLS));
    case 'local_engines': return [];
    case 'runner_defaults': return builtinRunnerDefaults();
    case 'model_renames': return builtinModelRenames();
    case 'dispatch_defaults': return undefined;
    case 'trio': {
      const seats = builtinTrioSeats();
      return seats ? { general: seats } : undefined;
    }
    default: return undefined;
  }
}

function builtinDoc() {
  const doc = { schema: SCHEMA };
  for (const key of SECTION_KEYS) {
    const value = builtinSection(key);
    if (value !== undefined) doc[key] = value;
  }
  const why = validate(doc);
  if (why) {
    const err = new Error(`model-pool: builtin document invalid (${why})`);
    err.code = 3;
    throw err;
  }
  return doc;
}

// Merge one source document (feed payload or legacy raw cache) with builtin sections.
// Present keys win (and are later validated in full); absent keys fall back per section.
function assembleDoc(sourceDoc) {
  const doc = { ...sourceDoc };
  const section_sources = {};
  let feed_sections = 0;
  for (const key of SECTION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(sourceDoc, key)) {
      section_sources[key] = 'feed';
      feed_sections += 1;
    } else {
      const value = builtinSection(key);
      if (value === undefined) delete doc[key];
      else doc[key] = value;
      section_sources[key] = 'builtin';
    }
  }
  return { doc, section_sources, feed_sections };
}

function parsePayload(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// Shared by the model-pool loader and trio entry selection: an explicit no_source
// state or an empty payload (null, blank string, empty object) is no_source; a
// non-empty payload that fails to parse is a format error (bad_feed_json).
function payloadEmpty(raw) {
  return raw == null
    || (typeof raw === 'string' && raw.trim() === '')
    || (typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0);
}

function classifyFeedPayload(state, rawPayload) {
  const normalized = state == null || String(state).trim() === '' ? 'ok' : String(state).trim();
  if (String(normalized).toLowerCase() === 'no_source' || payloadEmpty(rawPayload)) {
    return { kind: 'no_source', state: normalized };
  }
  let parsed;
  if (typeof rawPayload === 'string') {
    try { parsed = JSON.parse(rawPayload); } catch { return { kind: 'bad_feed_json', state: normalized }; }
  } else if (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    parsed = rawPayload;
  } else {
    return { kind: 'bad_feed_json', state: normalized };
  }
  if (parsed === null || parsed === '') return { kind: 'no_source', state: normalized };
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'not_object', state: normalized };
  if (Object.keys(parsed).length === 0) return { kind: 'no_source', state: normalized };
  return { kind: 'ok', state: normalized, payload: parsed };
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
  const state = entry.state == null || String(entry.state).trim() === '' ? 'ok' : String(entry.state).trim();
  return { kind: 'entry', payload: entry.payload, state };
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
  if (found.kind !== 'entry') return { ok: false, doc: null, why: 'bad_feed_json' };
  const classified = classifyFeedPayload(found.state, found.payload);
  if (classified.kind === 'no_source') return { ok: false, doc: null, why: 'no_source', state: found.state };
  if (classified.kind !== 'ok') return { ok: false, doc: null, why: classified.kind, state: found.state };
  const parsed = classified.payload;
  const assembled = assembleDoc(parsed);
  const why = validate(assembled.doc);
  if (why) return { ok: false, doc: null, why, state: found.state };
  return { ok: true, doc: assembled.doc, section_sources: assembled.section_sources, feed_sections: assembled.feed_sections, why: '', state: found.state };
}

function unpackCache(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.cache_schema === CACHE_FORMAT) {
    if (!raw.doc || typeof raw.doc !== 'object' || Array.isArray(raw.doc)) return null;
    const src = raw.section_sources;
    if (!src || typeof src !== 'object' || Array.isArray(src)) return null;
    const doc = { ...raw.doc };
    const section_sources = {};
    for (const key of SECTION_KEYS) {
      // Caches written before a section became a section carry no entry for it: a
      // missing key reads as builtin so an older cache stays usable
      // (Fleet 01MAEC9WN3; runner_defaults/model_renames 01MAPY2SXRVQSA1C3FJ4W1CZZQ).
      const kind = src[key] == null && CACHE_BUILTIN_MISSING.includes(key) ? 'builtin' : src[key];
      if (kind !== 'feed' && kind !== 'builtin') return null;
      section_sources[key] = kind;
      if (kind === 'builtin') {
        const value = builtinSection(key);
        if (value === undefined) delete doc[key];
        else doc[key] = value;
      } else if (!Object.prototype.hasOwnProperty.call(raw.doc, key)) {
        return null;
      }
    }
    return { doc, section_sources, feed_sections: SECTION_KEYS.filter((key) => section_sources[key] === 'feed').length, legacy: false };
  }
  // Legacy cache: a raw document from an older writer. Present sections came from the
  // feed; absent ones are filled from builtin exactly like a partial feed payload.
  const assembled = assembleDoc(raw);
  return { doc: assembled.doc, section_sources: assembled.section_sources, feed_sections: assembled.feed_sections, legacy: true };
}

function cacheAgeMs(mtimeMs) {
  return Number.isFinite(mtimeMs) ? Math.max(0, Date.now() - mtimeMs) : null;
}

function ageSeconds(ms) {
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 1000)) : null;
}

function loadCache(env = process.env) {
  const file = cachePath(env);
  if (!fs.existsSync(file)) return { ok: false, doc: null, why: 'missing' };
  let mtimeMs = null;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { mtimeMs = null; }
  const raw = readJsonFile(file);
  if (!raw) return { ok: false, doc: null, why: 'unreadable' };
  const unpacked = unpackCache(raw);
  if (!unpacked) return { ok: false, doc: null, why: 'unreadable' };
  const why = validate(unpacked.doc);
  if (why) return { ok: false, doc: null, why };
  const ageMs = cacheAgeMs(mtimeMs);
  return {
    ok: true,
    doc: unpacked.doc,
    section_sources: unpacked.section_sources,
    feed_sections: unpacked.feed_sections,
    why: '',
    cache_age_ms: ageMs,
    cache_age_seconds: ageSeconds(ageMs),
  };
}

function cacheBroken(cache) {
  return Boolean(cache && !cache.ok && cache.why && cache.why !== 'missing');
}

function memoKey(env) {
  return [env.AUTOPILOT_HOME || '', env.HOME || '', env.PATH || '', env.AUTOPILOT_FLEET_BIN || '', env.AUTOPILOT_MODEL_POOL_FEED_TIMEOUT_MS || ''].join('\0');
}

/**
 * @returns {{ doc: object, source: 'feed'|'cache'|'builtin', section_sources: object, cache_path: string, reason: string, stale: boolean, cache_age_ms: number|null, cache_age_seconds: number|null }}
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
    if (feed.feed_sections > 0) {
      try {
        const cacheDoc = { ...feed.doc };
        for (const key of SECTION_KEYS) {
          if (feed.section_sources[key] !== 'feed') delete cacheDoc[key];
        }
        const body = { cache_schema: CACHE_FORMAT, section_sources: feed.section_sources, doc: cacheDoc };
        atomicWrite(cachePath(env), `${JSON.stringify(body, null, 2)}\n`);
      } catch (e) {
        warn(`model-pool: cache write failed (${e.code || e.message})`);
      }
      const result = {
        doc: feed.doc,
        source: 'feed',
        section_sources: feed.section_sources,
        cache_path: cachePath(env),
        reason: '',
        stale: false,
        cache_age_ms: null,
        cache_age_seconds: null,
      };
      traceSource('feed', env);
      memo = { key, result };
      return result;
    }
    // Feed carried none of the sections this program uses: all decisions stay builtin.
    const result = {
      doc: builtinDoc(),
      source: 'builtin',
      section_sources: feed.section_sources,
      cache_path: cachePath(env),
      reason: '',
      stale: false,
      cache_age_ms: null,
      cache_age_seconds: null,
    };
    traceSource('builtin', env);
    memo = { key, result };
    return result;
  }

  const cache = loadCache(env);
  if (cache.ok) {
    if (feed.why === 'no_source') {
      const ageS = cache.cache_age_seconds;
      warnStale(`model-pool: warn feed no_source; 沿用上一份 cache${ageS == null ? '' : ` age=${ageS}s`}`);
      const source = cache.feed_sections > 0 ? 'cache' : 'builtin';
      const result = {
        doc: cache.doc,
        source,
        section_sources: cache.section_sources,
        cache_path: cachePath(env),
        reason: 'no_source',
        stale: true,
        cache_age_ms: cache.cache_age_ms,
        cache_age_seconds: cache.cache_age_seconds,
      };
      traceSource(source, env);
      memo = { key, result };
      return result;
    }
    if (feedWasReadButBad(feed)) {
      warnDegrade(`model-pool: warn feed format invalid (${feed.why}); using cache`);
    }
    const source = cache.feed_sections > 0 ? 'cache' : 'builtin';
    const result = {
      doc: cache.doc,
      source,
      section_sources: cache.section_sources,
      cache_path: cachePath(env),
      reason: feed.why || '',
      stale: false,
      cache_age_ms: null,
      cache_age_seconds: null,
    };
    traceSource(source, env);
    memo = { key, result };
    return result;
  }

  if (feed.why === 'no_source') {
    if (cacheBroken(cache)) {
      warnDegrade(`model-pool: warn feed no_source; cache unusable (${cache.why}); falling back to builtin`);
    }
    const result = {
      doc: builtinDoc(),
      source: 'builtin',
      section_sources: allBuiltinSources(),
      cache_path: cachePath(env),
      reason: 'no_source',
      stale: false,
      cache_age_ms: null,
      cache_age_seconds: null,
    };
    traceSource('builtin', env);
    memo = { key, result };
    return result;
  }

  if (feedWasReadButBad(feed) || cacheBroken(cache)) {
    const bits = [];
    if (feedWasReadButBad(feed)) bits.push(`feed format invalid (${feed.why})`);
    if (cacheBroken(cache)) bits.push(`cache unusable (${cache.why})`);
    warnDegrade(`model-pool: warn ${bits.join('; ')}; falling back to builtin`);
  }

  const result = {
    doc: builtinDoc(),
    source: 'builtin',
    section_sources: allBuiltinSources(),
    cache_path: cachePath(env),
    reason: feed.why || '',
    stale: false,
    cache_age_ms: null,
    cache_age_seconds: null,
  };
  traceSource('builtin', env);
  memo = { key, result };
  return result;
}

function allBuiltinSources() {
  const section_sources = {};
  for (const key of SECTION_KEYS) section_sources[key] = 'builtin';
  return section_sources;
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

// claude-native seats are published as family aliases (sonnet/opus/haiku). A full
// versioned id claude-<family>-<version> — family limited to the three aliases, version
// to digits and hyphens — rides the family's alias row. Only the match widens: the
// caller keeps echoing the full model id it was given.
const CLAUDE_ALIAS_RE = /^claude-(sonnet|opus|haiku)-[0-9-]+$/;

function claudeAlias(model) {
  const hit = CLAUDE_ALIAS_RE.exec(String(model || '').trim());
  return hit ? hit[1] : '';
}

function roleAllows(role, runner, model, opts = {}) {
  const { pool } = rolePool(role, opts);
  const r = String(runner || '').trim().toLowerCase();
  const m = String(model || '').trim();
  const rows = [...(pool.cloud || []), ...(pool.local || [])];
  if (!rows.length) return true;
  const alias = (r === '' || r === 'claude-native') ? claudeAlias(m) : '';
  return rows.some((row) => {
    if (r && String(row.runner).toLowerCase() !== r) return false;
    const rowModel = String(row.model);
    return rowModel === m || (alias !== '' && rowModel === alias);
  });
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

// Fleet-Task 01MB0MQNVDX8DP426Y0H8AJ656: the repo slug allowlist and the private-lane
// code families live in cn-repo-allowlist-families.json (the cn_repo_allowlist_families
// section) — one source of truth read by both the dispatch gate and the lane gate. A
// document that lacks a key (an older feed or cache) falls back to the builtin file, so
// the operator's list never disappears by omission; a malformed value fails closed to [].
function readAllowlistListKey(opts, key) {
  let listed;
  try {
    listed = loadModelPool(opts).doc.cn_repo_allowlist_families[key];
  } catch { listed = undefined; }
  if (!Array.isArray(listed)) {
    try { listed = readJsonFile(FAMILIES_PATH)[key]; } catch { listed = undefined; }
  }
  return Array.isArray(listed) ? listed.map(String) : [];
}

function repoAllowlistSlugs(opts = {}) {
  return readAllowlistListKey(opts, 'repo_allowlist_slugs');
}

function privateLaneCodeFamilies(opts = {}) {
  return readAllowlistListKey(opts, 'private_lane_code_families');
}

// --- runner_defaults / model_renames readers (Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ) ---
// Per-section degradation only: a broken section warns once and falls back to the
// builtin section; the rest of the document stays authoritative. validate() never
// rejects a document over these two keys.

const sectionWarnsPrinted = new Set();

function warnSectionOnce(key, line) {
  if (sectionWarnsPrinted.has(key)) return;
  sectionWarnsPrinted.add(key);
  warn(line);
}

// Model ids and runner keys are model tokens; `from` is a token or a token prefix
// followed by exactly one trailing `*` (a `*` anywhere else is broken).
function runnerDefaultsProblem(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'shape';
  for (const runner of Object.keys(value)) {
    if (!modelTokenOk(runner)) return 'runner';
    const block = value[runner];
    if (!block || typeof block !== 'object' || Array.isArray(block)) return 'runner_block';
    for (const role of Object.keys(block)) {
      if (!modelTokenOk(block[role])) return 'model';
    }
  }
  return '';
}

function modelRenamesProblem(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'shape';
  for (const runner of Object.keys(value)) {
    if (!modelTokenOk(runner)) return 'runner';
    const rows = value[runner];
    if (!Array.isArray(rows)) return 'rows';
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return 'row';
      if (typeof row.from !== 'string' || typeof row.to !== 'string') return 'row';
      if (!modelTokenOk(row.to)) return 'model';
      if (row.from.endsWith('*')) {
        if (!modelTokenOk(row.from.slice(0, -1))) return 'from';
      } else if (!modelTokenOk(row.from)) {
        return 'from';
      }
    }
  }
  return '';
}

function runnerDefaultsSection(opts = {}) {
  const loaded = loadModelPool(opts);
  const value = loaded.doc.runner_defaults;
  const why = runnerDefaultsProblem(value);
  if (why) {
    warnSectionOnce('runner_defaults', `model-pool: warn runner_defaults invalid (${why}); using builtin`);
    return builtinRunnerDefaults();
  }
  return value;
}

/**
 * The runner's default model for <role>: the role's row first, then the runner's
 * `default` row, else '' (the caller keeps its own default).
 */
function runnerDefaultModel(runner, role, opts = {}) {
  const section = runnerDefaultsSection(opts);
  const block = section && typeof section === 'object' ? section[String(runner || '').trim().toLowerCase()] : null;
  if (!block || typeof block !== 'object' || Array.isArray(block)) return '';
  const r = String(role || '').trim();
  if (r && isNonEmptyString(block[r])) return block[r];
  return isNonEmptyString(block.default) ? block.default : '';
}

/**
 * The fleet rename applied to <model> for <runner>: { model, renamed_from }. First
 * matching rule top-down wins; the rename is applied once, never chained. No match
 * (or no usable table) returns the model unchanged with renamed_from === model.
 */
function renameModel(runner, model, opts = {}) {
  const m = String(model == null ? '' : model);
  const loaded = loadModelPool(opts);
  let table = loaded.doc.model_renames;
  const why = modelRenamesProblem(table);
  if (why) {
    warnSectionOnce('model_renames', `model-pool: warn model_renames invalid (${why}); using builtin`);
    table = builtinModelRenames();
  }
  const rows = table && typeof table === 'object' ? table[String(runner || '').trim().toLowerCase()] : null;
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const from = String(row.from);
      const hit = from.endsWith('*') ? m.startsWith(from.slice(0, -1)) : m === from;
      if (hit) return { model: String(row.to), renamed_from: m };
    }
  }
  return { model: m, renamed_from: m };
}

// --- local_engines[].dispatch (Fleet-Task 01MAEC9WN3ZTB4RSVJZH0F7F47) --------
// One published list drives every seat: base_url, concurrency cap, rank order and
// role scope come from the feed; a row that fails validation is dropped alone (one
// warning line, same list still valid) and a row carrying a token-like field is
// dropped outright — published dispatch bytes never carry credentials.

const rowWarnPrinted = new Set();

function warnRowOnce(line, key) {
  if (rowWarnPrinted.has(key)) return;
  rowWarnPrinted.add(key);
  warn(line);
}

function canonicalIpv4Host(host) {
  if (!/^[0-9]{1,3}(\.[0-9]{1,3}){3}$/.test(host)) return false;
  for (const part of host.split('.')) {
    if (part.length > 1 && part.startsWith('0')) return false; // WHATWG reads a leading 0 as octal
    if (Number(part) > 255) return false;
  }
  return true;
}

// Published-list address floor: RFC1918 (10/8, 172.16/12, 192.168/16) and the
// 127/8 loopback only. Link-local (169.254/16) is NOT published-list material —
// an autoconf address moves with the NIC and is not an operator-pinned seat.
function ipv4Private(host) {
  if (!canonicalIpv4Host(host)) return false;
  const [a, b] = host.split('.').map(Number);
  if (a === 10 || a === 127) return true; // RFC1918 10/8, loopback 127/8
  if (a === 192 && b === 168) return true; // RFC1918 192.168/16
  return a === 172 && b >= 16 && b <= 31; // RFC1918 172.16/12
}

// IPv6: lowercase first (a published list may use any case), then net.isIPv6 as
// the shape check. Accepted: ::1 and the ULA fc00::/7 (mask 0xfe00). Everything
// else — link-local fe80::/10, multicast, global unicast, malformed — is dropped.
function ipv6Private(host) {
  const lowered = String(host || '').trim().toLowerCase();
  if (!net.isIPv6(lowered)) return false;
  if (lowered === '::1') return true; // loopback
  const first = lowered.split(':')[0];
  const n = parseInt(first, 16);
  return (n & 0xfe00) === 0xfc00; // fc00::/7 ULA
}

// base_url shape: scheme http(s), an IP literal host (private range or loopback),
// optional port and path; no userinfo, no query, no fragment, no whitespace.
function poolBaseUrlReason(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return 'base_url_missing';
  if (/\s/.test(raw)) return 'base_url_whitespace';
  if (raw.includes('?')) return 'base_url_query';
  if (raw.includes('#')) return 'base_url_fragment';
  const m = /^(https?):\/\/([^/]+)(\/.*)?$/.exec(raw);
  if (!m) return 'base_url_shape';
  const authority = m[2];
  if (authority.includes('@')) return 'base_url_userinfo';
  let host = authority;
  let port = '';
  if (authority.startsWith('[')) {
    // Dotted tails are allowed through to the private-range check so an
    // IPv4-mapped form (::ffff:127.0.0.1) drops as base_url_not_private,
    // not as a host-shape error (Fleet 01MAF5TRCK0CETR6Q0D2DNC9CF).
    const bracket = /^(\[[0-9a-fA-F:.]+\])(:(\d{1,5}))?$/.exec(authority);
    if (!bracket) return 'base_url_host';
    host = bracket[1].slice(1, -1);
    port = bracket[3] || '';
  } else {
    const withPort = /^(.*):(\d{1,5})$/.exec(authority);
    if (withPort) {
      host = withPort[1];
      port = withPort[2];
    }
    // A colon left in the host part after the port suffix is stripped means bare
    // (unbracketed) IPv6 — with or without a port suffix — and is never a valid
    // URL host (Fleet 01MAEC9WN3 round 4: http://fd00::a, http://fc00::).
    if (host.includes(':')) return 'base_url_host';
  }
  if (port && !(Number(port) >= 1 && Number(port) <= 65535)) return 'base_url_port';
  // The private-range checks never mix: the IPv6 judgement only sees a bracketed
  // host, the IPv4 one only an unbracketed host (Fleet 01MAEC9WN3 round 4).
  const privateHost = authority.startsWith('[') ? ipv6Private(host) : ipv4Private(host);
  if (!privateHost) return 'base_url_not_private';
  return '';
}

function localEngineRowProblem(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return 'row_shape';
  if (!isNonEmptyString(row.id)) return 'id';
  if (!isNonEmptyString(row.model)) return 'model';
  // The list never replaces a cloud provider or cloud endpoint: a row whose id,
  // endpoint, model or alias names one is dropped outright (review round 2).
  if (rowCloudNamed(row)) return 'cloud_name';
  // Nor may the list turn a cloud engine into a local one: a cloud-side
  // role_pools model id (or an endpoint label from endpoints.env.example
  // outside the in-code local list) as id/model/alias/endpoint drops the row.
  if (rowCloudModelNamed(row)) return 'cloud_model_name';
  if (rowCloudEndpointLabel(row)) return 'cloud_endpoint_label';
  if (row.max_concurrency != null
    && (!Number.isSafeInteger(row.max_concurrency) || row.max_concurrency < 1)) return 'max_concurrency';
  if (row.dispatch == null) return ''; // published without dispatch: simply not a dispatch candidate
  const d = row.dispatch;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return 'dispatch_shape';
  if (!LOCAL_ENGINE_ENDPOINT_RE.test(String(d.endpoint || ''))) return 'endpoint';
  if (d.base_url == null || (typeof d.base_url === 'string' && d.base_url.trim() === '')) {
    // An in-code local endpoint takes its address from host config, not the
    // list: a row for one without base_url stays listed. A new (non in-code)
    // endpoint without base_url is dropped (Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF).
    if (!inCodeLocalEndpoints().some((n) => String(n).toLowerCase() === String(d.endpoint).toLowerCase())) return 'base_url_missing';
  } else if (typeof d.base_url !== 'string') {
    return 'base_url_shape';
  } else {
    const why = poolBaseUrlReason(d.base_url);
    if (why) return why;
  }
  if (typeof d.rank !== 'number' || !Number.isFinite(d.rank)) return 'rank';
  if (!isStringArray(d.roles) || d.roles.length === 0 || !d.roles.every(isNonEmptyString)) return 'roles';
  if (d.family != null && !isNonEmptyString(d.family)) return 'family';
  if (d.aliases != null && !isStringArray(d.aliases)) return 'aliases';
  if (d.context_cap != null && (!Number.isSafeInteger(d.context_cap) || d.context_cap < 1)) return 'context_cap';
  if (d.autocompact_window != null && (!Number.isSafeInteger(d.autocompact_window) || d.autocompact_window < 1)) return 'autocompact_window';
  if (d.max_tokens != null && (!Number.isSafeInteger(d.max_tokens) || d.max_tokens < 1)) return 'max_tokens';
  if (d.effort != null && !['low', 'medium', 'high', 'xhigh', 'max'].includes(d.effort)) return 'effort';
  if (d.timeout_ms != null && (!Number.isSafeInteger(d.timeout_ms) || d.timeout_ms < 1)) return 'timeout_ms';
  // Any other token-flavoured dispatch field is a secret carrier, not a window.
  // `max_tokens` is an output cap (a number), not a credential: exempt only that exact key.
  for (const key of Object.keys(d)) {
    if (key === 'max_tokens') continue;
    if (/token/i.test(key)) return 'secret_field';
  }
  return '';
}

// Recursive: a token-like key at ANY depth (nested objects and arrays, including
// inside dispatch) disqualifies the row — published dispatch bytes never carry
// credentials, wherever they are parked (review round 2).
function rowHasSecretField(row) {
  const stack = [row];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (Array.isArray(cur)) {
      stack.push(...cur);
      continue;
    }
    for (const [key, value] of Object.entries(cur)) {
      if (key !== 'max_tokens' && LOCAL_ENGINE_SECRET_FIELD_RE.test(String(key))) return true;
      if (value && typeof value === 'object') stack.push(value);
    }
  }
  return false;
}

/**
 * Published local engines dispatchable for <role>, rank ascending (stable on ties).
 * Per-row validation: a bad row is dropped with one warning; the rest of the list
 * stays valid. `skipped` names every dropped row and why. The feed's state/free
 * columns are publish-time values and are carried through but never gate here.
 */
function localEngines(role, opts = {}) {
  const loaded = loadModelPool(opts);
  const rows = Array.isArray(loaded.doc.local_engines) ? loaded.doc.local_engines : [];
  const list = [];
  const skipped = [];
  const wantRole = String(role || '').trim().toLowerCase();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    let problem = localEngineRowProblem(row);
    if (!problem && rowHasSecretField(row)) problem = 'secret_field';
    if (problem) {
      skipped.push({ index: i, id: row && row.id, why: problem });
      warnRowOnce(`model-pool: local_engines row ${i} (${(row && row.id) || 'unnamed'}) dropped: ${problem}`, `i${i}:${problem}`);
      continue;
    }
    if (!row.dispatch) continue;
    if (wantRole && !row.dispatch.roles.map((r) => r.toLowerCase()).includes(wantRole)) continue;
    list.push({
      id: row.id,
      model: row.model,
      endpoint: row.dispatch.endpoint,
      base_url: typeof row.dispatch.base_url === 'string' ? row.dispatch.base_url : '',
      rank: row.dispatch.rank,
      roles: [...row.dispatch.roles],
      family: row.dispatch.family || '',
      aliases: Array.isArray(row.dispatch.aliases) ? [...row.dispatch.aliases] : [],
      context_cap: Number.isSafeInteger(row.dispatch.context_cap) ? row.dispatch.context_cap : null,
      autocompact_window: Number.isSafeInteger(row.dispatch.autocompact_window) ? row.dispatch.autocompact_window : null,
      max_tokens: Number.isSafeInteger(row.dispatch.max_tokens) ? row.dispatch.max_tokens : null,
      effort: typeof row.dispatch.effort === 'string' ? row.dispatch.effort : null,
      timeout_ms: Number.isSafeInteger(row.dispatch.timeout_ms) ? row.dispatch.timeout_ms : null,
      max_concurrency: Number.isSafeInteger(row.max_concurrency) ? row.max_concurrency : null,
      state: row.state == null ? '' : row.state,
      free: row.free == null ? null : row.free,
    });
  }
  list.sort((a, b) => a.rank - b.rank);
  return {
    source: loaded.source,
    version: typeof loaded.doc.version === 'number' ? loaded.doc.version : null,
    list,
    skipped,
  };
}

/**
 * role_pools-gated view of localEngines: a published engine is dispatchable for a
 * role only when that role's pool lists the model — the LOCAL side only; a model
 * listed solely under a role's cloud pool never makes a local engine a candidate.
 * Nothing listed → nothing selected. A pool entry matches a row by model OR by
 * any of the row's aliases (case-insensitive), so a renamed engine whose pool
 * entry still carries the alias stays dispatchable. A mismatch is loud, never
 * silent: rows dropped by the gate and pool entries matching no row land in
 * `skipped` (callers carry it into poolDoc), instead of vanishing.
 */
function dispatchCandidates(role, opts = {}) {
  const result = localEngines(role, opts);
  const loaded = loadModelPool(opts);
  const key = String(role || '').trim();
  const pool = key && loaded.doc.role_pools ? loaded.doc.role_pools[key] : null;
  const listed = new Set();
  if (pool) {
    for (const row of (Array.isArray(pool.local) ? pool.local : [])) {
      if (row && typeof row.model === 'string') listed.add(row.model.trim().toLowerCase());
    }
  }
  const matches = (row) => listed.has(String(row.model || '').trim().toLowerCase())
    || (Array.isArray(row.aliases) && row.aliases.some((a) => listed.has(String(a || '').trim().toLowerCase())));
  const list = pool ? result.list.filter(matches) : [];
  const skipped = [...result.skipped];
  if (pool) {
    for (const row of result.list) {
      if (!matches(row)) skipped.push({ id: row.id, why: 'not_in_role_pool' });
    }
    const matched = new Set(list.flatMap((row) => [row.model, ...(Array.isArray(row.aliases) ? row.aliases : [])].map((v) => String(v || '').trim().toLowerCase())));
    for (const row of (Array.isArray(pool.local) ? pool.local : [])) {
      if (row && typeof row.model === 'string' && !matched.has(row.model.trim().toLowerCase())) {
        skipped.push({ id: row.model, why: 'role_pool_entry_no_engine' });
      }
    }
  } else {
    for (const row of result.list) skipped.push({ id: row.id, why: 'not_in_role_pool' });
    skipped.push({ id: '', why: `role_pools has no ${key} pool` });
  }
  return { source: result.source, version: result.version, list, skipped };
}

/**
 * The local implementer seat from the published list (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH).
 * Returns { readable, seat }. `readable` is false only when the model table cannot be
 * read (no source, or a feed with no local_engines section); then seat is null and callers
 * keep their own literals. When readable the table is the only authority — a row present is taken,
 * an absent one is not, even when the table carries no local row at all:
 *   - a name is given: the first candidate row (role 'implementer', rank ascending) whose
 *     model, id or any alias equals the name (case-insensitive), else null;
 *   - no name: the default seat — the first doc.dispatch_defaults.engine_by_size.S entry
 *     that matches a candidate row, else the first candidate row, else null.
 */
function seatRowMatches(row, needle) {
  const lower = String(needle || '').trim().toLowerCase();
  if (!lower) return false;
  return String(row.model || '').trim().toLowerCase() === lower
    || String(row.id || '').trim().toLowerCase() === lower
    || (Array.isArray(row.aliases) && row.aliases.some((a) => String(a || '').trim().toLowerCase() === lower));
}

function localSeat(name, opts = {}) {
  const loaded = loadModelPool(opts);
  // A feed without a local_engines section is no table either; an empty section is.
  const readable = loaded.source !== 'builtin'
    && (loaded.section_sources || {}).local_engines !== 'builtin';
  if (!readable) return { readable: false, seat: null };
  const list = dispatchCandidates('implementer', opts).list;
  const findRow = (want) => list.find((row) => seatRowMatches(row, want)) || null;
  const needle = String(name == null ? '' : name);
  if (needle.trim() !== '') return { readable: true, seat: findRow(needle) };
  if (!list.length) return { readable: true, seat: null };
  const dd = dispatchDefaults(opts);
  const sizes = dd.engine_by_size;
  const order = sizes && typeof sizes === 'object' && !Array.isArray(sizes) && Array.isArray(sizes.S) ? sizes.S : [];
  for (const want of order) {
    const hit = findRow(want);
    if (hit) return { readable: true, seat: hit };
  }
  return { readable: true, seat: list[0] };
}

/**
 * The published row serving <name>. By default endpoint, id, model or alias match;
 * with opts.matches === 'endpoint' only the endpoint column matches — an endpoint
 * NAME lookup never rides an id/model/alias (review round 2). Role-agnostic:
 * endpoint resolution never filters by role. Returns null when nothing matches.
 */
function poolEndpoint(name, opts = {}) {
  const needle = String(name || '').trim().toLowerCase();
  if (!needle) return null;
  const endpointOnly = opts.matches === 'endpoint';
  const { source, version, list } = localEngines('', opts);
  const hit = list.find((row) => String(row.endpoint).toLowerCase() === needle
    || (!endpointOnly && (String(row.id).toLowerCase() === needle
      || String(row.model).toLowerCase() === needle
      || row.aliases.some((a) => String(a).toLowerCase() === needle))));
  return hit ? { ...hit, pool_source: source, pool_version: version } : null;
}

function dispatchDefaults(opts = {}) {
  const d = loadModelPool(opts).doc.dispatch_defaults;
  return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
}

const TRIO_SEAT_ORDER = Object.freeze(['fable', 'astra', 'neon']);
const TRIO_EFFORTS = new Set(['default', 'low', 'medium', 'high', 'xhigh', 'max']);
const TRIO_USABLE_STATES = new Set(['ok', 'stale', 'rejected']);
const AGY_EFFORT_TIERS = new Set(['low', 'medium', 'high', 'xhigh']);

function fleetBin(env = process.env) {
  return env.AUTOPILOT_FLEET_BIN || env.FLEET_BIN || 'fleet';
}

function modelTokenOk(s) {
  return typeof s === 'string' && /^[A-Za-z0-9._-]+$/.test(s);
}

function runnerFamilyOk(runner, family) {
  if (runner === 'claude-native') return family === 'anthropic';
  if (runner === 'codex') return family === 'openai';
  if (runner === 'grok') return family === 'xai';
  if (runner === 'agy') return family === 'google' || family === 'anthropic';
  return false;
}

function restrictedTrioModel(model) {
  const m = String(model || '').toLowerCase();
  const family = familyOfEngine(m);
  if (HARD_DENY_FAMILIES.includes(family)) return true;
  return HARD_DENY_NAMES.some((name) => m.includes(name));
}

function agyEffortOk(model, effort) {
  const m = String(model || '');
  const tier = AGY_EFFORT_TIERS.has(m.slice(m.lastIndexOf('-') + 1)) ? m.slice(m.lastIndexOf('-') + 1) : '';
  if (!tier) return effort == null || effort === '';
  if (effort == null || effort === '') return true;
  return effort === tier;
}

/**
 * One trio group. Returns '' when the three seats are usable together.
 * A bad group fails the whole trio (no per-seat mix with builtin).
 */
function validateTrioGroup(rows) {
  if (!Array.isArray(rows) || rows.length !== 3) return 'incomplete';
  const bySeat = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return 'seat_row';
    if (row.endpoint != null && String(row.endpoint).trim() !== '') return 'endpoint';
    const seat = String(row.seat || row.name || '').trim();
    const runner = String(row.runner || '').trim();
    const model = String(row.model || '').trim();
    if (!TRIO_SEAT_ORDER.includes(seat)) return 'seat_name';
    if (bySeat.has(seat)) return 'duplicate_seat';
    if (!modelTokenOk(runner) || !modelTokenOk(model)) return 'seat_token';
    if (restrictedTrioModel(model)) return 'restricted_model';
    const family = familyOfEngine(model);
    if (!runnerFamilyOk(runner, family)) return 'runner_family';
    let effort = '';
    if (row.effort != null && String(row.effort).trim() !== '') {
      effort = String(row.effort).trim();
      if (!TRIO_EFFORTS.has(effort)) return 'effort';
    }
    if (runner === 'agy' && !agyEffortOk(model, effort)) return 'agy_effort';
    bySeat.set(seat, { seat, runner, model, effort, family });
  }
  if (bySeat.size !== 3) return 'incomplete';
  for (const name of TRIO_SEAT_ORDER) {
    if (!bySeat.has(name)) return 'incomplete';
  }
  const families = TRIO_SEAT_ORDER.map((name) => bySeat.get(name).family);
  if (new Set(families).size !== 3) return 'same_family';
  return { seats: TRIO_SEAT_ORDER.map((name) => {
    const s = bySeat.get(name);
    const out = { seat: s.seat, runner: s.runner, model: s.model };
    if (s.effort) out.effort = s.effort;
    return out;
  }) };
}

function validateTrioBlock(trio) {
  if (!trio || typeof trio !== 'object' || Array.isArray(trio)) return 'trio_missing';
  const general = validateTrioGroup(trio.general);
  if (typeof general === 'string') return general;
  let hard = general;
  if (trio.hard != null) {
    hard = validateTrioGroup(trio.hard);
    if (typeof hard === 'string') return hard;
  }
  return { general: general.seats, hard: hard.seats };
}

function builtinTrioSeats() {
  let routing;
  try { routing = require('./routing-table'); } catch { return null; }
  let rows;
  try { rows = routing.trio(); } catch { return null; }
  const checked = validateTrioGroup(rows);
  if (typeof checked === 'string') return null;
  return checked.seats;
}

function fleetFieldError(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'not_object';
  if (typeof doc.version !== 'number' || !Number.isFinite(doc.version)) return 'version';
  if (!isNonEmptyString(doc.generated_at)) return 'generated_at';
  if (!doc.roles || typeof doc.roles !== 'object' || Array.isArray(doc.roles)) return 'roles';
  if (!Array.isArray(doc.engine_rules)) return 'engine_rules';
  return '';
}

function readFeedEntries(env = process.env) {
  const bin = fleetBin(env);
  const r = spawnSync(bin, ['feed', 'show', FEED_NAME, '--json'], {
    encoding: 'utf8',
    timeout: timeoutMs(env),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error || r.status !== 0) {
    return { ok: false, entries: [], why: r.error && r.error.code === 'ETIMEDOUT' ? 'timeout' : 'unreadable' };
  }
  let outer;
  try { outer = JSON.parse(String(r.stdout || '')); } catch { return { ok: false, entries: [], why: 'bad_feed_json' }; }
  if (!outer || typeof outer !== 'object' || Array.isArray(outer) || !Array.isArray(outer.entries)) {
    return { ok: false, entries: [], why: 'bad_feed_json' };
  }
  return { ok: true, entries: outer.entries, why: '' };
}

function selectTrioEntry(entries) {
  const named = (entries || []).filter((row) => row && String(row.name || '') === FEED_NAME);
  if (!named.length) return { why: 'missing' };
  const usable = [];
  let hasFormat = false;
  let formatWhy = '';
  let hasNoSource = false;
  for (const row of named) {
    const state = row.state == null || String(row.state).trim() === '' ? 'ok' : String(row.state).trim();
    const classified = classifyFeedPayload(state, row.payload);
    if (!TRIO_USABLE_STATES.has(state) || classified.kind !== 'ok') {
      if (classified.kind === 'bad_feed_json' || classified.kind === 'not_object') {
        hasFormat = true;
        if (!formatWhy || classified.kind === 'bad_feed_json') formatWhy = classified.kind;
      } else if (classified.kind === 'no_source') {
        hasNoSource = true;
      }
      continue;
    }
    const payload = classified.payload;
    const stamp = Date.parse(String(row.generated_at || payload.generated_at || '')) || 0;
    usable.push({ state, payload, at: stamp });
  }
  if (!usable.length) {
    if (hasFormat) return { why: formatWhy || 'bad_feed_json' };
    if (hasNoSource) return { why: 'no_source' };
    return { why: 'absent' };
  }
  usable.sort((a, b) => a.at - b.at);
  const pick = usable[usable.length - 1];
  return { entry: { state: pick.state, payload: pick.payload } };
}

function trioFromDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, why: 'not_object' };
  if (!Object.prototype.hasOwnProperty.call(doc, 'trio')) return { ok: false, why: 'trio_missing' };
  const assembled = assembleDoc(doc);
  const policy = validate(assembled.doc);
  if (policy) return { ok: false, why: policy };
  const block = validateTrioBlock(assembled.doc.trio);
  if (typeof block === 'string') return { ok: false, why: block };
  return { ok: true, block, version: typeof doc.version === 'number' ? doc.version : null };
}

function builtinTrioResult(reason) {
  const seats = builtinTrioSeats();
  if (!seats) return { source: 'builtin', reason: reason || 'builtin_invalid', state: '', version: null, type: 'general', seats: null };
  return { source: 'builtin', reason, state: '', version: null, type: 'general', seats };
}

function printTrioSource(result) {
  if (result.source === 'feed' || result.source === 'cache') {
    const version = result.version == null ? 'unset' : String(result.version);
    const age = result.source === 'cache' && result.cache_age_seconds != null ? ` age=${result.cache_age_seconds}s` : '';
    warn(`trio: source=${result.source} version=${version} state=${result.state}${age} type=${result.type}`);
    return;
  }
  warn(`trio: source=builtin reason=${result.reason || 'unavailable'}`);
}

function trioSnapshotResult(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.seats)) return 'not_object';
  const checked = validateTrioGroup(doc.seats);
  if (typeof checked === 'string') return checked;
  const type = doc.type === 'hard' ? 'hard' : 'general';
  const source = doc.source === 'feed' || doc.source === 'cache' ? doc.source : 'builtin';
  return {
    source,
    reason: doc.reason || '',
    state: doc.state || (source === 'feed' ? 'ok' : ''),
    version: typeof doc.version === 'number' ? doc.version : null,
    type,
    seats: checked.seats,
    stale: doc.stale === true,
    cache_age_ms: typeof doc.cache_age_ms === 'number' ? doc.cache_age_ms : null,
    cache_age_seconds: typeof doc.cache_age_seconds === 'number' ? doc.cache_age_seconds : null,
  };
}

/** Shared snapshot read + revalidation. Returns the normalized trio or null. */
function readTrioSnapshot(file) {
  if (!file || !fs.existsSync(file)) return null;
  const doc = readJsonFile(file);
  const result = trioSnapshotResult(doc);
  return typeof result === 'string' ? null : result;
}

function snapshotTrio(env = process.env) {
  const file = env.AUTOPILOT_TRIO_SNAPSHOT;
  if (!file) return null;
  if (!fs.existsSync(file)) return { missing: true, file };
  const doc = readJsonFile(file);
  const checked = trioSnapshotResult(doc);
  if (typeof checked === 'string') return { invalid: true, file, why: checked };
  return { file, result: checked };
}

function writeTrioSnapshot(file, result) {
  const body = {
    source: result.source,
    version: result.version,
    state: result.state,
    type: result.type,
    reason: result.reason || '',
    seats: result.seats,
  };
  if (result.stale === true) body.stale = true;
  if (typeof result.cache_age_ms === 'number') body.cache_age_ms = result.cache_age_ms;
  if (typeof result.cache_age_seconds === 'number') body.cache_age_seconds = result.cache_age_seconds;
  atomicWrite(file, `${JSON.stringify(body, null, 2)}\n`);
}

function trioTypeOf(env = process.env, explicit) {
  const raw = explicit || env.AUTOPILOT_TRIO_TYPE || 'general';
  return raw === 'hard' ? 'hard' : 'general';
}

/**
 * A feed state=no_source or empty trio payload reuses a valid cached feed trio,
 * marked stale with its age; every other miss or bad document fails closed to the
 * routing-table builtin. Snapshot, when the env path is already a file, is
 * revalidated and wins over a live feed.
 */
function loadTrio(opts = {}) {
  const env = opts.env || process.env;
  const type = trioTypeOf(env, opts.type);
  const snap = snapshotTrio(env);
  if (snap && snap.result) {
    const result = { ...snap.result, type: snap.result.type || type };
    printTrioSource(result);
    return result;
  }
  if (snap && snap.invalid) {
    const result = builtinTrioResult(snap.why || 'snapshot_invalid');
    printTrioSource(result);
    return result;
  }
  const feed = readFeedEntries(env);
  if (!feed.ok) {
    const result = builtinTrioResult(feed.why || 'unreadable');
    if (snap && snap.missing && result.seats) {
      try { writeTrioSnapshot(snap.file, result); } catch { /* snapshot is advisory */ }
    }
    printTrioSource(result);
    return result;
  }
  const selected = selectTrioEntry(feed.entries);
  if (!selected.entry) {
    if (selected.why === 'no_source') {
      const cache = loadCache(env);
      if (cache.ok && cache.section_sources.trio === 'feed') {
        const block = validateTrioBlock(cache.doc.trio);
        if (typeof block !== 'string') {
          const ageS = cache.cache_age_seconds;
          warnStale(`model-pool: warn feed no_source; 沿用上一份 cache${ageS == null ? '' : ` age=${ageS}s`}`);
          const seats = type === 'hard' ? block.hard : block.general;
          const result = {
            source: 'cache',
            reason: 'no_source',
            state: 'stale',
            version: typeof cache.doc.version === 'number' ? cache.doc.version : null,
            type,
            seats,
            stale: true,
            cache_age_ms: cache.cache_age_ms,
            cache_age_seconds: cache.cache_age_seconds,
          };
          if (snap && snap.missing) {
            try { writeTrioSnapshot(snap.file, result); } catch { /* advisory */ }
          }
          printTrioSource(result);
          return result;
        }
      }
    }
    const result = builtinTrioResult(selected.why || 'missing');
    if (snap && snap.missing && result.seats) {
      try { writeTrioSnapshot(snap.file, result); } catch { /* advisory */ }
    }
    printTrioSource(result);
    return result;
  }
  const parsed = trioFromDoc(selected.entry.payload);
  if (!parsed.ok) {
    const result = builtinTrioResult(parsed.why);
    if (snap && snap.missing && result.seats) {
      try { writeTrioSnapshot(snap.file, result); } catch { /* advisory */ }
    }
    printTrioSource(result);
    return result;
  }
  const seats = type === 'hard' ? parsed.block.hard : parsed.block.general;
  const result = {
    source: 'feed',
    reason: '',
    state: selected.entry.state,
    version: parsed.version,
    type,
    seats,
  };
  if (snap && snap.missing) {
    try { writeTrioSnapshot(snap.file, result); } catch { /* advisory */ }
  }
  printTrioSource(result);
  return result;
}

function composePool({ trio, version, generatedAt } = {}) {
  const base = builtinDoc();
  const block = validateTrioBlock(trio);
  if (typeof block === 'string') {
    const err = new Error(`trio: ${block}`);
    err.code = 1;
    throw err;
  }
  const doc = {
    schema: SCHEMA,
    version: Number(version),
    generated_at: generatedAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    roles: {},
    engine_rules: [],
    role_pools: {},
    cloud_operators: base.cloud_operators,
    data_class_policy: base.data_class_policy,
    cn_repo_allowlist_families: base.cn_repo_allowlist_families,
    private_code_exceptions: [],
    trio,
  };
  const why = validate(doc);
  if (why) {
    const err = new Error(`model-pool: ${why}`);
    err.code = 1;
    throw err;
  }
  const fleetWhy = fleetFieldError(doc);
  if (fleetWhy) {
    const err = new Error(`model-pool: fleet ${fleetWhy}`);
    err.code = 1;
    throw err;
  }
  return doc;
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
  // Cache-only read: file parse + unpackCache/validate, no feed, no expiry
  // check. Returns { ok, doc, ... } or { ok: false, why }; callers that must
  // not touch the network (disk-guard) use this and fall back on !ok.
  loadCache,
  resetMemo,
  validate,
  assembleDoc,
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
  repoAllowlistSlugs,
  privateLaneCodeFamilies,
  runnerDefaultModel,
  renameModel,
  localEngines,
  dispatchCandidates,
  localSeat,
  poolEndpoint,
  poolBaseUrlReason,
  localEngineRowProblem,
  cloudModelSet,
  cloudEndpointLabels,
  parseFeedStdout,
  findNamedFeedEntry,
  loadTrio,
  readTrioSnapshot,
  validateTrioGroup,
  validateTrioBlock,
  composePool,
  fleetFieldError,
  dispatchDefaults,
  SECTION_KEYS,
  TRIO_SEAT_ORDER,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv[0] === 'trio-lines') {
    let type = '';
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === '--type') type = argv[++i] || '';
    }
    const loaded = loadTrio({ type: type || undefined });
    if (!loaded.seats) process.exit(3);
    for (const seat of loaded.seats) {
      process.stdout.write(`${seat.runner}\t${seat.model}\t${seat.effort || ''}\n`);
    }
  } else if (argv[0] === 'local-engines') {
    // One shared read entry for the bash rails (dispatch-hetero.sh, resolve-endpoint.sh):
    // the published local engines for a role, rank ascending, with skip reasons.
    const role = argv[1] || '';
    const result = localEngines(role);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (argv[0] === 'local-seat') {
    // The default (or named) local implementer seat for the bash rails
    // (ticket-run.sh, dispatch-refill.sh, dispatch-readback.sh, lane-pipe/common.sh,
    // verify-tasks.js). Prints `builtin` when the model table is unreadable, `none`
    // when it is readable but carries no seat, else `table<TAB><model><TAB><endpoint>`.
    // rc is always 0 — the caller reads the line, never the exit code.
    const seatName = argv[1] || '';
    let line = 'builtin';
    try {
      const { readable, seat } = localSeat(seatName);
      if (!readable) line = 'builtin';
      else if (!seat) line = 'none';
      else line = `table\t${seat.model}\t${seat.endpoint}`;
    } catch {
      line = 'builtin';
    }
    process.stdout.write(`${line}\n`);
  } else if (argv[0] === 'pool-endpoint') {
    const name = argv[1] || '';
    let field = '';
    let endpointOnly = false;
    for (let i = 2; i < argv.length; i += 1) {
      if (argv[i] === '--field') field = argv[i + 1] || '';
      if (argv[i] === '--endpoint-only') endpointOnly = true;
    }
    const hit = poolEndpoint(name, { matches: endpointOnly ? 'endpoint' : 'any' });
    if (!hit) process.exit(1);
    if (field) {
      const value = hit[field];
      process.stdout.write(`${value == null ? '' : String(value)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(hit)}\n`);
    }
  } else {
    const loaded = loadModelPool({ fresh: true });
    process.stdout.write(`${JSON.stringify({ source: loaded.source, schema: loaded.doc.schema })}\n`);
  }
}
