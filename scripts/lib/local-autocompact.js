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

function resolve(endpoint, env = process.env, doc) {
  const raw = env && env.AUTOPILOT_LOCAL_AUTOCOMPACT_TOKENS;
  if (raw != null && String(raw).trim() !== '') {
    const override = plainInt(raw);
    if (override !== null && override >= MIN_TOKENS) return { tokens: override, reason: null };
  }
  const catalog = doc === undefined ? loadDoc() : doc;
  return fromRecord(recordFor(catalog, endpoint));
}

function main(argv = process.argv.slice(2)) {
  const { tokens, reason } = resolve(argv[0] || '', process.env);
  if (tokens != null) process.stdout.write(String(tokens));
  else if (reason) process.stderr.write(reason);
}

module.exports = { resolve, MIN_TOKENS, CAP_MARGIN, DEFAULT_PATH, plainInt };

if (require.main === module) main();
