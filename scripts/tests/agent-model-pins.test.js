'use strict';
// Pins the agents/*.md frontmatter `model:` values that dispatch-model-guard
// consults when a dispatch names no model (role file wins over Role defaults).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const AGENTS = path.resolve(__dirname, '..', '..', 'agents');

function frontmatterModel(name) {
  const text = fs.readFileSync(path.join(AGENTS, `${name}.md`), 'utf8');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(m, `${name}.md has frontmatter`);
  const line = m[1].match(/^model:\s*(\S+)/m);
  assert.ok(line, `${name}.md declares a model:`);
  return line[1];
}

test('every agent file declares a model', () => {
  const names = fs.readdirSync(AGENTS).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3));
  assert.ok(names.length >= 10);
  for (const name of names) assert.ok(frontmatterModel(name), name);
});

test('haiku pins: mechanical / read-only worker roles', () => {
  for (const name of ['hands', 'probe', 'test-runner', 'transcript-digest', 'implementer']) {
    assert.equal(frontmatterModel(name), 'haiku', name);
  }
});

test('sonnet-family pins: planner, reviewer, debugger, foreman', () => {
  for (const name of ['planner', 'reviewer', 'debugger', 'foreman', 'foreman-slim', 'case-owner']) {
    assert.match(frontmatterModel(name), /^claude-sonnet-5-6$/, name);
  }
});
