'use strict';
// PM 2026-12-30T08:40Z 分流（單 01MASSMV6GZ231ZP3GB69SF3RZ）：小件/規格清楚
// 走 qwen4-a3b，中等走 27B（qwen_local），只有難的才用 Glimmer（llmgw）。
// a3b 兩次沒過驗收才升 27B 或 Glimmer：size_model_order 的後序即升階序。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const table = JSON.parse(fs.readFileSync(path.join(root, 'scripts/lib/routing-table.json'), 'utf8'));
const order = table.local_first.size_model_order;
const sw = table.local_first.switch_order;

test('S tier: a3b first, escalation then 27B then Glimmer', () => {
  for (const size of ['XS', 'S']) {
    assert.equal(order[size][0], 'qwen4-a3b', size);
    assert.ok(order[size].indexOf('qwen_local') > 0, `${size}: 27B is an escalation, not the default`);
    assert.ok(order[size].indexOf('glimmer-1.5') > order[size].indexOf('qwen_local'), `${size}: Glimmer after 27B`);
  }
});

test('M tier: 27B first, Glimmer escalation only', () => {
  assert.equal(order.M[0], 'qwen_local');
  assert.equal(order.M.includes('qwen4-a3b'), false, 'M never falls onto a3b');
  assert.ok(order.M.indexOf('glimmer-1.5') > 0);
});

test('hard tier: only L/XL default to Glimmer', () => {
  for (const size of ['L', 'XL']) {
    assert.equal(order[size][0], 'glimmer-1.5', size);
    assert.equal(order[size].includes('qwen4-a3b'), false, size);
  }
});

test('switch_order mirrors the divert: S a3b, M 27B, L/XL Glimmer first', () => {
  assert.equal(sw.S[0], 'qwen4_35b_local');
  assert.equal(sw.M[0], 'qwen_local');
  assert.equal(sw.L[0], 'llmgw');
  assert.equal(sw.XL[0], 'llmgw');
  assert.equal(sw.M.includes('qwen4_35b_local'), false);
  assert.equal(sw.L.includes('qwen4_35b_local'), false);
  assert.equal(sw.XL.includes('qwen4_35b_local'), false);
});

test('dispatch-config builtin order resolves the same divert per size', () => {
  const dc = require('../lib/dispatch-config');
  const env = { HOME: process.env.HOME };
  assert.equal(dc.orderForSize({ env, size: 'S', poolDoc: {} }).order[0], 'qwen4-a3b');
  assert.equal(dc.orderForSize({ env, size: 'M', poolDoc: {} }).order[0], 'qwen_local');
  assert.equal(dc.orderForSize({ env, size: 'L', poolDoc: {} }).order[0], 'glimmer-1.5');
  assert.equal(dc.orderForSize({ env, size: 'XL', poolDoc: {} }).order[0], 'glimmer-1.5');
});
