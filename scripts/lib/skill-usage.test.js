#!/usr/bin/env node
'use strict';
// skill_usage/1 writer + its host (hooks/audit-log.js). Tempdir and a sandbox HOME only; never the real state dir.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const S = require('./skill-usage.js');
const { mkTestTmp } = require('./test-tmp');

const mk = () => mkTestTmp('skillusage-');
const TASK = '01M9BD3C4R8MSM7APD6ZWPYW6W';
const payload = (over) => Object.assign({ hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_input: { skill: 'autopilot:dev-flow' }, session_id: 'sess-1' }, over || {});
const NOW = Date.UTC(2026, 11, 9, 8, 30, 0);

test('Skill call writes one row in skill-usage-YYYY-MM.jsonl with the six fields', () => {
  const dir = mk();
  const env = { AUTOPILOT_STATE_DIR: dir, FLEET_ADDRESS: 'ns/cour/seat-a', AUTOPILOT_FLEET_TASK: TASK, AUTOPILOT_IDENTITY_CACHE: '0' };
  const r = S.onPostToolUse(payload(), { env, now: NOW, host: 'h1' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(path.basename(r.file), 'skill-usage-2026-12.jsonl');
  const row = JSON.parse(fs.readFileSync(r.file, 'utf8').trim());
  assert.deepStrictEqual(row, { schema: 'skill_usage/1', ts: '2026-12-09T08:30:00.000Z', seat: 'ns/cour/seat-a', host: 'h1', skill: 'autopilot:dev-flow', session_id: 'sess-1', task_id: TASK });
});

test('task_id and seat that cannot be found are null, not guessed', () => {
  const dir = mk();
  const env = { AUTOPILOT_STATE_DIR: dir, AUTOPILOT_IDENTITY_CACHE: '0' };
  const r = S.onPostToolUse(payload(), { env, now: NOW, host: 'h1' });
  const row = JSON.parse(fs.readFileSync(r.file, 'utf8').trim());
  assert.strictEqual(row.task_id, null);
  assert.strictEqual(row.seat, null);
  const bad = S.onPostToolUse(payload(), { env: Object.assign({}, env, { AUTOPILOT_FLEET_TASK: 'not-a-ulid' }), now: NOW, host: 'h1' });
  assert.strictEqual(JSON.parse(fs.readFileSync(bad.file, 'utf8').trim().split('\n')[1]).task_id, null);
});

test('negative: a tool other than Skill writes nothing', () => {
  const dir = mk();
  const env = { AUTOPILOT_STATE_DIR: dir };
  for (const tool of ['Bash', 'Read', 'Task', 'mcp__fleet__send', undefined]) {
    const r = S.onPostToolUse(payload({ tool_name: tool }), { env, now: NOW });
    assert.strictEqual(r.ok, false);
  }
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('negative: a Skill call without a skill name writes nothing; AUTOPILOT_SKILL_USAGE=off writes nothing', () => {
  const dir = mk();
  assert.strictEqual(S.onPostToolUse(payload({ tool_input: {} }), { env: { AUTOPILOT_STATE_DIR: dir }, now: NOW }).ok, false);
  assert.strictEqual(S.onPostToolUse(payload(), { env: { AUTOPILOT_STATE_DIR: dir, AUTOPILOT_SKILL_USAGE: 'off' }, now: NOW }).ok, false);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('negative: an unwritable state dir never throws', () => {
  const dir = mk();
  const notDir = path.join(dir, 'file');
  fs.writeFileSync(notDir, '');
  const r = S.onPostToolUse(payload(), { env: { AUTOPILOT_STATE_DIR: path.join(notDir, 'sub') }, now: NOW });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /write_failed/);
});

// Hook host: audit-log.js is spawned with a sandbox HOME; the Skill row lands, a failing write leaves exit and stdout unchanged.
function runAuditLog(pl, extraEnv) {
  const home = mk();
  const env = Object.assign({}, process.env, { HOME: home, XDG_STATE_HOME: path.join(home, 'xs'), XDG_RUNTIME_DIR: '', AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', AUTOPILOT_AWAITING_OWNER: '0', AUTOPILOT_AGENT_ACTIVITY: '0', AUTOPILOT_STUCK_HAND_MINUTES: '0', AUTOPILOT_IDENTITY_CACHE: '0' });
  delete env.FLEET_ADDRESS; delete env.AUTOPILOT_FLEET_ADDRESS; delete env.AUTOPILOT_FLEET_TASK; delete env.AUTOPILOT_UPSTREAM_TASK_ID; delete env.AUTOPILOT_SKILL_USAGE;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'hooks', 'audit-log.js')], { input: JSON.stringify(pl), env, encoding: 'utf8', cwd: home });
}

test('audit-log host: a Skill PostToolUse appends a row', () => {
  const dir = mk();
  const r = runAuditLog(payload(), { AUTOPILOT_STATE_DIR: dir, AUTOPILOT_FLEET_TASK: TASK });
  assert.strictEqual(r.status, 0, r.stderr);
  const files = fs.readdirSync(dir).filter((n) => n.startsWith('skill-usage-'));
  assert.strictEqual(files.length, 1);
  const row = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8').trim());
  assert.strictEqual(row.skill, 'autopilot:dev-flow');
  assert.strictEqual(row.task_id, TASK);
});

test('audit-log host negative: a non-Skill tool writes no row', () => {
  const dir = mk();
  const r = runAuditLog(payload({ tool_name: 'Read', tool_input: { file_path: '/x' } }), { AUTOPILOT_STATE_DIR: dir });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.startsWith('skill-usage-')), []);
});

test('audit-log host negative: a failing write leaves exit code and stdout as without the leg', () => {
  const dir = mk();
  const notDir = path.join(dir, 'file');
  fs.writeFileSync(notDir, '');
  const bad = runAuditLog(payload(), { AUTOPILOT_STATE_DIR: path.join(notDir, 'sub') });
  const off = runAuditLog(payload(), { AUTOPILOT_STATE_DIR: dir, AUTOPILOT_SKILL_USAGE: 'off' });
  assert.strictEqual(bad.status, 0);
  assert.strictEqual(bad.status, off.status);
  assert.strictEqual(bad.stdout, off.stdout);
  assert.doesNotMatch(bad.stderr, /Error|at .*\.js:\d+/);
});
