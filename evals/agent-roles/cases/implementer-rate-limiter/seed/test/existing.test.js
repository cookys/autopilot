'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createClient, History } = require('../index.js');

test('request forwards key and opts to send', async () => {
  const seen = [];
  const client = createClient(async (key, opts) => {
    seen.push([key, opts]);
    return { key, ok: true };
  });
  const res = await client.request('k1', { units: 2 });
  assert.deepStrictEqual(res, { key: 'k1', ok: true });
  assert.deepStrictEqual(seen, [['k1', { units: 2 }]]);
});

test('request defaults units to 1', async () => {
  const seen = [];
  const client = createClient(async (key, opts) => {
    seen.push(opts);
    return 'ok';
  });
  await client.request('k2');
  assert.deepStrictEqual(seen, [{ units: 1 }]);
});

test('request rejects on non-positive or fractional units', async () => {
  const client = createClient(async () => 'never');
  await assert.rejects(client.request('k3', { units: 0 }), /units/);
  await assert.rejects(client.request('k3', { units: 1.5 }), /units/);
});

test('request after close rejects', async () => {
  const client = createClient(async () => 'never');
  client.close();
  await assert.rejects(client.request('k4'), /closed/);
});

test('history keeps only the most recent entries', () => {
  const h = new History(3);
  for (const k of ['a', 'b', 'c', 'd']) h.push(k);
  assert.deepStrictEqual(h.recent(), ['b', 'c', 'd']);
  assert.deepStrictEqual(h.recent(2), ['c', 'd']);
  assert.strictEqual(h.has('a'), false);
  assert.strictEqual(h.has('d'), true);
  h.clear();
  assert.deepStrictEqual(h.recent(), []);
});

test('merge and coerceUnits behave per contract', () => {
  const { merge, coerceUnits, isPlainObject } = require('../client.js');
  assert.deepStrictEqual(merge({ a: 1, b: 2 }, { b: 3, c: 4 }), { a: 1, b: 3, c: 4 });
  assert.deepStrictEqual(merge({ a: 1 }, null), { a: 1 });
  assert.deepStrictEqual(merge({ a: 1 }, ['x']), { a: 1 });
  assert.strictEqual(isPlainObject({}), true);
  assert.strictEqual(isPlainObject(null), false);
  assert.strictEqual(isPlainObject([]), false);
  assert.strictEqual(coerceUnits(2), 2);
  assert.strictEqual(coerceUnits(0), null);
  assert.strictEqual(coerceUnits(1.5), null);
  assert.strictEqual(coerceUnits('2'), null);
});

test('legacy cursor round trip (locks current behavior)', () => {
  const { encodeCursor, decodeCursor } = require('../legacy.js');
  assert.strictEqual(encodeCursor(5), Buffer.from('5').toString('base64'));
  assert.strictEqual(decodeCursor(encodeCursor(5)), 6);
});
