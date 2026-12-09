'use strict';
require('../scripts/lib/test-git-env');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

// Mirrors the finding-id derivation in scripts/hetero-review-loop.js (handleCollect)
// so we can verify both distinct-body and identical-body collision handling.
function deriveFindingIds(seatId, findings) {
  const seenFindingIds = new Set();
  return findings.map((f) => {
    const selfId = typeof f.id === 'string' && f.id.trim() ? f.id.trim() : '';
    let id = selfId;
    if (!id) {
      const bodyText = (typeof f.text === 'string' ? f.text : (typeof f.body === 'string' ? f.body : ''))
        .trim()
        .replace(/\s+/g, ' ');
      const baseId = crypto
        .createHash('sha256')
        .update(`${seatId}|${f.class}|${(f.class_sites || []).join(',')}|${bodyText}`, 'utf8')
        .digest('hex');
      id = baseId;
      let suffix = 2;
      while (seenFindingIds.has(id)) {
        id = `${baseId}-${suffix}`;
        suffix += 1;
      }
    }
    seenFindingIds.add(id);
    return id;
  });
}

test('two findings with same class and class_sites get distinct ids', () => {
  const findings = [
    {
      class: 'nack-ownership-race',
      class_sites: ['src/nack.js:42'],
      severity: 'Major',
      text: 'nack-error-steals-origin: error path steals origin ownership',
    },
    {
      class: 'nack-ownership-race',
      class_sites: ['src/nack.js:42'],
      severity: 'Major',
      text: 'nack-no-row-split: missing row split on concurrent nack',
    },
  ];

  const ids = deriveFindingIds('astra', findings);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
});

test('two identical findings with same class, class_sites, and text get distinct suffixed ids', () => {
  const findings = [
    {
      class: 'nack-ownership-race',
      class_sites: ['src/nack.js:42'],
      severity: 'Major',
      text: 'duplicate body',
    },
    {
      class: 'nack-ownership-race',
      class_sites: ['src/nack.js:42'],
      severity: 'Major',
      text: 'duplicate body',
    },
  ];

  const ids = deriveFindingIds('astra', findings);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(ids[1], `${ids[0]}-2`);
});
