'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const retire = require('./lib/subagent-retire.js');

const usage = (n) => JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: n, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } });
const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary' });

test('retire at 2 compactions, not at 1', () => {
  assert.equal(retire.shouldRetire({ compactions: 1, contextTokens: 10 }).retire, false);
  const r = retire.shouldRetire({ compactions: 2, contextTokens: 10 });
  assert.equal(r.retire, true);
  assert.match(r.reasons[0], /compacted 2 times/);
});

test('retire at 250000 context tokens, not below', () => {
  assert.equal(retire.shouldRetire({ compactions: 0, contextTokens: 249999 }).retire, false);
  assert.equal(retire.shouldRetire({ compactions: 0, contextTokens: 250000 }).retire, true);
});

test('analyze counts boundaries and resets usage behind the last boundary', () => {
  const text = [usage(300000), boundary, usage(1000), boundary, usage(2000)].join('\n');
  assert.deepEqual(retire.analyzeTranscriptText(text), { compactions: 2, contextTokens: 2000 });
  assert.equal(retire.shouldRetire(retire.analyzeTranscriptText(text)).retire, true);
});

test('usage before any boundary still counts', () => {
  assert.equal(retire.analyzeTranscriptText(usage(260000)).contextTokens, 260000);
});

test('ownTranscriptPath resolves nested child transcript, not main', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-nested-'));
  try {
    const main = path.join(dir, 'sess1.jsonl');
    const sub = path.join(dir, 'sess1', 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const child = path.join(sub, 'agent-abc123.jsonl');
    fs.writeFileSync(child, usage(10) + '\n');
    assert.equal(retire.ownTranscriptPath({ transcript_path: main, session_id: 'sess1', agent_id: 'abc123' }), child);
    // Depth-0 (no agent_id) keeps the main transcript.
    assert.equal(retire.ownTranscriptPath({ transcript_path: main, session_id: 'sess1' }), main);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hook advises on retire and never denies / fails open', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-hook-'));
  try {
    const tp = path.join(dir, 'agent-x.jsonl');
    fs.writeFileSync(tp, [boundary, boundary, usage(10)].join('\n'));
    const run = (payload, env = {}) => spawnSync(process.execPath, [path.join(__dirname, 'subagent-retire.js')], {
      input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, AUTOPILOT_STATE_DIR: path.join(dir, 'state'), ...env },
    });
    const hit = run({ transcript_path: tp, agent_id: 'x' });
    assert.equal(hit.status, 0);
    assert.doesNotMatch(hit.stdout, /deny|permissionDecision/);
    assert.match(JSON.parse(hit.stdout).hookSpecificOutput.additionalContext, /retired/);
    const again = run({ transcript_path: tp, agent_id: 'x' });
    assert.equal(again.status, 0);
    assert.equal(again.stdout.trim(), '', 'same subagent stopping again gets no second notice');
    const other = run({ transcript_path: tp, agent_id: 'x', session_id: 's2' });
    assert.match(other.stdout, /retired/, 'a different subagent still gets its own notice');
    const calm = run({ transcript_path: tp, agent_id: 'x' }, { AUTOPILOT_SUBAGENT_RETIRE_MODE: 'off' });
    assert.equal(calm.status, 0);
    assert.equal(calm.stdout.trim(), '');
    const missing = run({ transcript_path: path.join(dir, 'nope.jsonl') });
    assert.equal(missing.status, 0);
    assert.equal(missing.stdout.trim(), '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
