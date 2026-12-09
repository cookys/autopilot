'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { capabilitiesFor, checkNeeds, mergeNeeds } = require('./runner-binary.js');

test('codex measured row: shell and local git, remote git false, network unknown', () => {
  const caps = capabilitiesFor('codex', {});
  assert.equal(caps.row, 'codex');
  assert.equal(caps.shell, true);
  assert.equal(caps.git_local, true);
  assert.equal(caps.git_remote, false);
  assert.equal(caps.network, 'unknown');
  assert.match(String(caps.source), /c16dbd852b|附錄 A/);
  assert.deepEqual(checkNeeds(caps, ['shell', 'git_local', 'network']), []);
  assert.deepEqual(checkNeeds(caps, ['git_remote']), ['git_remote']);
});

test('agy edit-only refuses shell and local git; default agy allows them', () => {
  const edit = capabilitiesFor('agy', { agyEditOnly: true });
  assert.equal(edit.row, 'agy-edit-only');
  assert.equal(edit.shell, false);
  assert.equal(edit.git_local, false);
  assert.equal(edit.git_remote, false);
  assert.deepEqual(checkNeeds(edit, ['shell']), ['shell']);
  const def = capabilitiesFor('agy', {});
  assert.equal(def.row, 'agy');
  assert.equal(def.shell, true);
  assert.equal(def.git_local, true);
  assert.deepEqual(checkNeeds(def, ['shell']), []);
});

test('unmeasured harness cells and unknown runners do not refuse', () => {
  const grok = capabilitiesFor('grok', {});
  assert.equal(grok.shell, 'unknown');
  assert.equal(grok.wrapper_commit, 'unknown');
  assert.deepEqual(checkNeeds(grok, ['shell', 'prefetch', 'tip_verify']), []);
  const other = capabilitiesFor('cursor', {});
  assert.equal(other.row, 'cursor');
  assert.deepEqual(checkNeeds(other, ['shell', 'git_remote']), []);
});

test('mergeNeeds unions flag and brief and rejects reductions', () => {
  const ok = mergeNeeds('git_local', 'shell');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.needs, ['git_local', 'shell']);
  const dash = mergeNeeds('-shell', 'shell');
  assert.equal(dash.ok, false);
  const none = mergeNeeds('none', 'shell');
  assert.equal(none.ok, false);
  const drop = mergeNeeds('git_local', 'shell');
  assert.equal(drop.ok, true);
  assert.ok(drop.needs.includes('shell'));
});
