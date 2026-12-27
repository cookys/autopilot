// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/dispatch-hetero-repo-root-branch.test.js
//
// Current contract — the rail cds INTO --repo-root (dispatch-hetero.sh: "Drop
// the process into the consuming repository"), so a committed candidate branch
// is created inside --repo-root by the run itself and the fetch-back sync
// skips as same-repo (repo_root_branch: null, no error field). What this file
// guards: the candidate branch reaches --repo-root; HEAD/working tree/remotes
// stay untouched; a pre-existing diverged branch there is never overwritten
// (the run attaches at its tip and the candidate descends from it); a
// checked-out branch is never touched (the run continues on a fresh
// <branch>-c<nonce> branch); and the receipt's repo_root_branch stamp comes
// from sync_branch_to_repo_root. The cross-repo fetch-back shape (non-fast-
// forward => repo_root_branch_error) lives on the offload path, where a
// source clone can still differ from --repo-root:
// scripts/dispatch-hetero-offload.test.js.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPTS = __dirname;
const HETERO = path.join(SCRIPTS, 'dispatch-hetero.sh');

const dirs = [];
function mk(prefix) {
  const base = process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd, args, env, opts = {}) {
  const res = cp.spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...env,
      GIT_AUTHOR_NAME: 'repo-root-branch-test',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 'repo-root-branch-test',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
  if (!opts.allowFail) {
    assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed:\n${res.stderr || ''}`);
  }
  return opts.raw ? res : (res.stdout || '').trim();
}

function initMainAndClone(dir, env) {
  const mainRepo = path.join(dir, 'main-repo');
  const cloneRepo = path.join(dir, 'clone-repo');
  fs.mkdirSync(mainRepo, { recursive: true });

  git(mainRepo, ['init', '-q', '-b', 'develop'], env);
  git(mainRepo, ['config', 'user.name', 'repo-root-branch-test'], env);
  git(mainRepo, ['config', 'user.email', 't@t'], env);
  fs.writeFileSync(path.join(mainRepo, 'README.md'), 'base\n');
  git(mainRepo, ['add', 'README.md'], env);
  git(mainRepo, ['commit', '-q', '-m', 'base'], env);
  const baseSha = git(mainRepo, ['rev-parse', 'HEAD'], env);

  git(dir, ['clone', '-q', mainRepo, cloneRepo], env);
  git(cloneRepo, ['config', 'user.name', 'repo-root-branch-test'], env);
  git(cloneRepo, ['config', 'user.email', 't@t'], env);

  return { mainRepo, cloneRepo, baseSha };
}

function railEnv(dir) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key === 'GIT_ALLOW_PROTOCOL' ||
      key === 'GIT_CONFIG_COUNT' ||
      key.startsWith('GIT_CONFIG_KEY_') ||
      key.startsWith('GIT_CONFIG_VALUE_')
    ) {
      delete env[key];
    }
  }
  const home = path.join(dir, 'home');
  const tmp = path.join(dir, 'tmp');
  const runsDir = path.join(dir, 'runs');
  const capDir = path.join(dir, 'cap');
  const bin = path.join(dir, 'bin');
  const fakeStatfs = path.join(dir, 'fake-statfs.json');

  for (const d of [home, tmp, runsDir, capDir, bin]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(fakeStatfs, JSON.stringify({ free_pct: 80 }), 'utf8');

  env.HOME = home;
  env.TMPDIR = tmp;
  env.AUTOPILOT_ACCOUNTS_DIR = path.join(dir, 'no-accounts');
  env.AUTOPILOT_DISK_GUARD_FAKE_STATFS = fakeStatfs;
  env.AUTOPILOT_STRIKE_WRITER = 'off';
  env.ENGINE_CAPABILITY_DIR = capDir;
  env.AUTOPILOT_TEST_CN_GATE_OFF = '1';
  env.FLEET_ADDRESS = 'testns/build/lane--claude';
  env.AUTOPILOT_NONCLAUDE_HOME_DENY = '0';
  env.DISPATCH_QUIET = '1';
  env.AUTOPILOT_DISPATCH_ROLE = 'probe-repo-root-branch-fixture';
  env.DISPATCH_DETACH = '0';
  env.AUTOPILOT_GROK_EFFORT_PROBE = '0';
  env.AUTOPILOT_DISPATCH_USAGE = 'off';
  env.AUTOPILOT_RUNNER_HOME_FALLBACK = 'off';
  env.AUTOPILOT_EMPTY_GRACE_MS = '200';
  env.AUTOPILOT_SETTLE_MS = '200';
  env.AUTOPILOT_STABLE_POLLS = '1';
  env.AUTOPILOT_DISPATCH_RUNS_DIR = runsDir;
  env.AUTOPILOT_OUTBOUND_SCAN_ALLOW = path.join(dir, 'no-allow');
  // AUTOPILOT_FAST_ROOT=off: the scratch HOME lives under TMPDIR (often /tmp or /fast/*/tmp), so
  // resolve-repo-placement.js treats it as a sandbox and refuses the default /fast/<user>
  // worktree parent (exit 3) — the rail maps that to precondition_failed "cannot resolve
  // worktree placement" and every dispatch dies before the fetch-back logic under test runs.
  // Same guard compliance as scripts/dispatch-hetero-offload.test.js and hooks/tests/lib.sh.
  env.AUTOPILOT_FAST_ROOT = 'off';
  for (const key of [
    'AUTOPILOT_PARENT_RUN_ID',
    'AUTOPILOT_ROOT_RUN_ID',
    'AUTOPILOT_WORKTREE_ROOT_RUN_ID',
    'AUTOPILOT_PARENT_SESSION_ID',
    'AUTOPILOT_DISPATCH_DEPTH',
    'AUTOPILOT_MISSION_ROOT_RUN_ID',
    'ENGINE_CAPABILITY_FILE',
  ]) delete env[key];
  env.PATH = bin + path.delimiter + (env.PATH || '');
  return { env, bin };
}

function writeStub(bin, filesToWrite) {
  const stub = path.join(bin, 'grok');
  const payloadJson = JSON.stringify(filesToWrite);
  fs.writeFileSync(stub, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const files = ${payloadJson};
for (const [rel, content] of Object.entries(files)) {
  const dst = path.join(process.cwd(), rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, content, 'utf8');
}
process.exit(0);
`, { mode: 0o755 });
  return stub;
}

function dispatch(cwd, env, branch, opts = {}) {
  const prompt = path.join(opts.promptDir || path.dirname(cwd), `prompt-${branch.replace(/[^A-Za-z0-9_-]/g, '_')}.txt`);
  fs.writeFileSync(prompt, 'Make a small clean update.\n');
  const args = [
    opts.railPath || HETERO,
    '--runner', 'grok', '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--prompt-file', prompt,
    '--branch', branch,
    '--effort', 'low',
    '--timeout', '15s',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
  ];
  if (opts.repoRoot) {
    args.push('--repo-root', opts.repoRoot);
  }
  const res = cp.spawnSync('bash', args, {
    encoding: 'utf8',
    cwd,
    timeout: 90000,
    env,
  });
  let parsed = null;
  const stdoutLines = (res.stdout || '').trim().split('\n').filter(Boolean);
  for (let i = stdoutLines.length - 1; i >= 0; i--) {
    try { parsed = JSON.parse(stdoutLines[i]); break; } catch { /* scan upward */ }
  }
  return { res, parsed };
}

function makeFarm(replacements) {
  const root = mk('rrb-farm-');
  for (const name of fs.readdirSync(ROOT)) {
    if (name === 'scripts' || name === '.git') continue;
    fs.symlinkSync(path.join(ROOT, name), path.join(root, name));
  }
  const sdir = path.join(root, 'scripts');
  fs.mkdirSync(sdir);
  for (const name of fs.readdirSync(SCRIPTS)) {
    if (Object.prototype.hasOwnProperty.call(replacements, name)) continue;
    fs.symlinkSync(path.join(SCRIPTS, name), path.join(sdir, name));
  }
  for (const [name, contentOrFn] of Object.entries(replacements)) {
    const srcPath = path.join(SCRIPTS, name);
    const orig = fs.readFileSync(srcPath, 'utf8');
    const content = typeof contentOrFn === 'function' ? contentOrFn(orig) : contentOrFn;
    if (typeof contentOrFn === 'function') {
      assert.notStrictEqual(content, orig, `farm mutation matched nothing in ${name}`);
    }
    fs.writeFileSync(path.join(sdir, name), content, { mode: 0o755 });
  }
  return path.join(sdir, 'dispatch-hetero.sh');
}

function refExists(repo, ref, env) {
  const r = git(repo, ['rev-parse', '--verify', '--quiet', ref], env, { allowFail: true, raw: true });
  return r.status === 0;
}

test('committed branch lands in --repo-root while main repo HEAD, working tree, and remotes stay unchanged', { timeout: 90000 }, () => {
  const dir = mk('rrb-ok-');
  const { env, bin } = railEnv(dir);
  const { mainRepo, cloneRepo, baseSha } = initMainAndClone(dir, env);
  writeStub(bin, { 'deliverable.txt': 'shipped from clone\n' });

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/rrb-ok', { repoRoot: mainRepo });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.match(String(parsed.commit || ''), /^[0-9a-f]{40}$/, combined);
  assert.notStrictEqual(parsed.commit, baseSha);
  // Why null and not the branch name: the rail runs INSIDE --repo-root, so the
  // candidate is committed there and sync_branch_to_repo_root skips as
  // same-repo (null, no error field). Delivery into --repo-root — what this
  // test has always guarded — now happens by execution; checked below.
  assert.strictEqual(parsed.repo_root_branch, null, combined);
  assert.strictEqual('repo_root_branch_error' in parsed, false, `unexpected error field\n${combined}`);

  // Main repo received the branch commit, without moving HEAD, touching worktree, or adding remotes.
  assert.strictEqual(git(mainRepo, ['rev-parse', 'refs/heads/feat/rrb-ok'], env), parsed.commit);
  assert.strictEqual(git(mainRepo, ['show', `${parsed.commit}:deliverable.txt`], env), 'shipped from clone');
  assert.strictEqual(git(mainRepo, ['symbolic-ref', 'HEAD'], env), 'refs/heads/develop');
  assert.strictEqual(git(mainRepo, ['rev-parse', 'HEAD'], env), baseSha);
  assert.strictEqual(git(mainRepo, ['status', '--porcelain'], env), '');
  assert.strictEqual(fs.existsSync(path.join(mainRepo, 'deliverable.txt')), false);
  assert.strictEqual(git(mainRepo, ['remote'], env), '');
});

test('existing diverged branch in --repo-root is not overwritten: the run attaches at its tip and the candidate descends from it', { timeout: 90000 }, () => {
  const dir = mk('rrb-nonff-');
  const { env, bin } = railEnv(dir);
  const { mainRepo, cloneRepo, baseSha } = initMainAndClone(dir, env);

  // Create a diverged branch of the same name in mainRepo, then return HEAD to develop.
  git(mainRepo, ['checkout', '-q', '-b', 'feat/rrb-nonff'], env);
  fs.writeFileSync(path.join(mainRepo, 'main-only.txt'), 'diverged in main\n');
  git(mainRepo, ['add', 'main-only.txt'], env);
  git(mainRepo, ['commit', '-q', '-m', 'diverged main commit'], env);
  const divergedSha = git(mainRepo, ['rev-parse', 'HEAD'], env);
  git(mainRepo, ['checkout', '-q', 'develop'], env);

  writeStub(bin, { 'clone-only.txt': 'from clone\n' });
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/rrb-nonff', { repoRoot: mainRepo });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  // Why no repo_root_branch_error anymore: there is no fetch left to refuse —
  // the rail runs INSIDE --repo-root and commits the candidate there, so the
  // sync skips as same-repo (null, no error). The diverged-fetch refusal shape
  // is guarded on the offload path: dispatch-hetero-offload.test.js ("a
  // diverged local branch in --repo-root reports repo_root_branch_error").
  assert.strictEqual(parsed.repo_root_branch, null, combined);
  assert.strictEqual('repo_root_branch_error' in parsed, false, combined);

  // The diverged branch MUST NOT be overwritten: the run attaches at its tip,
  // so the candidate descends from it and the diverged commit stays reachable.
  const anc = git(mainRepo, ['merge-base', '--is-ancestor', divergedSha, 'refs/heads/feat/rrb-nonff'], env, { allowFail: true, raw: true });
  assert.strictEqual(anc.status, 0, 'the diverged commit must remain an ancestor of the branch tip');
  assert.strictEqual(git(mainRepo, ['rev-parse', 'refs/heads/feat/rrb-nonff'], env), parsed.commit);
  assert.strictEqual(git(mainRepo, ['symbolic-ref', 'HEAD'], env), 'refs/heads/develop');
  assert.strictEqual(git(mainRepo, ['rev-parse', 'HEAD'], env), baseSha);
  assert.strictEqual(git(mainRepo, ['remote'], env), '');
  // Delivery is by execution inside --repo-root: the caller's clone never held
  // the branch (the old fetch-from-clone expectation predates the cd).
  assert.strictEqual(refExists(cloneRepo, 'refs/heads/feat/rrb-nonff', env), false);
  assert.notStrictEqual(parsed.commit, divergedSha);
});

test('checked-out branch of the same name in --repo-root is not overwritten: the run continues on a fresh -c<nonce> branch', { timeout: 90000 }, () => {
  const dir = mk('rrb-checkedout-');
  const { env, bin } = railEnv(dir);
  const { mainRepo, cloneRepo, baseSha } = initMainAndClone(dir, env);

  // Keep feat/rrb-checkedout checked out in mainRepo at baseSha (even though commit would be ff).
  git(mainRepo, ['checkout', '-q', '-b', 'feat/rrb-checkedout'], env);

  writeStub(bin, { 'checkedout-test.txt': 'from clone\n' });
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/rrb-checkedout', { repoRoot: mainRepo });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  // Why no repo_root_branch_error anymore: no fetch is attempted — the rail
  // runs INSIDE --repo-root, and the checked-out branch is preserved by
  // continuing on a per-call random `<branch>-c<nonce>` branch that the
  // receipt names in its branch field (sync skips as same-repo: null).
  assert.strictEqual(parsed.repo_root_branch, null, combined);
  assert.strictEqual('repo_root_branch_error' in parsed, false, combined);
  assert.notStrictEqual(parsed.branch, 'feat/rrb-checkedout');
  assert.match(String(parsed.branch || ''), /^feat\/rrb-checkedout-c[A-Za-z0-9]{6}$/);
  assert.strictEqual(git(mainRepo, ['rev-parse', `refs/heads/${parsed.branch}`], env), parsed.commit);

  // Main repo checked-out branch, HEAD, and working tree are completely untouched.
  assert.strictEqual(git(mainRepo, ['symbolic-ref', 'HEAD'], env), 'refs/heads/feat/rrb-checkedout');
  assert.strictEqual(git(mainRepo, ['rev-parse', 'HEAD'], env), baseSha);
  assert.strictEqual(git(mainRepo, ['rev-parse', 'refs/heads/feat/rrb-checkedout'], env), baseSha);
  assert.strictEqual(git(mainRepo, ['status', '--porcelain'], env), '');
});

test('omitting --repo-root skips fetch-back and sets repo_root_branch to null', { timeout: 90000 }, () => {
  const dir = mk('rrb-omit-');
  const { env, bin } = railEnv(dir);
  const { mainRepo, cloneRepo } = initMainAndClone(dir, env);
  writeStub(bin, { 'omit.txt': 'no repo-root\n' });

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/rrb-omit');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.repo_root_branch, null, combined);
  assert.strictEqual('repo_root_branch_error' in parsed, false, combined);
  assert.strictEqual(refExists(mainRepo, 'refs/heads/feat/rrb-omit', env), false);
});

test('--repo-root equal to worktree clone skips fetch-back and sets repo_root_branch to null', { timeout: 90000 }, () => {
  const dir = mk('rrb-same-');
  const { env, bin } = railEnv(dir);
  const { cloneRepo } = initMainAndClone(dir, env);
  writeStub(bin, { 'same.txt': 'same repo\n' });

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/rrb-same', { repoRoot: cloneRepo });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.repo_root_branch, null, combined);
  assert.strictEqual('repo_root_branch_error' in parsed, false, combined);
  assert.strictEqual(git(cloneRepo, ['rev-parse', 'refs/heads/feat/rrb-same'], env), parsed.commit);
});

test('negative control: removing sync_branch_to_repo_root leaves the repo_root_branch receipt stamp absent while the branch still lands in --repo-root', { timeout: 90000 }, () => {
  const dir = mk('rrb-neg-');
  const { env, bin } = railEnv(dir);
  const { mainRepo, cloneRepo } = initMainAndClone(dir, env);
  writeStub(bin, { 'neg.txt': 'negative control\n' });

  const strippedRail = makeFarm({
    'dispatch-hetero.sh': (src) => src.replaceAll('  sync_branch_to_repo_root\n', '  :\n'),
  });

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/rrb-neg', {
    repoRoot: mainRepo,
    railPath: strippedRail,
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  // The stamp's only producer is the sync call: without it the receipt carries
  // no repo_root_branch field at all (absent-vs-null is the observable delta).
  assert.strictEqual('repo_root_branch' in parsed, false, `expected repo_root_branch absent when push-back removed\n${combined}`);
  assert.strictEqual('repo_root_branch_error' in parsed, false, combined);
  // Delivery does NOT depend on the sync call: the rail runs inside --repo-root
  // and commits the candidate there regardless (the old "main repo without the
  // branch" expectation predates the cd).
  assert.strictEqual(refExists(mainRepo, 'refs/heads/feat/rrb-neg', env), true);
});
