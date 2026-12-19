'use strict';
// recent-readback: after a compaction, rebuild what the seat missed from the PreCompact snapshot plus `fleet recent`
// (plan fleet-views-resume §1.3). Pure given an injected `fleet(args) -> parsed JSON | null` runner and an optional
// `original(id, ref) -> text | null` lookup (ref = the message's content_ref), so tests use a fake fleet. FYI bodies come back whole (capped FYI_CAP bytes,
// marked truncated); other messages come back as ids only. Every id is returned once and leaves injected_unverified
// for in_context. A hole in the delivery sequence (evicted FYI) is reported even when the cursor still resolves.
//
// `fleet recent --json` shape (fleet recent.rs / recent-record.ts): { member, truncated, messages:[{message_id, seq,
// from, kind, priority, fyi:boolean, delivered_at, receipt, content, content_truncated?, content_ref?, merged?}],
// since_found, before_found, cut, evicted, cursor_evicted, generation, high_water }. FYI is a boolean, not a kind.
// Held originals of merged digests: `fleet recent --held <digest id>`.

const FYI_CAP = 8192;
const MAX_PAGES = 20;

function cutUtf8(str, max) {
  const buf = Buffer.from(String(str == null ? '' : str), 'utf8');
  if (buf.length <= max) return { text: buf.toString('utf8'), truncated: false, bytes: buf.length };
  let cut = max;
  while (cut > 0 && (buf[cut] & 0xC0) === 0x80) cut--;
  return { text: buf.subarray(0, cut).toString('utf8'), truncated: true, bytes: buf.length };
}

function fetchAll(fleet, member, flag, sinceId) {
  const base = ['recent', '--member', member, '--json'];
  const first = flag === 'since' ? (sinceId ? [...base, '--since', sinceId] : base) : [...base, '--unseen'];
  const pages = [];
  let args = first;
  for (let n = 0; n < MAX_PAGES; n++) {
    const p = fleet(args);
    if (!p || !Array.isArray(p.messages)) break;
    pages.push(p);
    if (!p.cut || !p.messages.length) break;
    args = [...first, '--before', p.messages[0].message_id]; // pages list oldest first
  }
  return pages;
}

function ranges(missing) {
  const out = [];
  for (const s of missing) {
    const last = out[out.length - 1];
    if (last && s === last.to + 1) last.to = s; else out.push({ from: s, to: s });
  }
  return out;
}

function readback({ fleet, snapshot, original = () => null, cap = FYI_CAP }) {
  const snap = snapshot || {};
  const member = snap.member;
  const res = { items: [], missing: [], gaps: [], gap_count: 0, evicted: false, cursor_evicted: false, before_lost: false, generation_changed: false, source_error: null };
  const byId = new Map(); // message_id -> entry
  const note = (m, content, complete, ref) => {
    const cur = byId.get(m.message_id) || { id: m.message_id, kind: m.kind, fyi: false, seq: m.seq, content: null, complete: false, ref: null };
    if (m.kind) cur.kind = m.kind;
    if (m.fyi === true) cur.fyi = true;
    if (m.seq != null) cur.seq = m.seq;
    if (ref) cur.ref = ref;
    if (typeof content === 'string' && !cur.complete) { cur.content = content; cur.complete = complete; }
    byId.set(m.message_id, cur);
  };
  for (const u of snap.unread || []) note(u, u.content, true, null); // PreCompact stored the original

  let pages = [];
  try {
    pages = [...fetchAll(fleet, member, 'since', snap.tail_id), ...fetchAll(fleet, member, 'unseen')];
  } catch (e) { res.source_error = String(e && e.message || e); }

  const seen = new Set();
  const merged = [];
  let highWater = 0;
  for (const p of pages) {
    if (p.generation && snap.generation && p.generation !== snap.generation) res.generation_changed = true;
    if (p.cursor_evicted || p.since_found === false) res.cursor_evicted = true;
    if (p.before_found === false) res.before_lost = true;
    if (p.evicted === true) res.evicted = true; // store flag: older messages were dropped (boolean on every page)
    if (typeof p.high_water === 'number') highWater = Math.max(highWater, p.high_water);
    for (const m of p.messages) {
      if (typeof m.seq === 'number') seen.add(m.seq);
      // no ledger hit: recent-store.ts:237-243 keeps the whole body in full_content instead of content_ref
      if (typeof m.full_content === 'string') note(m, m.full_content, true, m.content_ref);
      else note(m, m.content, !m.content_truncated, m.content_ref);
      if (m.merged) merged.push(m.message_id);
    }
  }
  for (const id of merged) { // originals folded into a digest live in the held store
    let h = null;
    try { h = fleet(['recent', '--member', member, '--json', '--held', id]); } catch { h = null; }
    const rows = h && Array.isArray(h.held) ? h.held : []; // {digest_id, held:[{message_id, from, kind, fyi, content, ...}]}
    if (!rows.length) { res.missing.push({ message_id: id, reason: 'original_unavailable' }); continue; }
    for (const m of rows) note(m, typeof m.full_content === 'string' ? m.full_content : m.content, typeof m.full_content === 'string' || !m.content_truncated, m.content_ref);
  }
  if (!res.generation_changed && !res.source_error && typeof snap.high_seq === 'number' && highWater > snap.high_seq) {
    const missing = [];
    for (let s = snap.high_seq + 1; s <= highWater; s++) if (!seen.has(s)) missing.push(s);
    res.gaps = ranges(missing);
    res.gap_count = missing.length;
  }

  for (const e of byId.values()) {
    if (!e.fyi) { res.items.push({ message_id: e.id, kind: e.kind, fyi: false, state: 'in_context' }); continue; }
    let text = e.complete ? e.content : null;
    if (text == null) { try { text = original(e.id, e.ref); } catch { text = null; } }
    if (typeof text !== 'string') { res.missing.push({ message_id: e.id, reason: 'original_unavailable' }); continue; }
    const c = cutUtf8(text, cap);
    res.items.push({ message_id: e.id, kind: e.kind, fyi: true, state: 'in_context', content: c.text, truncated: c.truncated, ...(c.truncated ? { original_bytes: c.bytes } : {}) });
  }
  return res;
}

module.exports = { readback, FYI_CAP, cutUtf8 };
