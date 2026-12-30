'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');

// Engine-model strings that must never appear in an agent body: the dispatch
// order is defined only in scripts/lib/routing-table.json (see
// default-engine-order.test.js for the table itself).
const MODEL_STRINGS = [
  'grok-4.7',
  'gemini-helium',
  'gpt-6.1-terra',
  'claude-sonnet-5-6',
  'MiniMax-M4',
  'k3.2-flash',
  'kimi-for-coding',
  'Claude Sonnet',
];

// Body only: the frontmatter legitimately names a model (e.g.
// model: claude-sonnet-5-6), so the scan starts after the closing ---.
function bodyOf(rel) {
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  assert.ok(m, `${rel} should start with a frontmatter block`);
  return text.slice(m[0].length);
}

function assertContains(body, rel, needles) {
  for (const needle of needles) {
    assert.ok(body.includes(needle), `${rel} body should contain ${JSON.stringify(needle)}`);
  }
}

function assertNoModelStrings(body, rel) {
  for (const s of MODEL_STRINGS) {
    assert.ok(!body.includes(s), `${rel} body must not hardcode engine model ${JSON.stringify(s)}`);
  }
}

test('foreman-slim.md dispatches only via the scripts and points the engine order at routing-table.json, with no hardcoded model names', () => {
  const body = bodyOf('agents/foreman-slim.md');
  assertContains(body, 'agents/foreman-slim.md', [
    'routing-table.json',
    'foreman_order',
    'implementer_order',
    'dispatch.js',
    'resolve-dispatch.sh',
  ]);
  assertNoModelStrings(body, 'agents/foreman-slim.md');
});

test('implementer.md points at routing-table.json implementer_order, with no hardcoded model names', () => {
  const body = bodyOf('agents/implementer.md');
  assertContains(body, 'agents/implementer.md', ['routing-table.json', 'implementer_order']);
  assertNoModelStrings(body, 'agents/implementer.md');
});

test('foreman.md keeps the routing-table.json foreman_order / implementer_order reference', () => {
  const body = bodyOf('agents/foreman.md');
  assertContains(body, 'agents/foreman.md', ['routing-table.json', 'foreman_order', 'implementer_order']);
});
