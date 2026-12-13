'use strict';
// Fleet-Task 01M9K9EM79K96S5PTNVZQ6WQER — offline model-name check for local endpoints.
// A local endpoint rejects a model name that is not in its roster with
// [claude-code:unrecognized_model] and no reason; this refuses the dispatch BEFORE
// the request leaves, listing the names the endpoint accepts. Roster:
// scripts/lib/local-sandbox-endpoints.json (endpoint_meta.<name>.expected_models +
// endpoints.<name>.aliases). Case-insensitive name matching. No network call, no
// credentials, no endpoint env file is read.
//
// CLI:  node local-model-names.js check <endpoint> <model>
//   rc 0  the model is a name of this endpoint (expected_models or aliases)
//   rc 2  not a name: stderr carries
//         - "<endpoint> accepts: <expected_models + aliases>"   (this endpoint's names)
//         - one line per other local endpoint: "<name> accepts: <names>"
//         - "hint: ..." when the model looks like it belongs to another local
//           endpoint (it matches that endpoint's names case-insensitively, or the
//           name contains that endpoint's family token, e.g. glm): the full flags
//           to rerun with, e.g. --runner cc-shim --endpoint glm_local --model ...
//   any other rc: usage error.

const fs = require('fs');
const path = require('path');

const DEFAULT_PATH = path.join(__dirname, 'local-sandbox-endpoints.json');

function load(file = DEFAULT_PATH) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const lower = (s) => String(s || '').trim().toLowerCase();

// Case-insensitive endpoint record lookup across both roster sections:
// endpoint_meta.<name> (expected_models) and endpoints.<name> (aliases, models).
// The roster's own note says endpoint names match case-insensitively
// (QWEN_LOCAL and qwen_local are one seat), so keys are matched lowercased.
function endpointRecord(doc, endpoint) {
  const needle = lower(endpoint);
  if (!needle || !doc || typeof doc !== 'object') return null;
  let metaRec = null;
  let epRec = null;
  for (const [section, target] of [['endpoint_meta', 'meta'], ['endpoints', 'endpoints']]) {
    const map = doc[section];
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [k, v] of Object.entries(map)) {
      if (lower(k) === needle && v && typeof v === 'object') {
        if (target === 'meta') metaRec = v;
        else epRec = v;
      }
    }
  }
  if (!metaRec && !epRec) return null;
  return { meta: metaRec, endpoints: epRec };
}

// Names one endpoint accepts: expected_models first (endpoint_meta, then the
// endpoints record), then aliases; deduped case-insensitively, order preserved.
function namesOf(doc, endpoint) {
  const out = [];
  const seen = new Set();
  const push = (list) => {
    for (const x of Array.isArray(list) ? list : []) {
      if (typeof x !== 'string' || x.length === 0) continue;
      const k = lower(x);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(x);
    }
  };
  const hit = endpointRecord(doc, endpoint);
  if (hit) {
    if (hit.meta) push(hit.meta.expected_models);
    if (hit.endpoints) {
      push(hit.endpoints.expected_models);
      push(hit.endpoints.models);
      push(hit.endpoints.aliases);
    }
  }
  return out;
}

function rosterEndpointNames(doc) {
  const out = [];
  const meta = doc && doc.endpoint_meta;
  if (meta && typeof meta === 'object') {
    for (const k of Object.keys(meta)) if (lower(k)) out.push(k);
  }
  const list = doc && doc.local_sandbox_endpoints;
  if (Array.isArray(list)) {
    for (const x of list) {
      if (typeof x === 'string' && x.length > 0 && !out.some((k) => lower(k) === lower(x))) out.push(x);
    }
  }
  return out;
}

// True when the model is one of the endpoint's accepted names (case-insensitive).
function isAcceptedName(doc, endpoint, model) {
  return namesOf(doc, endpoint).some((n) => lower(n) === lower(model));
}

// True when the endpoint is one of the roster's local endpoints (the names this
// check judges; anything else — a cloud endpoint, a test fixture — is not ours).
function isRosterEndpoint(doc, endpoint) {
  return rosterEndpointNames(doc).some((n) => lower(n) === lower(endpoint));
}

// Family token for an endpoint name: the longest alphabetic run of >= 3 letters
// (glm_local -> "glm", qwen4_35b_local -> "qwen", qwen_local -> "qwen").
function familyToken(endpoint) {
  const m = /[a-z]{3,}/i.exec(String(endpoint || ''));
  return m ? m[0].toLowerCase() : '';
}

// A model "looks like it belongs to" an endpoint when it matches one of that
// endpoint's accepted names case-insensitively, or it contains the endpoint's
// family token.
function looksLikeEndpointNames(doc, endpoint, model) {
  const m = lower(model);
  if (!m) return false;
  if (isAcceptedName(doc, endpoint, model)) return true;
  const fam = familyToken(endpoint);
  return fam.length > 0 && m.includes(fam);
}

// The one suggestion line: the first other local endpoint the model looks like it
// belongs to (first model name of that endpoint in the hint), or null.
function suggestEndpoint(doc, currentEndpoint, model) {
  for (const name of rosterEndpointNames(doc)) {
    if (lower(name) === lower(currentEndpoint)) continue;
    if (looksLikeEndpointNames(doc, name, model)) return name;
  }
  return null;
}

// -> { ok, lines, hint, applicable } — lines are the stderr report; hint is null or a string.
// applicable is false when the roster cannot establish the model name; the
// check warns and lets the model pass through untouched.
function check(doc, endpoint, model) {
  if (!isRosterEndpoint(doc, endpoint)) {
    return { ok: true, lines: ['warning: local model roster has no entry for this endpoint; continuing'], hint: null, applicable: false };
  }
  const lines = [];
  const own = namesOf(doc, endpoint);
  // A bare family name is a legacy shorthand, not a specific roster ID. A
  // fixture or a different gateway may accept it, so its absence proves nothing.
  if (!own.length || lower(model) === familyToken(endpoint)) {
    return { ok: true, lines: ['warning: local model roster cannot establish this model name; continuing'], hint: null, applicable: false };
  }
  lines.push(`${endpoint} accepts: ${own.join(', ') || '(none listed)'}`);
  for (const name of rosterEndpointNames(doc)) {
    if (lower(name) === lower(endpoint)) continue;
    lines.push(`${name} accepts: ${namesOf(doc, name).join(', ') || '(none listed)'}`);
  }
  if (isAcceptedName(doc, endpoint, model)) {
    return { ok: true, lines, hint: null, applicable: true };
  }
  const target = suggestEndpoint(doc, endpoint, model);
  let hint = null;
  if (target) {
    const suggestion = namesOf(doc, target)[0] || model;
    hint = `hint: use --runner cc-shim --endpoint ${target} --model ${suggestion} --sandbox bwrap`;
  }
  return { ok: false, lines, hint, applicable: true };
}

module.exports = { DEFAULT_PATH, load, namesOf, rosterEndpointNames, isAcceptedName, isRosterEndpoint, familyToken, looksLikeEndpointNames, suggestEndpoint, check };

if (require.main === module) {
  const [cmd, endpoint, model] = process.argv.slice(2);
  if (cmd !== 'check' || !endpoint || !model) {
    process.stderr.write('usage: local-model-names.js check <endpoint> <model>\n');
    process.exit(1);
  }
  let doc;
  try {
    doc = load();
  } catch (e) {
    process.stderr.write(`local-model-names: roster unreadable: ${e.message}\n`);
    process.exit(1);
  }
  const r = check(doc, endpoint, model);
  for (const line of r.lines) process.stderr.write(line + '\n');
  if (r.hint) process.stderr.write(r.hint + '\n');
  process.exit(r.ok ? 0 : 2);
}
