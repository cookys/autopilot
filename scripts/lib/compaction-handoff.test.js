'use strict';
// compaction-handoff: modelNoteSection 的 store 模式行為（P5 前修復，PM 01M8QFYGTR）。
// (1) store 模式下 seat 解析失敗不再靜默落回舊制手寫檔——那是 compaction 雙注入的來源。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { modelNoteSection } = require('./compaction-handoff.js');

test('modelNoteSection: store 模式 + seat 解析失敗 -> unavailable，不再讀舊制手寫檔', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-compact-'));
  const legacyDir = path.join(d, 'handoff');
  fs.mkdirSync(legacyDir);
  const legacyFile = path.join(legacyDir, 'deadbeef-0000-0000-0000-000000000000.md');
  fs.writeFileSync(legacyFile, '# handoff\nLEGACY-CONTENT-MARKER\n');
  const savedAddr = process.env.AUTOPILOT_FLEET_ADDRESS;
  const savedAddr2 = process.env.FLEET_ADDRESS;
  const savedRoot = process.env.AUTOPILOT_HANDOFF_ROOT;
  delete process.env.AUTOPILOT_FLEET_ADDRESS;
  delete process.env.FLEET_ADDRESS;
  try {
    const out = modelNoteSection({ sessionId: 'deadbeef-0000-0000-0000-000000000000', dirs: { handoff: legacyDir } });
    assert.match(out, /store reader is active but the fleet seat is unresolved/);
    assert.ok(!out.includes('LEGACY-CONTENT-MARKER'), '舊制檔內容不得出現');
  } finally {
    if (savedAddr !== undefined) process.env.AUTOPILOT_FLEET_ADDRESS = savedAddr; else delete process.env.AUTOPILOT_FLEET_ADDRESS;
    if (savedAddr2 !== undefined) process.env.FLEET_ADDRESS = savedAddr2; else delete process.env.FLEET_ADDRESS;
    if (savedRoot !== undefined) process.env.AUTOPILOT_HANDOFF_ROOT = savedRoot; else delete process.env.AUTOPILOT_HANDOFF_ROOT;
  }
});
