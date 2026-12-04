'use strict';

// Pure classifier for line-status flags. A "false" result means the flagged
// condition is contradicted by the source of truth named in the task.
// Missing fields cannot contradict the flag, so the result stays "real".

const FAMILIES = ['stale', 'source_down', 'rejected', 'receipt_mismatch'];

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function classify(family, row) {
  const r = row || {};
  if (family === 'stale') {
    const receipt = num(r.receipt_at_ms);
    const flagged = num(r.flagged_at_ms);
    const now = num(r.now_ms);
    const ttl = num(r.ttl_ms);
    if (receipt !== null && flagged !== null && now !== null && ttl !== null
      && receipt > flagged && receipt <= now && (now - receipt) <= ttl) {
      return 'false';
    }
    return 'real';
  }
  if (family === 'source_down') {
    const now = num(r.now_ms);
    const fresh = num(r.fresh_ms);
    const stamps = [num(r.generator_at_ms), num(r.courier_at_ms)].filter((n) => n !== null);
    if (now !== null && fresh !== null && stamps.some((ts) => ts <= now && (now - ts) <= fresh)) {
      return 'false';
    }
    return 'real';
  }
  if (family === 'rejected') {
    const reject = num(r.last_reject_at_ms);
    const accepted = num(r.last_accepted_at_ms);
    if (reject !== null && accepted !== null && reject < accepted) return 'false';
    return 'real';
  }
  if (family === 'receipt_mismatch') {
    if (Object.prototype.hasOwnProperty.call(r, 'derived')
      && Object.prototype.hasOwnProperty.call(r, 'row_value')
      && r.derived === r.row_value) {
      return 'false';
    }
    return 'real';
  }
  throw new Error('unknown family: ' + family);
}

function eventDay(ev) {
  if (ev && typeof ev.at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(ev.at)) return ev.at.slice(0, 10);
  const ms = num(ev && ev.at_ms);
  if (ms === null) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

function emptyCounts() {
  const o = {};
  for (const f of FAMILIES) {
    o[f + '_real'] = 0;
    o[f + '_false'] = 0;
  }
  return o;
}

function eventTimeMs(ev) {
  if (ev && typeof ev.at === 'string') {
    const ms = Date.parse(ev.at);
    if (Number.isFinite(ms)) return ms;
  }
  return num(ev && ev.at_ms);
}

// scope is a UTC day string, or {start, end} ISO instants, end inclusive, start exclusive.
function inScope(ev, scope) {
  if (scope && typeof scope === 'object') {
    const t = eventTimeMs(ev);
    const start = Date.parse(scope.start);
    const end = Date.parse(scope.end);
    if (t === null || !Number.isFinite(start) || !Number.isFinite(end)) return false;
    return t > start && t <= end;
  }
  return eventDay(ev) === scope;
}

function tallyLineEvents(events, scope) {
  const counts = emptyCounts();
  for (const ev of events || []) {
    if (!ev || !FAMILIES.includes(ev.family)) continue;
    if (ev.flagged === false) continue;
    if (!inScope(ev, scope)) continue;
    const kind = classify(ev.family, ev);
    counts[ev.family + '_' + kind] += 1;
  }
  return counts;
}

// `fleet feed events` is not a fleet subcommand (`fleet feed` only accepts `show`).
// Nothing in that output names a progress-inquiry. Counting child-starts would
// answer a different question, so the column stays n/a.
function countChildStarts() {
  return null;
}

function tallyRescues(tasks, scope) {
  const rows = [];
  for (const t of tasks || []) {
    if (!t) continue;
    const tags = Array.isArray(t.tags) ? t.tags : [];
    const tagged = t.tag === 'rescue' || t.rescue === true || tags.includes('rescue');
    if (!tagged) continue;
    if (!inScope(t, scope)) continue;
    rows.push(t);
  }
  if (rows.length === 0) return { count: 0, failed: 0, success_pct: null, avg_seconds: null };
  let ok = 0;
  let sec = 0;
  let secN = 0;
  for (const t of rows) {
    if (t.ok === true || t.success === true || t.status === 'success') ok += 1;
    const s = num(t.seconds);
    if (s !== null) { sec += s; secN += 1; }
  }
  const pct = Math.round((100 * ok) / rows.length);
  const avg = secN === 0 ? null : Math.round((sec / secN) * 10) / 10;
  return { count: rows.length, failed: rows.length - ok, success_pct: pct, avg_seconds: avg };
}

function fmtNum(n) {
  if (n === null || n === undefined) return 'n/a';
  if (typeof n === 'number' && Number.isFinite(n)) {
    if (Number.isInteger(n)) return String(n);
    return String(n);
  }
  return 'n/a';
}

module.exports = {
  FAMILIES,
  classify,
  tallyLineEvents,
  countChildStarts,
  tallyRescues,
  fmtNum,
};
