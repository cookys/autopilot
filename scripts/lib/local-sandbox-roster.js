'use strict';
// One record per local endpoint in local-sandbox-endpoints.json (`endpoints`).
// The string list `local_sandbox_endpoints` stays so readers this task cannot
// change (autopilot-engine.js) still see names. Dispatch, the CN gate,
// data-class, and routing read the record.

const fs = require('fs');
const path = require('path');

const DEFAULT_PATH = path.join(__dirname, 'local-sandbox-endpoints.json');

function load(file = DEFAULT_PATH) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function names(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const out = [];
  const seen = new Set();
  const push = (name) => {
    if (typeof name !== 'string' || name.length === 0) return false;
    const k = name.toLowerCase();
    if (seen.has(k)) return true;
    seen.add(k);
    out.push(name);
    return true;
  };
  if (doc.endpoints != null) {
    if (typeof doc.endpoints !== 'object' || Array.isArray(doc.endpoints)) return null;
    for (const [k, v] of Object.entries(doc.endpoints)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
      if (!push(k)) return null;
    }
  }
  if (Array.isArray(doc.local_sandbox_endpoints)) {
    for (const name of doc.local_sandbox_endpoints) {
      if (!push(name)) return null;
    }
  } else if (doc.endpoints == null) {
    return null;
  }
  return out;
}

function find(doc, name) {
  const needle = String(name || '').trim().toLowerCase();
  if (!needle || !doc || !doc.endpoints || typeof doc.endpoints !== 'object') return null;
  for (const [k, v] of Object.entries(doc.endpoints)) {
    if (k.toLowerCase() === needle && v && typeof v === 'object') return { key: k, rec: v };
  }
  return null;
}

function maxRunning(doc, name) {
  const hit = find(doc, name);
  if (hit && Number.isSafeInteger(hit.rec.max_running) && hit.rec.max_running >= 1) return hit.rec.max_running;
  const map = doc && doc.endpoint_max_running;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  const needle = String(name || '').trim().toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (String(k).toLowerCase() === needle) return v;
  }
  return null;
}

function aliasesOf(doc, endpoint) {
  const hit = find(doc, endpoint);
  if (!hit) return [];
  const extra = [hit.key];
  if (Array.isArray(hit.rec.aliases)) extra.push(...hit.rec.aliases.filter((x) => typeof x === 'string'));
  if (Array.isArray(hit.rec.models)) extra.push(...hit.rec.models.filter((x) => typeof x === 'string'));
  return extra;
}

module.exports = { DEFAULT_PATH, load, names, find, maxRunning, aliasesOf };
