'use strict';

// cc-shim max-output cap for the local 27B models.
// The value lives only in local-sandbox-endpoints.json (max_output_tokens on
// the endpoint record, next to context_cap / autocompact_tokens) — never
// hardcoded here. resolve(model, endpoint, env, doc) => { tokens }.
// tokens is null when the model has no cap in the registry (other models are
// untouched). A caller-set CLAUDE_CODE_MAX_OUTPUT_TOKENS is respected but
// clamped to the registry cap; a non-integer caller value falls back to it.
// CLI: node scripts/lib/local-max-output-tokens.js <model> [endpoint]
//   stdout: the integer, or empty.

const fs = require('fs');
const path = require('path');

const DEFAULT_PATH = path.join(__dirname, 'local-sandbox-endpoints.json');

function plainInt(v) {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return v;
  if (typeof v === 'string' && /^[0-9]+$/.test(v.trim())) {
    const n = Number(v.trim());
    if (Number.isSafeInteger(n) && n > 0) return n;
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

function capForRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  return plainInt(rec.max_output_tokens);
}

// The 27B ids are matched against models/aliases so both spellings
// (qwen-local and Qwen3.8-27B-QUASAR-NVFP4) get the cap. A named model is
// resolved only by model: if it is not in the table there is no cap, even
// when the endpoint is qwen_local. The endpoint is consulted only when
// no model is named.
function capFor(model, endpoint, doc) {
  if (!doc || !doc.endpoints || typeof doc.endpoints !== 'object' || Array.isArray(doc.endpoints)) return null;
  const needle = String(model || '').trim().toLowerCase();
  if (needle) {
    for (const rec of Object.values(doc.endpoints)) {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
      const names = [...(Array.isArray(rec.models) ? rec.models : []), ...(Array.isArray(rec.aliases) ? rec.aliases : [])];
      if (names.some((n) => String(n).toLowerCase() === needle)) {
        const cap = capForRecord(rec);
        if (cap !== null) return cap;
      }
    }
    return null;
  }
  const ep = String(endpoint || '').trim().toLowerCase();
  if (ep) {
    for (const [key, rec] of Object.entries(doc.endpoints)) {
      if (key.toLowerCase() === ep) return capForRecord(rec);
    }
  }
  return null;
}

function resolve(model, endpoint, env = process.env, doc) {
  const cap = capFor(model, endpoint, doc === undefined ? loadDoc() : doc);
  if (cap === null) return { tokens: null };
  const caller = plainInt(env && env.CLAUDE_CODE_MAX_OUTPUT_TOKENS);
  if (caller !== null && caller < cap) return { tokens: caller };
  return { tokens: cap };
}

function main(argv = process.argv.slice(2)) {
  const { tokens } = resolve(argv[0] || '', argv[1] || '', process.env);
  if (tokens != null) process.stdout.write(String(tokens));
}

module.exports = { resolve, DEFAULT_PATH, plainInt };

if (require.main === module) main();
