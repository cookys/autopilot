'use strict';

// cc-shim local context cap → claude --autocompact.
// resolve(endpoint, env, doc) => { tokens, reason }.
// tokens is a safe integer >= 100000, or null when the flag must not be passed.
// reason is a short skip cause, or null when there is nothing to log
// (unknown endpoint, or neither context_cap nor autocompact_tokens).
// AUTOPILOT_LOCAL_AUTOCOMPACT_TOKENS overrides when it is an integer >= 100000.
// A non-integer override is ignored. Only context_cap => context_cap - 34000.
// CLI: node scripts/lib/local-autocompact.js <endpoint>
//   stdout: the integer, or empty. stderr: skip reason, or empty.

const fs = require('fs');
const path = require('path');

const MIN_TOKENS = 100000;
const CAP_MARGIN = 34000;
const DEFAULT_PATH = path.join(__dirname, 'local-sandbox-endpoints.json');

function plainInt(v) {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  if (typeof v === 'string' && /^[0-9]+$/.test(v.trim())) {
    const n = Number(v.trim());
    if (Number.isSafeInteger(n)) return n;
  }
  return null;
}

function loadDoc(file = DEFAULT_PATH) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch {
    return null;
  }
}

function recordFor(doc, endpoint) {
  const needle = String(endpoint || '').trim().toLowerCase();
  if (!needle || !doc || !doc.endpoints || typeof doc.endpoints !== 'object' || Array.isArray(doc.endpoints)) {
    return null;
  }
  for (const [key, rec] of Object.entries(doc.endpoints)) {
    if (key.toLowerCase() === needle && rec && typeof rec === 'object' && !Array.isArray(rec)) return rec;
  }
  return null;
}

function fromRecord(rec) {
  if (!rec) return { tokens: null, reason: null };
  const hasAuto = Object.prototype.hasOwnProperty.call(rec, 'autocompact_tokens');
  const hasCap = Object.prototype.hasOwnProperty.call(rec, 'context_cap');
  if (!hasAuto && !hasCap) return { tokens: null, reason: null };
  let tokens = null;
  if (hasAuto) {
    tokens = plainInt(rec.autocompact_tokens);
    if (tokens === null) return { tokens: null, reason: 'autocompact_tokens is not an integer' };
  } else {
    const cap = plainInt(rec.context_cap);
    if (cap === null) return { tokens: null, reason: 'context_cap is not an integer' };
    tokens = cap - CAP_MARGIN;
  }
  if (tokens < MIN_TOKENS) return { tokens: null, reason: `${tokens} < ${MIN_TOKENS}` };
  return { tokens, reason: null };
}

// Published pool rows: dispatch.context_cap / dispatch.autocompact_window
// (Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF E) carry the same semantics as the
// registry's context_cap / autocompact_tokens when the in-code registry has
// no setting for the endpoint. The row is located by the endpoint column
// only, and only when it passes the shared local judgment — a public or
// loopback row without the test-sandbox proof supplies nothing.
function poolRecord(endpoint, env = process.env) {
  try {
    const { isPublishedLocalEndpoint, publishedRow } = require('./published-local');
    if (!isPublishedLocalEndpoint(endpoint, '', { env })) return null;
    const row = publishedRow(endpoint, { env });
    if (!row || (row.context_cap == null && row.autocompact_window == null)) return null;
    const rec = {};
    if (row.autocompact_window != null) rec.autocompact_tokens = row.autocompact_window;
    if (row.context_cap != null) rec.context_cap = row.context_cap;
    return rec;
  } catch {
    return null;
  }
}

function resolve(endpoint, env = process.env, doc) {
  const raw = env && env.AUTOPILOT_LOCAL_AUTOCOMPACT_TOKENS;
  if (raw != null && String(raw).trim() !== '') {
    const override = plainInt(raw);
    if (override !== null && override >= MIN_TOKENS) return { tokens: override, reason: null };
  }
  const catalog = doc === undefined ? loadDoc() : doc;
  const fromRegistry = fromRecord(recordFor(catalog, endpoint));
  if (fromRegistry.tokens != null || fromRegistry.reason) return fromRegistry;
  // Registry has no setting for this endpoint: the published pool row may.
  if (doc === undefined) {
    const rec = poolRecord(endpoint, env);
    if (rec) return fromRecord(rec);
  }
  return fromRegistry;
}

function main(argv = process.argv.slice(2)) {
  const { tokens, reason } = resolve(argv[0] || '', process.env);
  if (tokens != null) process.stdout.write(String(tokens));
  else if (reason) process.stderr.write(reason);
}

module.exports = { resolve, MIN_TOKENS, CAP_MARGIN, DEFAULT_PATH, plainInt };

if (require.main === module) main();
