'use strict';
// Stop budget: owner-question-guard on a hung fleet. A turn with no operator question never reads fleet;
// a turn with one stays inside its cap and still blocks (state unknown keeps the due escape closed).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'owner-question-guard.js');

function run(t, text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oq-hung-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'fleet'), '#!/usr/bin/env bash\nsleep 30\n', { mode: 0o755 });
  const tp = path.join(root, 't.jsonl');
  fs.writeFileSync(tp, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }),
  ].join('\n') + '\n');
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: root, AUTOPILOT_LIVE_DIR: path.join(root, 'live'),
    CLAUDE_CODE_SESSION_ID: 'sess-hung', FLEET_BIN: path.join(bin, 'fleet'),
    AUTOPILOT_REPLY_LANGUAGE: 'off', AUTOPILOT_CONFIG_FILE: path.join(root, 'none.json'),
  };
  const t0 = Date.now();
  const r = spawnSync('node', [HOOK], { input: JSON.stringify({ transcript_path: tp, session_id: 'sess-hung', cwd: root }), env, encoding: 'utf8', timeout: 10000 });
  return { ms: Date.now() - t0, out: r.stdout.trim() };
}

test('no-question turn with a hung fleet allows fast and never reads fleet', (t) => {
  const { ms, out } = run(t, '已完成修正，測試全綠。');
  assert.equal(out, '');
  assert.ok(ms < 300, `took ${ms} ms`);
});

test('question turn with a hung fleet finishes inside its cap and still blocks', (t) => {
  const { ms, out } = run(t, '請問你要選 A 還是 B？ fleet task 01ABCDEFGHJKMNPQRSTVWXYZ12 --due 2099-01-01');
  assert.ok(ms < 2500, `took ${ms} ms`);
  assert.match(out, /"decision":"block"/);
});
