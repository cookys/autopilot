'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateG6 } = require('./convergence-readout.js');

const inventory = { defaultOn: ['a'], optIn: ['b'], modErrors: [] };
const baseline = { entry_docs: { 'CLAUDE.md': { est_tokens: 10 } }, session_start_static: { default: { est_tokens: 5 } }, skills_descriptions: { est_tokens: 3 } };
const policy = { hook_limit: 2, startup_estimated_tokens_limit: 18, hooks: { a: { owner: 'seat', review_date: '2027-01-01' }, b: { owner: 'seat', review_date: '2027-01-01' } } };

test('G6 counts unassigned hooks and detects budget and date regressions', () => {
  const good = evaluateG6(inventory, baseline, policy, '2026-12-13');
  assert.equal(good.missing, 0);
  assert.equal(good.ok, true);
  assert.equal(evaluateG6(inventory, baseline, { ...policy, hooks: { a: policy.hooks.a } }, '2026-12-13').missing, 1);
  assert.equal(evaluateG6(inventory, baseline, { ...policy, hook_limit: 1 }, '2026-12-13').ok, false);
  assert.equal(evaluateG6(inventory, baseline, { ...policy, startup_estimated_tokens_limit: 17 }, '2026-12-13').ok, false);
  assert.equal(evaluateG6(inventory, baseline, { ...policy, hooks: { ...policy.hooks, b: { owner: '', review_date: '' } } }, '2026-12-13').missing, 1);
  assert.equal(evaluateG6(inventory, baseline, policy, '2027-01-02').overdue, 2);
});
