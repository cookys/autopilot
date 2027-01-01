#!/usr/bin/env node
'use strict';
// execution-channel.js: the "existing marker" predicate the hub applies to the rows it counts
// (Fleet-Task 01MB00HT0CS4ETQY28QCA86QNG r2, condition 2). Two positive titles — the prefixes
// dispatch-hetero.sh already gives its channels — one ordinary work ticket, and the missing /
// non-string title rows that must never read as a channel.
const test = require('node:test');
const assert = require('assert');
const { isExecutionChannelTask } = require('./execution-channel.js');

test('the two execution-channel title prefixes are channels', () => {
  // The offload child: dispatch-hetero.sh opens it with --parent and titles it "hetero offload: <branch>".
  assert.strictEqual(isExecutionChannelTask({ title: 'hetero offload: feat/offload-ok' }), true);
  // The ctl-gate child: opened with --root new and titled "hetero ctl gate: <branch>".
  assert.strictEqual(isExecutionChannelTask({ title: 'hetero ctl gate: feat/walk-two' }), true);
  // A row may carry more fields (state, id, ...); only the title decides.
  assert.strictEqual(isExecutionChannelTask({ id: '01M0FF40ADTESTTASK0000000A', state: 'running', title: 'hetero offload: x' }), true);
  assert.strictEqual(isExecutionChannelTask({ title: 'hetero ctl gate: <branch>' }), true);
});

test('an ordinary work ticket is not a channel', () => {
  assert.strictEqual(isExecutionChannelTask({ title: 'Fix the login form' }), false);
  assert.strictEqual(isExecutionChannelTask({ title: 'hetero offload review helper' }), false, 'the prefix must be the marker, not a word in the title');
  assert.strictEqual(isExecutionChannelTask({ title: 'run a hetero offload: check' }), false, 'only a title STARTING with the marker is a channel');
  assert.strictEqual(isExecutionChannelTask({ title: 'Hetero offload: feat/caps' }), false, 'the marker is case-sensitive as written by the rail');
});

test('a missing or non-string title is not a channel', () => {
  assert.strictEqual(isExecutionChannelTask({}), false);
  assert.strictEqual(isExecutionChannelTask({ title: '' }), false);
  assert.strictEqual(isExecutionChannelTask({ title: 42 }), false);
  assert.strictEqual(isExecutionChannelTask({ title: null }), false);
  assert.strictEqual(isExecutionChannelTask(null), false);
  assert.strictEqual(isExecutionChannelTask(undefined), false);
  assert.strictEqual(isExecutionChannelTask('hetero offload: feat/x'), false);
  assert.strictEqual(isExecutionChannelTask([]), false);
});
