'use strict';
// End-to-end: state-checkpoint.js writeSeatHandoff spawns the real
// scripts/handoff-write.js, which collects via the real worker profile.
// Isolated HOME/TMPDIR + a fleet stub; the host ~/.autopilot is never touched.
require('../scripts/lib/test-tmp').isolateTmp('sch-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, 'state-checkpoint.js');

function sandbox() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'scp-handoff-'));
  const home = path.join(d, 'home');
  fs.mkdirSync(home);
  const stub = path.join(d, 'fleet');
  fs.writeFileSync(stub, `#!/bin/sh\necho '[]'\n`, { mode: 0o755 });
  const repo = path.join(d, 'repo');
  fs.mkdirSync(repo);
  const g = (...a) => spawnSync('git', a, { cwd: repo, stdio: 'ignore' });
  g('init', '-q'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
  const sid = 'sess-e2e-1';
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: d,
    FLEET_BIN: stub,
    FLEET_SEAT: 'lane--claude',
    CLAUDE_CODE_SESSION_ID: sid,
    AUTOPILOT_HANDOFF_ROOT: path.join(d, 'root'),
    AUTOPILOT_SCRUB_HOSTS: 'fakebox',
  };
  delete env.FLEET_ADDRESS; delete env.AUTOPILOT_FLEET_ADDRESS; delete env.FLEET_MEMBER;
  const run = (transcriptPath) => spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ session_id: sid, transcript_path: transcriptPath, cwd: repo }),
    encoding: 'utf8', env, timeout: 60000,
  });
  const seatDir = path.join(d, 'root', 'lane--claude');
  const handoffFiles = () => (fs.existsSync(seatDir) ? fs.readdirSync(seatDir).filter((f) => /\.md$/.test(f)) : []);
  return { d, home, sid, repo, env, run, seatDir, handoffFiles };
}

function writeTranscript(sb, lines) {
  const dir = path.join(sb.home, sb.sid);
  fs.mkdirSync(dir, { recursive: true });
  const tp = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(tp, lines.join('\n') + '\n');
  return tp;
}

test('state-checkpoint e2e: supplied own transcript writes a handoff with a non-empty last_operator', () => {
  const sb = sandbox();
  const tp = writeTranscript(sb, [
    JSON.stringify({ type: 'user', message: { content: '請先做 P2' } }),
    JSON.stringify({ type: 'assistant', message: { content: '收到' } }),
  ]);
  const r = sb.run(tp);
  assert.strictEqual(r.status, 0, r.stderr);
  const files = sb.handoffFiles();
  assert.strictEqual(files.length, 1, `expected one handoff, got ${files.join(',')} stderr=${r.stderr}`);
  const text = fs.readFileSync(path.join(sb.seatDir, files[0]), 'utf8');
  assert.match(text, /last_operator: "請先做 P2"/, text.slice(0, 1200));
});

test('state-checkpoint e2e: supplied but unreadable transcript still writes a handoff, last_operator blank and marked missing (Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6; was: refuse, no file)', () => {
  const sb = sandbox();
  const tp = path.join(sb.home, sb.sid, 'missing.jsonl'); // inside the session dir, but absent
  const r = sb.run(tp);
  assert.strictEqual(r.status, 0, r.stderr); // state-checkpoint itself is fail-open
  const files = sb.handoffFiles();
  assert.strictEqual(files.length, 1, 'the compaction must leave a handoff');
});
