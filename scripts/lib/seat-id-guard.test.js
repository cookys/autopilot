'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { isSafeSeatId } = require(path.join(__dirname, 'seat-id-guard.js'));

test('accepts ordinary valid ids: letters, digits, underscore, dash, single dot, a.b', () => {
  assert.strictEqual(isSafeSeatId('SeatId'), true);
  assert.strictEqual(isSafeSeatId('0123456789'), true);
  assert.strictEqual(isSafeSeatId('my_seat_id'), true);
  assert.strictEqual(isSafeSeatId('my-seat-id'), true);
  assert.strictEqual(isSafeSeatId('.'), true);
  assert.strictEqual(isSafeSeatId('a.b'), true);
});

test('accepts ids of length exactly 1 and exactly 64', () => {
  assert.strictEqual(isSafeSeatId('a'), true);
  assert.strictEqual(isSafeSeatId('x'.repeat(64)), true);
});

test('rejects empty string and id of length 65', () => {
  assert.strictEqual(isSafeSeatId(''), false);
  assert.strictEqual(isSafeSeatId('x'.repeat(65)), false);
});

test('rejects slash, space, colon, newline, and non-ASCII letter', () => {
  assert.strictEqual(isSafeSeatId('a/b'), false);
  assert.strictEqual(isSafeSeatId('a b'), false);
  assert.strictEqual(isSafeSeatId('a:b'), false);
  assert.strictEqual(isSafeSeatId('a\nb'), false);
  assert.strictEqual(isSafeSeatId('é'), false);
});

test('rejects two dots in a row at the start, middle, and end', () => {
  assert.strictEqual(isSafeSeatId('..abc'), false);
  assert.strictEqual(isSafeSeatId('a..b'), false);
  assert.strictEqual(isSafeSeatId('abc..'), false);
});
