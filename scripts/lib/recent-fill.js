'use strict';
// recent-fill: PreCompact snapshot + post-compaction refill for fleet-views-resume 1A.
// Pure given an injected runner(args) -> parsed `fleet recent --json` page, and
// loadOriginal(id) -> string | null. This module never spawns, never reads env, never
// touches HOME. Snapshot path is always a caller argument.
//
// `fleet recent --json` (1F): { member, truncated, messages:[{message_id, from, kind,
// priority, fyi, task_id, delivered_at, receipt, content, sub, answered,
// content_truncated, seq}], since_found, before_found, cut, evicted, cursor_evicted,
// generation, high_water }.
//
// API:
//   saveSnapshot({ page, path }) -> snapshot  (atomic write, mode 0600)
//   loadSnapshot(path) -> snapshot
//   fill({ snapshot, runner, loadOriginal, path?, persist? }) -> { items, gaps, stats }
//   commitInjected({ path, items }) -> snapshot
// Returned originals are marked injected_unverified only when persist is not false
// (default true). SessionStart passes persist:false and calls commitInjected only
// after the refill text is actually present in additionalContext. fill skips ids
// already injected_unverified or in_context so a retry does not re-emit them.
// The next saveSnapshot promotes injected_unverified to in_context.

const fs = require('node:fs');
const path = require('node:path');

const FYI_CAP = 8192;
const MAX_PAGES = 32;
const LIMIT_LINE = (n) => `限制：原文 ${n} 位元組，只取前 8192`;

function isUnread(m) {
  if (!m || typeof m !== 'object') return false;
  if (m.answered === false) return true;
  const r = m.receipt;
  if (r === 'unread' || r === false) return true;
  if (r && typeof r === 'object' && (r.read === false || r.status === 'unread' || r.state === 'unread')) return true;
  return false;
}

function cutUtf8(str, max) {
  const buf = Buffer.from(String(str == null ? '' : str), 'utf8');
  if (buf.length <= max) return { text: buf.toString('utf8'), truncated: false, bytes: buf.length };
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true, bytes: buf.length };
}

function atomicWrite(file, obj) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function loadSnapshot(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readPrior(file) {
  try {
    return loadSnapshot(file);
  } catch {
    return null;
  }
}

function promoteIds(prior) {
  const ids = {};
  const src = prior && prior.ids && typeof prior.ids === 'object' ? prior.ids : {};
  for (const [id, state] of Object.entries(src)) {
    ids[id] = state === 'injected_unverified' ? 'in_context' : state;
  }
  return ids;
}

function saveSnapshot({ page, path: file }) {
  if (!file) throw new Error('saveSnapshot requires path');
  const p = page && typeof page === 'object' ? page : {};
  const messages = Array.isArray(p.messages) ? p.messages : [];
  const prior = readPrior(file);
  const ids = promoteIds(prior);
  let highSeq = 0;
  const unread = [];
  for (const m of messages) {
    if (!m || !m.message_id) continue;
    if (typeof m.seq === 'number' && m.seq > highSeq) highSeq = m.seq;
    if (isUnread(m)) {
      unread.push({
        message_id: m.message_id,
        seq: m.seq,
        fyi: !!m.fyi,
        content: typeof m.content === 'string' ? m.content : '',
        answered: m.answered,
        receipt: m.receipt,
        content_truncated: !!m.content_truncated,
      });
    }
  }
  const tail = messages.length ? messages[messages.length - 1] : null;
  const snap = {
    path: file,
    member: p.member || (prior && prior.member) || null,
    tail_id: tail && tail.message_id ? tail.message_id : null,
    generation: p.generation != null ? p.generation : null,
    high_seq: highSeq,
    unread,
    ids,
  };
  atomicWrite(file, snap);
  return snap;
}

function pageNeedsMore(p) {
  return !!(p && (p.cut === true || p.truncated === true));
}

function deadlineExceeded(deadlineAt) {
  return typeof deadlineAt === 'number' && Date.now() >= deadlineAt;
}

function fetchRoute(runner, member, route, sinceId, maxPages, stats, gaps, deadlineAt) {
  const base = ['recent', '--member', member, '--json'];
  const first = route === 'since'
    ? (sinceId ? [...base, '--since', sinceId] : base)
    : [...base, '--unseen'];
  const pages = [];
  let args = first;
  for (let n = 0; n < maxPages; n += 1) {
    if (deadlineExceeded(deadlineAt)) {
      gaps.push({ kind: '來源缺口', reason: 'recent-fill total timeout' });
      break;
    }
    let p;
    try {
      p = runner(args);
    } catch (e) {
      gaps.push({ kind: '來源缺口', reason: String(e && e.message || e) });
      break;
    }
    stats.pages += 1;
    if (!p || !Array.isArray(p.messages)) break;
    pages.push(p);
    if (!pageNeedsMore(p) || !p.messages.length) break;
    const oldest = p.messages[0] && p.messages[0].message_id;
    if (!oldest) break;
    args = [...first, '--before', oldest];
    if (n === maxPages - 1 && pageNeedsMore(p)) {
      gaps.push({ kind: '翻頁上限', reason: `${route} exceeded ${maxPages} pages` });
    }
  }
  if (pages.length === maxPages) {
    const last = pages[pages.length - 1];
    if (pageNeedsMore(last) && !gaps.some((g) => g.kind === '翻頁上限' && String(g.reason || '').startsWith(route))) {
      gaps.push({ kind: '翻頁上限', reason: `${route} exceeded ${maxPages} pages` });
    }
  }
  return pages;
}

function resolveContent(m, loadOriginal, gaps) {
  if (m.content_truncated) {
    let orig = null;
    try { orig = typeof loadOriginal === 'function' ? loadOriginal(m.message_id) : null; } catch { orig = null; }
    if (typeof orig !== 'string' || orig.length === 0) {
      gaps.push({ kind: '該 ID 缺口', id: m.message_id, reason: 'original unavailable' });
      return null;
    }
    return orig;
  }
  return typeof m.content === 'string' ? m.content : '';
}

function applyFyiCap(content, fyi) {
  if (!fyi) return { content, limited: false };
  const cut = cutUtf8(content, FYI_CAP);
  if (!cut.truncated) return { content: cut.text, limited: false };
  return { content: `${cut.text}\n${LIMIT_LINE(cut.bytes)}`, limited: true };
}

function commitInjected({ path: file, items }) {
  if (!file) throw new Error('commitInjected requires path');
  const snap = readPrior(file) || {};
  const nextIds = { ...(snap.ids && typeof snap.ids === 'object' ? snap.ids : {}) };
  for (const it of items || []) {
    if (it && it.message_id) nextIds[it.message_id] = 'injected_unverified';
  }
  const nextSnap = { ...snap, path: file, ids: nextIds };
  atomicWrite(file, nextSnap);
  return nextSnap;
}

function fill({ snapshot, runner, loadOriginal, path: file, maxPages = MAX_PAGES, persist = true, deadlineMs }) {
  const deadlineAt = typeof deadlineMs === 'number' && deadlineMs >= 0 ? Date.now() + deadlineMs : null;
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const member = snap.member;
  const gaps = [];
  const stats = { pages: 0, cursor_evicted: false, generation_changed: false, since_pages: 0, unseen_pages: 0 };
  const byId = new Map();

  const consider = (m, fromSnapshot) => {
    if (!m || !m.message_id) return;
    const prev = byId.get(m.message_id) || {};
    const incomingComplete = typeof m.content === 'string' && m.content_truncated !== true;
    const keepPrevComplete = prev.content_truncated === false && typeof prev.content === 'string';
    byId.set(m.message_id, {
      message_id: m.message_id,
      seq: m.seq != null ? m.seq : prev.seq,
      fyi: !!(m.fyi || prev.fyi),
      content: incomingComplete || (fromSnapshot && typeof m.content === 'string')
        ? m.content
        : (keepPrevComplete ? prev.content : (typeof m.content === 'string' ? m.content : prev.content)),
      content_truncated: incomingComplete ? false : !!(m.content_truncated || prev.content_truncated),
      fromSnapshot: !!(fromSnapshot || prev.fromSnapshot),
    });
  };

  for (const u of snap.unread || []) consider(u, true);

  let sincePages = [];
  try {
    sincePages = fetchRoute(runner, member, 'since', snap.tail_id, maxPages, stats, gaps, deadlineAt);
    stats.since_pages = sincePages.length;
  } catch (e) {
    gaps.push({ kind: '來源缺口', reason: String(e && e.message || e) });
  }
  let unseenPages = [];
  try {
    unseenPages = fetchRoute(runner, member, 'unseen', null, maxPages, stats, gaps, deadlineAt);
    stats.unseen_pages = unseenPages.length;
  } catch (e) {
    gaps.push({ kind: '來源缺口', reason: String(e && e.message || e) });
  }
  const pages = [...sincePages, ...unseenPages];

  let highWater = typeof snap.high_seq === 'number' ? snap.high_seq : 0;
  const seenSeq = new Set();
  for (const p of pages) {
    if (p.generation && snap.generation && p.generation !== snap.generation) stats.generation_changed = true;
    if (p.cursor_evicted === true) stats.cursor_evicted = true;
    if (typeof p.high_water === 'number') highWater = Math.max(highWater, p.high_water);
    for (const m of p.messages) {
      if (typeof m.seq === 'number') seenSeq.add(m.seq);
    }
  }

  if (stats.generation_changed) {
    gaps.push({ kind: '重建', reason: 'generation changed' });
  } else if (stats.cursor_evicted) {
    gaps.push({ kind: '淘汰缺口', reason: 'cursor_evicted' });
  } else if (typeof snap.high_seq === 'number' && highWater > snap.high_seq) {
    const missing = [];
    for (let s = snap.high_seq + 1; s <= highWater; s += 1) {
      if (!seenSeq.has(s)) missing.push(s);
    }
    if (missing.length) gaps.push({ kind: 'FYI 淘汰缺口', reason: `missing seq ${missing[0]}-${missing[missing.length - 1]}` });
  }

  const minSeq = (stats.cursor_evicted || stats.generation_changed) && typeof snap.high_seq === 'number'
    ? snap.high_seq
    : null;

  for (const p of pages) {
    for (const m of p.messages) {
      if (minSeq != null && typeof m.seq === 'number' && m.seq <= minSeq) continue;
      consider(m, false);
    }
  }

  const inContext = snap.ids && typeof snap.ids === 'object' ? snap.ids : {};
  const items = [];
  for (const e of byId.values()) {
    if (inContext[e.message_id] === 'in_context' || inContext[e.message_id] === 'injected_unverified') continue;
    const raw = resolveContent(e, loadOriginal, gaps);
    if (raw == null) continue;
    const capped = applyFyiCap(raw, e.fyi);
    items.push({
      message_id: e.message_id,
      content: capped.content,
      state: 'injected_unverified',
      limited: capped.limited,
    });
  }

  const dest = file || snap.path;
  if (dest && persist !== false) {
    const nextIds = { ...inContext };
    for (const it of items) nextIds[it.message_id] = 'injected_unverified';
    const nextSnap = { ...snap, path: dest, ids: nextIds };
    atomicWrite(dest, nextSnap);
  }

  return { items, gaps, stats };
}

module.exports = { saveSnapshot, fill, loadSnapshot, commitInjected, FYI_CAP, MAX_PAGES, cutUtf8 };
