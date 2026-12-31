'use strict';
require('./test-tmp').isolateTmp('lc-');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { liveRoots, liveGitHit } = require('./live-checkout.js');
const git = (args, cwd, env = {}) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} rc=${r.status} ${r.stderr}`);
  return r.stdout.trim();
};
test('live-checkout CLI check exit codes', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'live-checkout-cli-'));
  try {
    const mk = (dir) => { fs.mkdirSync(dir, { recursive: true }); git(['init', '-q', '-b', 'main'], dir); git(['config', 'user.email', 't@t'], dir); git(['config', 'user.name', 't'], dir); fs.writeFileSync(path.join(dir, 'f.txt'), 'x\n'); git(['add', '.'], dir); git(['commit', '-q', '-m', 'init'], dir); };
    const live = path.join(base, 'live'); const other = path.join(base, 'other');
    mk(live); mk(other);
    const env = { ...process.env, AUTOPILOT_LIVE_CHECKOUT: live };
    const run = (args) => spawnSync(process.execPath, [path.join(__dirname, 'live-checkout.js'), ...args], { encoding: 'utf8', env });
    const liveRes = run(['check', live]);
    assert.equal(liveRes.status, 3, liveRes.stdout + liveRes.stderr);
    assert.match(liveRes.stderr, /線上目錄/);
    const otherRes = run(['check', other]);
    assert.equal(otherRes.status, 0, otherRes.stdout + otherRes.stderr);
    assert.equal(otherRes.stdout, ''); assert.equal(otherRes.stderr, '');
    for (const args of [[], ['check'], ['check', live, 'extra'], ['bogus', live]]) assert.equal(run(args).status, 2, `args=${args.join(' ')}`);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('dev-update.sh refuses the live checkout before pull', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-update-live-'));
  try {
    const staged = path.join(base, 'repo');
    fs.mkdirSync(path.join(staged, 'scripts', 'lib'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'dev-update.sh'), path.join(staged, 'scripts', 'dev-update.sh'));
    for (const f of ['live-checkout.js', 'bash-launch-rules.js', 'bash-wait-rules.js']) fs.copyFileSync(path.join(__dirname, f), path.join(staged, 'scripts', 'lib', f));
    git(['init', '-q', '-b', 'main'], staged); git(['config', 'user.email', 't@t'], staged); git(['config', 'user.name', 't'], staged);
    fs.writeFileSync(path.join(staged, 'f.txt'), 'x\n'); git(['add', '.'], staged); git(['commit', '-q', '-m', 'init'], staged);
    const before = git(['rev-parse', 'HEAD'], staged);
    const res = spawnSync('bash', ['scripts/dev-update.sh'], { cwd: staged, encoding: 'utf8', env: { ...process.env, AUTOPILOT_LIVE_CHECKOUT: staged } });
    assert.equal(res.status, 3, res.stdout + res.stderr);
    assert.equal(git(['rev-parse', 'HEAD'], staged), before);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('ticket-run guards each merge --ff-only with live_ff_blocked', () => {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ticket-run.sh'), 'utf8').split('\n');
  const exec = lines.map((l, i) => (/\$\(timeout[^)]*git -C \S+ merge --ff-only/.test(l) ? i : -1)).filter((i) => i >= 0);
  assert.equal(exec.length, 3, `expected 3 ff-only executions, got ${exec.length}`);
  for (const i of exec) assert.match(lines.slice(Math.max(0, i - 6), i).join('\n'), /live_ff_blocked/, `line ${i + 1} lacks a live_ff_blocked call in the preceding 6 lines`);
});

test('live-checkout blocks writes to the live checkout only', () => {
  let base;
  try {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'live-checkout-'));
    const live = path.join(base, 'live'); const other = path.join(base, 'other');
    const mk = (dir) => { fs.mkdirSync(dir, { recursive: true }); git(['init', '-q', '-b', 'main'], dir); git(['config', 'user.email', 't@t'], dir); git(['config', 'user.name', 't'], dir); fs.writeFileSync(path.join(dir, 'f.txt'), 'x\n'); git(['add', '.'], dir); git(['commit', '-q', '-m', 'init'], dir); git(['branch', 'develop'], dir); return git(['rev-parse', 'HEAD'], dir); };
    const sha = mk(live); mk(other);
    const wt = path.join(base, 'wt'); git(['worktree', 'add', '-q', '-b', 'wtb', wt, 'HEAD'], live);
    const clone = path.join(base, 'clone'); git(['clone', '-q', live, clone]);
    const roots = liveRoots({ pluginRoot: null, env: { AUTOPILOT_LIVE_CHECKOUT: live } });
    assert.deepEqual(roots, [fs.realpathSync(live)]);
    const hit = (cmd, cwd) => liveGitHit(cmd, { cwd, roots });
    // HOME-expanded paths: use the temp base as HOME (never the real home).
    const savedHome = process.env.HOME;
    process.env.HOME = base;
    try {
      // Block: reached via $HOME / ${HOME} expansion, and attached -b/-B.
      assert.ok(hit(`git -C $HOME/${path.basename(live)} checkout develop`, other), 'should block: git -C $HOME/<live> checkout develop');
      assert.ok(hit(`cd \${HOME}/${path.basename(live)} && git pull`, other), 'should block: cd ${HOME}/<live> && git pull');
      assert.ok(hit('git checkout -bnew', live), 'should block: git checkout -bnew');
      assert.ok(hit('git checkout -Bnew', live), 'should block: git checkout -Bnew');
      assert.ok(hit('git switch -c x', live), 'should block: git switch -c x');
      assert.ok(hit('git switch -cx', live), 'should block: git switch -cx');
      assert.ok(hit('git switch -C x', live), 'should block: git switch -C x');
      // Allow: leaving the live checkout via ~, and uncomputable ~user.
      assert.equal(hit('cd ~ && git checkout develop', live), null, 'should allow: cd ~ && git checkout develop');
      assert.equal(hit('git -C ~ checkout develop', live), null, 'should allow: git -C ~ checkout develop');
      assert.equal(hit('git -C ~nobody/x merge a', live), null, 'should allow: git -C ~nobody/x merge a');
      assert.equal(hit('git -C $HOME checkout develop', live), null, 'should allow: git -C $HOME checkout develop (HOME itself, not live)');
      assert.equal(hit('git -C ${HOME} checkout develop', live), null, 'should allow: git -C ${HOME} checkout develop');
    } finally {
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    }
    // Block: cwd is the live checkout.
    for (const cmd of ['git checkout develop', 'git switch develop', 'git merge --no-ff abc', 'git pull --ff-only origin develop', 'git reset --hard origin/develop', 'git checkout -b new', 'git commit -m x', 'git rebase main']) assert.ok(hit(cmd, live), `should block: ${cmd}`);
    // Block: reached from elsewhere via -C or cd.
    assert.ok(hit(`git -C ${live} checkout develop`, other));
    assert.ok(hit(`cd ${live} && git pull`, other));
    assert.ok(hit(`cd ${other} && git -C ${live} merge x`, other));
    // Allow: read-only, detach forms, 40-hex checkout, path restore, quiet HEAD reset.
    for (const cmd of ['git log -5', 'git diff', 'git status -sb', 'git fetch origin', 'git reflog', `git checkout --detach ${sha}`, `git checkout ${sha}`, 'git checkout -- f.txt', 'git checkout HEAD -- f.txt', 'git reset -q HEAD', 'git merge --abort', 'git switch --detach main']) assert.equal(hit(cmd, live), null, `should allow: ${cmd}`);
    assert.equal(hit(`git -C ${live} checkout --detach ${sha}`, other), null);
    // Allow: -C / --git-dir / --work-tree that cannot be computed (no fallback to cwd), reset -- paths,
    // and unknown cd (no arg, -, $VAR) before a git write. cwd is the live checkout throughout.
    for (const cmd of ['C=/x; git -C $C checkout develop', 'git -C "$W" merge --no-ff abc', 'git -C ../other checkout develop',
      'git reset -- a.txt', 'git --git-dir=/x/.git merge a', 'git --work-tree=/x merge a', 'git -C . -C $X checkout develop',
      'cd "$D" && git merge abc', 'cd && git merge abc', 'cd - && git merge abc',
      '(cd /tmp/other-clone && git checkout develop)']) assert.equal(hit(cmd, live), null, `should allow: ${cmd}`);
    // Block: computable -C . from the live cwd, and a subshell cd that does not leak out.
    // Chosen handling: segments() exposes sub/lvl, so `(cd /tmp && true)` is computable and the
    // outer cwd is still the live checkout — block, rather than treating it as unknown.
    assert.ok(hit('git -C . checkout develop', live), 'should block: git -C . checkout develop');
    assert.ok(hit('(cd /tmp && true); git merge abc', live), 'should block: subshell cd does not leak');
    // Allow: worktree under the live repo and an independent clone.
    assert.equal(hit('git merge x', wt), null);
    assert.equal(hit('git checkout develop', clone), null);
    // Allow: git mentioned in data, and writes in another repo.
    assert.equal(hit('echo "git checkout develop"', live), null);
    assert.equal(hit('git commit -m x', other), null);
    // Hook end-to-end.
    const hookEnv = { ...process.env, AUTOPILOT_LIVE_CHECKOUT: live, AUTOPILOT_GATE_EVENTS: 'off', HOME: base, XDG_STATE_HOME: path.join(base, 'xdg') };
    const runHook = (command) => spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'hooks', 'depth0-delegate-gate.js')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: live }), encoding: 'utf8', env: hookEnv, timeout: 30000 });
    assert.match(runHook('git checkout develop').stdout, /"permissionDecision":"deny"/);
    assert.doesNotMatch(runHook('git log -5').stdout, /"permissionDecision":"deny"/);
    // land-branch refuses the live checkout before any write.
    const review = path.join(base, 'review.json'); const body = path.join(base, 'body.txt');
    fs.writeFileSync(review, JSON.stringify({ verdict: 'SHIP-AS-IS', model: 'm', runner: 'r', head_sha: sha }));
    fs.writeFileSync(body, 'body\n');
    const before = git(['rev-parse', 'HEAD'], live);
    const land = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'land-branch.js'), '--repo', live, '--branch', 'feat/x', '--review-json', review, '--fleet-task', '01MAKP7V4X40WFAHKSXPHECZT1', '--body-file', body, '--review-generation', '1', '--suites', 'none'], { cwd: other, encoding: 'utf8', env: { ...process.env, AUTOPILOT_LIVE_CHECKOUT: live, AUTOPILOT_TASK_FAIL_WRITE: '0' }, timeout: 30000 });
    assert.equal(land.status, 2, land.stdout + land.stderr);
    assert.equal(JSON.parse(land.stdout.trim().split('\n').pop()).status, 'live_checkout');
    assert.equal(git(['rev-parse', 'HEAD'], live), before);
    // land-branch: relative --repo from a subdir resolves once, against the caller.
    const sub = path.join(base, 'sub'); const subBefore = mk(sub);
    const relLand = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'land-branch.js'), '--repo', '../live', '--branch', 'feat/x', '--review-json', review, '--fleet-task', '01MAKP7V4X40WFAHKSXPHECZT1', '--body-file', body, '--review-generation', '1', '--suites', 'none'], { cwd: sub, encoding: 'utf8', env: { ...process.env, AUTOPILOT_LIVE_CHECKOUT: live, AUTOPILOT_TASK_FAIL_WRITE: '0' }, timeout: 30000 });
    assert.equal(relLand.status, 2, relLand.stdout + relLand.stderr);
    assert.equal(JSON.parse(relLand.stdout.trim().split('\n').pop()).status, 'live_checkout');
    assert.equal(git(['rev-parse', 'HEAD'], live), before);
    assert.equal(git(['rev-parse', 'HEAD'], sub), subBefore);
    // land-branch: --repo to a missing path exits 2 without touching the caller's HEAD.
    const missingLand = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'land-branch.js'), '--repo', '../no-such-dir', '--branch', 'feat/x', '--review-json', review, '--fleet-task', '01MAKP7V4X40WFAHKSXPHECZT1', '--body-file', body, '--review-generation', '1', '--suites', 'none'], { cwd: sub, encoding: 'utf8', env: { ...process.env, AUTOPILOT_LIVE_CHECKOUT: live, AUTOPILOT_TASK_FAIL_WRITE: '0' }, timeout: 30000 });
    assert.equal(missingLand.status, 2, missingLand.stdout + missingLand.stderr);
    assert.equal(JSON.parse(missingLand.stdout.trim().split('\n').pop()).status, 'repo_not_found');
    assert.equal(git(['rev-parse', 'HEAD'], sub), subBefore);
  } finally {
    if (typeof base !== 'undefined') fs.rmSync(base, { recursive: true, force: true });
  }
});
