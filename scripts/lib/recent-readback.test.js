/**
 * recent-readback: post-compaction re-read of fleet FYI messages (plan fleet-views-resume §1.3, §6 row 1A 補讀).
 * The fleet CLI is a FAKE shaped like the real `fleet recent --json`; ids and addresses are fake.
 * Run: node --test scripts/lib/recent-readback.test.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { readback, FYI_CAP } = require('./recent-readback.js');

const MEMBER = 'ns/courier/member';
const ID = (i) => `01FAKEMSG0000000000000${String(i).padStart(4, '0')}`;
const msg = (seq, o = {}) => ({ message_id: ID(seq), seq, kind: o.kind || 'chat', fyi: !!o.fyi, content: o.content || `FAKE body ${seq}`, ...(o.truncated ? { content_truncated: true, content_ref: { source: 'recent_ids.content', member: MEMBER, message_id: ID(seq) } } : {}), ...(o.merged ? { merged: true } : {}) });

// Fake `fleet recent`: args -> JSON page. `pages` is keyed by the --before id ('' for the first page).
function fakeFleet(pagesByCall, calls = []) {
  return (args) => {
    calls.push(args.join(' '));
    const b = args.indexOf('--before');
    const key = `${args.includes('--unseen') ? 'unseen' : 'since'}:${b < 0 ? '' : args[b + 1]}`;
    const p = pagesByCall[key];
    return p === undefined ? null : p;
  };
}
const page = (messages, o = {}) => ({ messages, since_found: true, before_found: true, cursor_evicted: false, cut: false, evicted: false, generation: 'g1', high_water: Math.max(...messages.map((m) => m.seq), 0), ...o });

test('cross-page read FYI and the tail FYI move injected_unverified -> in_context, original text once each', () => {
  const tail = msg(10, { fyi: true, content: 'TAIL FYI ORIGINAL' });
  const snapshot = { member: MEMBER, tail_id: ID(10), generation: 'g1', high_seq: 10, unread: [{ message_id: ID(10), kind: 'chat', fyi: true, state: 'injected_unverified', content: 'TAIL FYI ORIGINAL' }] };
  const readFyi = msg(7, { fyi: true, content: 'READ FYI ON PAGE 2' });
  const calls = [];
  const fleet = fakeFleet({
    'since:': page([tail, msg(11), msg(12)], { cut: true }),
    ['since:' + ID(10)]: page([readFyi, msg(8)], { cut: false }),
    'unseen:': page([tail]),
  }, calls);
  const r = readback({ fleet, snapshot });
  const fyi = r.items.filter((i) => i.fyi);
  assert.deepEqual(fyi.map((i) => i.message_id).sort(), [ID(7), ID(10)]);
  for (const i of fyi) assert.equal(i.state, 'in_context');
  assert.equal(fyi.find((i) => i.message_id === ID(7)).content, 'READ FYI ON PAGE 2');
  assert.equal(fyi.find((i) => i.message_id === ID(10)).content, 'TAIL FYI ORIGINAL');
  assert.equal(r.items.filter((i) => i.message_id === ID(10)).length, 1, 'tail appears in snapshot, since page and unseen but is returned once');
  assert.ok(calls.some((c) => c.includes('--since ' + ID(10))));
  assert.ok(calls.some((c) => c.includes('--before')));
});

test('49 unanswered non-FYI + read FYI + chat: the cursor still reports the evicted FYI gap', () => {
  const snapshot = { member: MEMBER, tail_id: ID(10), generation: 'g1', high_seq: 10, unread: [] };
  const rows = [];
  for (let s = 12; s <= 60; s++) rows.push(msg(s, { kind: 'dispatch', fyi: s === 30 }));
  // seq 11 was evicted between the snapshot and now, the cursor (seq 10) is gone too
  const fleet = fakeFleet({ 'since:': page(rows, { since_found: true, cursor_evicted: false, high_water: 60 }), 'unseen:': page([]) });
  const r = readback({ fleet, snapshot });
  assert.deepEqual(r.gaps, [{ from: 11, to: 11 }]);
  assert.equal(r.gap_count, 1);
  assert.ok(r.items.some((i) => i.message_id === ID(30) && i.fyi && i.state === 'in_context'));
  assert.equal(r.items.filter((i) => !i.fyi).every((i) => i.content === undefined), true, 'non-FYI carry no body');
});

test('cursor evicted in the same generation reports the gap and reads the current page; a new generation rebuilds', () => {
  const snapshot = { member: MEMBER, tail_id: ID(10), generation: 'g1', high_seq: 10, unread: [] };
  const evicted = page([msg(20, { fyi: true })], { since_found: false, cursor_evicted: true, high_water: 20 });
  const r = readback({ fleet: fakeFleet({ 'since:': evicted, 'unseen:': page([]) }), snapshot });
  assert.equal(r.cursor_evicted, true);
  assert.deepEqual(r.gaps, [{ from: 11, to: 19 }]);
  const gen = readback({ fleet: fakeFleet({ 'since:': { ...evicted, generation: 'g2' }, 'unseen:': page([]) }), snapshot });
  assert.equal(gen.generation_changed, true);
  assert.deepEqual(gen.gaps, [], 'no seq comparison across generations');
  assert.equal(gen.items.length, 1);
});

test('a 9KB FYI is cut at 8192 bytes and marked truncated', () => {
  assert.equal(FYI_CAP, 8192);
  const big = 'x'.repeat(9 * 1024);
  const snapshot = { member: MEMBER, tail_id: ID(1), generation: 'g1', high_seq: 1, unread: [] };
  const fleet = fakeFleet({ 'since:': page([msg(2, { fyi: true, content: big })], { high_water: 2 }), 'unseen:': page([]) });
  const [it] = readback({ fleet, snapshot }).items;
  assert.equal(Buffer.byteLength(it.content), 8192);
  assert.equal(it.truncated, true);
  assert.equal(it.original_bytes, 9216);
});

test('a fleet-truncated FYI with no original is reported missing; with an original it is completed', () => {
  const snapshot = { member: MEMBER, tail_id: ID(1), generation: 'g1', high_seq: 1, unread: [] };
  const fleet = fakeFleet({ 'since:': page([msg(2, { fyi: true, truncated: true, content: 'cut…' })], { high_water: 2 }), 'unseen:': page([]) });
  const lost = readback({ fleet, snapshot, original: () => null });
  assert.deepEqual(lost.missing, [{ message_id: ID(2), reason: 'original_unavailable' }]);
  assert.equal(lost.items.length, 0);
  const found = readback({ fleet, snapshot, original: (id) => (id === ID(2) ? 'FULL ORIGINAL' : null) });
  assert.equal(found.items[0].content, 'FULL ORIGINAL');
  assert.deepEqual(found.missing, []);
});

test('an unreachable fleet reports a missing source instead of throwing', () => {
  const snapshot = { member: MEMBER, tail_id: ID(1), generation: 'g1', high_seq: 1, unread: [{ message_id: ID(1), fyi: true, state: 'injected_unverified', content: 'SNAP' }] };
  const r = readback({ fleet: () => { throw new Error('courier down'); }, snapshot });
  assert.equal(r.source_error, 'courier down');
  assert.equal(r.items[0].content, 'SNAP');
  assert.equal(r.items[0].state, 'in_context');
});

test('a truncated FYI is completed from content_ref via original(id, ref); merged digest originals come from --held', () => {
  const snapshot = { member: MEMBER, tail_id: ID(1), generation: 'g1', high_seq: 1, unread: [] };
  const refs = [];
  const base = { 'since:': page([msg(2, { fyi: true, truncated: true, content: 'cut…' })], { high_water: 2 }), 'unseen:': page([]) };
  const r = readback({ fleet: fakeFleet(base), snapshot, original: (id, ref) => { refs.push(ref); return 'FULL'; } });
  assert.equal(r.items[0].content, 'FULL');
  assert.deepEqual(refs[0], { source: 'recent_ids.content', member: MEMBER, message_id: ID(2) });
  const calls = [];
  const held = fakeFleet({ ...base, 'since:': page([msg(5, { merged: true })], { high_water: 5 }) }, calls);
  const wrapped = (args) => (args.includes('--held') ? { digest_id: ID(5), held: [{ message_id: ID(4), from: 'ns/courier/other', kind: 'chat', fyi: true, held_at: '2026-12-19T00:00:00Z', content: 'HELD ORIGINAL' }] } : held(args));
  const r2 = readback({ fleet: wrapped, snapshot });
  assert.ok(r2.items.some((i) => i.message_id === ID(4) && i.fyi && i.content === 'HELD ORIGINAL'));
});

test('evicted counts and before_found=false are surfaced', () => {
  const snapshot = { member: MEMBER, tail_id: ID(1), generation: 'g1', high_seq: 1, unread: [] };
  const r = readback({ fleet: fakeFleet({ 'since:': page([msg(2)], { evicted: true, before_found: false }), 'unseen:': page([]) }), snapshot });
  assert.equal(r.evicted, true);
  assert.equal(r.before_lost, true);
});

test('held originals: empty or missing held[] reports the digest id as original_unavailable; evicted=false stays false', () => {
  const snapshot = { member: MEMBER, tail_id: ID(1), generation: 'g1', high_seq: 1, unread: [] };
  const base = { 'since:': page([msg(5, { merged: true })], { high_water: 5 }), 'unseen:': page([]) };
  const inner = fakeFleet(base);
  for (const held of [{ digest_id: ID(5), held: [] }, { digest_id: ID(5) }, null]) {
    const r = readback({ fleet: (a) => (a.includes('--held') ? held : inner(a)), snapshot });
    assert.deepEqual(r.missing, [{ message_id: ID(5), reason: 'original_unavailable' }]);
    assert.equal(r.evicted, false);
  }
});

test('a truncated FYI with no ledger ref keeps its body in full_content: used whole (cut at cap), not original_unavailable', () => {
  const snapshot = { member: MEMBER, tail_id: ID(1), generation: 'g1', high_seq: 1, unread: [] };
  const full = 'F'.repeat(FYI_CAP + 100);
  const m = { message_id: ID(2), seq: 2, kind: 'chat', fyi: true, content: 'F'.repeat(FYI_CAP), content_truncated: true, full_content: full };
  const r = readback({ fleet: fakeFleet({ 'since:': page([m], { high_water: 2 }), 'unseen:': page([]) }), snapshot });
  assert.deepEqual(r.missing, []);
  assert.equal(r.items[0].content.length, FYI_CAP);
  assert.equal(r.items[0].truncated, true);
  assert.equal(r.items[0].original_bytes, FYI_CAP + 100);
  const small = { ...m, message_id: ID(3), seq: 3, content: 'cut', full_content: 'whole body' };
  const r2 = readback({ fleet: fakeFleet({ 'since:': page([small], { high_water: 3 }), 'unseen:': page([]) }), snapshot });
  assert.equal(r2.items[0].content, 'whole body');
  assert.equal(r2.items[0].truncated, false);
});
