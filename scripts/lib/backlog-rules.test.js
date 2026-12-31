'use strict';
// Unit tests for the pure helpers of scripts/lib/backlog-rules.js: parseEffortValue, realCalendarDate,
// daysAgo. Run: node --test scripts/lib/backlog-rules.test.js
// No file path: parseEffortValue always gets its sizes as an argument, so loadSizes (the default
// read of references/stage-graph.json) is never reached here.
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('./backlog-rules.js');

const SIZES = ['XS', 'S', 'M'];

// ---- parseEffortValue -------------------------------------------------------------------------------

test('parseEffortValue: a bare size is not urgent', () => {
  assert.deepStrictEqual(R.parseEffortValue('S', SIZES), { size: 'S', urgent: false });
  assert.deepStrictEqual(R.parseEffortValue('XS', SIZES), { size: 'XS', urgent: false });
  assert.deepStrictEqual(R.parseEffortValue('M', SIZES), { size: 'M', urgent: false });
});

test('parseEffortValue: `!` or `急` after the size is urgent', () => {
  assert.deepStrictEqual(R.parseEffortValue('S!', SIZES), { size: 'S', urgent: true });
  assert.deepStrictEqual(R.parseEffortValue('S急', SIZES), { size: 'S', urgent: true });
  assert.deepStrictEqual(R.parseEffortValue('M!', SIZES), { size: 'M', urgent: true });
  assert.deepStrictEqual(R.parseEffortValue('XS急', SIZES), { size: 'XS', urgent: true });
});

test('parseEffortValue: the suffix goes after the size, once', () => {
  // Before the size, doubled, or attached to nothing: no match.
  assert.strictEqual(R.parseEffortValue('!S', SIZES), null);
  assert.strictEqual(R.parseEffortValue('急S', SIZES), null);
  assert.strictEqual(R.parseEffortValue('S!!', SIZES), null);
  assert.strictEqual(R.parseEffortValue('S!急', SIZES), null);
  assert.strictEqual(R.parseEffortValue('!', SIZES), null);
  assert.strictEqual(R.parseEffortValue('急', SIZES), null);
});

test('parseEffortValue: unknown size, wrong case, other text -> null', () => {
  // XL is a real size in references/stage-graph.json, but not in the list passed here.
  assert.strictEqual(R.parseEffortValue('XL', SIZES), null);
  assert.strictEqual(R.parseEffortValue('XL!', SIZES), null);
  assert.strictEqual(R.parseEffortValue('s', SIZES), null);
  assert.strictEqual(R.parseEffortValue('s!', SIZES), null);
  assert.strictEqual(R.parseEffortValue('ss', SIZES), null);
  assert.strictEqual(R.parseEffortValue('S?', SIZES), null);
  assert.strictEqual(R.parseEffortValue('H', SIZES), null);
  assert.strictEqual(R.parseEffortValue('Fix', SIZES), null);
  assert.strictEqual(R.parseEffortValue('', SIZES), null);
  assert.strictEqual(R.parseEffortValue(null, SIZES), null);
  assert.strictEqual(R.parseEffortValue(undefined, SIZES), null);
});

test('parseEffortValue: leading and trailing whitespace is trimmed first', () => {
  assert.deepStrictEqual(R.parseEffortValue('  S  ', SIZES), { size: 'S', urgent: false });
  assert.deepStrictEqual(R.parseEffortValue('\tS!\n', SIZES), { size: 'S', urgent: true });
  assert.deepStrictEqual(R.parseEffortValue(' S急 ', SIZES), { size: 'S', urgent: true });
  // Trimmed, so blank is just an empty value.
  assert.strictEqual(R.parseEffortValue('   ', SIZES), null);
  // The trim is of the whole value: a gap between the size and its suffix is not closed.
  assert.strictEqual(R.parseEffortValue('S !', SIZES), null);
});

test('parseEffortValue: the list is the argument, not the default file read', () => {
  // T9 is not a size in references/stage-graph.json: it can only match through the argument.
  const SENTINEL = ['T9'];
  assert.deepStrictEqual(R.parseEffortValue('T9', SENTINEL), { size: 'T9', urgent: false });
  assert.deepStrictEqual(R.parseEffortValue('T9急', SENTINEL), { size: 'T9', urgent: true });
  assert.strictEqual(R.parseEffortValue('S', SENTINEL), null);
  // An empty list matches nothing; it does not fall back to the file.
  assert.strictEqual(R.parseEffortValue('S', []), null);
});

// ---- realCalendarDate -------------------------------------------------------------------------------

test('realCalendarDate: a real YYYY-MM-DD day is true', () => {
  assert.strictEqual(R.realCalendarDate('2026-02-28'), true);
  assert.strictEqual(R.realCalendarDate('2026-12-31'), true);
  assert.strictEqual(R.realCalendarDate('2026-01-01'), true);
  assert.strictEqual(R.realCalendarDate('2024-02-29'), true);
});

test('realCalendarDate: a day the calendar does not have is false', () => {
  assert.strictEqual(R.realCalendarDate('2026-02-30'), false);
  assert.strictEqual(R.realCalendarDate('2026-02-29'), false);
  assert.strictEqual(R.realCalendarDate('1900-02-29'), false);
  assert.strictEqual(R.realCalendarDate('2026-04-31'), false);
  assert.strictEqual(R.realCalendarDate('2026-13-01'), false);
  assert.strictEqual(R.realCalendarDate('2026-00-10'), false);
  assert.strictEqual(R.realCalendarDate('2026-12-32'), false);
  assert.strictEqual(R.realCalendarDate('2026-12-00'), false);
});

test('realCalendarDate: anything but the plain YYYY-MM-DD shape is false', () => {
  assert.strictEqual(R.realCalendarDate('not-a-date'), false);
  assert.strictEqual(R.realCalendarDate('2026/01/01'), false);
  assert.strictEqual(R.realCalendarDate('2026-01-01T00:00:00Z'), false);
  assert.strictEqual(R.realCalendarDate('2026-1-1'), false);
  assert.strictEqual(R.realCalendarDate('26-01-01'), false);
  // The contract is exact: no trim, no time, no trailing text.
  assert.strictEqual(R.realCalendarDate(' 2026-01-01'), false);
  assert.strictEqual(R.realCalendarDate('2026-01-01 '), false);
  assert.strictEqual(R.realCalendarDate('2026-01-01x'), false);
  assert.strictEqual(R.realCalendarDate('x2026-01-01'), false);
  assert.strictEqual(R.realCalendarDate('date:2026-01-01'), false);
  assert.strictEqual(R.realCalendarDate(''), false);
  assert.strictEqual(R.realCalendarDate(null), false);
  assert.strictEqual(R.realCalendarDate(undefined), false);
});

// ---- daysAgo ------------------------------------------------------------------------------------------

const DAY = 86400000;
const NOON = Date.UTC(2026, 11, 31, 12); // 2026-12-31T12:00:00Z

test('daysAgo: whole days between the date and now, with a fixed now', () => {
  assert.strictEqual(R.daysAgo('2026-12-30', NOON), 1);
  assert.strictEqual(R.daysAgo('2026-12-31', NOON), 0);
  assert.strictEqual(R.daysAgo('2026-12-26', NOON), 5);
  // Across a month end and a year end.
  assert.strictEqual(R.daysAgo('2026-11-30', NOON), 31);
  assert.strictEqual(R.daysAgo('2025-12-31', NOON), 365);
});

test('daysAgo: the date is read as midnight UTC and the fraction of a day is floored', () => {
  const MIDNIGHT = Date.UTC(2026, 11, 31);
  assert.strictEqual(R.daysAgo('2026-12-31', MIDNIGHT), 0);
  assert.strictEqual(R.daysAgo('2026-12-31', MIDNIGHT + DAY - 1), 0);
  assert.strictEqual(R.daysAgo('2026-12-31', MIDNIGHT + DAY), 1);
  assert.strictEqual(R.daysAgo('2026-12-31', MIDNIGHT + 2 * DAY + 1), 2);
});

test('daysAgo: a date Date.parse cannot read is 0, not null', () => {
  // The function returns 0 for an unparseable value (backlog-rules.js: `if (Number.isNaN(t)) return 0;`).
  assert.strictEqual(R.daysAgo('not-a-date', NOON), 0);
  assert.strictEqual(R.daysAgo('2026/12/30', NOON), 0);
  assert.strictEqual(R.daysAgo('', NOON), 0);
  assert.strictEqual(R.daysAgo(null, NOON), 0);
  assert.strictEqual(R.daysAgo(undefined, NOON), 0);
});
