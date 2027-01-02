'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');
process.env.TMPDIR = mkTestTmp('dispatch-progress-test-tmp-');
const entry = path.join(__dirname, 'dispatch.js');
const id = '01MAZ2KH0M8PA7RWEECFH80R8E';
// Same shape as fixture() in dispatch.test.js, with a rail this file controls per test.
function fixture(t, railBody) {
  const root = mkTestTmp('dispatch-progress-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const p = spawnSync('git', args, { cwd: root, encoding: 'utf8' }); assert.equal(p.status, 0, p.stderr); };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test');
  fs.writeFileSync(path.join(root, 'file.txt'), 'test\n'); git('add', 'file.txt'); git('commit', '-qm', 'initial');
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, '修改 file.txt\n## Acceptance\n```bash\ntrue\n```\n');
  const rail = path.join(root, 'rail.sh');
  fs.writeFileSync(rail, `#!/bin/bash\necho "$*" >> "$CALLS"\nwhile [ "$#" -gt 0 ]; do if [ "$1" = --prompt-file ]; then cat "$2" > "$PROMPT_CAPTURE"; break; fi; shift; done\n${railBody}\n`);
  const review = path.join(root, 'review.sh');
  fs.writeFileSync(review, `#!/bin/bash\necho "$*" >> "$REVIEW_CALLS"\nexit "\${REVIEW_EXIT:-0}"\n`);
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_PROBE: 'off', CALLS: path.join(root, 'calls'), PROMPT_CAPTURE: path.join(root, 'capture'), DISPATCH_ENTRY_IDLE_MS: '60000', DISPATCH_ENTRY_POLL_MS: '50', DISPATCH_ENTRY_PROGRESS_MS: '100', DISPATCH_ENTRY_REVIEW: review, REVIEW_CALLS: path.join(root, 'review-calls') };
  const run = (...args) => spawnSync(process.execPath, [entry, id, brief, 'S', '--repo', root, '--base', 'HEAD', ...args], { cwd: root, env, encoding: 'utf8', timeout: 15000 });
  return { root, brief, run, env };
}
const done = `printf '{"status":"committed","tip_verify":{"status":"pass"}}\\n'`;
const lastJson = out => JSON.parse(out.trim().split('\n').at(-1));
test('progress prints while the rail runs and the last line is still JSON', t => {
  const f = fixture(t, `sleep 1; ${done}`);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^進行中：.+ 已跑 0 分鐘，工作樹還沒建好$/m);
  assert.equal(lastJson(r.stdout).status, 'committed');
});
test('progress prints while the chained review runs and the last line is still JSON', t => {
  const f = fixture(t, done);
  fs.writeFileSync(f.env.DISPATCH_ENTRY_REVIEW, '#!/bin/bash\nsleep 1\nexit 0\n');
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^進行中：審查與關卡 已跑 0 分鐘$/m);
  assert.equal(lastJson(r.stdout).status, 'committed');
});
test('progress counts changed files in the manifest worktree', t => {
  const f = fixture(t, `git init -q "$PWD/wt"\nprintf '{"worktree":"%s"}\\n' "$PWD/wt" > "$PWD/wt.manifest.json"\n echo "dispatch-hetero: run_id=x manifest=$PWD/wt.manifest.json log=x" >&2\n printf 'manifest=%s\\n' "$PWD/wt.manifest.json" > "$AUTOPILOT_ENTRY_STATE_FILE"\n echo a > "$PWD/wt/a"; echo b > "$PWD/wt/b"\n sleep 1; ${done}`);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^進行中：.+ 已跑 0 分鐘，工作樹改了 2 個檔，最近一次變化 0 分鐘前$/m);
  assert.equal(lastJson(r.stdout).status, 'committed');
});
test('progress says the run is on a remote host once offloaded', t => {
  const f = fixture(t, `echo offloaded >> "$AUTOPILOT_ENTRY_STATE_FILE"\n sleep 1; ${done}`);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^進行中：.+ 已跑 0 分鐘，在遠端跑$/m);
  assert.equal(lastJson(r.stdout).status, 'committed');
});
test('progress marks an unexpired verify_until as verifying', t => {
  const f = fixture(t, `printf 'verify_until=%s\\n' "$(( $(date +%s) + 60 ))" > "$AUTOPILOT_ENTRY_STATE_FILE"\n sleep 1; ${done}`);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^進行中：.+ 已跑 0 分鐘，工作樹還沒建好，驗收中$/m);
  assert.equal(lastJson(r.stdout).status, 'committed');
});
test('a signal during the chained review reaches ticket-run and ends the entry by that same signal', async t => {
  const f = fixture(t, done);
  const got = path.join(f.root, 'got-term'), up = path.join(f.root, 'review-up');
  fs.writeFileSync(f.env.DISPATCH_ENTRY_REVIEW, `#!/bin/bash\ntrap 'touch "${got}"; exit 1' TERM\ntouch "${up}"\nfor i in $(seq 1 100); do sleep 0.1; done\n`);
  const child = require('node:child_process').spawn(process.execPath, [entry, id, f.brief, 'S', '--repo', f.root, '--base', 'HEAD'], { cwd: f.root, env: f.env, stdio: 'ignore' });
  const ended = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal })));
  for (let i = 0; i < 200 && !fs.existsSync(up); i++) await new Promise(r => setTimeout(r, 50));
  assert.ok(fs.existsSync(up), 'the chained review never started');
  child.kill('SIGTERM');
  assert.deepEqual(await ended, { code: null, signal: 'SIGTERM' });
  assert.ok(fs.existsSync(got), 'ticket-run did not get the signal');
  const logs = path.join(f.env.XDG_STATE_HOME, 'autopilot', 'dispatch-entry-logs');
  assert.ok(fs.readdirSync(logs).length > 0, 'the run log is kept');
});
