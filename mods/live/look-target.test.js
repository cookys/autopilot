'use strict';

// mods/live/look-target.test.js — parseLookTarget (mods/live/model.ts) and cleanLookTarget
// (src/status/decision-input.js) take the same inputs to the same result. A mod cannot require
// the CommonJS cleaner, so the two copies stay and this test is the lock.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { cleanLookTarget } = require('../../src/status/decision-input.js');

const cases = [
  null,
  'path',
  { kind: 'path', path: '  src/a.ts  ', start: 2, end: 4 },
  { kind: 'path', path: '   ', start: 1 },
  { kind: 'path', path: '', start: 1 },
  { kind: 'path', path: 'a\nb' },
  { kind: 'path', path: 'a\u001b[31m' },
  { kind: 'path', path: 'a\u2028b', start: 0, end: 1.5, tail: true },
  { kind: 'path', path: 'src/a.ts', start: 3, end: 1, tail: false },
  { kind: 'path', path: 'src/a.ts', tail: true },
  { kind: 'diff', args: ['HEAD~1', ' -- ', 'x\n', 1, 'ok'] },
  { kind: 'diff', args: [] },
  { kind: 'other', path: 'src/a.ts' },
];

test('parseLookTarget matches cleanLookTarget on the same inputs', async () => {
  const { parseLookTarget } = await import(path.join(__dirname, 'model.ts'));
  for (const raw of cases) {
    assert.deepEqual(parseLookTarget(raw), cleanLookTarget(raw), JSON.stringify(raw));
  }
});
