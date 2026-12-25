// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env');
// node --test scripts/review-diff-generated-filter.test.js
// dispatch-review drops generated files (gen/**, *_pb.ts, linguist-generated=true) from the outbound diff
// instead of letting one 37KB protobuf descriptor line trip long_base64 for the whole review.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const REVIEW = path.join(__dirname, 'dispatch-review.sh');
const dirs = [];
function mk(p) { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rdgf-test-'))); dirs.push(d); return d; }
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

// ~40KB of random base64 on one line (runtime-built, random so the entropy rule fires)
const B64 = crypto.randomBytes(30000).toString('base64').replace(/\n/g, '');

function sandbox() {
  const home = mk('gf-home-');
  const repo = mk('gf-repo-');
  const stub = path.join(home, 'stub.sh');
  const cap = path.join(home, 'captured.txt');
  fs.writeFileSync(stub, `#!/usr/bin/env bash\ncat\nexit 0\n`, { mode: 0o755 });
  return { home, repo, stub, cap };
}
function hunk(p, line) {
  return `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+${line}\n`;
}
function review(sb, diff) {
  const df = path.join(sb.repo, 'x.diff');
  fs.writeFileSync(df, diff);
  const env = { ...process.env, HOME: sb.home, DISPATCH_QUIET: '1', AUTOPILOT_TEST_CN_GATE_OFF: '1',
    AUTOPILOT_REVIEW_LANE: 'autopilot', // a scratch repo has no origin to infer the lane from; without it preflight exits 3 (step=lane) before the secret scan
    AUTOPILOT_OUTBOUND_SCAN_ALLOW: path.join(sb.home, 'allow-none') };
  delete env.AUTOPILOT_TOKEN_SEAT; delete env.AUTOPILOT_SESSION_ID;
  const r = cp.spawnSync('bash', [REVIEW, '--runner', 'codex', '--model', 'gpt-test', '--diff-file', df, '--bin', sb.stub],
    { cwd: sb.repo, env, encoding: 'utf8', timeout: 120000 });
  // the stub echoes its stdin (= the assembled prompt); the rail keeps runner output in raw_log
  const out = (r.stdout || '') + (r.stderr || '');
  assert.ok(!/step=lane/.test(out), `preflight must get past the lane step so the scan really runs: ${out}`);
  const m = /"raw_log":\s*"([^"]+)"/.exec(out);
  const captured = m && fs.existsSync(m[1]) ? fs.readFileSync(m[1], 'utf8') : null;
  return { rc: r.status, out, captured };
}
function git(cwd, ...a) { assert.strictEqual(cp.spawnSync('git', a, { cwd }).status, 0); }
// a refusal names the file sent, the line in it and the rule
const REFUSED = /outbound_secret：送出檔（差異檔）第 \d+ 行: long_base64/;

test('generated *_pb.ts line is skipped, noted, and the other file still reviewed', () => {
  const sb = sandbox();
  const r = review(sb, hunk('gen/ts/x_pb.ts', B64) + hunk('src/a.js', 'const a = 1'));
  assert.notStrictEqual(r.captured, null, `runner must spawn: ${r.out}`);
  assert.ok(r.captured.includes('生成碼略過：gen/ts/x_pb.ts'));
  assert.ok(!r.captured.includes(B64.slice(0, 200)), 'base64 must not be sent');
  assert.ok(r.captured.includes('const a = 1'));
});

test('negative control: same base64 in src/config.ts is still refused', () => {
  const sb = sandbox();
  const r = review(sb, hunk('src/config.ts', B64) + hunk('gen/ts/x_pb.ts', 'ok'));
  assert.strictEqual(r.rc, 2);
  assert.match(r.out, REFUSED);
  assert.strictEqual(r.captured, null);
});

function commitAll(cwd, msg) {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', msg);
}
function baseRepo(sb, attrs) {
  git(sb.repo, 'init', '-q', '-b', 'develop');
  fs.writeFileSync(path.join(sb.repo, 'README'), 'x\n');
  if (attrs) fs.writeFileSync(path.join(sb.repo, '.gitattributes'), attrs);
  commitAll(sb.repo, 'base');
  git(sb.repo, 'checkout', '-q', '-b', 'lane/x');
}
const DIFF2 = () => hunk('custom/out.dat', B64) + hunk('src/a.js', 'const b = 2');

test('.gitattributes linguist-generated=true committed in the review base skips the path', () => {
  const sb = sandbox();
  baseRepo(sb, 'custom/out.dat linguist-generated=true\n');
  const r = review(sb, DIFF2());
  assert.notStrictEqual(r.captured, null, r.out);
  assert.ok(r.captured.includes('生成碼略過：custom/out.dat'));
  assert.ok(!r.captured.includes(B64.slice(0, 200)));
  // without the attribute the same path is refused
  const sb2 = sandbox();
  baseRepo(sb2, null);
  const r2 = review(sb2, DIFF2());
  assert.strictEqual(r2.rc, 2);
  assert.match(r2.out, REFUSED);
});

test('negative control: attribute only on the branch / worktree / info/attributes is NOT honoured', () => {
  const line = 'custom/out.dat linguist-generated=true\n';
  for (const where of ['branch-commit', 'uncommitted', 'info']) {
    const sb = sandbox();
    baseRepo(sb, null);
    if (where === 'info') fs.appendFileSync(path.join(sb.repo, '.git', 'info', 'attributes'), line);
    else fs.writeFileSync(path.join(sb.repo, '.gitattributes'), line);
    if (where === 'branch-commit') commitAll(sb.repo, 'branch attr');
    const r = review(sb, DIFF2());
    assert.strictEqual(r.rc, 2, `${where}: ${r.out}`);
    assert.match(r.out, REFUSED, where);
    assert.strictEqual(r.captured, null, where);
  }
});

test('no review base resolvable: attribute skip is off, default patterns still apply', () => {
  const sb = sandbox();
  git(sb.repo, 'init', '-q', '-b', 'topic');
  fs.writeFileSync(path.join(sb.repo, '.gitattributes'), 'custom/out.dat linguist-generated=true\n');
  commitAll(sb.repo, 'only');
  const r = review(sb, DIFF2());
  assert.strictEqual(r.rc, 2, r.out);
  assert.match(r.out, REFUSED);
});

test('diff of generated files only is refused, no empty diff reaches the reviewer', () => {
  const sb = sandbox();
  const r = review(sb, hunk('gen/ts/x_pb.ts', B64));
  assert.strictEqual(r.rc, 2);
  assert.match(r.out, /generated_only_diff/);
  assert.strictEqual(r.captured, null);
});
