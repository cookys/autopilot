/**
 * Tests for subagent-self-cap.js (PostToolUse *, default-on). Black-box: spawns the real
 * hook with a sandboxed HOME and live dir; plus unit coverage of the exported pure
 * usageFromLines() (the cacheReadSum / ctx computation reused for before/after sizing).
 *
 * Run: node hooks/subagent-self-cap.test.js
 */
'use strict';

// Tests never write the real state dir or the real hook log.
process.env.AUTOPILOT_HOOK_LOG = process.env.AUTOPILOT_HOOK_LOG || 'off';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, 'subagent-self-cap.js');
const { usageFromLines } = require(HOOK);

// Every temp dir this file makes is removed when the test process exits (also after
// failed assertions); BL-0140.
const madeDirs = [];
process.on('exit', () => {
  for (const d of madeDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
});
function mkTmp(base, prefix) {
  const d = fs.mkdtempSync(path.join(base, prefix));
  madeDirs.push(d);
  return d;
}
function shmTmp(prefix) {
  const base = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
  return mkTmp(base, prefix);
}

function freshEnv(extra = {}) {
  const home = mkTmp(os.tmpdir(), 'selfcap-home-');
  const liveDir = shmTmp('selfcap-live-');
  madeDirs.push(home, liveDir);
  return {
    HOME: home,
    AUTOPILOT_LIVE_DIR: liveDir,
    ...extra,
  };
}

function usageRow(input, cacheRead, cacheCreation) {
  return { type: 'assistant', message: { usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreation } } };
}

// Writes <dir>/<sid>/subagents/agent-<agentId>.jsonl and the (parent) transcript file;
// returns the payload transcript_path (the parent transcript, as a depth-0 payload carries).
function agentTranscript(dir, sid, agentId, rows) {
  const subDir = path.join(dir, sid, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, `agent-${agentId}.jsonl`), rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
  const main = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(main, JSON.stringify({ type: 'user', message: { content: 'parent' } }) + '\n');
  return main;
}

function runHook(stdinObj, env) {
  return spawnSync('node', [HOOK], {
    input: typeof stdinObj === 'string' ? stdinObj : JSON.stringify(stdinObj),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function payload(transcriptPath, extra = {}) {
  return {
    tool_name: 'Bash',
    hook_event_name: 'PostToolUse',
    session_id: 'cap-sess',
    transcript_path: transcriptPath,
    agent_id: 'agentA',
    tool_input: { command: 'ls' },
    ...extra,
  };
}

// 8.5M cache_read total, last usage ctx 501k: breaches BOTH defaults.
const OVER_CAP_ROWS = [usageRow(1000, 4_000_000, 0), usageRow(1000, 4_000_000, 0), usageRow(1000, 500_000, 0)];

test('red: cache_read sum 8.5M with agent_id exits 2 and stderr names the cap', () => {
  const env = freshEnv();
  const dir = mkTmp(os.tmpdir(), 'selfcap-t-');
  const tp = agentTranscript(dir, 'cap-sess', 'agentA', OVER_CAP_ROWS);
  const r = runHook(payload(tp), env);
  assert.equal(r.status, 2, `status=${r.status} stderr=${r.stderr}`);
  assert.match(r.stderr, /上限/);
  assert.match(r.stderr, /交接報告/);
});

test('red: ctx 260k exits 2 (default ceiling 250k)', () => {
  const env = freshEnv();
  const dir = mkTmp(os.tmpdir(), 'selfcap-t-');
  const rows = [usageRow(10_000, 100_000, 150_000)]; // cache_read 100k < 8M, ctx 260k
  const tp = agentTranscript(dir, 'cap-sess-ctx', 'agentB', rows);
  const r = runHook(payload(tp, { agent_id: 'agentB', session_id: 'cap-sess-ctx' }), env);
  assert.equal(r.status, 2, `status=${r.status} stderr=${r.stderr}`);
  assert.match(r.stderr, /上限/);
});

test('green: cache_read 1M, ctx 50k exits 0 with no output', () => {
  const env = freshEnv();
  const dir = mkTmp(os.tmpdir(), 'selfcap-t-');
  const rows = [usageRow(10_000, 985_000, 0), usageRow(30_000, 15_000, 5_000)]; // sum 1M, last ctx 50k
  const tp = agentTranscript(dir, 'cap-sess-ok', 'agentC', rows);
  const r = runHook(payload(tp, { agent_id: 'agentC', session_id: 'cap-sess-ok' }), env);
  assert.equal(r.status, 0, `status=${r.status} stderr=${r.stderr}`);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, '');
});

test('reverse: depth-0 (no agent_id) exits 0 even over cap', () => {
  const env = freshEnv();
  const dir = mkTmp(os.tmpdir(), 'selfcap-t-');
  const tp = agentTranscript(dir, 'cap-sess-d0', 'agentD', OVER_CAP_ROWS);
  const p = payload(tp, { session_id: 'cap-sess-d0', agent_id: 'agentD' });
  delete p.agent_id;
  const r = runHook(p, env);
  assert.equal(r.status, 0, `status=${r.status} stderr=${r.stderr}`);
  assert.equal(r.stderr, '');
});

test('reverse: 4th over-cap run for the same agent exits 0 (no nag loop)', () => {
  const env = freshEnv();
  const dir = mkTmp(os.tmpdir(), 'selfcap-t-');
  const tp = agentTranscript(dir, 'cap-sess-loop', 'agentE', OVER_CAP_ROWS);
  const statuses = [];
  for (let i = 0; i < 4; i++) {
    const r = runHook(payload(tp, { session_id: 'cap-sess-loop', agent_id: 'agentE' }), env);
    statuses.push(r.status);
  }
  assert.deepEqual(statuses, [2, 2, 2, 0], `statuses=${statuses}`);
});

test('reverse: missing transcript and a corrupt JSON line both fail open (exit 0)', () => {
  const env = freshEnv();
  const dir = mkTmp(os.tmpdir(), 'selfcap-t-');
  const missing = path.join(dir, 'nope.jsonl');
  const r1 = runHook(payload(missing), env);
  assert.equal(r1.status, 0, `status=${r1.status} stderr=${r1.stderr}`);
  const badDir = mkTmp(os.tmpdir(), 'selfcap-t-');
  fs.mkdirSync(path.join(badDir, 'cap-sess-bad', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(badDir, 'cap-sess-bad', 'subagents', 'agent-agentF.jsonl'), '{not json\n' + JSON.stringify(usageRow(1000, 9_000_000, 0)) + '\n');
  fs.writeFileSync(path.join(badDir, 'cap-sess-bad.jsonl'), 'x\n');
  const r2 = runHook(payload(path.join(badDir, 'cap-sess-bad.jsonl'), { session_id: 'cap-sess-bad', agent_id: 'agentF' }), env);
  assert.equal(r2.status, 0, `status=${r2.status} stderr=${r2.stderr}`);
});

test('reverse: AUTOPILOT_SUBAGENT_SELF_CAP=0 disables the hook', () => {
  const env = freshEnv({ AUTOPILOT_SUBAGENT_SELF_CAP: '0' });
  const dir = mkTmp(os.tmpdir(), 'selfcap-t-');
  const tp = agentTranscript(dir, 'cap-sess-off', 'agentG', OVER_CAP_ROWS);
  const r = runHook(payload(tp, { session_id: 'cap-sess-off', agent_id: 'agentG' }), env);
  assert.equal(r.status, 0, `status=${r.status} stderr=${r.stderr}`);
  assert.equal(r.stderr, '');
});

test('transcript_path that already is an agent-*.jsonl is used directly', () => {
  const env = freshEnv();
  const dir = mkTmp(os.tmpdir(), 'selfcap-t-');
  const tp = agentTranscript(dir, 'cap-sess-own', 'agentH', OVER_CAP_ROWS);
  const r = runHook(payload(tp, { session_id: 'cap-sess-own', agent_id: 'agentH', transcript_path: path.join(dir, 'cap-sess-own', 'subagents', 'agent-agentH.jsonl') }), env);
  assert.equal(r.status, 2, `status=${r.status} stderr=${r.stderr}`);
  assert.match(r.stderr, /上限/);
});

test('env overrides: AUTOPILOT_SUBAGENT_CAP_CTX lowers the ctx ceiling', () => {
  const env = freshEnv({ AUTOPILOT_SUBAGENT_CAP_CTX: '60000' });
  const dir = mkTmp(os.tmpdir(), 'selfcap-t-');
  const rows = [usageRow(50_000, 15_000, 5_000)]; // ctx 70k < default 250k, >= override 60k
  const tp = agentTranscript(dir, 'cap-sess-env', 'agentI', rows);
  const r = runHook(payload(tp, { session_id: 'cap-sess-env', agent_id: 'agentI' }), env);
  assert.equal(r.status, 2, `status=${r.status} stderr=${r.stderr}`);
  assert.match(r.stderr, /上限/);
});

test('pure usageFromLines: sums cache_read and takes the last usage ctx', () => {
  const lines = [
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    JSON.stringify(usageRow(100, 400, 10)),
    '',
    JSON.stringify(usageRow(200, 500, 20)),
  ];
  assert.deepEqual(usageFromLines(lines), { cacheReadSum: 900, ctx: 720 });
  assert.deepEqual(usageFromLines([]), { cacheReadSum: 0, ctx: 0 });
  // a usage row missing fields counts as 0 for that field
  assert.deepEqual(usageFromLines([JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 5 } } })]), { cacheReadSum: 0, ctx: 5 });
  // non-assistant usage carriers are ignored
  assert.deepEqual(usageFromLines([JSON.stringify({ type: 'user', message: { usage: { input_tokens: 9, cache_read_input_tokens: 9, cache_creation_input_tokens: 9 } } })]), { cacheReadSum: 0, ctx: 0 });
});

// PM 01M9F4Q9WY: the old 120k default stopped sonnet foremen after two tool calls (base ~82k).
test('green: ctx 130k is under the 250k default (was a stop at 120k)', () => {
  const env = freshEnv();
  const dir = mkTmp(os.tmpdir(), 'selfcap-t-');
  const rows = [usageRow(10_000, 100_000, 20_000)]; // ctx 130k
  const tp = agentTranscript(dir, 'cap-sess-130k', 'agentF', rows);
  const r = runHook(payload(tp, { agent_id: 'agentF', session_id: 'cap-sess-130k' }), env);
  assert.equal(r.status, 0, r.stderr);
});
