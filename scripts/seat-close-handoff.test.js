'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const TOOL = path.join(__dirname, 'seat-close-handoff.js');

function sandbox() {
  const d = mkTestTmp('seat-close-');
  const stub = path.join(d, 'fleet');
  fs.writeFileSync(stub, `#!/bin/sh\necho '[]'\n`, { mode: 0o755 });
  const repo = path.join(d, 'repo');
  fs.mkdirSync(repo);
  const g = (...a) => spawnSync('git', a, { cwd: repo, stdio: 'ignore' });
  g('init', '-q'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
  const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: path.join(d, 'root'), FLEET_BIN: stub, AUTOPILOT_SCRUB_HOSTS: 'fakebox' };
  const run = (extra = []) => spawnSync(process.execPath, [TOOL, '--seat', 'lane--claude', '--role', 'worker', '--cwd', repo, ...extra], { env, encoding: 'utf8' });
  return { d, env, run };
}

test('parseArgs accepts --transcript-path', () => {
  const { parseArgs } = require('./seat-close-handoff.js');
  assert.strictEqual(parseArgs(['--seat', 's', '--role', 'worker', '--transcript-path', '/x/S1/t.jsonl']).transcriptPath, '/x/S1/t.jsonl');
});

test('seat-close forwards --transcript-path: a scrub hit in the last operator message rejects the write', () => {
  const sb = sandbox();
  const sidDir = path.join(sb.d, 'S1'); fs.mkdirSync(sidDir);
  const tp = path.join(sidDir, 'transcript.jsonl');
  fs.writeFileSync(tp, JSON.stringify({ type: 'user', message: { content: '連到 fakebox 失敗' } }) + '\n');
  // If the path were dropped, last_operator would be '' and the write would succeed.
  const r = sb.run(['--session-id', 'S1', '--transcript-path', tp, '--note-wait-sec', '0']);
  assert.strictEqual(r.status, 2, r.stderr + r.stdout);
  assert.match(r.stderr, /last_operator:/);
  // Clean transcript: the same call writes.
  fs.writeFileSync(tp, JSON.stringify({ type: 'user', message: { content: '先做 P2' } }) + '\n');
  const ok = sb.run(['--session-id', 'S1', '--transcript-path', tp, '--note-wait-sec', '0']);
  assert.strictEqual(ok.status, 0, ok.stderr);
});

test('seat-close refuses a supplied but unreadable transcript and writes nothing', () => {
  const sb = sandbox();
  const tp = path.join(sb.d, 'S1', 'missing.jsonl'); // session dir exists in the path, file does not
  const r = sb.run(['--session-id', 'S1', '--transcript-path', tp, '--note-wait-sec', '0']);
  assert.strictEqual(r.status, 2, r.stderr + r.stdout);
  assert.match(r.stderr, /last_operator unavailable: transcript unreadable/);
  const seatDir = path.join(sb.d, 'root', 'lane--claude');
  assert.deepStrictEqual(fs.existsSync(seatDir) ? fs.readdirSync(seatDir).filter((f) => /\.md$/.test(f)) : [], []);
});

test('seat-close refuses a supplied transcript with no user message', () => {
  const sb = sandbox();
  const sidDir = path.join(sb.d, 'S1'); fs.mkdirSync(sidDir);
  const tp = path.join(sidDir, 'transcript.jsonl');
  fs.writeFileSync(tp, JSON.stringify({ type: 'assistant', message: { content: 'hi' } }) + '\n');
  const r = sb.run(['--session-id', 'S1', '--transcript-path', tp, '--note-wait-sec', '0']);
  assert.strictEqual(r.status, 2, r.stderr + r.stdout);
  assert.match(r.stderr, /last_operator unavailable: transcript has no user message/);
});
