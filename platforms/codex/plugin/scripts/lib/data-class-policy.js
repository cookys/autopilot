'use strict';
// data-class-policy.js — allowlist for transcript content (AR layer 2, fleet task 01M7DJQ5SMD4FETKXVYW38P1HD).
//
// scripts/lib/data-class-policy.json is the only policy. transcript.mode is "allow";
// transcript is Claude only (families: anthropic); families outside that list are refused,
// including unknown and any new vendor. Published pool bytes cannot widen it: model-pool
// caps transcript.families at anthropic. Private-lane PRIVATE_ALLOWED_FAMILIES is separate.
// deny_families is the second lock (zhipu, moonshot, minimax, alibaba, deepseek, meituan, qoder).
// It must cover cn-model-dispatch-gate BARRED_FAMILIES — that array stays the cloud-dispatch
// list; this file is the transcript list, and loadPolicy() refuses a policy that drops a barred id.
// deny_names arms a deny family: the family stays denied while any deny_name classifies as that
// family via familyOfEngine. Removing the qwen token disarms alibaba; the allowlist still blocks
// it until alibaba is added there.
//
// Private-lane unknown-family release (Fleet-Task 01MB7WHH4KEDV1C00W9CA00RTE): a
// family unknown to the static table and the operator registry is released on a
// private/infra lane only when the central model table has a row for the name or
// endpoint AND the address is a private range by published-local's classifyHost.
// The same name pointed at a cloud/public address stays refused; known families
// (including the barred CN families) never take this path.
//
// No environment variable and no CLI flag overrides a denial. Change the policy file.
//
// Endpoint labels come from scripts/endpoints.env.example (AUTOPILOT_ENDPOINT_<NAME>_URL).
// A fleet-local name in local-sandbox-endpoints.json (qwen_local) maps to model qwen and is
// classified the same way — local qwen is not exempt for transcript content.
//
// CLI: node scripts/lib/data-class-policy.js check --engine E [--model M] [--endpoint EP] --data-class transcript
//   exit 0 allowed; exit 3 refused (one stderr line); exit 2 usage.
//
// assertDataClass(engine, endpoint, cls) is what a later AR runner calls at startup.
// No AR_ pipeline runner exists yet, so a test that "skipping the call fails" waits for that runner.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { familyOfEngine } = require('./stage-write');
const { BARRED_FAMILIES, localEndpoints, originAllowlisted, repoAllowlistSlugs, normalizeOriginSlug, repoRootOf } = require('./cn-model-dispatch-gate');
const routingTable = require('./routing-table');
const modelPool = require('./model-pool');
const publishedLocal = require('./published-local');
const examRecompute = require('./exam-repo-recompute');
const examMaterial = require('./exam-material');

const POLICY_PATH = path.join(__dirname, 'data-class-policy.json');
const LANES_PATH = process.env.AUTOPILOT_DATA_CLASS_LANES_PATH || routingTable.ROUTING_TABLE_PATH;
const ENDPOINTS_EXAMPLE = path.join(__dirname, '..', 'endpoints.env.example');
const OPERATORS_PATH = path.join(__dirname, 'cloud-operators.json');

// Supplier registry (scripts/lib/cloud-operators.json). A non-restricted operator row that carries model_patterns
// names a model family the static familyOfEngine table does not know (meta/Muse). It is matched by model name or by
// endpoint label. private_lane:true lets a private lane use it (same class as xai). Unreadable registry -> no extras.
function registryRows() {
  let data;
  try {
    if (process.env.AUTOPILOT_CLOUD_OPERATORS_PATH) {
      data = JSON.parse(fs.readFileSync(process.env.AUTOPILOT_CLOUD_OPERATORS_PATH, 'utf8'));
    } else {
      data = modelPool.cloudOperators();
    }
  } catch { return []; }
  return (Array.isArray(data && data.operators) ? data.operators : [])
    .filter((r) => r && r.restricted === false && Array.isArray(r.model_patterns) && r.model_patterns.length);
}
function registryFamily(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return '';
  for (const r of registryRows()) {
    if ((r.endpoints || []).some((e) => String(e).toLowerCase() === n)) return String(r.operator);
    for (const pat of r.model_patterns) {
      let re; try { re = new RegExp(pat, 'i'); } catch { continue; }
      if (re.test(n)) return String(r.operator);
    }
  }
  return '';
}
// Static family first (so no existing verdict moves); only an otherwise-unknown name consults the registry.
function famOf(name) {
  const f = familyOfEngine(name);
  return f === 'unknown' ? (registryFamily(name) || 'unknown') : f;
}
function privateFamilyOk(fam) {
  if (PRIVATE_ALLOWED_FAMILIES.includes(fam)) return true;
  return registryRows().some((r) => r.private_lane === true && String(r.operator) === fam);
}

// A non-empty caller --base-url must itself be a private-range address
// (published-local parseBaseUrl + classifyHost) for any local-runner release
// below; a public/loopback/link-local/unparseable caller address never rides
// on the row's private base_url (grok dc01 FIX-THEN-SHIP).
function callerUrlPrivate(url) {
  const raw = String(url || '').trim();
  if (!raw) return true;
  const parsed = publishedLocal.parseBaseUrl(raw);
  return Boolean(parsed) && publishedLocal.classifyHost(parsed.host) === 'private';
}

// True when the central model table (modelPool.localEngines) has a row matching
// <name> by model/id/alias or <endpoint> by dispatch.endpoint, and the address
// is a private range by published-local's parseBaseUrl + classifyHost. A
// caller-supplied <url> takes priority over the row's base_url; either being
// external, loopback, link-local, IPv4-mapped or unparseable refuses.
function publishedPrivateModelOk(name, { endpoint = '', url = '', env = process.env } = {}) {
  const needle = String(name || '').trim().toLowerCase();
  if (!needle) return false;
  let list;
  try { list = modelPool.localEngines('', { env }).list; } catch { return false; }
  if (!Array.isArray(list) || !list.length) return false;
  const epNeedle = String(endpoint || '').trim().toLowerCase();
  const callerUrl = String(url || '').trim();
  for (const row of list) {
    const nameHit = String(row.model || '').trim().toLowerCase() === needle
      || String(row.id || '').trim().toLowerCase() === needle
      || (Array.isArray(row.aliases) && row.aliases.some((a) => String(a).trim().toLowerCase() === needle));
    const epHit = Boolean(epNeedle) && String(row.endpoint || '').trim().toLowerCase() === epNeedle;
    if (!nameHit && !epHit) continue;
    if (callerUrl) {
      const parsed = publishedLocal.parseBaseUrl(callerUrl);
      return Boolean(parsed) && publishedLocal.classifyHost(parsed.host) === 'private';
    }
    const parsed = publishedLocal.parseBaseUrl(String(row.base_url || '').trim());
    if (parsed && publishedLocal.classifyHost(parsed.host) === 'private') return true;
  }
  return false;
}

function loadPolicy() {
  let policy;
  try {
    policy = modelPool.dataClassPolicy();
  } catch (e) {
    const err = new Error(`data-class-policy: unreadable policy (${e.message})`);
    err.code = 3;
    throw err;
  }
  if (!policy || !Array.isArray(policy.deny_families)) {
    const err = new Error('data-class-policy: deny_families missing');
    err.code = 3;
    throw err;
  }
  for (const f of BARRED_FAMILIES) {
    if (!policy.deny_families.includes(f)) {
      const err = new Error(`data-class-policy: deny_families missing barred family ${f}`);
      err.code = 3;
      throw err;
    }
  }
  // Feed/cache documents are accepted or rejected by model-pool validate(); this
  // loader does not clamp a bad transcript list back into range.
  return policy;
}

function exampleEndpointLabels() {
  let text = '';
  try { text = fs.readFileSync(ENDPOINTS_EXAMPLE, 'utf8'); } catch { text = ''; }
  const set = new Set();
  for (const m of text.matchAll(/AUTOPILOT_ENDPOINT_([A-Za-z0-9_]+)_URL/g)) set.add(m[1].toLowerCase());
  return set;
}

// Endpoint label → model name, then familyOfEngine. Example-file labels use the label
// itself (GLM → glm, QWEN38 → qwen38). qwen_local is not in the example file; its model is qwen.
function endpointModelName(endpoint) {
  const key = String(endpoint || '').trim().toLowerCase();
  if (!key) return '';
  if (exampleEndpointLabels().has(key)) return key;
  if (localEndpoints().some((n) => String(n).toLowerCase() === key)) {
    if (key.includes('qwen') || key.includes('qwq')) return 'qwen';
    return key;
  }
  return key;
}

function nameDenied(name, policy) {
  const n = String(name || '').toLowerCase();
  return (policy.deny_names || []).some((t) => t && n.includes(String(t).toLowerCase()));
}

function familyArmed(family, policy) {
  if (!(policy.deny_families || []).includes(family)) return false;
  return (policy.deny_names || []).some((t) => familyOfEngine(t) === family);
}

function classify(name, policy, cls) {
  const family = familyOfEngine(name);
  const rule = policy[cls];
  if (!rule || rule.mode !== 'allow' || !Array.isArray(rule.families)) {
    return { ok: false, family, name, why: 'policy is not an allowlist' };
  }
  const allowOk = rule.families.includes(family);
  const denied = nameDenied(name, policy) || familyArmed(family, policy);
  if (allowOk && !denied) return { ok: true, family, name };
  const why = [];
  if (!allowOk) why.push('not in allowlist');
  if (denied) why.push('deny list');
  const detail = why.join('; ') || 'refused';
  return { ok: false, family, name, why: cls === 'transcript' ? `${detail}; only Claude allowed` : detail };
}

function verdict(engine, endpoint, cls, policy) {
  const c = String(cls || '');
  if (modelPool.hardClosedClass(c) && c !== 'transcript') {
    return { ok: false, family: 'unknown', reason: `data-class ${c}: refused (hard-closed; feed cannot open this class)` };
  }
  if (!policy || !c || !policy[c]) {
    return { ok: false, family: 'unknown', reason: `data-class ${c || '(missing)'}: refused (unknown data class)` };
  }
  const probes = [];
  if (engine) probes.push({ kind: 'engine', name: String(engine), model: String(engine) });
  if (endpoint) {
    const ep = String(endpoint);
    probes.push({ kind: 'endpoint', name: ep, model: endpointModelName(ep) });
  }
  if (!probes.length) {
    const tail = c === 'transcript' ? '; only Claude allowed' : '';
    return { ok: false, family: 'unknown', reason: `data-class ${c}: refused (no engine) family=unknown (not in allowlist${tail})` };
  }
  let last = null;
  for (const p of probes) {
    const r = classify(p.model, policy, c);
    last = r;
    if (!r.ok) {
      const who = p.kind === 'endpoint' ? `endpoint ${p.name} model=${p.model}` : p.model;
      return { ok: false, family: r.family, name: p.model, reason: `data-class ${c}: refused ${who} family=${r.family} (${r.why})` };
    }
  }
  return { ok: true, family: last.family, name: last.name, reason: '' };
}

function checkNames(names, endpoint, cls, policy) {
  const list = [];
  for (const n of names) {
    if (n && !list.includes(n)) list.push(n);
  }
  if (!list.length && !endpoint) {
    const tail = cls === 'transcript' ? '; only Claude allowed' : '';
    return { ok: false, family: 'unknown', reason: `data-class ${cls}: refused (no engine) family=unknown (not in allowlist${tail})` };
  }
  let last = null;
  for (const n of list) {
    last = verdict(n, '', cls, policy);
    if (!last.ok) return last;
  }
  if (endpoint) return verdict('', endpoint, cls, policy);
  return last;
}

function loadLanes(env = process.env) {
  const overridePath = (env || process.env).AUTOPILOT_DATA_CLASS_LANES_PATH;
  if (!overridePath) {
    try {
      return routingTable.lanes();
    } catch (e) {
      const err = new Error(`data-class-policy: unreadable lanes registry (${e.message})`);
      err.code = 3;
      throw err;
    }
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
  } catch (e) {
    const err = new Error(`data-class-policy: unreadable lanes registry (${e.message})`);
    err.code = 3;
    throw err;
  }
  if (!data || typeof data.lanes !== 'object' || Array.isArray(data.lanes) || data.lanes === null) {
    const err = new Error('data-class-policy: lanes registry missing lanes map');
    err.code = 3;
    throw err;
  }
  return data.lanes;
}

function laneEntry(lane, lanesMap) {
  const key = String(lane || '').trim().toLowerCase();
  if (!key || !lanesMap || !Object.prototype.hasOwnProperty.call(lanesMap, key)) {
    return { data_class: 'private', origin: 'unregistered', registered: false };
  }
  const entry = lanesMap[key];
  const dc = entry && (entry.data_class === 'internal' || entry.data_class === 'private' || entry.data_class === 'infra')
    ? entry.data_class
    : 'private';
  return {
    data_class: dc,
    origin: (entry && entry.origin) || '',
    registered: true,
  };
}

// A named lane is private when it is registered private or unregistered (the private default).
// Unreadable or corrupt lanes registry: a named lane fails closed to private (never permissive);
// an empty lane name keeps the old behaviour (not private). lanesMap may be a pre-loaded registry
// (callers that already read it); when omitted the registry is loaded here. `env` (default
// process.env) selects the registry override; a pre-loaded lanesMap wins over it.
function laneIsPrivate(lane, lanesMap, env = process.env) {
  const key = String(lane || '').trim().toLowerCase();
  if (!key) return false;
  let lanes = lanesMap;
  if (lanes === undefined) {
    try { lanes = loadLanes(env); } catch { return true; }
  }
  const entry = laneEntry(key, lanes);
  return !entry.registered || entry.data_class === 'private';
}

const PRIVATE_ALLOWED_FAMILIES = ['anthropic', 'openai', 'google', 'xai'];

function isLocalEndpointName(endpoint, model) {
  const k = String(endpoint || '').trim().toLowerCase();
  if (!k) return false;
  if (localEndpoints().some((n) => String(n).toLowerCase() === k)) return true;
  // A published local_engines row counts too, under the shared judgment
  // (Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF): with no address of its own here,
  // the shared judgment resolves the endpoint itself (published list, then host
  // config) and judges the address it would actually send to; a loopback row
  // needs the test-sandbox proof, and every row of the endpoint plus every name
  // being judged is scanned for a restricted family name — each name on its own,
  // never joined into one string.
  return publishedLocal.isPublishedLocalEndpoint(k, '', { env: process.env, model: model || '' });
}

// Private lanes accept a GLM name as local only when it says so (local-glm, glm-5.3-flash); a bare "glm-5.3"
// could be the cloud z.ai model, so it stays refused (fail-closed on ambiguity).
function isLocalGlmExplicit(name) {
  const s = String(name || '').trim().toLowerCase();
  return !!s && !/z\.ai|glm-5\.4/.test(s) && /local-glm|glm-5\.3-flash/.test(s);
}

// True when a private lane may use this model/endpoint name: allowed vendor family or local self-hosted.
// Narrow local-qwen4 allowance (operator a-59c02a0d via PM 01M9ECQMN4): only when endpoint is the registered
// local endpoint `qwen4_35b_local` and the model is Alibaba/Qwen; cloud Qwen and all other CN engines stay barred.
// A published model of an in-code endpoint (llmgw) whose row names it and
// carries a private base_url: the model is local self-hosted hardware, not a
// cloud Chinese model, for the data-class judgment only (published-local
// isInCodePublishedLocalModel, Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF).
function isInCodePublishedLocalModel(endpoint, model) {
  return Boolean(endpoint) && Boolean(model)
    && publishedLocal.isInCodePublishedLocalModel(endpoint, model, { env: process.env });
}

// Fleet-Task 01MB3TWCEW9TEJ1AP7HBEJM5F5 (v21): a barred-family model (e.g. local
// DeepSeek-V4.1-Flash) is released on a private/infra lane only when ALL hold:
// the model is rostered on an in-code local endpoint, every address source for
// that endpoint is a private (RFC1918) IP literal, and the work is fleet code
// (lane fleet/autopilot/hangar, or a repo whose origin slug is one of those).
// The endpoint NAME alone never releases: llmgw pointing at a public/loopback
// address, or the same name on a PM/private repo, stays refused.
const FLEET_CODE_LANES = new Set(['fleet', 'autopilot', 'hangar', 'fleet--claude', 'autopilot--claude']);
const FLEET_CODE_SLUGS = new Set(['cookys/fleet', 'cookys/autopilot', 'cookys/hangar']);

function isRosteredLocalModelOnPrivateAddress(endpoint, name) {
  const ep = String(endpoint || '').trim();
  const needle = String(name || '').trim().toLowerCase();
  if (!ep || !needle || !publishedLocal.isInCodeLocalEndpoint(ep)) return false;
  const roster = require('./local-sandbox-roster');
  const hit = roster.find(roster.load(), ep);
  if (!hit || !Array.isArray(hit.rec.models) || !hit.rec.models.some((m) => String(m).trim().toLowerCase() === needle)) return false;
  const sources = [];
  const override = publishedLocal.hostOverrideUrl(ep, process.env);
  if (override && typeof override.url === 'string' && override.url.trim()) sources.push(override.url.trim());
  const resolved = publishedLocal.resolveEndpointAddress(ep, process.env);
  if (typeof resolved === 'string' && resolved.trim()) sources.push(resolved.trim());
  if (!sources.length) return false;
  return sources.every((raw) => {
    const parsed = publishedLocal.parseBaseUrl(raw);
    return parsed && publishedLocal.classifyHost(parsed.host) === 'private';
  });
}

function fleetCodeRepo(repoDir) {
  const root = repoDir ? repoRootOf(repoDir) : '';
  if (!root) return false;
  try {
    const r = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0 || !r.stdout) return false;
    return FLEET_CODE_SLUGS.has(normalizeOriginSlug(String(r.stdout).trim()));
  } catch { return false; }
}

function privateNameOk(name, endpoint) {
  if (privateFamilyOk(famOf(name)) || isLocalGlmExplicit(name) || isLocalEndpointName(name, name)) {
    return true;
  }
  if (isInCodePublishedLocalModel(endpoint, name)) return true;
  const ep = String(endpoint || '').trim();
  if (!ep) return false;
  if (isLocalEndpointName(ep, name)) {
    const roster = require('./local-sandbox-roster');
    const hit = roster.find(roster.load(), ep);
    if (hit && hit.rec.private_lane_ok === true) return true;
    // A published local endpoint is local self-hosted hardware by the shared
    // judgment; a published row without a base_url never counts.
    if (publishedLocal.isPublishedLocalEndpoint(ep, '', { env: process.env, model: name })) return true;
  }
  return false;
}

function isLocalGlm53(name) {
  const s = String(name || '').trim().toLowerCase();
  if (!s) return false;
  if (/z\.ai|glm-5\.4/.test(s)) return false;
  return /glm-5\.3(?:-flash)?|local-glm/.test(s);
}

// Rollout knob: enforce (default) refuses; shadow reports the would-be refusal on stderr and allows;
// off allows silently (sandboxes and unit tests of unrelated hooks).
function checkLane(args, policy, lanesMap) {
  const v = checkLaneStrict(args, policy, lanesMap);
  if (v.ok) return v;
  const mode = String(process.env.AUTOPILOT_DATA_CLASS_LANE_MODE || 'enforce').toLowerCase();
  if (mode === 'off') return { ...v, ok: true, mode };
  if (mode === 'shadow') {
    process.stderr.write(`[data-class-lane shadow] would refuse: ${v.reason}\n`);
    return { ...v, ok: true, mode };
  }
  return v;
}

function exceptionAllows(runner, names, dataClass) {
  if (modelPool.hardClosedClass(dataClass) || dataClass === 'transcript') return false;
  return names.some((n) => modelPool.privateCodeAllowed({ runner, model: n, dataClass: dataClass || 'code' }));
}

// Fleet-Task 01MB0MQNVDX8DP426Y0H8AJ656: the private-lane code-only exception. A private
// lane whose judged repo origin slug is on the CN repo allowlist (cookys/fleet,
// cookys/autopilot) may take the subscribed CN families (minimax, moonshot) for code-class
// dispatch. The repo judgment is the dispatch gate's own (originAllowlisted: the repo's
// primary fetch URL — git remote get-url origin, the first of several origin URLs, not the
// last — through normalizeOriginSlug); the folder name never counts. The brief's outbound
// content scans stay on the dispatch-gate side and are untouched.
function privateLaneCodeFamilies() {
  try { return modelPool.privateLaneCodeFamilies(); } catch { return []; }
}

// 做法 5: a private-lane refusal names the rule and the exception's scope, so an operator
// hitting the block knows what would have passed. The note degrades to nothing if the
// data file is unreadable (fail closed: the refusal itself still stands).
function privateLaneScopeNote() {
  let slugs = [];
  let fams = [];
  try { slugs = repoAllowlistSlugs(); } catch { /* no scope note */ }
  try { fams = privateLaneCodeFamilies(); } catch { /* no scope note */ }
  return `exception scope: repo origin ${slugs.length ? slugs.join(', ') : '(none listed)'} only, families ${fams.length ? fams.join(', ') : '(none)'}, code-only`;
}

function checkLaneStrict({ lane, engine, model, endpoint, url = '', dataClass, runner, repoCodeException, localFleetCodeException }, policy, lanesMap) {
  const info = laneEntry(lane, lanesMap);
  const names = [];
  // Bare runner `agy` is the Antigravity/Gemini rail (references/hetero-dispatch.md); its default model is Gemini.
  if (engine) names.push(String(engine).toLowerCase() === 'agy' ? 'gemini-helium-low' : String(engine));
  if (model && !names.includes(String(model))) names.push(String(model));

  if (modelPool.hardClosedClass(dataClass) && dataClass !== 'transcript') {
    return {
      ok: false,
      data_class: info.data_class,
      family: names[0] ? famOf(names[0]) : 'unknown',
      reason: `data-class-lane: lane "${lane || '(missing)'}" refused ${dataClass} (hard-closed; feed cannot open this class)`,
    };
  }
  if (dataClass === 'transcript') {
    const tv = checkNames(names, endpoint || '', 'transcript', policy);
    if (!tv.ok) return { ok: false, data_class: info.data_class, family: tv.family, reason: tv.reason };
  }

  // Restricted = private lanes plus infrastructure lanes (PM ledger a2c3593e: host facts stay off cloud Chinese models).
  if (info.data_class === 'private' || info.data_class === 'infra') {
    // PM ruling 01M8P6KWST: a private lane may use Claude, OpenAI, Google, xAI and local self-hosted models;
    // only cloud Chinese-operator models are barred. Unknown families stay refused (fail-closed).
    if (!names.length) {
      return {
        ok: false,
        data_class: info.data_class,
        family: 'unknown',
        reason: `data-class-lane: restricted lane "${lane || '(missing)'}" refused (no engine)`,
      };
    }
    const localEp = isLocalEndpointName(endpoint, names);
    const publishedEp = Boolean(endpoint) && publishedLocal.isPublishedLocalEndpoint(endpoint, '', { env: process.env, model: names });
    const excepted = info.data_class === 'private' && exceptionAllows(runner, names, dataClass);
    // Fleet-Task 01MB0MQNVDX8DP426Y0H8AJ656: the repo-origin code-only exception (see
    // privateLaneCodeFamilies above). repoCodeException is armed by check-lane only when the
    // repo's own lane judgment is what is being enforced and the origin is allowlisted; a
    // --lane-only call (no repo) leaves it unset and the exception inert. transcript and
    // hard-closed classes returned earlier.
    // Both fleet exceptions below (the repo-origin code exception and the
    // DeepSeek endpoint exception) are code-only: a declared non-code data
    // class (host facts, operator private data, ...) never uses them. An
    // omitted --data-class defaults to code, as elsewhere in this gate.
    const isCodeClass = !dataClass || String(dataClass).trim().toLowerCase() === 'code';
    const repoCodeOk = repoCodeException === true && info.data_class === 'private' && isCodeClass;
    const laneFams = repoCodeOk ? privateLaneCodeFamilies() : [];
    // The endpoint receives the prompt whatever the model is called, so it is judged too.
    if (endpoint && !localEp) {
      const epName = endpointModelName(endpoint);
      const epFam = famOf(epName);
      const epOk = privateFamilyOk(epFam) || isLocalGlmExplicit(epName)
        || (excepted && /^(opencode|opencode-go)$/i.test(String(endpoint).trim()))
        || (repoCodeOk && laneFams.includes(epFam))
        || (epFam === 'unknown' && publishedLocal.isLocalRunner(runner) && publishedPrivateModelOk(endpoint, { endpoint, url, env: process.env }));
      if (!epOk) {
        return {
          ok: false,
          data_class: 'private',
          family: epFam,
          reason: `data-class-lane: private lane "${lane || '(missing)'}" refused endpoint ${endpoint} family=${epFam} (cloud Chinese or unknown; ${privateLaneScopeNote()})`,
        };
      }
    }
    for (const n of names) {
      const fam = famOf(n);
      // DeepSeek alone goes through the endpoint judgment above (rostered model
      // on a private-address in-code endpoint, fleet code only); other barred
      // families keep the pre-existing local-endpoint-name release.
      if (privateFamilyOk(fam) || isLocalGlmExplicit(n) || (localEp && BARRED_FAMILIES.includes(fam) && fam !== 'deepseek') || (fam === 'deepseek' && isCodeClass && (localFleetCodeException === true || FLEET_CODE_LANES.has(String(lane || '').trim().toLowerCase())) && isRosteredLocalModelOnPrivateAddress(endpoint, n))) continue;
      if (excepted && modelPool.privateCodeAllowed({ runner, model: n, dataClass: dataClass || 'code' })) continue;
      if (repoCodeOk && laneFams.includes(fam)) continue;
      // A published local endpoint (shared judgment) makes an unknown-family
      // model name local self-hosted hardware, but only for a local runner —
      // a cloud runner (codex, grok) on a local endpoint name stays refused.
      // A published model of an unknown family on a private address is local
      // self-hosted hardware; known families never take this path.
      if (fam === 'unknown' && publishedLocal.isLocalRunner(runner) && publishedPrivateModelOk(n, { endpoint, url, env: process.env })) continue;
      if (fam === 'unknown' && publishedEp && publishedLocal.isLocalRunner(runner) && callerUrlPrivate(url)) continue;
      // A model published on an in-code endpoint (llmgw + kestrel-2) is the
      // same local-hardware release, same local-runner condition.
      if (fam === 'unknown' && isInCodePublishedLocalModel(endpoint, n) && publishedLocal.isLocalRunner(runner) && callerUrlPrivate(url)) continue;
      return {
        ok: false,
        data_class: 'private',
        family: fam,
        reason: `data-class-lane: private lane "${lane || '(missing)'}" refused ${n} family=${fam} (cloud Chinese or unknown; ${privateLaneScopeNote()})`,
      };
    }
    return { ok: true, data_class: 'private', family: famOf(names[0]), reason: '' };
  }

  // Restore the develop exception for an internal lane whose origin is the local GLM-5.3-Flash
  // endpoint. It applies only without a transcript data class; transcript is refused first above.
  if (dataClass !== 'transcript' && info.origin === 'local-glm-5.3-flash' && names.length && names.every(isLocalGlm53)) {
    return { ok: true, data_class: 'internal', family: 'zhipu', reason: '' };
  }

  // internal (public) lane: operator 2026-11-25 "private data stays off Chinese models, nothing else is restricted".
  // The transcript allowlist applies only when the task reads transcripts (dataClass === 'transcript').
  if (dataClass !== 'transcript') {
    // Known families (incl. glm, kimi, minimax) pass; an unknown name (a bare runner, a typo) stays refused.
    // A published local endpoint (shared judgment) with a local runner passes
    // an unknown model name the same way — it is local hardware, not a typo.
    const publishedEp = Boolean(endpoint) && publishedLocal.isPublishedLocalEndpoint(endpoint, '', { env: process.env, model: names });
    const bad = names.find((n) => famOf(n) === 'unknown' && !isLocalGlm53(n)
      && !(publishedEp && publishedLocal.isLocalRunner(runner))
      && !(isInCodePublishedLocalModel(endpoint, n) && publishedLocal.isLocalRunner(runner)));
    if (!names.length || bad !== undefined) {
      return {
        ok: false,
        data_class: 'internal',
        family: 'unknown',
        reason: `data-class-lane: lane "${lane || '(missing)'}" refused ${bad === undefined ? '(no engine)' : bad + ' family=unknown'} (unknown engine)`,
      };
    }
    return { ok: true, data_class: 'internal', family: famOf(names[0]), reason: '' };
  }
  const v = checkNames(names, endpoint || '', 'transcript', policy);
  return { ok: v.ok, data_class: 'internal', family: v.family, reason: v.reason };
}

// Lane header of a brief: first `Lane: <name>` within the head 20 lines; '' when absent or unreadable
// (an empty lane is unregistered, hence private: fail-closed).
function laneFromPromptFile(file) {
  try {
    const head = fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(0, 20);
    for (const line of head) {
      const m = line.match(/^\s*(?:[-*]\s+)?(?:\*\*)?lane(?:\*\*)?\s*:\s*(\S+)/i);
      if (m) return m[1].replace(/^[`"'*]+|[`"'*]+$/g, '');
    }
  } catch { /* unreadable -> '' */ }
  return '';
}

// Lane inferred from the source repo's origin remote. The origin must match a pinned "host/owner/name" (config key
// cn_lane_origin_pins, operator config; unreadable or invalid -> defaults); the lane is the pin's name segment.
// Anything else (other host or owner, local path, missing remote, git failure) gives '' (unregistered, hence private:
// fail-closed). ssh://, scp-like and https:// forms are normalized before the comparison.
const DEFAULT_ORIGIN_PINS = ['github.com/cookys/autopilot', 'github-autopilot/cookys/autopilot', 'github.com/cookys/fleet'];
// Only these lanes may ever be inferred, whatever a pin says (review neon 2026-12-10).
const INFERRABLE_LANES = new Set(['autopilot', 'fleet']);
// A pin host without a dot (an ssh config alias) has no DNS anchor: it is honoured only in ssh:// and scp-like forms.
const PIN_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
function originPins() {
  const explicit = !!process.env.AUTOPILOT_CONFIG_FILE;
  let raw;
  try { raw = fs.readFileSync(require('./config-path.js').configPath({ env: process.env }), 'utf8'); }
  catch (e) { return (!explicit && e && e.code === 'ENOENT') ? DEFAULT_ORIGIN_PINS : []; }
  let cfg;
  try { cfg = JSON.parse(raw); } catch { return []; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return [];
  if (!Object.prototype.hasOwnProperty.call(cfg, 'cn_lane_origin_pins')) return DEFAULT_ORIGIN_PINS;
  const v = cfg.cn_lane_origin_pins;
  // Present but malformed or empty -> no inference at all (an empty list is how an operator turns inference off).
  if (!Array.isArray(v)) return [];
  const ok = v.filter((x) => typeof x === 'string' && x.split('/').length === 3 && x.split('/').every((seg) => PIN_SEGMENT.test(seg)));
  return ok.length === v.length ? ok.map((x) => x.toLowerCase()) : [];
}
// Returns { norm, scheme } or null. Anything outside printable ASCII (Unicode case folding such as U+212A, control
// characters, whitespace) and '#', '?', '\\' fail closed: they let userinfo/fragment tricks hide the real host.
function normalizeOrigin(url) {
  if (typeof url !== 'string' || /[^\x21-\x7e]|[#?\\]/.test(url)) return null;
  let m = url.match(/^(ssh|https):\/\/(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+)\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/);
  if (m) return { norm: `${m[2]}/${m[3]}/${m[4]}`.toLowerCase(), scheme: m[1] };
  m = url.match(/^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/);
  return m ? { norm: `${m[1]}/${m[2]}/${m[3]}`.toLowerCase(), scheme: 'scp' } : null;
}
function laneFromRepo(dir) {
  if (!dir) return '';
  try {
    const cp = require('node:child_process');
    // Strip GIT_* and ignore system and global git config, so neither the environment nor ~/.gitconfig
    // (remotes, insteadOf) can change what this repository's own config says.
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = '/dev/null';
    const opt = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, env };
    const real = fs.realpathSync(dir);
    const top = cp.execFileSync('git', ['-C', real, 'rev-parse', '--show-toplevel'], opt).replace(/\n$/, '');
    if (top.includes('\n') || fs.realpathSync(top) !== real) return '';
    // Raw values, NUL-separated: a value holding a newline or an empty value cannot be split away unseen.
    const cfg = cp.execFileSync('git', ['-C', real, 'config', '--local', '--null', '--list'], opt);
    const entries = cfg.split('\0').filter((e) => e !== '').map((e) => { const i = e.indexOf('\n'); return i < 0 ? [e, null] : [e.slice(0, i), e.slice(i + 1)]; });
    const remotes = new Map();
    const refs = [];
    // Config this read cannot see (includes, per-worktree config, legacy remotes/ and branches/ files) could redefine a
    // remote: their presence alone infers nothing.
    const gitDir = cp.execFileSync('git', ['-C', real, 'rev-parse', '--absolute-git-dir'], opt).replace(/\n$/, '');
    // A linked worktree's --absolute-git-dir is <common>/.git/worktrees/<name>. Git reads legacy
    // remotes/ and branches/ from --git-common-dir (<common>/.git), which is relative to the work tree.
    const commonRaw = cp.execFileSync('git', ['-C', real, 'rev-parse', '--git-common-dir'], opt).replace(/\n$/, '');
    if (commonRaw === '' || /[\n\0]/.test(gitDir) || /[\n\0]/.test(commonRaw)) return '';
    const gitCommonDir = path.resolve(real, commonRaw);
    for (const base of new Set([gitDir, gitCommonDir])) {
      for (const legacy of ['remotes', 'branches']) {
        let names;
        try { names = fs.readdirSync(path.join(base, legacy)); }
        catch (e) { if (!e || e.code !== 'ENOENT') return ''; continue; }
        if (names.length) return '';
      }
    }
    for (const [key, val] of entries) {
      // Section and variable names are case-insensitive, the subsection is not: lower only the outer parts.
      const first = key.indexOf('.'); const last = key.lastIndexOf('.');
      const k = first < 0 ? key.toLowerCase() : (first === last ? key.toLowerCase() : key.slice(0, first).toLowerCase() + key.slice(first, last) + key.slice(last).toLowerCase());
      if (/^(include|includeif)\./si.test(k) || k === 'extensions.worktreeconfig') return '';
      if (/^url\..*\.(pushinsteadof|insteadof)$/s.test(k)) return ''; // rewriting hides the real destination
      let m = k.match(/^remote\.(.+)\.(url|pushurl)$/s);
      if (m) { if (val === null) return ''; const r = remotes.get(m[1]) || { url: [], pushurl: [] }; r[m[2]].push(val); remotes.set(m[1], r); continue; }
      if (k === 'remote.pushdefault' || /^branch\..+\.(remote|pushremote)$/s.test(k)) refs.push(val === null ? '' : val);
    }
    // Every remote, fetch and push, must normalize to one pinned origin; a fork that keeps a pinned origin but
    // adds a private remote infers nothing.
    if (!remotes.has('origin') || !remotes.get('origin').url.length) return '';
    const pins = originPins();
    let lane = '';
    for (const r of remotes.values()) {
      if (!r.url.length) return '';
      for (const url of [...r.url, ...r.pushurl]) {
        const o = normalizeOrigin(url);
        if (!o || !pins.includes(o.norm)) return '';
        const host = o.norm.split('/')[0];
        if (!host.includes('.') && o.scheme === 'https') return '';
        const name = o.norm.split('/')[2];
        if (!INFERRABLE_LANES.has(name) || (lane && lane !== name)) return '';
        lane = name;
      }
    }
    // pushDefault / branch.*.remote / pushRemote must name a remote checked above ('.' is the local repo).
    for (const ref of refs) if (ref !== '.' && !remotes.has(ref)) return '';
    return lane;
  } catch { return ''; }
}

// Known limit (review neon g3, Medium): global and system git config are ignored on purpose; they belong to the
// operator of the dispatch host, not to the repository, so a rewrite there is out of this gate's reach.
// Known limit (review neon g2, Low): a .git gitfile or symlink pointing into a pinned repository is trusted as that
// repository; planting one needs local write access to the dispatch directory, which already outranks this gate.
// Forging loose objects to pass the byte-exact recompute falls into the same class.

// Exam recognition (Fleet-Task 01MAH82PRW68M4845QN8QNNDS3): with the administration seed in the
// environment, the gate recomputes the expected exam repo from the seed and recognizes the
// --repo-dir workdir only on a byte-exact match (and, when --placeholder-dir is given, the
// placeholder source beside it). The seed is read only here, never logged, never in argv and
// never in a reason string. Any mismatch, missing generator or error keeps the previous
// verdict — an exam repo has no remote, so it stays private (fail-closed, no new allow flag).
const EXAM_SEED_ENV = 'AUTOPILOT_EXAM_ADMIN_SEED';
function examLaneIfRecognized(repoDir, promptFile, placeholderDir) {
  const seed = String(process.env[EXAM_SEED_ENV] || '').trim();
  if (!seed) return null;
  try {
    const rec = examRecompute.recognizeExamSource({ repoDir, promptFile, adminSeed: seed, placeholderDir });
    if (rec && rec.ok) return { lane: examRecompute.EXAM_LANE, caseId: rec.caseId, commit: rec.commit, promptSha256: rec.promptSha256 };
  } catch { /* recognition is best-effort in front of the fail-closed default */ }
  return null;
}

// Exam-material guard (Fleet-Task 01MAMPAH2085MP3ZNQFBYG3AG0): the brief names a
// registered exam-material path (scripts/lib/exam-material.js; the list lives
// off-repo) and the engine is not local -> refuse (the caller exits 3). A model
// that has read the answers of an exam we later administer to it would score on
// memory, not ability. "Local" reuses this file's existing local judgments —
// the same composite checkLaneStrict releases a private lane with; no separate
// roster. The gate has its own rule and does NOT consult the rollout knob
// (AUTOPILOT_DATA_CLASS_LANE_MODE): off and shadow still refuse — only a missing
// list file turns the check off. The exam flow (a recognized exam repo) never
// runs this: its brief legitimately names its own material. Which repo the
// worktree sits in does not change the verdict. Returns the refusal line, or ''
// to pass.
function examMaterialGate({ engine, model, endpoint, runner, promptFile, repoDir, examFlow = false }) {
  if (!promptFile || examFlow) return '';
  let text = '';
  try { text = fs.readFileSync(promptFile, 'utf8'); } catch { return ''; } // unreadable brief: the lane verdict above already failed closed
  const hit = examMaterial.findMaterial(text, repoDir, process.env);
  if (!hit) return '';
  if (engineIsLocal({ engine, model, endpoint, runner })) return '';
  return `exam_material_cloud_refused: 任務書指到考試材料 ${hit}；避免以後考該模型時分數失真。改派本機引擎，或拿掉這個路徑。`;
}

// The engine is local when any of this file's existing local judgments says so for
// the endpoint it sends to or the model names it carries (the private-lane local
// releases of checkLaneStrict, gathered as one predicate).
function engineIsLocal({ engine, model, endpoint, runner }) {
  const names = [];
  if (engine) names.push(String(engine).toLowerCase() === 'agy' ? 'gemini-helium-low' : String(engine));
  if (model && !names.includes(String(model))) names.push(String(model));
  if (endpoint) {
    if (isLocalEndpointName(endpoint, names)) return true;
    if (publishedLocal.isPublishedLocalEndpoint(endpoint, '', { env: process.env, model: names })) return true;
  }
  for (const n of names) {
    if (isLocalGlmExplicit(n)) return true;
    if (endpoint && publishedLocal.isInCodePublishedLocalModel(endpoint, n)) return true;
  }
  return false;
}

function assertDataClass(engine, endpoint, cls, lane) {
  const v = (lane !== undefined && lane !== null && lane !== '')
    ? checkLane({ lane, engine, endpoint, dataClass: cls }, loadPolicy(), loadLanes())
    : verdict(engine, endpoint, cls, loadPolicy());
  if (!v.ok) {
    const err = new Error(v.reason);
    err.code = 3;
    err.family = v.family;
    throw err;
  }
  return v;
}

function take(argv, i) {
  const next = argv[i + 1];
  if (next === undefined || String(next).startsWith('--')) return null;
  return next;
}

// When the repo side decides, say so plainly: the verdict names the repo's data class and the
// --repo-dir it came from. A bare private/infra label would blame the brief Lane, which may not exist.
function repoBlockedReason(reason, repoDir, dataClass) {
  const m = String(reason || '').match(/^data-class-lane: (.*)$/);
  const detail = m ? m[1] : String(reason || '');
  return `data-class-lane: repo (${repoDir}) is ${dataClass || 'private'}: ${detail}`;
}

function main(argv) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    process.stdout.write('usage: data-class-policy.js check --engine E [--model M] [--endpoint EP] --data-class NAME\n');
    process.stdout.write('       data-class-policy.js check-lane (--lane L | --prompt-file F) --engine E [--model M] [--endpoint EP]\n');
    process.stdout.write('                                    [--repo-dir DIR] [--placeholder-dir DIR]\n');
    process.stdout.write('       data-class-policy.js check-material --prompt-file F [--repo-dir DIR] [--engine E] [--model M] [--endpoint EP] [--runner R]\n');
    process.stdout.write('       data-class-policy.js exam-base --repo-dir DIR --prompt-file F [--placeholder-dir DIR]\n');
    return argv.length === 0 ? 2 : 0;
  }
  const cmd = argv[0];
  if (cmd !== 'check' && cmd !== 'check-lane' && cmd !== 'check-material' && cmd !== 'exam-base') {
    process.stderr.write(`data-class-policy: unknown command ${cmd}\n`);
    return 2;
  }
  let lane = '';
  let promptFile = '';
  let repoDir = '';
  let placeholderDir = '';
  let engine = '';
  let model = '';
  let endpoint = '';
  let url = '';
  let runner = '';
  let cls = '';
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lane' || a === '--prompt-file' || a === '--repo-dir' || a === '--placeholder-dir' || a === '--engine' || a === '--model' || a === '--endpoint' || a === '--base-url' || a === '--runner' || a === '--data-class') {
      const v = take(argv, i);
      if (v === null) {
        process.stderr.write(`data-class-policy: missing ${a} value\n`);
        return 2;
      }
      i += 1;
      if (a === '--lane') lane = v;
      else if (a === '--prompt-file') promptFile = v;
      else if (a === '--repo-dir') repoDir = v;
      else if (a === '--placeholder-dir') placeholderDir = v;
      else if (a === '--engine') engine = v;
      else if (a === '--model') model = v;
      else if (a === '--endpoint') endpoint = v;
      else if (a === '--base-url') url = v;
      else if (a === '--runner') runner = v;
      else cls = v;
    } else {
      process.stderr.write(`data-class-policy: unknown arg ${a}\n`);
      return 2;
    }
  }
  if (cmd === 'exam-base') {
    // Dispatch-time commit binding: recompute what the gate judged and hand the caller the
    // expected root commit (line 1) plus the sha256 of the judged prompt bytes (line 2). The
    // seed comes from the environment only; a failure prints a reason code and exits 3.
    if (!repoDir || !promptFile) {
      process.stderr.write('data-class-policy: exam-base needs --repo-dir and --prompt-file\n');
      return 2;
    }
    const seed = String(process.env[EXAM_SEED_ENV] || '').trim();
    if (!seed) {
      process.stderr.write('data-class-policy: exam seed missing\n');
      return 3;
    }
    let rec;
    try {
      rec = examRecompute.recognizeExamSource({ repoDir, promptFile, adminSeed: seed, placeholderDir });
    } catch {
      rec = { ok: false, reason: 'exam_recognition_error' };
    }
    if (!rec || !rec.ok) {
      process.stderr.write(`data-class-policy: exam-base refused (${(rec && rec.reason) || 'exam_recognition_error'})\n`);
      return 3;
    }
    process.stdout.write(`${rec.commit}\n${rec.promptSha256}\n`);
    return 0;
  }
  if (cmd === 'check-material') {
    // dispatch-review.sh calls this on its spec and pack files (the briefs the
    // reviewer receives) right before any runner spawns; the diff is never
    // scanned. Exit 0 pass, 3 refusal (one stderr line), 2 usage.
    if (!promptFile) {
      process.stderr.write('data-class-policy: check-material needs --prompt-file\n');
      return 2;
    }
    const em = examMaterialGate({ engine, model, endpoint, runner, promptFile, repoDir });
    if (em) {
      process.stderr.write(`${em}\n`);
      return 3;
    }
    return 0;
  }
  if (cmd === 'check-lane') {
    const briefLane = lane || (promptFile ? laneFromPromptFile(promptFile) : '');
    // With --repo-dir the repo-inferred lane (laneFromRepo) counts too: the stricter of the
    // brief Lane and the repo wins, and an uninferable repo (no remote, unknown remote) is
    // private — it must not be outvoted by an internal brief Lane. A --lane-only call keeps
    // the old single-source behaviour. The exam branch above may recognize the repo as the
    // registered qualification-exam lane; anything unrecognized keeps the old verdict.
    let repoLane = repoDir ? laneFromRepo(repoDir) : undefined;
    let recognized = null;
    if (repoDir) {
      recognized = examLaneIfRecognized(repoDir, promptFile, placeholderDir);
      if (recognized) repoLane = recognized.lane;
    }
    let effective = briefLane;
    let repoBlocked = false;
    let repoDataClass = '';
    if (repoLane !== undefined) {
      if (!briefLane) {
        // No brief Lane to outvote the repo: the repo-inferred seat is the only evidence, so it
        // decides alone (an uninferable repo gives '' and fails closed as private). An empty
        // brief Lane used to be treated as private and overrode the repo's internal seat.
        effective = repoLane;
        repoBlocked = true;
        repoDataClass = laneEntry(repoLane, loadLanes()).data_class;
      } else {
        const briefInfo = laneEntry(briefLane, loadLanes());
        const repoInfo = laneEntry(repoLane, loadLanes());
        const restricted = (e) => e.data_class === 'private' || e.data_class === 'infra';
        // The stricter side wins: repo private/infra over brief internal; brief private/infra
        // keeps the brief verdict; both internal keeps the brief verdict.
        if (restricted(repoInfo) && !restricted(briefInfo)) {
          effective = repoLane;
          repoBlocked = true;
          repoDataClass = repoInfo.data_class;
        } else {
          effective = briefLane;
        }
      }
    }
    // Fleet-Task 01MB0MQNVDX8DP426Y0H8AJ656: the private-lane code-only exception is armed
    // only when the private verdict being enforced is the repo's own lane judgment
    // (repoBlocked: the repo's lane became the effective lane) AND the repo's origin slug is
    // on the CN repo allowlist. A brief that declares a private lane over an internal repo is
    // a different signal the exception does not override. Without --repo-dir (a --lane-only
    // call) it never fires.
    const repoCodeException = Boolean(repoDir) && repoBlocked && originAllowlisted(repoDir);
    const localFleetCodeException = Boolean(repoDir) && repoBlocked && fleetCodeRepo(repoDir);
    const v = checkLane({ lane: effective, engine, model, endpoint, url, dataClass: cls, runner, repoCodeException, localFleetCodeException }, loadPolicy(), loadLanes());
    if (!v.ok) {
      process.stderr.write(`${repoBlocked ? repoBlockedReason(v.reason, repoDir, repoDataClass) : v.reason}\n`);
      return 3;
    }
    // The existing verdict passed: now check the brief itself (Fleet-Task
    // 01MAMPAH2085MP3ZNQFBYG3AG0). The recognized-exam flow skips it; the worktree
    // repo never changes it (only the referenced paths and the engine's locality do).
    const em = examMaterialGate({ engine, model, endpoint, runner, promptFile, repoDir, examFlow: Boolean(recognized) });
    if (em) {
      process.stderr.write(`${em}\n`);
      return 3;
    }
    return 0;
  }
  if (!cls) {
    process.stderr.write('data-class-policy: missing --data-class\n');
    return 2;
  }
  const names = [];
  if (engine) names.push(engine);
  if (model) names.push(model);
  const v = checkNames(names, endpoint, cls, loadPolicy());
  if (!v.ok) {
    process.stderr.write(`${v.reason}\n`);
    return 3;
  }
  return 0;
}

module.exports = { famOf, registryFamily, publishedPrivateModelOk, laneFromRepo, laneFromPromptFile, privateNameOk, PRIVATE_ALLOWED_FAMILIES, assertDataClass, verdict, loadPolicy, loadLanes, laneEntry, laneIsPrivate, checkLane, checkLaneStrict, isLocalEndpointName, endpointModelName, checkNames, examMaterialGate, engineIsLocal, seatPreference: routingTable.seatPreference, POLICY_PATH, LANES_PATH };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = e.code || 3;
  }
}
