'use strict';
// decision-recall.js — before a question goes to the operator, look up whether an equal question was already answered.
//   recall(question, opts?) -> { hits: [{source, card_id|ref, answer_id, answer, score}] (max 3), notes: [string] }
// Sources (each missing/failing source is skipped with one line in notes; never throws):
//   (a) `fleet decision list --all --json` (answered cards, local ones included, with or without an `answer` object; no shell, 5 s timeout)
//   (b) PM go-ledger: config key decision_recall_ledger or env AUTOPILOT_DECISION_RECALL_LEDGER (.md/.jsonl/.tsv, plain text, line by line); unset = skipped
//   (c) hippo records: AUTOPILOT_RECALL_RECORDS_DIR, default ~/projects/pm/.hippo/records (same rule as hooks/past-reference-recall.js); absent dir = skipped
// Similarity is an injectable backend: similarity(queryText, candidateTexts[]) -> number[] (one score per candidate, 0..1).
// The default is the embedding backend (decision-recall-embed.js: bge-m3 on the fleet-internal endpoint, vector cache in tmpfs);
// any embedding failure falls back to the keyword backend (overlap coefficient) with one note "embedding 不可用: ...".
// AUTOPILOT_DECISION_RECALL_EMBED=off uses keywords only. A backend that throws or returns a bad shape falls back to keywords
// and leaves one warning line in notes.
// Off: AUTOPILOT_DECISION_RECALL=off (enabled(env) === false).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const breaker = require('./fleet-hub-breaker.js');

// Calibrated on the 搬遷後權限表 PM-address case: four phrasings of one question score >= 0.5, an unrelated question scores 0.
const THRESHOLD = 0.4;
const MIN_SHARED = 3;
const MAX_HITS = 3;
const FLEET_TIMEOUT_MS = 5000;
// The list is one JSON document and passes 800 KiB on a real fleet; spawnSync's 1 MiB default would drop the whole source.
const FLEET_MAX_BUFFER = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 2000;

// Copy of hooks/past-reference-recall.js STOPWORDS (that file is not touched).
const STOPWORDS = new Set([
  '的', '了', '是', '在', '我', '有', '他', '這', '那', '你', '嗎', '呢', '吧', '啊',
  '就', '也', '都', '和', '與', '或', '但', '而', '被', '把', '讓', '對', '從', '到',
  '不', '沒', '很', '要', '會', '能', '及', '並',
  '不是', '什麼', '這個', '那個', '我們', '你們', '他們', '一個', '沒有', '可以',
  '因為', '所以', '如果', '但是', '然後', '已經', '還是', '只是', '的話', '就是', '還有',
  'the', 'and', 'for', 'you', 'that', 'this', 'with', 'have', 'was', 'were', 'are',
  'not', 'but', 'from', 'they', 'what', 'when', 'your', 'just', 'about', 'into',
  'told', 'already', 'last', 'time',
]);
// Same-meaning variants folded before tokenizing (keyword backend only; extend when a real miss shows up).
const ALIASES = [['位址', '地址'], ['授權', '權限']];
const CJK = /[㐀-鿿]/;

function enabled(env) { return (env || process.env).AUTOPILOT_DECISION_RECALL !== 'off'; }

// CJK: single characters and 2-grams inside each CJK run; Latin/digits: lowercase words. Stopwords dropped.
function keywords(text) {
  const out = new Set();
  let s = String(text || '').toLowerCase();
  for (const [from, to] of ALIASES) s = s.split(from).join(to);
  for (const w of s.match(/[a-z0-9]+/g) || []) if (w.length >= 2 && !STOPWORDS.has(w)) out.add(w);
  for (const run of s.match(/[㐀-鿿]+/g) || []) {
    const cs = Array.from(run);
    for (let i = 0; i < cs.length; i += 1) {
      if (CJK.test(cs[i]) && !STOPWORDS.has(cs[i])) out.add(cs[i]);
      if (i + 1 < cs.length) { const g = cs[i] + cs[i + 1]; if (!STOPWORDS.has(g)) out.add(g); }
    }
  }
  return out;
}

function keywordSimilarity(queryText, candidates) {
  const q = keywords(queryText);
  return candidates.map((c) => {
    const k = keywords(c);
    if (!q.size || !k.size) return 0;
    let shared = 0;
    for (const w of q) if (k.has(w)) shared += 1;
    const whole = shared < MIN_SHARED ? 0 : shared / Math.min(q.size, k.size);
    return Math.max(whole, segmentScore(q, c));
  });
}

// A long records/ledger paragraph that restates the question and then adds rationale dilutes the whole-text coefficient below
// THRESHOLD. Compare each sentence of the candidate with the whole query, with a stricter floor (more shared words, higher ratio).
const SEG_MIN_SHARED = 8;
const SEG_THRESHOLD = 0.4;
// The shared words must also be a real share of the query, so background vocabulary alone (same context, other question) cannot hit.
const SEG_QUERY_COVERAGE = 0.25;
// A short context fragment (a title or tag list) is not a restated question: the segment must carry a sentence's worth of words.
const SEG_MIN_KEYS = 30;
function segmentScore(q, candidateText) {
  const segs = String(candidateText).split(/[。！？!?；;\n]+/).map((s) => s.trim()).filter((s) => s.length >= 6);
  if (segs.length < 2) return 0;
  let best = 0;
  for (const s of segs) {
    const k = keywords(s);
    if (k.size < SEG_MIN_KEYS) continue;
    let shared = 0;
    for (const w of k) if (q.has(w)) shared += 1;
    const r = shared / k.size;
    if (shared >= SEG_MIN_SHARED && r >= SEG_THRESHOLD && shared / q.size >= SEG_QUERY_COVERAGE && r > best) best = r;
  }
  return best;
}

function questionText(card) {
  const opts = Array.isArray(card.options) ? card.options.map((o) => (typeof o === 'string' ? o : `${o.label || ''} ${o.description || ''}`)).join(' ') : '';
  return `${card.question || ''} ${opts}`.trim();
}

function defaultFleetCards(env, notes) {
  const bin = env.AUTOPILOT_DECISION_RECALL_FLEET_BIN || 'fleet';
  const g = breaker.begin(env, bin);
  if (g.open) { notes.push('fleet decision list skipped: hub_down'); return []; }
  const r = spawnSync(bin, ['decision', 'list', '--all', '--json'], { encoding: 'utf8', timeout: g.probe ? Math.min(FLEET_TIMEOUT_MS, g.probeTimeoutMs) : FLEET_TIMEOUT_MS, maxBuffer: FLEET_MAX_BUFFER, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  // A probe is cut at its short cap (500 ms): that is not proof the hub is down, so it reports soft (a slow, alive hub is not locked out).
  breaker.report(env, bin, g, Boolean(r.error ? r.error.code === 'ETIMEDOUT' : r.signal), g.probe ? 'soft' : 'hard');
  if (r.error || r.status !== 0) { notes.push(`fleet decision list skipped: ${r.error ? r.error.message : `exit ${r.status}`}`); return []; }
  const j = JSON.parse(r.stdout);
  return Array.isArray(j.cards) ? j.cards : [];
}

// -> [{source, ref, card_id?, answer_id, answer, text}]
function fleetCandidates(cards) {
  const out = [];
  for (const c of cards) {
    const card = c && c.card; const ans = c && c.answer;
    if (!card) continue;
    const answered = c.state === 'answered' || card.state === 'answered';
    if (c.state !== undefined && !answered) continue;
    // Hub cards answered in-session are listed as state "answered" with no `answer` object: still answered, the text just is not here.
    if (!ans && !answered) continue;
    const answer = ans ? [ans.option, ans.free_text].filter((x) => typeof x === 'string' && x).join(' ')
      : `（答覆內容未同步到本機，basis ${c.basis || '未知'}；向 PM 查這張卡的答覆）`;
    out.push({ source: 'fleet-card', ref: card.card_id, card_id: card.card_id, answer_id: (ans && ans.answer_id) || null, answer, text: questionText(card), question: card.question || '' });
  }
  return out;
}

function lineCandidates(source, ref, content) {
  return String(content).split(/\r?\n/).filter((l) => l.trim().length >= 8).map((l) => ({ source, ref, answer_id: null, answer: l.trim().slice(0, 200), text: l }));
}

function readLedger(env, notes, deps) {
  let file = env.AUTOPILOT_DECISION_RECALL_LEDGER;
  if (!file) {
    try { file = JSON.parse(fs.readFileSync(require('./config-path.js').configPath({ env }), 'utf8')).decision_recall_ledger; } catch (_e) { file = null; }
  }
  if (!file) return [];
  try {
    const content = (deps.readFile || ((p) => fs.readFileSync(p, 'utf8')))(file);
    return lineCandidates('ledger', path.basename(file), content);
  } catch (e) { notes.push(`ledger skipped: ${e.message}`); return []; }
}

function readRecords(env, notes) {
  const set = env.AUTOPILOT_RECALL_RECORDS_DIR;
  const root = typeof set === 'string' && set.trim() ? set.trim() : path.join(os.homedir(), 'projects', 'pm', '.hippo', 'records');
  if (!fs.existsSync(root)) return [];
  const out = [];
  try {
    const files = [];
    const stack = [root];
    while (stack.length && files.length < MAX_FILES) {
      const d = stack.pop();
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (/\.(md|json|jsonl)$/.test(e.name)) files.push(p);
      }
    }
    for (const f of files.slice(0, MAX_FILES)) {
      try {
        if (fs.statSync(f).size > MAX_FILE_BYTES) continue;
        out.push(...lineCandidates('records', path.relative(root, f), fs.readFileSync(f, 'utf8')));
      } catch (_e) { /* unreadable file: skip */ }
    }
  } catch (e) { notes.push(`records skipped: ${e.message}`); }
  return out;
}

function recall(question, opts = {}) {
  const env = opts.env || process.env;
  const notes = [];
  const result = { hits: [], notes };
  try {
    const q = String(question || '').trim();
    if (!q) return result;
    const candidates = [];
    const sources = [
      ['fleet', () => fleetCandidates((opts.fleetCards || defaultFleetCards)(env, notes))],
      ['ledger', () => readLedger(env, notes, opts)],
      ['records', () => readRecords(env, notes)],
    ];
    for (const [name, load] of sources) {
      try { candidates.push(...load()); } catch (e) { notes.push(`${name} skipped: ${e.message}`); }
    }
    if (!candidates.length) return result;
    const texts = candidates.map((c) => c.text);
    let scores;
    try {
      const backend = opts.similarity || require('./decision-recall-embed.js').makeBackend({ env, keyword: keywordSimilarity });
      scores = backend(q, texts, { notes, env });
      if (!Array.isArray(scores) || scores.length !== texts.length || scores.some((x) => typeof x !== 'number' || Number.isNaN(x))) throw new Error('bad similarity result');
    } catch (e) {
      notes.push(`similarity backend failed (${e.message}); fell back to keywords`);
      scores = keywordSimilarity(q, texts);
    }
    // A card question repeated verbatim is a hit whatever the backend says (long option text dilutes the similarity).
    const squash = (t) => String(t).replace(/\s+/g, '');
    const flat = squash(q);
    scores = scores.map((s, i) => { const own = squash(candidates[i].question || ''); return own && flat.includes(own) ? 1 : s; });
    const seen = new Set();
    result.hits = candidates.map((cand, i) => ({ cand, score: scores[i] }))
      .filter((x) => x.score >= THRESHOLD)
      .sort((a, b) => b.score - a.score)
      .filter((x) => { const k = `${x.cand.source}|${x.cand.ref}|${x.cand.answer_id}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, MAX_HITS)
      .map(({ cand, score }) => ({ source: cand.source, ...(cand.card_id ? { card_id: cand.card_id } : { ref: cand.ref }), answer_id: cand.answer_id, answer: cand.answer, score: Math.round(score * 100) / 100 }));
  } catch (e) { notes.push(`recall failed: ${e.message}`); result.hits = []; }
  return result;
}

// Degraded-recall warnings (stderr lines for open-decision and the hook): embedding fallback and any source that could not be read.
function warnings(notes) { return (notes || []).filter((n) => /^embedding 不可用|未索引| skipped: |^recall failed|^similarity backend failed/.test(n)); }

// One stderr-ready line per hit.
function describe(hit) {
  return `已有答覆 ${hit.card_id || `${hit.source}:${hit.ref}`}${hit.answer_id ? ` ${hit.answer_id}` : ''}：${hit.answer}`;
}

module.exports = { defaultFleetCards, recall, describe, warnings, keywords, keywordSimilarity, enabled, THRESHOLD, MIN_SHARED, MAX_HITS };
