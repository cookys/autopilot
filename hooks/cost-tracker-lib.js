// cost-tracker-lib.js — pure token/cost aggregation from a Claude Code session
// transcript JSONL, for the cost-tracker Stop hook.
//
// WHY a transcript sum (not the Stop payload): the Claude Code 2.1.186 Stop
// payload carries NO `usage`/`model` field (verified v2.23.0). The per-turn
// usage lives in the transcript — each `type:"assistant"` line has
// `message.model` + `message.usage` ({input_tokens, output_tokens,
// cache_read_input_tokens, cache_creation_input_tokens}). The transcript is
// append-only, so the Stop hook (which fires once per assistant turn) tracks a
// per-session cursor (count of turns already logged) and aggregates only the
// NEW turns each time — summing all rows in costs.jsonl then equals the true
// session cost with no double-count.
//
// Malformed lines are skipped.

'use strict';

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

// Cache WRITE is billed at 125% of a model's input rate (5-minute ephemeral cache create).
// Cache READ is NOT a uniform fraction of input any more (0.25/10 for fable-5-1 but 1.00/10 for
// fable-5, 0.20/4 for opus-5-5, ...), so every row carries its own absolute `cacheRead` price.
// CACHE_READ_MULT is kept exported for compatibility only; it no longer drives any pricing.
const CACHE_READ_MULT = 0.1;
const CACHE_WRITE_MULT = 1.25;

// Per-model-id pricing, USD per 1M tokens (source: claude-api skill price table, cached 2026-10-06).
// Update when Anthropic changes pricing. Rows already written to costs.jsonl keep their old
// `cost_usd`: they are NOT repriced (no backfill) -- only new rows use this table.
// haiku-5-5 has a long-prompt tier (prompts >100K tokens: 0.50 in / 2.50 out). Per-request prompt
// size is unknown at costOf time (the ledger aggregates many turns), so the <=100K rate is used:
// a known under-estimate for >100K-prompt haiku-5-5 turns.
const PRICING = {
  'claude-fable-5-1':   { input: 10,   output: 50,  cacheRead: 0.25 },
  'claude-mythos-5-1':  { input: 10,   output: 50,  cacheRead: 0.25 },
  'claude-fable-5':     { input: 10,   output: 50,  cacheRead: 1.00 },
  'claude-mythos-5':    { input: 10,   output: 50,  cacheRead: 1.00 },
  'claude-opus-5-5':    { input: 4,    output: 20,  cacheRead: 0.20 },
  'claude-opus-5':      { input: 5,    output: 25,  cacheRead: 0.50 },
  'claude-opus-4-8':    { input: 5,    output: 25,  cacheRead: 0.50 },
  'claude-opus-4-7':    { input: 5,    output: 25,  cacheRead: 0.50 },
  'claude-opus-4-6':    { input: 5,    output: 25,  cacheRead: 0.50 },
  'claude-sonnet-5-5':  { input: 2,    output: 10,  cacheRead: 0.20 },
  'claude-sonnet-5':    { input: 2,    output: 10,  cacheRead: 0.20 },
  'claude-sonnet-4-6':  { input: 3,    output: 15,  cacheRead: 0.30 },
  'claude-haiku-5-5':   { input: 0.10, output: 0.50, cacheRead: 0.01 },
  'claude-haiku-4-5':   { input: 1,    output: 5,   cacheRead: 0.10 },
};

// Unknown models fall back to this row for arithmetic ONLY (do NOT invent pricing for an
// unverified tier -- hasPriceRow() stays false so callers print "cost unknown", not a guess).
const FALLBACK_ID = 'claude-sonnet-5-5';
// parseAssistantTurns defaults a missing model to the bare word 'sonnet'; keep that priced as the
// sonnet-5-5 row (callers relied on hasPriceRow('sonnet') === true). Other bare family words are unknown.
const BARE_ALIASES = { sonnet: FALLBACK_ID };

// Normalise a transcript model id: lowercase, strip provider prefix (`us.anthropic.`, `anthropic.`),
// a `[...]` suffix (e.g. `[1m]`), and a trailing `-YYYYMMDD` date.
function normalizeModel(model) {
  let m = String(model || '').toLowerCase().trim();
  m = m.replace(/\[[^\]]*\]\s*$/, '');
  m = m.replace(/^(?:[a-z]{2}\.)?anthropic\./, '');
  m = m.replace(/-v\d+(?::\d+)?$/, ''); // bedrock `-v1:0`
  m = m.replace(/-\d{8}$/, '');
  return m;
}

// Row id for a model, or null. Exact match after normalisation, else longest row id that is a
// prefix at a `-` boundary; so `claude-opus-5-5` never resolves to `claude-opus-5`.
function resolveRowId(model) {
  const m = normalizeModel(model);
  if (BARE_ALIASES[m]) return BARE_ALIASES[m];
  if (PRICING[m]) return m;
  let best = null;
  for (const id of Object.keys(PRICING)) {
    if (m.startsWith(id + '-') && (!best || id.length > best.length)) best = id;
  }
  return best;
}

function getRate(model) {
  return PRICING[resolveRowId(model) || FALLBACK_ID];
}

// True when the model has its OWN price row (getRate's fallback is not a price row).
// Callers that print dollars use this to say "cost unknown" instead of presenting a guess.
function hasPriceRow(model) {
  return resolveRowId(model) !== null;
}

// Parse transcript JSONL text → ordered list of assistant-turn usage records.
// Each: { model, input, output, cacheRead, cacheWrite, ts? }. Order = file order
// (append-only), which the cursor relies on. Extra fields: sidechain, agentId.
//
// DEDUP: Claude Code writes ONE API response as several transcript lines (one per content
// block), each repeating the response's `message.usage`. Counting every line inflates a long
// session ~2.5x (measured locally: 813 assistant lines = 391 distinct responses; cache_creation
// 8.8M raw vs 3.5M deduped). Lines are keyed by (message.id, requestId) and counted once, at the
// position of the first line; the per-field MAX is kept because output_tokens can grow while a
// response streams. A line with no message.id cannot be keyed and counts as its own turn.
//
// SIDECHAIN: `rec.isSidechain === true` / `rec.agentId` mark subagent lines. Claude Code stores
// subagent transcripts in separate files (<session>/subagents/agent-<id>.jsonl), not in the main
// transcript, so cost-tracker.js reads those files itself; the flag keeps the parser correct for
// those files (every line carries it) and if a transcript ever inlines sidechain lines.
function turnAccumulator(previousKeys = new Set(), hashKeys = false) {
  const turns = [];
  const seen = new Map();
  const keys = new Set(previousKeys);
  function add(line) {
    if (!line.trim()) return;
    let rec;
    try { rec = JSON.parse(line); } catch { return; }
    if (!rec || rec.type !== 'assistant' || !rec.message) return;
    const u = rec.message.usage;
    if (!u || typeof u !== 'object') return;
    const t = {
      model: rec.message.model || 'sonnet',
      input: Number(u.input_tokens || 0),
      output: Number(u.output_tokens || 0),
      cacheRead: Number(u.cache_read_input_tokens || 0),
      cacheWrite: Number(u.cache_creation_input_tokens || 0),
      sidechain: rec.isSidechain === true,
      agentId: typeof rec.agentId === 'string' && rec.agentId ? rec.agentId : null,
    };
    // Additive: the record's timestamp in epoch ms, present only when it parses (hooks/subagent-budget.js windows on it).
    const ts = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
    if (Number.isFinite(ts)) t.ts = ts;
    const mid = rec.message.id;
    if (typeof mid === 'string' && mid) {
      const rawKey = `${mid}|${typeof rec.requestId === 'string' ? rec.requestId : ''}`;
      const key = hashKeys ? crypto.createHash('sha1').update(rawKey).digest('hex').slice(0, 12) : rawKey;
      if (previousKeys.has(key)) return;
      const prev = seen.get(key);
      if (prev) {
        prev.input = Math.max(prev.input, t.input);
        prev.output = Math.max(prev.output, t.output);
        prev.cacheRead = Math.max(prev.cacheRead, t.cacheRead);
        prev.cacheWrite = Math.max(prev.cacheWrite, t.cacheWrite);
        return;
      }
      seen.set(key, t);
      keys.add(key);
    }
    turns.push(t);
  }
  return { add, turns, keys };
}

function parseAssistantTurns(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const acc = turnAccumulator();
  for (const line of raw.split(/[\r\n]/)) acc.add(line);
  return acc.turns;
}

// Reads a fixed snapshot and leaves an incomplete final line for the next scan.
function scanLines(fd, start, end, visit, retainIncomplete) {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let parts = [];
  let lineStart = start;
  let pos = start;
  while (pos < end) {
    const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, end - pos), pos);
    if (n === 0) throw new Error('file shortened during scan');
    let begin = 0;
    for (let i = 0; i < n; i++) {
      if (buffer[i] !== 10 && buffer[i] !== 13) continue;
      if (i > begin) parts.push(Buffer.from(buffer.subarray(begin, i)));
      if (parts.length) visit(Buffer.concat(parts).toString('utf8'));
      parts = [];
      lineStart = pos + i + 1;
      begin = i + 1;
    }
    if (begin < n) parts.push(Buffer.from(buffer.subarray(begin, n)));
    pos += n;
  }
  if (parts.length) {
    const line = Buffer.concat(parts).toString('utf8');
    if (retainIncomplete) {
      try { JSON.parse(line); } catch { return lineStart; }
    }
    visit(line);
  }
  return end;
}

function prefixAnchor(fd, offset) {
  const length = Math.min(4096, offset);
  const first = Buffer.alloc(length);
  const last = Buffer.alloc(length);
  if (fs.readSync(fd, first, 0, length, 0) !== length ||
      fs.readSync(fd, last, 0, length, offset - length) !== length) {
    throw new Error('file shortened during anchor read');
  }
  return crypto.createHash('sha1').update(first).update(last).digest('hex');
}

// One open fd for both the resume decision and the read, so a file swapped in between cannot receive the old
// offset/keys. resume(fd, stat) returns {offset, keys} to continue, or null for a full scan.
function scanTranscript(path, resume) {
  const fd = fs.openSync(path, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const from = resume(fd, stat) || { offset: 0, keys: new Set() };
    const acc = turnAccumulator(from.keys, true);
    const offset = scanLines(fd, from.offset, stat.size, acc.add, true);
    return { turns: acc.turns, offset, keys: acc.keys, ino: stat.ino, anchor: prefixAnchor(fd, offset) };
  } finally { fs.closeSync(fd); }
}

// Bump when the meaning of a saved scan position changes: an entry with another version is ignored (full scan).
const CURSOR_VERSION = 1;

// A saved position with a checksum over its fields; intact() gives the position back, or null when it does not match.
const checksum = (entry) => crypto.createHash('sha1').update(JSON.stringify(entry)).digest('hex');
const seal = (entry) => ({ ...entry, sum: checksum(entry) });
function intact(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const { sum, ...rest } = entry;
  return sum === checksum(rest) ? rest : null;
}

// Turns of `file` not logged yet. `saved` is the `cursor` a previous call returned, `count` the turns already logged.
// Only the bytes past saved.offset are read while saved still describes this file (version, inode, size, prefix anchor)
// and this count; a new mtime at the same size is a rewrite, not an append. Otherwise the whole file is read and the count rule of aggregateSince decides. Both ways give the
// same totalTurns and deltas: saved.keys holds every (message.id, requestId) already counted, so a response whose
// lines straddle two reads is one turn, logged with the values of the first read (as the count rule does).
function scanSince(file, saved, count) {
  let resumed = false;
  let seen;
  const scan = scanTranscript(file, (fd, stat) => {
    seen = stat;
    resumed = !!saved && typeof saved === 'object' && saved.v === CURSOR_VERSION && saved.ino === stat.ino &&
      Number.isInteger(saved.offset) && saved.offset >= 0 && stat.size >= saved.offset &&
      typeof saved.keys === 'string' && saved.keys.length % 12 === 0 && saved.turns === count &&
      (stat.size !== saved.size || stat.mtimeMs === saved.mtimeMs) &&
      prefixAnchor(fd, saved.offset) === saved.anchor;
    return resumed ? { offset: saved.offset, keys: new Set(saved.keys.match(/.{12}/g) || []) } : null;
  });
  const { totalTurns, deltas } = resumed
    ? { totalTurns: count + scan.turns.length, deltas: aggregateSince(scan.turns, 0).deltas }
    : aggregateSince(scan.turns, count);
  return {
    totalTurns, deltas,
    cursor: { size: seen.size, mtimeMs: seen.mtimeMs, v: CURSOR_VERSION, ino: scan.ino, offset: scan.offset, anchor: scan.anchor, keys: [...scan.keys].join(''), turns: totalTurns },
  };
}

// Start time of a process (clock ticks since boot, /proc/<pid>/stat field 22); '' when it is gone or there is no /proc.
function processStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || '';
  } catch { return ''; }
}

// Lock body: "<pid> <start time> <nonce>". The start time tells a reused pid from the holder.
function lockHolderAlive(body) {
  const [pid, start] = body.split(' ');
  if (start) return processStart(pid) === start;
  try { process.kill(Number(pid) || NaN, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const readIfThere = (file) => {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
};

// Take lockFile without waiting. Returns the files that make up the lock (for unlock), or null while a live process
// holds it.
//
// Nobody removes a dead holder's file to take over: moving it aside could hit a lock that was taken meanwhile. The
// taker links its own body as <lock>.next.<hash of the dead body> instead, and only one link can succeed. A taker that
// dies is succeeded the same way, so the holder is always the last of the chain that starts at lockFile. unlock removes
// lockFile first; a taker that followed a chain already released sees that lockFile changed (bodies are unique) and
// starts over. link publishes a complete body, so a half-written one is never read.
function tryLock(lockFile) {
  const nonce = crypto.randomBytes(8).toString('hex');
  const mine = `${lockFile}.${nonce}`;
  fs.writeFileSync(mine, `${process.pid} ${processStart(process.pid)} ${nonce}`, { flag: 'wx', mode: 0o600 });
  try {
    for (;;) {
      const files = [lockFile];
      const first = readIfThere(lockFile);
      const sameChain = () => files.length === 1 || readIfThere(lockFile) === first;
      let holder = first;
      while (holder !== null && !lockHolderAlive(holder)) {
        files.push(`${lockFile}.next.${crypto.createHash('sha1').update(holder).digest('hex')}`);
        holder = readIfThere(files[files.length - 1]);
      }
      if (holder !== null) {
        if (sameChain()) return null;
        continue;
      }
      const last = files[files.length - 1];
      try { fs.linkSync(mine, last); } catch (e) { if (e.code === 'EEXIST') continue; throw e; }
      if (sameChain()) return files;
      fs.unlinkSync(last);
    }
  } finally { fs.unlinkSync(mine); }
}

function unlock(files) {
  for (const file of files) try { fs.unlinkSync(file); } catch { /* already gone */ }
}

// Markers left for the holder: <base>.again.<hash of the transcript path>, one per path so two callers with different
// transcripts never overwrite each other.
const markersOf = (base) => {
  const prefix = `${path.basename(base)}.again.`;
  return fs.readdirSync(path.dirname(base)).filter((n) => n.startsWith(prefix)).map((n) => path.join(path.dirname(base), n));
};

// Remove the markers and return their transcript paths, oldest first. Removed before the scan: whatever a caller had
// to log was in its transcript before it wrote the marker.
function takeMarkers(base) {
  const taken = [];
  for (const marker of markersOf(base)) {
    try { taken.push(JSON.parse(fs.readFileSync(marker, 'utf8'))); } catch { /* unreadable: nothing to scan */ }
    fs.rmSync(marker, { force: true });
  }
  return taken.sort((x, y) => (x.at < y.at ? -1 : 1)).map((m) => m.file);
}

// Run pass(file) under <base>.lock, never waiting for it. A caller that finds it held leaves a marker
// ({session, at, file}) and returns: the holder runs pass on the marker's file and leaves only when no marker is left
// or another process holds the lock, which then does the same. No request falls between the two: the caller tries the lock once more after writing the marker, and the holder looks for
// markers once more after unlocking. The passes are the ones the same Stops would have made one after another.
// Returns whether this process ran pass().
function runExclusive(base, session, file, pass) {
  const lockFile = `${base}.lock`;
  let held = tryLock(lockFile);
  if (!held) {
    const tmp = `${base}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ session, at: new Date().toISOString(), file }), { mode: 0o600 });
    fs.renameSync(tmp, `${base}.again.${crypto.createHash('sha1').update(file).digest('hex')}`);
    held = tryLock(lockFile);
    if (!held) return false;
  }
  let own = [file];
  while (held) {
    try {
      // Markers already there belong to earlier Stops, so their files come before this caller's own.
      let files = [...takeMarkers(base).filter((f) => !own.includes(f)), ...own];
      own = [];
      while (files.length) {
        for (const f of files) pass(f);
        files = takeMarkers(base);
      }
    } finally { unlock(held); }
    held = markersOf(base).length ? tryLock(lockFile) : null;
  }
  return true;
}

function readLines(path, visit) {
  const fd = fs.openSync(path, 'r');
  try {
    scanLines(fd, 0, fs.fstatSync(fd).size, visit, false);
  } finally { fs.closeSync(fd); }
}

// USD cost of an aggregated {model, input, output, cacheRead, cacheWrite} group.
function costOf(g) {
  const r = getRate(g.model);
  const usd = (
    g.input * r.input +
    g.output * r.output +
    g.cacheRead * r.cacheRead +
    g.cacheWrite * r.input * CACHE_WRITE_MULT
  ) / 1_000_000;
  return Math.round(usd * 1e6) / 1e6; // 6dp — sub-cent costs stay meaningful
}

// Aggregate the turns at index >= startIndex, grouped by model.
// Returns { totalTurns, deltas: [{model, input, output, cacheRead, cacheWrite,
// turns, cost_usd}] }. `totalTurns` is the new cursor value to persist.
function aggregateSince(turns, startIndex) {
  const total = Array.isArray(turns) ? turns.length : 0;
  let start = Number.isFinite(startIndex) && startIndex > 0 ? Math.floor(startIndex) : 0;
  // Transcript shrank (rotation/compaction → fewer lines than already logged):
  // re-baseline to current length and emit nothing, rather than re-log the file
  // and double-count. Rare; a one-time minor undercount is the safe trade.
  if (start > total) return { totalTurns: total, deltas: [] };

  const byModel = new Map();
  for (const t of turns.slice(start)) {
    const key = `${t.model}\0${t.agentId || ''}`;
    const g = byModel.get(key) ||
      { model: t.model, agentId: t.agentId || null, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 };
    g.input += t.input;
    g.output += t.output;
    g.cacheRead += t.cacheRead;
    g.cacheWrite += t.cacheWrite;
    g.turns += 1;
    byModel.set(key, g);
  }
  const deltas = [...byModel.values()].map((g) => ({ ...g, cost_usd: costOf(g) }));
  return { totalTurns: total, deltas };
}

// Agent-tree fields from a subagent sidecar (agent-<id>.meta.json): {parentAgentId?, depth, agentType?}.
// Absent parentAgentId = parent is the main session. Returns {} when the sidecar is missing/unreadable/not
// an object, so callers write rows exactly as before. Never throws.
function readAgentTree(metaPath) {
  try {
    const m = JSON.parse(require('fs').readFileSync(metaPath, 'utf8'));
    if (!m || typeof m !== 'object' || Array.isArray(m)) return {};
    const out = {};
    if (typeof m.parentAgentId === 'string' && m.parentAgentId) out.parentAgentId = m.parentAgentId;
    out.depth = Number.isInteger(m.spawnDepth) && m.spawnDepth > 0 ? m.spawnDepth : 1;
    if (typeof m.agentType === 'string' && m.agentType) out.agentType = m.agentType;
    return out;
  } catch { return {}; }
}

module.exports = {
  readAgentTree,
  PRICING, CACHE_READ_MULT, CACHE_WRITE_MULT, normalizeModel,
  getRate, hasPriceRow, parseAssistantTurns, costOf, aggregateSince,
  scanTranscript, prefixAnchor, readLines, scanSince, seal, intact, CURSOR_VERSION, tryLock, unlock, runExclusive,
};
