#!/usr/bin/env node
'use strict';
// pm-waive-receipt tests — the PostToolUse server receipt of a waive accept (PM ruling A).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const G = require('../scripts/lib/g6-fleet-fields.js');

const SRC = path.resolve(__dirname, 'pm-waive-receipt.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pwr-'));
const A = '01M8NBBPZ1E5H01C4AD0X41TD6';

function postRun(log, toolInput, toolResponse) {
  return spawnSync(process.execPath, [SRC], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse', tool_name: 'mcp__fleet__task_accept',
      tool_input: toolInput, tool_response: toolResponse,
    }),
    encoding: 'utf8', timeout: 5000,
    env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_HOOK_LOG: log },
  });
}
const rows = (log) => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

test('a successful response without a follow-up id warns and writes waive_followup_missing', () => {
  const log = path.join(TMP, 'post-missing.jsonl');
  const r = postRun(log, { task_id: A, waive: ['4:PM 裁定 A'] }, { content: [{ type: 'text', text: 'accepted' }] });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /後續單號/);
  const row = rows(log).find((x) => x.rule === 'waive_followup_missing');
  assert.ok(row, JSON.stringify(rows(log)));
  assert.equal(row.hook, 'pm-terminal-call-guard');
  assert.equal(row.decision, 'allow');
  assert.equal(row.task_id, A);
  assert.deepEqual(row.waived, [4]);
});

test('a response naming the follow-up id audits it and stays silent; the accepted id itself does not count', () => {
  const log = path.join(TMP, 'post-found.jsonl');
  const followup = G.fakeId(9);
  const r = postRun(log, { task_id: A, waive: ['4:PM 裁定 A'] }, `accepted ${A}，後續 ${followup}`);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  const row = rows(log).find((x) => x.rule === 'waive_followup');
  assert.ok(row, JSON.stringify(rows(log)));
  assert.equal(row.followup, followup);
  assert.equal(row.task_id, A);
  assert.deepEqual(row.waived, [4]);
});

test('a failed response, a non-waive accept and garbage input write nothing', () => {
  const log = path.join(TMP, 'post-none.jsonl');
  postRun(log, { task_id: A, waive: ['4:x'] }, { is_error: true, content: 'x' });
  postRun(log, { task_id: A, waive: ['4:x'] }, { exit_code: 1, content: 'x' });
  postRun(log, { task_id: A }, 'ok');
  postRun(log, { task_id: A, waive: [] }, 'ok');
  assert.ok(!fs.existsSync(log), 'no audit rows expected');
  const r = spawnSync(process.execPath, [SRC], { input: 'not json', encoding: 'utf8', env: { PATH: process.env.PATH, HOME: TMP } });
  assert.equal(r.status, 0);
});

test('negative control: a mutant that drops the follow-up branch warns on a receipt the real hook accepts', () => {
  const log = path.join(TMP, 'post-mutant.jsonl');
  const src = fs.readFileSync(SRC, 'utf8');
  const from = "if (followup) audit('waive_followup',";
  assert.ok(src.includes(from));
  // kept next to the source so its relative requires still resolve
  const file = path.join(__dirname, `.mut-waive-receipt-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, "if (false) audit('waive_followup',"));
  const followup = G.fakeId(9);
  const payload = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'mcp__fleet__task_accept',
    tool_input: { task_id: A, waive: ['4:PM 裁定 A'] }, tool_response: `accepted，後續 ${followup}` });
  const real = spawnSync(process.execPath, [SRC], {
    input: payload, encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_HOOK_LOG: log },
  });
  assert.equal(real.status, 0);
  assert.equal(real.stderr, '');
  assert.ok(rows(log).some((x) => x.rule === 'waive_followup' && x.followup === followup));
  const mutant = spawnSync(process.execPath, [file], {
    input: payload, encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_HOOK_LOG: log },
  });
  assert.equal(mutant.status, 0);
  assert.match(mutant.stderr, /後續單號/);
  assert.ok(rows(log).some((x) => x.rule === 'waive_followup_missing'), 'the mutant treats a found receipt as missing');
  fs.rmSync(file, { force: true });
});
