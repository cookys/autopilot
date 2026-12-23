'use strict';
// supplier-preflight.js — step 1 of engine onboarding: is the supplier registered and may this exam lane reach it?
// Fleet task 01M9FSMFPJ5F2G05TFPEEAAZWP (Muse exam refused only after install + smoke, by the dispatch-time lane gate).
//
// Runs the same decisions the late gates make, before any spend:
//   lane      the exam lane is read via data-class-policy laneEntry (unregistered or absent = private, not refused here);
//   operator  the endpoint label / host is a row in cloud-operators.json (cn-model-dispatch-gate reads the same file);
//   family    the model name resolves to a known family (static table, or a registry row with model_patterns);
//   lane-gate data-class-policy check-lane accepts engine + endpoint on that lane (what dispatch-hetero will run).
// A remote supplier that is not registered fails here and prints the row to add. Local endpoints skip operator and
// family (they are judged by local-sandbox-endpoints.json). No env var or flag skips a step.
//
// CLI: node scripts/lib/supplier-preflight.js --model M [--endpoint LABEL] [--base-url URL] [--lane L]
//      exit 0 ok, 3 refused (stderr: failing step + the row to add), 2 usage.
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const dc = require('./data-class-policy');
const gate = require('./cn-model-dispatch-gate');
const publishedLocal = require('./published-local');
const { EXAM_LANE } = require('./qualification-cn-precheck');

const OPERATORS_PATH = path.join(__dirname, 'cloud-operators.json');
const modelPool = require('./model-pool');

function readOperators() {
  try {
    if (process.env.AUTOPILOT_CLOUD_OPERATORS_PATH) {
      return JSON.parse(fs.readFileSync(process.env.AUTOPILOT_CLOUD_OPERATORS_PATH, 'utf8'));
    }
    return modelPool.cloudOperators();
  } catch { return null; }
}

function operatorFor(endpoint, host, inventory) {
  const name = String(endpoint || '').toLowerCase();
  for (const row of (inventory && Array.isArray(inventory.operators)) ? inventory.operators : []) {
    if (name && (row.endpoints || []).some((x) => String(x).toLowerCase() === name)) return row;
    if (host && (row.host_suffixes || []).some((s) => host === s || host.endsWith(`.${s}`))) return row;
  }
  return null;
}

function rowTemplate({ model, endpoint, host }) {
  const base = host ? host.split('.').slice(-2).join('.') : '';
  const label = String(endpoint || (base ? base.split('.')[0] : '<label>')).toLowerCase();
  const row = {
    operator: label,
    restricted: '<true for a cloud Chinese operator, else false (PM/operator ruling)>',
    private_lane: '<true only if private-repo lanes may use it, same class as xai>',
    endpoints: [label],
    host_suffixes: [base || '<host suffix>'],
    model_patterns: [`<regex for ${model || 'the model id'}>`],
  };
  return `  ${JSON.stringify(row)}`;
}

// Name-only locality of <endpoint>. `model` is the model id this preflight
// carries (a name, or the list of names it dispatches); it rides into the
// shared judgment so a restricted family name is seen there, each name judged
// on its own rather than joined with the others into one string.
function isLocalName(endpoint, model) {
  const k = String(endpoint || '').trim().toLowerCase();
  if (!k) return false;
  if (gate.localEndpoints().some((n) => String(n).toLowerCase() === k)) return true;
  // A published local_engines row counts too, under the shared judgment
  // (Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF C). With no address of its own the
  // shared judgment resolves the endpoint (published list, then host config),
  // so a host override to a public address is NOT judged local here; a name
  // that resolves to nothing is not local either.
  return publishedLocal.isPublishedLocalEndpoint(k, '', { env: process.env, model: model || '' });
}
function isLocalUrlHost(host) {
  return !!host && (gate.isLocalHost(host, process.env) || gate.isRosterLanHost(host));
}

function isPublishedLocal(endpoint, baseUrl, model) {
  const name = String(endpoint || '').trim();
  if (!name || name.includes('://')) return false;
  return publishedLocal.isPublishedLocalEndpoint(name, baseUrl || '', { env: process.env, model: model || '' });
}

// The locality judgment of one preflight call. A preflight that is GIVEN an
// explicit baseUrl AND names a rostered published endpoint (the local_engines
// feed has a row for it; in-code roster names keep isLocalName) is judged by
// that baseUrl alone against the published rows — the name-only short-circuit
// must not release the call when the given address disagrees with the list.
// Every other caller (no baseUrl, no name, in-code name) keeps the old flow.
function isLocalEndpointFor(endpoint, baseUrl, model) {
  const name = String(endpoint || '').trim();
  const given = String(baseUrl || '').trim();
  if (name && given && !name.includes('://') && !gate.localEndpoints().some((n) => String(n).toLowerCase() === name.toLowerCase())
    && !publishedLocal.isInCodeLocalEndpoint(name) && publishedLocal.publishedRows(name, { env: process.env }).length) {
    return isPublishedLocal(name, given, model);
  }
  return isLocalName(endpoint, model) || isLocalUrlHost(gate.hostOf(baseUrl)) || isPublishedLocal(endpoint, baseUrl, model);
}

function preflight({ model = '', endpoint = '', baseUrl = '', lane, skipLane = false } = {}) {
  const steps = [];
  const fail = (step, why, fix) => ({ ok: false, step, steps: [...steps, { step, ok: false }], reason: `supplier-preflight: FAIL step=${step}: ${why}${fix ? `\n${fix}` : ''}` });
  const pass = (step, note) => steps.push({ step, ok: true, note });

  // skipLane: a non-exam caller (a review of an ordinary ticket) whose repo names no lane. Only an exam lane is
  // checked here; a lane that IS given is still checked, and operator/family still run.
  // An unregistered (or absent) lane is private by data-class-policy (laneEntry default), not a failure of this
  // step: it passes here as private and the lane-gate step below still judges the engine against that same value.
  // Only an unreadable lanes registry fails here.
  let lanes;
  const effectiveLane = lane !== undefined ? lane : (skipLane ? '' : EXAM_LANE);
  let key = String(effectiveLane || '').trim().toLowerCase();
  const laneSkipped = skipLane && !key;
  if (laneSkipped) {
    pass('lane', 'skipped: not an exam lane');
  } else {
    try { lanes = dc.loadLanes(); } catch (e) { return fail('lane', e.message); }
    const entry = dc.laneEntry(key, lanes);
    if (!entry.registered) {
      pass('lane', `${key || '(missing)'}=private (unregistered, treated as private)`);
    } else {
      pass('lane', `${key}=${entry.data_class}`);
    }
  }

  const host = gate.hostOf(baseUrl);
  const local = isLocalEndpointFor(endpoint, baseUrl, model);
  if (!endpoint && !host) {
    pass('operator', 'skipped: no remote endpoint declared');
  } else if (local) {
    pass('operator', 'local endpoint');
  } else {
    const inv = readOperators();
    const op = operatorFor(endpoint, host, inv);
    if (!op) {
      return fail('operator', `supplier endpoint=${endpoint || '(none)'} host=${host || '(none)'} is not registered in cloud-operators.json`,
        `add this row to "operators" in scripts/lib/cloud-operators.json AND platforms/codex/plugin/scripts/lib/cloud-operators.json:\n${rowTemplate({ model, endpoint, host })}`);
    }
    pass('operator', `${op.operator} restricted=${op.restricted === true}`);
  }

  if (model && !local) {
    const fam = dc.famOf(model);
    if (fam === 'unknown') {
      return fail('family', `model "${model}" has no known family (not in the static table, no registry row with a matching model_patterns)`,
        'give the operator row in cloud-operators.json a model_patterns entry that matches this model id');
    }
    pass('family', fam);
  }

  if (laneSkipped) {
    pass('lane-gate', 'skipped: no exam lane');
    return { ok: true, steps, reason: '' };
  }
  if (local) {
    // A self-hosted endpoint is judged by local-sandbox-endpoints.json and the CN gate, and its model ids are free-form.
    pass('lane-gate', 'skipped: local endpoint');
    return { ok: true, steps, reason: '' };
  }
  const v = dc.checkLane({ lane: key, engine: model, endpoint: local ? '' : endpoint }, dc.loadPolicy(), lanes);
  if (!v.ok) return fail('lane-gate', v.reason);
  pass('lane-gate', `${v.data_class} ${v.family}`);
  return { ok: true, steps, reason: '' };
}

// Options of engine-qualify.js: the remote supplier is only known when --endpoint is given or QRP_BASE_URL is a
// listed provider env. A runner-only seat (claude / codex CLI) names no remote endpoint and is not this step's concern.
function forQualifyOptions(options, env = process.env) {
  const listed = [...(options.providerEnvironment || []), ...(options.panelEnvironment || [])];
  let baseUrl = listed.includes('QRP_BASE_URL') ? String(env.QRP_BASE_URL || '') : '';
  const endpoint = options.endpoint ? String(options.endpoint) : '';
  // A named endpoint's URL decides whether it is a private-LAN gateway (own hardware) or a remote supplier.
  if (endpoint && !baseUrl) {
    let r = null;
    try { r = gate.resolveEndpoint(endpoint, env); } catch { /* unresolved name: judged by name only */ }
    if (r && r.base_url) baseUrl = String(r.base_url);
  }
  if (!endpoint && !baseUrl) return { ok: true, steps: [], reason: '', skipped: true };
  const result = preflight({ model: options.model || '', endpoint, baseUrl });
  return result;
}

function main(argv) {
  const a = { model: '', endpoint: '', baseUrl: '', skipLane: false };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (k === '--no-exam-lane') { a.skipLane = true; i -= 1; continue; }
    const v = argv[i + 1];
    if (v === undefined) { process.stderr.write(`supplier-preflight: missing value for ${k}\n`); return 2; }
    if (k === '--model') a.model = v;
    else if (k === '--endpoint') a.endpoint = v;
    else if (k === '--base-url') a.baseUrl = v;
    else if (k === '--lane') a.lane = v;
    else { process.stderr.write(`supplier-preflight: unknown arg ${k}\n`); return 2; }
  }
  if (!a.model) { process.stderr.write('usage: supplier-preflight.js --model M [--endpoint LABEL] [--base-url URL] [--lane L]\n'); return 2; }
  const r = preflight(a);
  if (!r.ok) { process.stderr.write(`${r.reason}\n`); return 3; }
  process.stdout.write(`${JSON.stringify({ ok: true, steps: r.steps })}\n`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { preflight, forQualifyOptions, operatorFor, rowTemplate, isLocalName, isPublishedLocal, isLocalEndpointFor };
