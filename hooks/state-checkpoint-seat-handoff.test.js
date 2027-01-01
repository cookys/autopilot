'use strict';
require('../scripts/lib/test-tmp').isolateTmp('scsh-');

require('../scripts/lib/test-git-env');
/**
 * PreCompact writes the seat store: a new `precompact` handoff with the previous model section carried.
 * Run: node --test hooks/state-checkpoint-seat-handoff.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const store = require('../scripts/lib/handoff-store.js');

const CHECKPOINT = path.join(__dirname, 'state-checkpoint.js');
const SEAT = 'sbx--claude';

function run(extra) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seatck-'));
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'fleet'), '#!/bin/sh\nexit 1\n', { mode: 0o755 }); // never the real fleet
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, AUTOPILOT_HANDOFF_ROOT: path.join(home, 'handoff'), FLEET_ADDRESS: `ns/host/${SEAT}`, AUTOPILOT_HANDOFF_SOURCE_TIMEOUT_MS: '1000' };
  store.commit({ seat: SEAT, trigger: 'manual', env, build: () => ({ text: '---\nmodel_note: present\n---\n\n## 模型段\nkeep-this-note\n', has_model_note: true }) });
  const r = spawnSync(process.execPath, [CHECKPOINT], { env, cwd: home, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreCompact', session_id: 'sbx-1', cwd: home, trigger: 'auto', ...extra }) });
  assert.strictEqual(r.status, 0, r.stderr);
  const dir = store.seatDir(SEAT, env);
  const latest = store.readPointer(dir, 'LATEST');
  return { latest, text: fs.readFileSync(path.join(dir, latest), 'utf8') };
}

test('PreCompact writes a precompact handoff carrying the previous model section', () => {
  const { latest, text } = run({});
  assert.match(latest, /^000002-.*-precompact\.md$/);
  assert.match(text, /model_note: carried/);
  assert.match(text, /## 機械段/);
  assert.match(text, /keep-this-note/);
});

test('a subagent compaction leaves the seat store alone', () => {
  assert.match(run({ agent_id: 'a1' }).latest, /^000001-/);
});
