'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');
process.env.TMPDIR = mkTestTmp('dispatch-tip-test-tmp-');
const entry = path.join(__dirname, 'dispatch.js');
const id = '01MAZ2KH0M8PA7RWEECFH80R8E';

function base(t) {
  const root = mkTestTmp('dispatch-tip-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const p = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' }); assert.equal(p.status, 0, p.stderr); return p; };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test');
  fs.writeFileSync(path.join(root, 'file.txt'), 'test\n'); git('add', 'file.txt'); git('commit', '-qm', 'initial');
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, '修改 file.txt\n## Acceptance\n```bash\ntrue\n```\n');
  const rail = path.join(root, 'rail.sh');
  const origFile = path.join(root, 'original.sha');
  fs.writeFileSync(rail, `#!/bin/bash\necho "$*" >> "$CALLS"\nwhile [ "$#" -gt 0 ]; do case "$1" in --branch) b="$2" ;; --repo-root) r="$2" ;; esac; shift; done\nsha=$(git -C "$r" commit-tree -m impl -p HEAD 'HEAD^{tree}')\ngit -C "$r" update-ref "refs/heads/$b" "$sha"\nprintf '%s\\n' "$sha" > '${origFile}'\nprintf '{"status":"committed","commit":"%s","tip_verify":{"status":"pass"}}\\n' "$sha"\n`);
  const review = path.join(root, 'review.sh');
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), DISPATCH_ENTRY_RAIL: rail, DISPATCH_ENTRY_PROBE: 'off', CALLS: path.join(root, 'calls'), DISPATCH_ENTRY_IDLE_MS: '200', DISPATCH_ENTRY_POLL_MS: '50', DISPATCH_ENTRY_REVIEW: review, REVIEW_CALLS: path.join(root, 'review-calls') };
  const run = (...args) => spawnSync(process.execPath, [entry, id, brief, 'S', '--repo', root, '--base', 'HEAD', '--name', 'case', ...args], { cwd: root, env, encoding: 'utf8', timeout: 15000 });
  return { root, brief, run, git, env, origFile };
}
const reportJson = `{"review":{"status":"pass","verdict":"SHIP-AS-IS","file":"","reason":""},"gate":{"status":"pass","item":"","first_error":"","log":"","reason":""},"summary":"審查過","next":"可合併"}`;
// Review that commits one fix on the branch and reports impl_r2 with a log naming the engine.
function fixReview(f) {
  const log = path.join(f.root, 'impl-r2.log');
  fs.writeFileSync(f.env.DISPATCH_ENTRY_REVIEW, `#!/bin/bash\nwhile [ "$#" -gt 0 ]; do case "$1" in --branch) b="$2" ;; --repo-root) r="$2" ;; esac; shift; done\ncur=$(git -C "$r" rev-parse "refs/heads/$b")\nfix=$(git -C "$r" commit-tree -m '修補提交' -p "$cur" 'HEAD^{tree}')\ngit -C "$r" update-ref "refs/heads/$b" "$fix"\nprintf '%s\\n' '{"noise":1}' '{"runner":"codex","model":"gpt-5.2-codex"}' > '${log}'\norig=$(cat '${f.origFile}')\nprintf '{"terminal":"ok","report":${reportJson},"steps":[{"step":"impl","status":"ok","sha":"%s","log":"${log}"},{"step":"impl_r2","status":"ok","sha":"%s","log":"${log}"}]}\\n' "$orig" "$fix"\n`);
  return log;
}
function stateOnlyReview(f, extraSteps = '') {
  fs.writeFileSync(f.env.DISPATCH_ENTRY_REVIEW, `#!/bin/bash\norig=$(cat '${f.origFile}')\nprintf '{"terminal":"ok","report":${reportJson},"steps":[{"step":"impl","status":"ok","sha":"%s","log":""}${extraSteps}]}\\n' "$orig"\n`);
}
test('review fix commit moves the returned commit to the branch tip with its engine', t => {
  const f = base(t); const log = fixReview(f);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const orig = fs.readFileSync(f.origFile, 'utf8').trim();
  const tip = f.git('rev-parse', 'refs/heads/lane/case').stdout.trim();
  assert.notEqual(tip, orig);
  const summary = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(summary.commit, tip);
  assert.equal(summary.impl_commit, orig);
  assert.deepEqual(summary.fix_commits, [{ sha: tip, subject: '修補提交', engine: 'codex:gpt-5.2-codex' }]);
  assert.equal(summary.review.steps, undefined);
  assert.match(r.stdout, new RegExp(`審查後又有 1 個修補提交，以尖端為準：${tip}`));
  assert.match(r.stdout, new RegExp(`^  ${tip.slice(0, 12)} 修補提交（作者引擎：codex:gpt-5\\.2-codex）$`, 'm'));
  // whereLines is re-printed for the tip (last occurrence names the tip).
  const wh = r.stdout.split('\n').filter(l => l.startsWith('分支位置：'));
  assert.equal(wh.at(-1).includes(tip), true, wh.join('\n'));
});
test('review fix commit without steps still moves the returned commit to the branch tip', t => {
  const f = base(t);
  fs.writeFileSync(f.env.DISPATCH_ENTRY_REVIEW, `#!/bin/bash\nwhile [ "$#" -gt 0 ]; do case "$1" in --branch) b="$2" ;; --repo-root) r="$2" ;; esac; shift; done\ncur=$(git -C "$r" rev-parse "refs/heads/$b")\nfix=$(git -C "$r" commit-tree -m '修補提交' -p "$cur" 'HEAD^{tree}')\ngit -C "$r" update-ref "refs/heads/$b" "$fix"\norig=$(cat '${f.origFile}')\nprintf '{"terminal":"ok","report":${reportJson}}\\n' "$orig"\n`);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const orig = fs.readFileSync(f.origFile, 'utf8').trim();
  const tip = f.git('rev-parse', 'refs/heads/lane/case').stdout.trim();
  assert.notEqual(tip, orig);
  const summary = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(summary.commit, tip);
  assert.equal(summary.impl_commit, orig);
  assert.deepEqual(summary.fix_commits, [{ sha: tip, subject: '修補提交', engine: '不明' }]);
});
test('no fix commit leaves the JSON exactly as before', t => {
  const f = base(t); stateOnlyReview(f);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const orig = fs.readFileSync(f.origFile, 'utf8').trim();
  const summary = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(summary.commit, orig);
  assert.equal('impl_commit' in summary, false);
  assert.equal('fix_commits' in summary, false);
  assert.doesNotMatch(r.stdout, /審查後又有/);
});
test('a branch pointing at an unrelated commit is not adopted', t => {
  const f = base(t);
  fs.writeFileSync(f.env.DISPATCH_ENTRY_REVIEW, `#!/bin/bash\nwhile [ "$#" -gt 0 ]; do case "$1" in --branch) b="$2" ;; --repo-root) r="$2" ;; esac; shift; done\nunrel=$(git -C "$r" commit-tree -m unrelated -p HEAD 'HEAD^{tree}')\ngit -C "$r" update-ref "refs/heads/$b" "$unrel"\norig=$(cat '${f.origFile}')\nprintf '{"terminal":"ok","report":${reportJson},"steps":[{"step":"impl","status":"ok","sha":"%s","log":""}]}\\n' "$orig"\n`);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const summary = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(summary.commit, fs.readFileSync(f.origFile, 'utf8').trim());
  assert.equal('impl_commit' in summary, false);
});
test('missing branch ref falls back to the last impl step descendant', t => {
  const f = base(t);
  const log = path.join(f.root, 'impl-r2.log');
  fs.writeFileSync(f.env.DISPATCH_ENTRY_REVIEW, `#!/bin/bash\nwhile [ "$#" -gt 0 ]; do case "$1" in --branch) b="$2" ;; --repo-root) r="$2" ;; esac; shift; done\ncur=$(git -C "$r" rev-parse "refs/heads/$b")\nfix=$(git -C "$r" commit-tree -m '修補提交' -p "$cur" 'HEAD^{tree}')\ngit -C "$r" update-ref -d "refs/heads/$b"\nprintf '%s\\n' '{"runner":"agy","model":"gemini-3"}' > '${log}'\norig=$(cat '${f.origFile}')\nprintf '{"terminal":"ok","report":${reportJson},"steps":[{"step":"impl","status":"ok","sha":"%s","log":""},{"step":"impl_r2","status":"ok","sha":"%s","log":"${log}"}]}\\n' "$orig" "$fix"\n`);
  const r = f.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const summary = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(summary.impl_commit, fs.readFileSync(f.origFile, 'utf8').trim());
  assert.equal(summary.fix_commits.length, 1);
  assert.equal(summary.commit, summary.fix_commits[0].sha);
  assert.equal(summary.fix_commits[0].engine, 'agy:gemini-3');
});
