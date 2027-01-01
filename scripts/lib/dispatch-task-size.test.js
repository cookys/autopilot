'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { parsePayload, sizeFromDoc } = require('./dispatch-task-size');

const pretty = JSON.stringify({ task_id: '01MB5T3JKXD0ECQ6XB0R6RP4X1', size: 'M', comments: [] }, null, 2);

test('parsePayload: clean pretty-printed JSON', () => {
  assert.equal(parsePayload(pretty).size, 'M');
});

test('parsePayload: courierd warning line before the JSON', () => {
  const out = 'fleet-courierd: warning: hub.toml: unknown config key `broker_cmd` ignored\n' + pretty;
  assert.equal(parsePayload(out).size, 'M');
});

test('parsePayload: courierd warning line after the JSON', () => {
  const out = pretty + '\nfleet-courierd: warning: deprecated: [seat_ops] clear_allow is ignored';
  assert.equal(parsePayload(out).size, 'M');
});

test('parsePayload: single-line JSON after other output', () => {
  assert.equal(parsePayload('some log line\n{"task_id":"x","size":"S"}').size, 'S');
});

test('parsePayload: garbage only returns null', () => {
  assert.equal(parsePayload('fleet-courierd: warning: nothing else'), null);
  assert.equal(parsePayload(''), null);
});

test('sizeFromDoc: top-level size wins over a nested one', () => {
  assert.equal(sizeFromDoc({ size: 'L', payload: { size: 'XS' } }), 'L');
});

test('sizeFromDoc: nested size is the fallback, invalid values are not stated', () => {
  assert.equal(sizeFromDoc({ payload: { size: 'm' } }), 'M');
  assert.equal(sizeFromDoc({ size: 'huge' }), '');
  assert.equal(sizeFromDoc({ id: '01ABC' }), '');
});
