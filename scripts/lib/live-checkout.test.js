'use strict';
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
  } finally {
    if (typeof base !== 'undefined') fs.rmSync(base, { recursive: true, force: true });
  }
});
