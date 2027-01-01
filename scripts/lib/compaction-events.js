'use strict';

// compaction-events.js — timing record for one compaction: PreCompact writes a
// `start`, SessionStart(compact) writes the matching `end`, so the time from
// start to end (and whether a word cap was attached) can be read back without
// any conversation content. Only the fixed fields below are ever written.
// Fail-open: a write failure never throws and never touches stdout.

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROTATE_BYTES = 1 * 1024 * 1024;
// With no start to compare against, a boundary record this old belongs to an earlier compaction
// (same window as recordCompactionPoint in compaction-handoff.js).
const UNPAIRED_BOUNDARY_MAX_AGE_MS = 10 * 60 * 1000;

function eventsFile(home) {
  return path.join(home || os.homedir(), '.autopilot', 'compaction-events.jsonl');
}

function toMs(now) {
  if (Number.isFinite(now)) return now;
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'string') return Date.parse(now);
  return Date.now();
}

function toIso(now) {
  return new Date(toMs(now)).toISOString();
}

function normTrigger(trigger) {
  return trigger === 'auto' || trigger === 'manual' ? trigger : 'unknown';
}

function writeLine(file, record) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const stat = fs.statSync(file);
    if (stat.size > ROTATE_BYTES) fs.renameSync(file, `${file}.1`);
  } catch { /* file may not exist yet */ }
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
}

function reportWriteFailure(err) {
  try { process.stderr.write(`[compaction-events] write failed: ${err && err.code ? err.code : 'unknown'}\n`); } catch { /* ignore */ }
}

function appendStart({ sessionId, seat, capAttached, trigger, now } = {}) {
  try {
    const ms = toMs(now);
    writeLine(eventsFile(), {
      event: 'start',
      id: `${sessionId}:${ms}`,
      ts: new Date(ms).toISOString(),
      session_id: sessionId || null,
      seat: typeof seat === 'string' && seat ? seat : null,
      cap_attached: capAttached === true,
      trigger: normTrigger(trigger),
    });
  } catch (err) {
    reportWriteFailure(err);
  }
}

function appendEnd({ sessionId, postTokens, preTokens, durationMs, boundaryTs, now } = {}) {
  try {
    const file = eventsFile();
    const events = readEvents(file);
    let matchedId = null;
    let matchedStartMs = null;
    const usedIds = new Set();
    for (const e of events) if (e && e.event === 'end' && typeof e.id === 'string') usedIds.add(e.id);
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e && e.event === 'start' && e.session_id === sessionId) {
        if (typeof e.id === 'string' && !usedIds.has(e.id)) {
          matchedId = e.id;
          matchedStartMs = Date.parse(e.ts);
        }
        break;
      }
    }
    // The boundary record must not be older than the matched start (minus 2000 ms) or, with no
    // start, than UNPAIRED_BOUNDARY_MAX_AGE_MS; anything else stays null (never estimated).
    const unpaired = matchedId === null;
    const boundaryMs = typeof boundaryTs === 'string' ? Date.parse(boundaryTs) : NaN;
    const notBeforeMs = unpaired ? toMs(now) - UNPAIRED_BOUNDARY_MAX_AGE_MS : matchedStartMs - 2000;
    const fresh = boundaryMs >= notBeforeMs;
    const fromBoundary = (v) => (fresh ? finiteOrNull(v) : null);
    // No start: the row says so, and carries the boundary record's own before-size and duration
    // under boundary_* names (Claude Code's numbers, not a hook measurement).
    const extra = unpaired
      ? { unpaired: true, boundary_pre_tokens: fromBoundary(preTokens), boundary_duration_ms: fromBoundary(durationMs) }
      : {};
    writeLine(file, {
      event: 'end',
      id: matchedId,
      ts: toIso(now),
      session_id: sessionId || null,
      post_context_tokens: fromBoundary(postTokens),
      ...extra,
    });
  } catch (err) {
    reportWriteFailure(err);
  }
}

function readEvents(file) {
  const out = [];
  for (const f of [`${file}.1`, file]) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const parsed = JSON.parse(t);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed);
      } catch { /* bad line: skip */ }
    }
  }
  return out;
}

function finiteOrNull(v) {
  return Number.isFinite(v) ? v : null;
}

function pairEvents(events) {
  const starts = [];
  const ends = [];
  for (const e of events || []) {
    if (!e || typeof e !== 'object') continue;
    if (e.event === 'start') starts.push(e);
    else if (e.event === 'end') ends.push(e);
  }
  const usedEnd = new Set();
  const rows = [];
  for (const s of starts) {
    let matched = null;
    if (typeof s.id === 'string') {
      for (const e of ends) {
        if (!usedEnd.has(e) && e.id === s.id) { matched = e; usedEnd.add(e); break; }
      }
    }
    const startMs = Date.parse(s.ts);
    const endMs = matched ? Date.parse(matched.ts) : NaN;
    rows.push({
      id: typeof s.id === 'string' ? s.id : null,
      session_id: s.session_id || null,
      seat: typeof s.seat === 'string' ? s.seat : null,
      trigger: typeof s.trigger === 'string' ? s.trigger : null,
      cap_attached: typeof s.cap_attached === 'boolean' ? s.cap_attached : null,
      start: s.ts || null,
      end: matched ? (matched.ts || null) : null,
      minutes: Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.round(((endMs - startMs) / 60000) * 100) / 100 : null,
      post_context_tokens: matched ? finiteOrNull(matched.post_context_tokens) : null,
      unpaired: !matched,
      boundary_pre_tokens: null,
      boundary_duration_ms: null,
    });
  }
  for (const e of ends) {
    if (usedEnd.has(e)) continue;
    rows.push({
      id: typeof e.id === 'string' ? e.id : null,
      session_id: e.session_id || null,
      seat: null,
      trigger: null,
      cap_attached: null,
      start: null,
      end: e.ts || null,
      minutes: null,
      post_context_tokens: finiteOrNull(e.post_context_tokens),
      unpaired: true,
      boundary_pre_tokens: finiteOrNull(e.boundary_pre_tokens),
      boundary_duration_ms: finiteOrNull(e.boundary_duration_ms),
    });
  }
  const key = (r) => {
    const t = Date.parse(r.start || r.end || '');
    return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
  };
  rows.sort((a, b) => key(a) - key(b));
  return rows;
}

module.exports = { eventsFile, appendStart, appendEnd, readEvents, pairEvents };
