'use strict';
// decision-recall-embed.js — embedding similarity backend for decision-recall (Fleet-Task 01M8Q2XXP4P106403D9QWCFW8X).
//   makeBackend({ env, keyword }) -> similarity(queryText, candidateTexts[], ctx{notes}) -> number[]
// Scores are on decision-recall's THRESHOLD scale (0.4 = hit): cosine >= EMBED_THRESHOLD maps to the cosine itself,
// below it maps linearly under 0.4, so embedding and keyword scores can be mixed in one ranking.
// Endpoint (gateway llm-gw.cookys.org:8780, x-lane 記帳; fallback 回退: 直連 http://192.168.101.25:8078/v1/embeddings): POST {model:"bge-m3", input:[...]} -> data[].embedding (1024 dims).
// Config: decision_recall_embed_url (env AUTOPILOT_DECISION_RECALL_EMBED_URL overrides); AUTOPILOT_DECISION_RECALL_EMBED=off -> keywords.
// The HTTP call is made synchronously through a spawnSync'd node child (no shell). Total budget TOTAL_BUDGET_MS including indexing.
// Vector cache: $XDG_RUNTIME_DIR (else os.tmpdir())/autopilot/decision-recall-embed.json, key = sha256(text)[0:16], 0600, tmp + rename.
// Any failure -> keyword scores and one note "embedding 不可用: <reason>，改用關鍵字" (never throws).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_URL = 'http://llm-gw.cookys.org:8780/v1/embeddings';
const LANE_HEADER = { 'x-lane': 'decision-recall' }; // gateway 用量記帳鍵（lane:decision-recall）；值不可含冒號
const MODEL = 'bge-m3';
const DIMS = 1024;
const BATCH = 12; // brief allows 64, but the live endpoint costs ~70 ms/text (64 texts ~ 2.9 s > the 1.5 s call timeout)
const CALL_TIMEOUT_MS = 1500;
const TOTAL_BUDGET_MS = 2000;
const MAX_TEXT_CHARS = 2000;
const MAX_CACHE_ENTRIES = 3000;
// Calibrated on the live endpoint with the 搬遷後權限表 case (candidate = question + options): four phrasings score 0.72-0.80, six unrelated questions 0.39-0.52 (max 0.52).
const EMBED_THRESHOLD = 0.65;
const HIT_FLOOR = 0.4; // decision-recall THRESHOLD

const CHILD = `
const http = require('http'); const { URL } = require('url');
let raw = ''; process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  const { url, body } = JSON.parse(raw); const u = new URL(url);
  const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...${JSON.stringify(LANE_HEADER)} } }, (res) => {
    let out = ''; res.setEncoding('utf8'); res.on('data', (d) => { out += d; });
    res.on('end', () => { process.stdout.write(JSON.stringify({ status: res.statusCode, body: out })); });
  });
  req.on('error', (e) => { process.stdout.write(JSON.stringify({ error: e.message })); });
  req.end(body);
});`;

const keyOf = (t) => crypto.createHash('sha256').update(t).digest('hex').slice(0, 16);

function embedUrl(env) {
  if (env.AUTOPILOT_DECISION_RECALL_EMBED_URL) return env.AUTOPILOT_DECISION_RECALL_EMBED_URL;
  try {
    const cfg = JSON.parse(fs.readFileSync(require('./config-path.js').configPath({ env }), 'utf8'));
    if (typeof cfg.decision_recall_embed_url === 'string' && cfg.decision_recall_embed_url) return cfg.decision_recall_embed_url;
  } catch (_e) { /* no config: default */ }
  return DEFAULT_URL;
}

function cachePath(env) {
  const base = env.XDG_RUNTIME_DIR || os.tmpdir();
  return path.join(base, 'autopilot', 'decision-recall-embed.json');
}

function loadCache(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || typeof j !== 'object' || Array.isArray(j)) return {};
    const out = {};
    for (const [k, v] of Object.entries(j)) if (Array.isArray(v) && v.length === DIMS) out[k] = v;
    return out;
  } catch (_e) { return {}; }
}

function saveCache(file, cache) {
  try {
    const keys = Object.keys(cache);
    const kept = keys.length > MAX_CACHE_ENTRIES ? keys.slice(keys.length - MAX_CACHE_ENTRIES) : keys;
    const out = {};
    for (const k of kept) out[k] = cache[k];
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (_e) { /* cache is an optimisation only */ }
}

// One synchronous request. Throws Error with a short reason on any failure.
function embedBatch(url, inputs, timeoutMs) {
  const body = JSON.stringify({ model: MODEL, input: inputs });
  const r = spawnSync(process.execPath, ['-e', CHILD], { input: JSON.stringify({ url, body }), encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(r.error.code === 'ETIMEDOUT' ? `逾時 ${timeoutMs}ms` : r.error.message);
  let res;
  try { res = JSON.parse(r.stdout); } catch (_e) { throw new Error('子程序無輸出'); }
  if (res.error) throw new Error(`連不上 (${res.error})`);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  let j;
  try { j = JSON.parse(res.body); } catch (_e) { throw new Error('回應不是 JSON'); }
  const data = j && j.data;
  if (!Array.isArray(data) || data.length !== inputs.length) throw new Error('回應筆數不符');
  return data.map((d) => {
    const e = d && d.embedding;
    if (!Array.isArray(e) || e.length !== DIMS || e.some((x) => typeof x !== 'number')) throw new Error(`維度不是 ${DIMS}`);
    return e.map((x) => Math.round(x * 1e5) / 1e5);
  });
}

function cosine(a, b) {
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i += 1) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function toScale(cos) {
  if (cos >= EMBED_THRESHOLD) return Math.max(cos, HIT_FLOOR);
  return Math.max(0, cos) * (HIT_FLOOR / EMBED_THRESHOLD) * 0.999;
}

function enabled(env) { return env.AUTOPILOT_DECISION_RECALL_EMBED !== 'off'; }

function makeBackend({ env, keyword }) {
  return function embeddingSimilarity(queryText, candidates, ctx) {
    const notes = (ctx && ctx.notes) || [];
    if (!enabled(env)) return keyword(queryText, candidates);
    const t0 = Date.now();
    const left = () => TOTAL_BUDGET_MS - (Date.now() - t0);
    try {
      const url = embedUrl(env);
      const file = cachePath(env);
      const cache = loadCache(file);
      const texts = candidates.map((c) => String(c).slice(0, MAX_TEXT_CHARS));
      const keys = texts.map(keyOf);
      const missing = [];
      const seen = new Set();
      keys.forEach((k, i) => { if (!cache[k] && !seen.has(k) && texts[i].trim()) { seen.add(k); missing.push(i); } });
      const q = String(queryText).slice(0, MAX_TEXT_CHARS);
      let qvec = null;
      let dirty = false;
      let partialReason = null;
      let pos = 0;
      let first = true;
      while (first || pos < missing.length) {
        const room = left();
        if (room < (first ? 100 : 400)) { if (first) throw new Error('預算用盡'); partialReason = '預算用盡'; break; }
        const idx = missing.slice(pos, pos + (first ? BATCH - 1 : BATCH));
        const inputs = (first ? [q] : []).concat(idx.map((i) => texts[i]));
        let vecs;
        try { vecs = embedBatch(url, inputs, Math.min(CALL_TIMEOUT_MS, room)); } catch (e) { if (first) throw e; partialReason = e.message; break; }
        if (first) qvec = vecs.shift();
        idx.forEach((i, n) => { cache[keys[i]] = vecs[n]; dirty = true; });
        pos += idx.length;
        first = false;
      }
      if (dirty) saveCache(file, cache);
      let unindexed = 0;
      let kw = null;
      const scores = texts.map((t, i) => {
        const v = cache[keys[i]];
        if (v) return toScale(cosine(qvec, v));
        unindexed += 1;
        if (!kw) kw = keyword(queryText, candidates);
        return kw[i];
      });
      if (unindexed) notes.push(`${unindexed} 筆未索引，用關鍵字${partialReason ? `（${partialReason}）` : ''}`);
      return scores;
    } catch (e) {
      notes.push(`embedding 不可用: ${e.message}，改用關鍵字`);
      return keyword(queryText, candidates);
    }
  };
}

module.exports = { makeBackend, embedBatch, cosine, toScale, enabled, embedUrl, cachePath, keyOf, DEFAULT_URL, DIMS, BATCH, EMBED_THRESHOLD, TOTAL_BUDGET_MS, CALL_TIMEOUT_MS };
