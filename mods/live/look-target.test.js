'use strict';

// mods/live/look-target.test.js — parseLookTarget (mods/live/model.ts) and cleanLookTarget
// (src/status/decision-input.js) consume one canonical implementation (src/status/look-target.js ->
// generated mods/core/look-target.ts via mods/live/gen-look-target.js; live re-exports core).

const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanLookTarget } = require('../../src/status/decision-input.js');
const { cleanLookTarget: canonicalClean, LOOK_TARGET_CONTROL } = require('../../src/status/look-target.js');
const { CONTROL: CARD_NOTICE_CONTROL } = require('../../scripts/lib/card-notice.js');
const { checkSync, checkCodexMirrors, render, readCanonical } = require('./gen-look-target.js');

const cases = [
  null,
  'path',
  [],
  Object.assign([], { kind: 'path', path: 'src/a.ts' }),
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

test('mods/core/look-target.ts matches generated output of src/status/look-target.js (and fails on drift)', () => {
  const res = checkSync();
  assert.equal(res.ok, true, 'mods/core/look-target.ts drifted from src/status/look-target.js');
  // Negative control: any rule change in one copy without regenerating fails the sync check.
  const drifted = res.expected.replace('>= 1', '>= 0');
  assert.notEqual(drifted, res.expected);
  assert.equal(checkSync(drifted).ok, false, 'drift between canonical and generated copy must fail');
  assert.equal(render(readCanonical()), res.expected);
});

test('decision-input and live model both consume the canonical cleaner, and Codex mirrors are byte-identical', async () => {
  assert.equal(cleanLookTarget, canonicalClean);
  assert.equal(LOOK_TARGET_CONTROL.source, CARD_NOTICE_CONTROL.source);
  assert.equal(LOOK_TARGET_CONTROL.flags, CARD_NOTICE_CONTROL.flags);
  assert.deepEqual(checkCodexMirrors(), []);
  const { parseLookTarget } = await import('./model.ts');
  const { cleanLookTarget: modCleanLookTarget } = await import('./look-target.ts');
  const { cleanLookTarget: coreCleanLookTarget } = await import('../core/look-target.ts');
  assert.equal(parseLookTarget, modCleanLookTarget);
  assert.equal(modCleanLookTarget, coreCleanLookTarget);
});

test('parseLookTarget matches cleanLookTarget on the same inputs', async () => {
  const { parseLookTarget } = await import('./model.ts');
  for (const raw of cases) {
    assert.deepEqual(parseLookTarget(raw), cleanLookTarget(raw), JSON.stringify(raw));
  }
});
