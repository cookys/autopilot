'use strict';
// Stage B: per-kind status pairs (D1) and retry on the next cross-family seat. Built-ins only.
const test = require('node:test');
const assert = require('node:assert');
const rr = require('./repair-recheck.js');

const answer = (results) => JSON.stringify({ results });
const seats = [
  { id: 's1', family: 'a', effort: 'low', runner: 'x', model: 'm' },
  { id: 's2', family: 'b', effort: 'medium', runner: 'x', model: 'm' },
];
const familyOf = (seat) => seat.family;
const blockers = [
  { id: 'acc', kind: 'accepted', original: 'o', repair: 'r', repaired: 'x' },
  { id: 'ref', kind: 'refuted', original: 'o', repair: 'r', repaired: 'x' },
];

test('validateAnswer accepts only the kind\'s own pair (negative control: cross-kind is invalid)', () => {
  const kinds = { acc: 'accepted', ref: 'refuted' };
  const ok = rr.validateAnswer(
    { results: [{ id: 'acc', status: 'fixed', reason: 'r' }, { id: 'ref', status: 'refutation_holds', reason: 'r' }] },
    ['acc', 'ref'], kinds);
  assert.strictEqual(ok.ok, true);
  const crossA = rr.validateAnswer(
    { results: [{ id: 'acc', status: 'refutation_holds', reason: 'r' }, { id: 'ref', status: 'refutation_holds', reason: 'r' }] },
    ['acc', 'ref'], kinds);
  assert.strictEqual(crossA.ok, false);
  const crossR = rr.validateAnswer(
    { results: [{ id: 'acc', status: 'fixed', reason: 'r' }, { id: 'ref', status: 'fixed', reason: 'r' }] },
    ['acc', 'ref'], kinds);
  assert.strictEqual(crossR.ok, false);
});

test('validateAnswer without kinds keeps the legacy fixed|not_fixed pair', () => {
  assert.strictEqual(rr.validateAnswer({ results: [{ id: 'a', status: 'fixed', reason: 'r' }] }, ['a']).ok, true);
  assert.strictEqual(rr.validateAnswer({ results: [{ id: 'a', status: 'refutation_holds', reason: 'r' }] }, ['a']).ok, false);
});

test('runRecheck: refutation_fails is a failed run listed separately', async () => {
  const run = await rr.runRecheck({
    kind: 'plan', blockers, seats, implementerFamilies: ['a'], familyOf, nonce: 'n',
    ask: async () => ({ ok: true, text: answer([
      { id: 'acc', status: 'fixed', reason: 'r' }, { id: 'ref', status: 'refutation_fails', reason: 'r' }]) }),
  });
  assert.strictEqual(run.status, 'failed');
  assert.deepStrictEqual(run.refutation_failed_ids, ['ref']);
  assert.deepStrictEqual(run.not_fixed_ids, []);
  assert.strictEqual(rr.recheckBlock(run).refutation_failed_ids[0], 'ref');
});

test('runRecheck: all closed statuses pass', async () => {
  const run = await rr.runRecheck({
    kind: 'plan', blockers, seats, implementerFamilies: ['a'], familyOf, nonce: 'n',
    ask: async () => ({ ok: true, text: answer([
      { id: 'acc', status: 'fixed', reason: 'r' }, { id: 'ref', status: 'refutation_holds', reason: 'r' }]) }),
  });
  assert.strictEqual(run.status, 'passed');
});

test('runRecheck: default one try; maxSeatTries 2 retries invalid/transport on next cross-family seat', async () => {
  const three = [...seats, { id: 's3', family: 'c', effort: 'high', runner: 'x', model: 'm' }];
  const calls = [];
  const ask = async (seat) => {
    calls.push(seat.id);
    return calls.length === 1 ? { ok: true, text: 'garbage' }
      : { ok: true, text: answer([{ id: 'acc', status: 'fixed', reason: 'r' }, { id: 'ref', status: 'refutation_holds', reason: 'r' }]) };
  };
  const single = await rr.runRecheck({ kind: 'plan', blockers, seats: three, implementerFamilies: ['a'], familyOf, nonce: 'n', ask });
  assert.strictEqual(single.status, 'invalid');
  assert.strictEqual(calls.length, 1);
  calls.length = 0;
  const retried = await rr.runRecheck({ kind: 'plan', blockers, seats: three, implementerFamilies: ['a'], familyOf, nonce: 'n', ask, maxSeatTries: 2 });
  assert.strictEqual(retried.status, 'passed');
  assert.deepStrictEqual(calls, ['s2', 's3']);
  const never = await rr.runRecheck({ kind: 'plan', blockers, seats: three, implementerFamilies: ['a'], familyOf, nonce: 'n', maxSeatTries: 2,
    ask: async () => ({ ok: true, text: 'garbage' }) });
  assert.strictEqual(never.status, 'invalid');
});

test('buildPrompt renders originating generation, head, and fix range when supplied and omits them otherwise', () => {
  const withMeta = rr.buildPrompt({
    kind: 'code',
    nonce: 'deadbeef',
    items: [
      { id: 'b1', from_generation: 1, from_head: 'aaa111', fix_range: 'aaa111..ccc333', original: 'claim 1', repair: '', repaired: '+fix1' },
      { id: 'b2', original: 'claim 2', repair: '', repaired: '+fix2' },
    ],
  });
  assert.match(withMeta, /<BLOCKER_deadbeef id="b1">\nORIGINATING GENERATION: g1\nORIGINATING HEAD: aaa111\nFIX RANGE: aaa111\.\.ccc333\n\nORIGINAL CLAIM:/);
  assert.match(withMeta, /<BLOCKER_deadbeef id="b2">\nORIGINAL CLAIM:/);
});
