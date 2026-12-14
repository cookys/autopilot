'use strict';
// PM 01M9JHFRVH: two restore gaps. (1) a resume block whose task categories are all 0 but RESOURCES lists orphan
// pids was read as "lists work", so the open-task section became a pointer to an empty block. (2) when the latest
// handoff had no model section, the earlier one the reader carried over was cut down to "本席未交模型段".
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const h = require(path.join(__dirname, '..', '..', 'scripts', 'lib', 'compaction-handoff.js'));

const EMPTY_RESUME = [
  '<fleet-pm-resume seat="pm--claude" role="pm">',
  'HANDOFF 0 張', 'COUNTS 0 張', 'BALL 0 張', 'RESUME 0 張',
  'RESOURCES 2 張',
  '  ORPHAN host/gpu/GPU-04011d38-806a-6114-d874-0d8411b627ed pid 89687 無租約 3d',
  '</fleet-pm-resume>',
].join('\n');

test('RESOURCES and ORPHAN rows alone are not a work list', () => {
  assert.strictEqual(h.resumeListsWork(EMPTY_RESUME), false);
});

test('negative control: a real task category still counts', () => {
  assert.strictEqual(h.resumeListsWork(`${EMPTY_RESUME}\nBALL 1 張\n  01M9JHFRVH2Z3RQKEZKVPE9P39 running x`), true);
});

test('a carried model section survives the no-model shrink', () => {
  const text = '<seat-handoff seat="pm--claude" source="compact">⚠ 本席未交模型段\n以下模型段是較舊的一份（序號 659，2026-12-12T01:00:00Z），不是這次交的\n## 意圖\n做 X</seat-handoff>';
  assert.strictEqual(h.shrinkNoModelNote(text), text);
});

test('negative control: no model section anywhere still shrinks to one line', () => {
  const text = '<seat-handoff seat="pm--claude" source="compact">⚠ 本席未交模型段\n其他機械段</seat-handoff>';
  assert.strictEqual(h.shrinkNoModelNote(text), '<seat-handoff seat="pm--claude" source="compact">本席未交模型段</seat-handoff>');
});
