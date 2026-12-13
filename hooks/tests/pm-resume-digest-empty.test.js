#!/usr/bin/env node
'use strict';
// The compact digest drops sections with no cards (fleet prints COUNTS fyi=0 rows and empty headers) and
// counts same-name sections once. Negative control: the pre-fix digestResume printed every empty section.
const assert = require('assert');
const { digestResume } = require('../lib/pm-resume.js');

const row = (s, n) => `  ${s} ${'x'.repeat(n)}`;
const fleetOut = [
  'HANDOFF', 'OVERFLOW',
  ...Array.from({ length: 19 }, () => 'COUNTS fyi=0'),
  'COUNTS fyi=1', row('01M9AAAAAAAAAAAAAAAAAAAAAA', 60),
  'RESOURCES', ...Array.from({ length: 12 }, (_, i) => row(`ORPHAN gpu-${i}`, 80)),
  'IN_FLIGHT 01M9BBBBBBBBBBBBBBBBBBBBBB',
].join('\n');

{
  const maxChars = 800;
  const dig = digestResume(fleetOut, { maxChars });
  assert(!/ 0 張|^0 列已省略/m.test(dig), `empty sections must be dropped (max ${maxChars}):\n${dig}`);
  assert((dig.match(/^COUNTS /gm) || []).length <= 1, `COUNTS at most once (max ${maxChars}):\n${dig}`);
  assert(/^RESOURCES/m.test(dig), `populated section stays (max ${maxChars}):\n${dig}`);
  assert(/^IN_FLIGHT/m.test(dig), `IN_FLIGHT header stays even with no card rows (max ${maxChars}):\n${dig}`);
}
// Over the cap (many populated sections): the summary counts merged cards and skips empty ones.
const many = [
  ...Array.from({ length: 10 }, () => 'COUNTS fyi=0'),
  'IN_FLIGHT 01M9CCCCCCCCCCCCCCCCCCCCCC',
  'RESOURCES', row('a', 5), 'RESOURCES', row('b', 5),
  ...Array.from({ length: 30 }, (_, i) => [`SEC_${String.fromCharCode(65 + (i % 26))}${i >= 26 ? "_X" : ""}`, row('card', 10)]).flat(),
  ...Array.from({ length: 10 }, () => 'COUNTS fyi=0'),
].join('\n');
const over = digestResume(many, { maxChars: 380 });
assert(/ 1 張/.test(over), `summary path taken:\n${over}`);
assert(!/ 0 張/.test(over), `summary drops empty sections:\n${over}`);
assert.strictEqual((over.match(/^RESOURCES /gm) || []).length, 1, `same-name sections merge:\n${over}`);
assert(/^RESOURCES 2 張/m.test(over), `merged count:\n${over}`);
assert(/01M9CCCCCCCCCCCCCCCCCCCCCC/.test(over), `header-only IN_FLIGHT keeps its ID over the cap:\n${over}`);
console.log('PASS: pm-resume-digest-empty.test.js');
