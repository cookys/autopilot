'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { dedupeCompactDecisionCards } = require('../session-start.js');

const SHARED = 'd-aaaabbbb';
const ONLY_CARD = 'd-ccccdddd';
const CONTEXT = `base\nOpen decision cards (2): ${SHARED}, ${ONLY_CARD}\nAnswered, not dispatched yet (1): ${SHARED}\n`;

test('compact: an id already in the resume block is dropped from the card lines', () => {
  const resume = `\n<fleet-pm-resume>\ncard ${SHARED} is open\n</fleet-pm-resume>`;
  const out = dedupeCompactDecisionCards(CONTEXT, resume, 'compact');
  assert.match(out, new RegExp(`Open decision cards \\(1\\): ${ONLY_CARD}`));
  assert.doesNotMatch(out, new RegExp(`Open decision cards \\(2\\)`));
  assert.doesNotMatch(out, /Answered, not dispatched yet/);
  const combined = out + resume;
  assert.equal(combined.split(SHARED).length - 1, 1);
});

test('an id that appears only on the card lines is kept', () => {
  const out = dedupeCompactDecisionCards(CONTEXT, '\n<fleet-pm-resume>\nnone\n</fleet-pm-resume>', 'compact');
  assert.equal(out, CONTEXT);
});

test('a non-compact source leaves overlapping ids in the card lines', () => {
  const resume = `\ncard ${SHARED}\n`;
  const out = dedupeCompactDecisionCards(CONTEXT, resume, 'startup');
  assert.equal(out, CONTEXT);
});
