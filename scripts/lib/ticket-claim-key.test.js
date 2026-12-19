'use strict';
// ticket-claim-key.test.js — unit tests for scripts/lib/ticket-claim-key.js (Fleet-Task
// 01MA5PJR1N1C7CYT0G1AECRHDD). Covers revisionOf's candidate order and the digest formula,
// including the negative controls that prove task.version is never a revision:
//   NC1: a row whose version fields carry free text (spaces) yields "", not the free text.
//   NC2: a row with no revision yields "" (the caller then claims under digestOf).
//   NC3: digestOf equals the formula refill-claim.sh's version verb used before the lib.
// Pure functions: no I/O, no state, no fleet. Run: node --test scripts/lib/ticket-claim-key.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { revisionOf, digestOf } = require('./ticket-claim-key.js');

const TICKET = '01TESTTICKET0000000000000A';

test('revisionOf: task.revision wins over the row-level revision', () => {
  assert.equal(revisionOf({ task: { revision: 'r1' }, revision: 'r2' }), 'r1');
  assert.equal(revisionOf({ revision: 'own' }), 'own');
  assert.equal(revisionOf({ task: {}, revision: 'own' }), 'own');
});

test('NC1: version fields are the admit dedup key, never a revision', () => {
  // The 01MA5PJR defect shape: a free-text version with spaces must not leak into the key.
  assert.equal(revisionOf({ version: 'has space free text', task: { version: 'has space free text' } }), '');
  assert.equal(revisionOf({ version: 'rev-ish' }), '');
});

test('NC2: a row without any revision yields the empty string', () => {
  assert.equal(revisionOf({}), '');
  assert.equal(revisionOf({ revision: '' }), '');
  assert.equal(revisionOf({ task: { revision: '' } }), '');
  assert.equal(revisionOf({ task: null, revision: null }), '');
  assert.equal(revisionOf(null), '');
  assert.equal(revisionOf([]), '');
  assert.equal(revisionOf('string'), '');
});

test('NC3: digestOf is the first 32 hex of sha256(ticket) — the refill-claim formula', () => {
  const expect = crypto.createHash('sha256').update(TICKET).digest('hex').slice(0, 32);
  assert.equal(digestOf(TICKET), expect);
  assert.match(digestOf(TICKET), /^[0-9a-f]{32}$/);
  // The digest is stable per ticket and differs across tickets (a key, not a constant).
  assert.equal(digestOf(TICKET), expect);
  assert.notEqual(digestOf(TICKET), digestOf(TICKET + 'B'));
});