'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/dispatch-hetero-resume-on-timeout.test.js
//
// depth0-H (c): --resume-on-timeout. A timeout that left a clean candidate commit
// (candidate_ref = worktree HEAD) re-dispatches ONCE on the same branch from
// candidate_ref when the flag was given; the final result carries resumed_from_run +
// resume_count. Cap: one — a second timeout is terminal (no further re-dispatch).
//
// The fake grok stub encodes its attempt number in the git history (the rail runs the
// worker EDIT-ONLY with env -i, so no env/state file reaches it): one commit past the
// base = first attempt.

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
      GIT_AUTHOR_NAME: 'resume-timeout-test',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 'resume-timeout-test',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
  if (!opts.allowFail) {
    assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed:\n${res.stderr || ''}`);
  }
  return opts.raw ? res : (res.stdout || '').trim();
}

function initRepo(dir, env, opts = {}) {
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'develop'], env);
  git(repo, ['config', 'user.name', 'resume-timeout-test'], env);
  git(repo, ['config', 'user.email', 't@t'], env);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, ['add', 'README.md'], env);
  git(repo, ['commit', '-q', '-m', 'base'], env);
  if (opts.hideUntracked) {
    // Finding [resume-dirty-worktree]: repo config must not hide residual untracked files
    // from the resume cleanliness check.
    git(repo, ['config', 'status.showUntrackedFiles', 'no'], env);
  }
  return repo;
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

  for (const d of [home, tmp, runsDir, capDir, bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(fakeStatfs, JSON.stringify({ free_pct: 80 }), 'utf8');

  env.HOME = home;
  env.TMPDIR = tmp;
  // Sandbox HOME under /tmp (or /fast/*/tmp) makes resolve-repo-placement refuse the
  // default /fast/<user> parent; "off" keeps placement inside the fixture repo.
  env.AUTOPILOT_FAST_ROOT = 'off';
  env.AUTOPILOT_ACCOUNTS_DIR = path.join(dir, 'no-accounts');
  env.AUTOPILOT_DISK_GUARD_FAKE_STATFS = fakeStatfs;
  env.AUTOPILOT_STRIKE_WRITER = 'off';
  env.ENGINE_CAPABILITY_DIR = capDir;
  env.AUTOPILOT_TEST_CN_GATE_OFF = '1';
  env.FLEET_ADDRESS = 'testns/build/lane--claude';
  env.AUTOPILOT_NONCLAUDE_HOME_DENY = '0';
  env.DISPATCH_QUIET = '1';
  env.AUTOPILOT_DISPATCH_ROLE = 'probe-resume-timeout-fixture';
  env.DISPATCH_DETACH = '0'; // inline: both attempts' results land on this stdout
  env.AUTOPILOT_GROK_EFFORT_PROBE = '0';
  env.AUTOPILOT_DISPATCH_USAGE = 'off';
  env.AUTOPILOT_RUNNER_HOME_FALLBACK = 'off';
  env.AUTOPILOT_EMPTY_GRACE_MS = '200';
  env.AUTOPILOT_SETTLE_MS = '200';
  env.AUTOPILOT_STABLE_POLLS = '1';
  env.AUTOPILOT_DISPATCH_RUNS_DIR = runsDir;
  env.AUTOPILOT_OUTBOUND_SCAN_ALLOW = path.join(dir, 'no-allow');
  for (const key of [
    'AUTOPILOT_PARENT_RUN_ID',
    'AUTOPILOT_ROOT_RUN_ID',
    'AUTOPILOT_WORKTREE_ROOT_RUN_ID',
    'AUTOPILOT_PARENT_SESSION_ID',
    'AUTOPILOT_DISPATCH_DEPTH',
    'AUTOPILOT_MISSION_ROOT_RUN_ID',
    'ENGINE_CAPABILITY_FILE',
    'AUTOPILOT_RESUME_COUNT',
    'AUTOPILOT_RESUMED_FROM_RUN',
    'AUTOPILOT_RESUME_REDISPATCH',
    'LOCAL_BUSY_REDISPATCH',
    'AUTOPILOT_HETERO_FELL_BACK',
  ]) delete env[key];
  env.PATH = bin + path.delimiter + (env.PATH || '');
  return { env, bin };
}

// The stub sees no env (the rail runs workers with env -i), so attempt number comes from
// the worktree's history: base repo has exactly one commit, and the first attempt leaves
// exactly one more (its candidate commit) before hanging.
function writeStub(bin, mode) {
  const stub = path.join(bin, 'grok');
  const body =
    mode === 'always-hang'
      ? `const n = Number(cp.execSync('git rev-list --count HEAD', { cwd: process.cwd(), encoding: 'utf8' }).trim());
if (n <= 2) {
  fs.writeFileSync(path.join(process.cwd(), 'partial.txt'), 'partial work ' + n);
  sh('git add -A && git commit -q -m candidate');
}
cp.execSync('sleep 300');`
      : mode === 'hang-no-commit'
      ? `cp.execSync('sleep 300');`
      : mode === 'hang-with-residual'
      ? `fs.writeFileSync(path.join(process.cwd(), 'partial.txt'), 'partial work');
  sh('git add -A && git commit -q -m candidate');
  fs.writeFileSync(path.join(process.cwd(), 'unfinished.txt'), 'residual work not in candidate_ref');
  cp.execSync('sleep 300');`
      : `const n = Number(cp.execSync('git rev-list --count HEAD', { cwd: process.cwd(), encoding: 'utf8' }).trim());
if (n <= 1) {
  fs.writeFileSync(path.join(process.cwd(), 'partial.txt'), 'partial work');
  sh('git add -A && git commit -q -m candidate');
  cp.execSync('sleep 300');
} else {
  fs.writeFileSync(path.join(process.cwd(), 'deliverable.txt'), 'resumed work');
}`;
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env node
'use strict';
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
function sh(cmd) { return cp.execSync(cmd, { cwd: process.cwd(), encoding: 'utf8' }); }
${body}
`,
    { mode: 0o755 },
  );
  return stub;
}

function dispatch(cwd, env, branch, stubMode, opts = {}) {
  const prompt = path.join(cwd, `prompt-${branch.replace(/[^A-Za-z0-9_-]/g, '_')}.txt`);
  fs.writeFileSync(prompt, 'Make a small clean update.\n');
  const args = [
    opts.railPath || HETERO,
    '--runner', 'grok', '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--prompt-file', prompt,
    '--branch', branch,
    '--effort', 'low',
    '--timeout', '180s',
    '--idle-timeout', '4s',
    '--commit-quiet-secs', '0',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
  ];
  if (opts.resumeOnTimeout) args.push('--resume-on-timeout');
  if (opts.afterRun) {
    args.push('--after-run', opts.afterRun, '--attempt-id', opts.attemptId || 'attempt-1', '--lane-runs', opts.laneRuns);
  }
  writeStub(envBinDir(env), stubMode);
  const res = cp.spawnSync('bash', args, {
    encoding: 'utf8',
    cwd,
    timeout: opts.timeoutMs || 300000,
    env,
  });
  // Every result JSON line the rail printed (one per attempt; the last is the final one).
  const results = [];
  for (const line of (res.stdout || '').trim().split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === 'object' && typeof o.status === 'string') results.push(o);
    } catch { /* not a result line */ }
  }
  return { res, results, final: results[results.length - 1] };
}

function envBinDir(env) {
  return (env.PATH || '').split(path.delimiter)[0];
}

function writeCloseoutHook(dir) {
  const hookLog = path.join(dir, 'hook-calls.jsonl');
  const hook = path.join(dir, 'after-run-hook');
  fs.writeFileSync(hook, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const rec = { run: process.env.LANE_RUN_ID || '', class: process.env.LANE_ATTEMPT_CLASS || '', impl: null };
try { rec.impl = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); } catch (e) { rec.impl = { error: String(e) }; }
fs.appendFileSync(${JSON.stringify(hookLog)}, JSON.stringify(rec) + '\\n');
process.exit(0);
`, { mode: 0o755 });
  return { hook, hookLog };
}

function readHookCalls(hookLog) {
  if (!fs.existsSync(hookLog)) return [];
  return fs.readFileSync(hookLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function collectReceipts(laneRuns) {
  const receipts = [];
  function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (name === 'after-run.json') receipts.push(p);
    }
  }
  walk(laneRuns);
  return receipts;
}

test('successful timeout resume invokes the lane closeout hook exactly once', { timeout: 300000 }, () => {
  const dir = mk('resume-closeout-');
  const { env } = railEnv(dir);
  const repo = initRepo(dir, env);
  const laneRuns = path.join(dir, 'lane-runs');
  fs.mkdirSync(laneRuns, { recursive: true });
  const { hook, hookLog } = writeCloseoutHook(dir);

  const { res, results } = dispatch(repo, env, 'feat/resume-closeout', 'resume-then-succeed', {
    resumeOnTimeout: true, afterRun: hook, laneRuns,
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.equal(results.length, 2, `expected timeout + resumed run, got ${results.length}\n${combined}`);
  assert.equal(results[1].status, 'committed', combined);
  const calls = readHookCalls(hookLog);
  assert.equal(calls.length, 1, `final resume must close out exactly once, got ${JSON.stringify(calls)}\n${combined}`);
  assert.equal(calls[0].impl && calls[0].impl.status, 'committed', JSON.stringify(calls[0]));
  assert.equal(calls[0].run, results[1].run_id, JSON.stringify(calls[0]));
  const receipts = collectReceipts(laneRuns);
  assert.equal(receipts.length, 1, `expected one receipt, got ${JSON.stringify(receipts)}\n${combined}`);
  assert.ok(receipts[0].includes(results[1].run_id), receipts[0]);
  assert.equal(fs.existsSync(path.join(laneRuns, results[0].run_id, 'attempt-1', 'after-run.json')), false,
    'predecessor timeout must not close out during resume handoff');
});

test('timeout with candidate commit resumes once on the same branch (resume_count=1)', { timeout: 300000 }, () => {
  const dir = mk('resume-ok-');
  const { env } = railEnv(dir);
  const repo = initRepo(dir, env);

  const { res, results, final } = dispatch(repo, env, 'feat/resume-ok', 'resume-then-succeed', { resumeOnTimeout: true });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(res.status !== undefined, `rail exited unexpectedly: ${combined}`);

  // Exactly two attempts: the timed-out first, the resumed second (cap: one).
  assert.equal(results.length, 2, `expected 2 result JSONs (timeout + resumed run), got ${results.length}\n${combined}`);
  const [first, second] = results;

  // First attempt: a failure that is a timeout and left a candidate commit.
  assert.equal(first.status, 'failure', `first attempt must be a failure\n${JSON.stringify(first)}`);
  assert.equal(first.timed_out, true, `first attempt must be timed_out\n${JSON.stringify(first)}`);
  assert.match(String(first.candidate_ref || ''), /^[0-9a-f]{40}$/, `first attempt must carry candidate_ref\n${JSON.stringify(first)}`);
  assert.equal('resumed_from_run' in first, false, `first dispatch must not carry resume fields\n${JSON.stringify(first)}`);
  assert.equal('resume_count' in first, false, combined);
  assert.ok(first.run_id, `first attempt must have a run id\n${JSON.stringify(first)}`);

  // Second attempt: the same branch, resumed from the candidate, committed.
  assert.equal(second.status, 'committed', `resumed run must commit\n${JSON.stringify(second)}\n${combined}`);
  assert.equal(second.branch, 'feat/resume-ok', `resumed run must stay on the same branch\n${JSON.stringify(second)}`);
  assert.equal(second.resumed_from_run, first.run_id, `resumed_from_run must name the timed-out predecessor\n${JSON.stringify(second)}`);
  assert.equal(second.resume_count, 1, `resume_count must be 1\n${JSON.stringify(second)}`);
  assert.equal(second.base, first.candidate_ref, `resumed run must start from candidate_ref\n${JSON.stringify(second)}`);
  assert.match(String(second.commit || ''), /^[0-9a-f]{40}$/, combined);
  assert.notStrictEqual(second.commit, first.candidate_ref, 'the resumed run must add its own commit');

  // Same branch in the repo: the candidate is an ancestor of the final tip.
  assert.equal(git(repo, ['rev-parse', 'refs/heads/feat/resume-ok'], env), second.commit);
  const isAnc = git(repo, ['merge-base', '--is-ancestor', first.candidate_ref, second.commit], env, { allowFail: true, raw: true });
  assert.equal(isAnc.status, 0, 'candidate_ref must be an ancestor of the resumed tip');
  assert.equal(git(repo, ['show', `${second.commit}:deliverable.txt`], env).trim(), 'resumed work');
  assert.strictEqual(final, second);
});

test('negative control: two timeouts is terminal — no second resume', { timeout: 300000 }, () => {
  const dir = mk('resume-neg-');
  const { env } = railEnv(dir);
  const repo = initRepo(dir, env);

  const { res, results, final } = dispatch(repo, env, 'feat/resume-neg', 'always-hang', { resumeOnTimeout: true });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;

  // Exactly two attempts (the resume and its timeout) — the cap stops any third dispatch.
  assert.equal(results.length, 2, `expected exactly 2 result JSONs (cap: one resume), got ${results.length}\n${combined}`);
  const [first, second] = results;

  assert.equal(first.status, 'failure', combined);
  assert.equal(first.timed_out, true, combined);
  assert.match(String(first.candidate_ref || ''), /^[0-9a-f]{40}$/, combined);

  // The resumed run timed out again — but this time it FIRST committed a second candidate
  // (the stub commits whenever the history is <= 2 deep), so the cap guard itself is what
  // stops the third dispatch: with the counter removed, this candidate_ref would be
  // eligible for another resume and a third run would appear.
  assert.equal(second.status, 'failure', `second timeout must be terminal\n${JSON.stringify(second)}\n${combined}`);
  assert.equal(second.timed_out, true, combined);
  assert.equal(second.branch, 'feat/resume-neg', combined);
  assert.equal(second.resumed_from_run, first.run_id, `second run is the (single) resume\n${JSON.stringify(second)}`);
  assert.equal(second.resume_count, 1, combined);
  // The second attempt added its OWN candidate commit before hanging — distinct from the
  // first, and the reason the cap (not a missing candidate) is what terminates the chain.
  assert.match(String(second.candidate_ref || ''), /^[0-9a-f]{40}$/, `second attempt must carry its own candidate_ref\n${JSON.stringify(second)}\n${combined}`);
  assert.notStrictEqual(second.candidate_ref, first.candidate_ref, 'the resumed attempt must add a distinct candidate before hanging');
  assert.strictEqual(final, second);
  // Exactly two distinct runs (asserted above), and the branch tip is the second candidate:
  // the cap prevented a third dispatch even though a candidate was available to resume from.
  assert.equal(git(repo, ['rev-parse', 'refs/heads/feat/resume-neg'], env), second.candidate_ref);
});

test('negative control: timeout with residual untracked changes does not resume', { timeout: 300000 }, () => {
  const dir = mk('resume-residual-');
  const { env } = railEnv(dir);
  const repo = initRepo(dir, env, { hideUntracked: true });

  const { res, results } = dispatch(repo, env, 'feat/resume-residual', 'hang-with-residual', { resumeOnTimeout: true });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.equal(results.length, 1, `residual untracked work must not trigger a resume dispatch, got ${results.length}\n${combined}`);
  assert.equal(results[0].status, 'failure', combined);
  assert.equal(results[0].timed_out, true, combined);
  assert.match(String(results[0].candidate_ref || ''), /^[0-9a-f]{40}$/, combined);
  assert.equal('resume_count' in results[0], false, combined);
});

test('resume cleanliness check forces untracked visibility and dirty submodules', () => {
  for (const scriptRel of [
    'scripts/dispatch-hetero.sh',
    'platforms/codex/plugin/scripts/dispatch-hetero.sh',
  ]) {
    const source = fs.readFileSync(path.join(ROOT, scriptRel), 'utf8');
    const start = source.indexOf('_resume_on_timeout_eligible() {');
    assert.ok(start >= 0, `${scriptRel}: _resume_on_timeout_eligible missing`);
    const body = source.slice(start, start + 2500);
    assert.match(body, /status --porcelain --untracked-files=normal --ignore-submodules=none/,
      `${scriptRel}: resume cleanliness must force --untracked-files=normal --ignore-submodules=none`);
    assert.doesNotMatch(body, /status --porcelain --ignore-submodules=dirty/,
      `${scriptRel}: resume cleanliness must not ignore dirty submodules`);
  }
});

test('negative control: timeout with unchanged clean base HEAD does not resume', { timeout: 300000 }, () => {
  const dir = mk('resume-nocand-');
  const { env } = railEnv(dir);
  const repo = initRepo(dir, env);

  const { res, results } = dispatch(repo, env, 'feat/resume-nocand', 'hang-no-commit', { resumeOnTimeout: true });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.equal(results.length, 1, `unchanged base HEAD must not trigger a resume dispatch, got ${results.length}\n${combined}`);
  assert.equal(results[0].status, 'failure', combined);
  assert.equal(results[0].timed_out, true, combined);
  assert.equal(results[0].candidate_ref, null, `published candidate_ref must be null\n${JSON.stringify(results[0])}`);
  assert.equal('resume_count' in results[0], false, combined);
});

test('negative control: env markers alone cannot skip --keep-worktree', { timeout: 60000 }, () => {
  const dir = mk('resume-lease-');
  const { env } = railEnv(dir);
  const repo = initRepo(dir, env);
  env.AUTOPILOT_RESUME_REDISPATCH = '1';
  env.AUTOPILOT_RESUME_COUNT = '1';
  env.AUTOPILOT_RESUMED_FROM_RUN = 'hetero-forged-predecessor';
  const prompt = path.join(repo, 'prompt-lease.txt');
  fs.writeFileSync(prompt, 'noop\n');
  const r = cp.spawnSync('bash', [
    HETERO,
    '--runner', 'grok', '--pin-reason', 'test fixture', '--model', 'grok-4.5',
    '--prompt-file', prompt, '--branch', 'feat/resume-lease', '--effort', 'low',
    '--timeout', '30s', '--idle-timeout', '4s', '--commit-quiet-secs', '0',
    '--context-window', 'off', '--scaffold-tier', 'off', '--skill-mode', 'off', '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
    '--reuse-worktree', repo, '--expected-worktree-instance', 'a'.repeat(64),
  ], { cwd: repo, env, encoding: 'utf8', timeout: 30000 });
  const combined = `${r.stdout || ''}\n${r.stderr || ''}`;
  assert.match(combined, /--reuse-worktree requires --keep-worktree/, combined);
});

// ---------------------------------------------------------------------------
// Finding [detached-gate-helper]: the detach boundary serializes the functions the
// detached child's emit path calls (dispatch_detached_run's `declare -f` list). The
// resolver trio (_gb_abs_path/_gb_json_escape/sandbox_gate_bins_json) must ALL cross it,
// or every executable match degrades to "missing" inside the detached child. Negative
// control: without _gb_abs_path in the list the same detached run reports "missing".
// Finding [detached-resume-output]: the parent relays the result ONCE — before the resume
// conditional (finding [detached-duplicate-result] removed the second relay) — so
// maybe_resume_on_timeout's eligible re-exec happens AFTER the predecessor result is already
// on stdout; both attempts' JSONs land on one stdout, in order.
// ---------------------------------------------------------------------------

// Lift the detached child's `declare -f` name lists out of the rail verbatim and check
// the gate-bin resolver trio is on them (the child's emit -> sandbox_gate_bins_json ->
// _gb_abs_path chain must survive the setsid boundary).
test('both copies: detached declare -f list carries the gate-bin resolver trio', () => {
  for (const scriptRel of [
    'scripts/dispatch-hetero.sh',
    'platforms/codex/plugin/scripts/dispatch-hetero.sh',
  ]) {
    const source = fs.readFileSync(path.join(ROOT, scriptRel), 'utf8');
    const list = source.match(/declare -f ([^\n]*sandbox_gate_bins_json[^\n]*)/);
    assert.ok(list, `${scriptRel}: no declare -f list mentions sandbox_gate_bins_json`);
    const names = list[1].split(/\s+/);
    for (const fn of ['sandbox_gate_bins_json', '_gb_json_escape', '_gb_abs_path']) {
      assert.ok(names.includes(fn), `${scriptRel}: detached declare -f list lacks ${fn}`);
    }
  }
});

// Full detached end-to-end: same fixture rail as above with DISPATCH_DETACH=1 and the
// ledger coordinates the rail requires for the setsid branch. The stub's PATH is a
// relative component ("bin"), so resolution MUST walk _gb_abs_path — the negative
// control below drops that function from the serialized set and expects "missing".
function dispatchDetached(dir, env, branch, stubMode, opts = {}) {
  const ledger = path.join(dir, 'ledger.jsonl');
  const r = cp.spawnSync('bash', [path.join(ROOT, 'scripts', 'run-ledger.sh'), 'init', '--ledger', ledger], {
    cwd: dir, env, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(r.status, 0, `run-ledger init failed:\n${r.stderr}`);
  const prompt = path.join(dir, 'prompt-detach.txt');
  fs.writeFileSync(prompt, 'Make a small clean update.\n');
  writeStub(envBinDir(env), stubMode);
  const args = [
    HETERO,
    '--runner', 'grok', '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--prompt-file', prompt,
    '--branch', branch,
    '--effort', 'low',
    '--timeout', '180s',
    '--idle-timeout', '4s',
    '--commit-quiet-secs', '0',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
    '--ledger', ledger,
    '--run-id', `hetero-detach-${branch.replace(/[^A-Za-z0-9_-]/g, '_')}`,
    '--stage', 'implement',
  ];
  if (opts.resumeOnTimeout) args.push('--resume-on-timeout');
  if (opts.afterRun) {
    args.push('--after-run', opts.afterRun, '--attempt-id', opts.attemptId || 'attempt-1', '--lane-runs', opts.laneRuns);
  }
  // Finding [detached-fixture-disabled]: the detached tests MUST cross the setsid boundary.
  // railEnv keeps DISPATCH_DETACH=0 so the INLINE tests land both attempts' results on one
  // stdout; passing that env unchanged made every dispatchDetached run take the inline path.
  // Override it HERE only — the env object is rebuilt fresh from railEnv per test, so this
  // never leaks into an inline run.
  const res = cp.spawnSync('bash', args, {
    encoding: 'utf8',
    cwd: dir,
    timeout: opts.timeoutMs || 300000,
    env: { ...env, DISPATCH_DETACH: '1' },
  });
  const results = [];
  for (const line of (res.stdout || '').trim().split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === 'object' && typeof o.status === 'string') results.push(o);
    } catch { /* not a result line */ }
  }
  return { res, results };
}

// The rail's detach branch builds a state file that serializes `declare -f` lists; the
// test-only seam below (read only in dispatch_detached_run) drops one named function so
// the negative control can prove the child really needs it.
test('detached successful timeout resume invokes the lane closeout hook exactly once', { timeout: 300000 }, () => {
  const dir = mk('resume-detach-closeout-');
  const { env } = railEnv(dir);
  const repo = initRepo(dir, env);
  const laneRuns = path.join(dir, 'lane-runs');
  fs.mkdirSync(laneRuns, { recursive: true });
  const { hook, hookLog } = writeCloseoutHook(dir);

  const { res, results } = dispatchDetached(repo, env, 'feat/resume-detach-closeout', 'resume-then-succeed', {
    resumeOnTimeout: true, afterRun: hook, laneRuns,
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.equal(results.length, 2, `detached run must print both attempts, got ${results.length}\n${combined}`);
  assert.equal(results[1].status, 'committed', combined);
  const calls = readHookCalls(hookLog);
  assert.equal(calls.length, 1, `detached final resume must close out exactly once, got ${JSON.stringify(calls)}\n${combined}`);
  assert.equal(calls[0].impl && calls[0].impl.status, 'committed', JSON.stringify(calls[0]));
  const receipts = collectReceipts(laneRuns);
  assert.equal(receipts.length, 1, `expected one receipt, got ${JSON.stringify(receipts)}\n${combined}`);
  assert.equal(fs.existsSync(path.join(laneRuns, results[0].run_id, 'attempt-1', 'after-run.json')), false,
    'detached predecessor timeout must not close out during resume handoff');
});

test('detached (DISPATCH_DETACH=1): two-attempt resume contract and gate bins survive the boundary', { timeout: 300000 }, () => {
  const dir = mk('resume-detach-');
  const { env } = railEnv(dir);
  const repo = initRepo(dir, env);

  // Positive: eligible timeout resume in detach mode — predecessor result AND resumed
  // result on ONE stdout, in order (finding [detached-resume-output]).
  const { res, results } = dispatchDetached(repo, env, 'feat/resume-detach-ok', 'resume-then-succeed', { resumeOnTimeout: true });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.equal(results.length, 2, `detached run must print BOTH attempts' results, got ${results.length}\n${combined}`);
  const [first, second] = results;
  assert.equal(first.status, 'failure', combined);
  assert.equal(first.timed_out, true, combined);
  assert.match(String(first.candidate_ref || ''), /^[0-9a-f]{40}$/, combined);
  assert.equal(second.status, 'committed', `resumed run must commit\n${JSON.stringify(second)}\n${combined}`);
  assert.equal(second.resumed_from_run, first.run_id, combined);
  assert.equal(second.resume_count, 1, combined);
  assert.equal(second.base, first.candidate_ref, combined);

  // Finding [detached-gate-helper]: the detached child resolved the gate executables
  // against the fixture PATH — an absolute node path, never "missing". (The fixture bin
  // holds only the grok stub; node resolves from the inherited PATH — the point is that
  // _gb_abs_path crossed the boundary, so the match survives instead of degrading.)
  const gates = second.sandbox_gate_bins;
  assert.ok(gates && typeof gates === 'object', `result must carry sandbox_gate_bins\n${JSON.stringify(second)}`);
  assert.match(String(gates.node || ''), /^\//, `node must resolve to an absolute path through _gb_abs_path, got ${JSON.stringify(gates.node)}`);
  assert.notEqual(gates.node, 'missing', combined);
  assert.match(String(gates.git || ''), /^\//, `git must resolve too, got ${JSON.stringify(gates.git)}`);
});

test('negative control [detached-gate-helper]: without _gb_abs_path crossing, bins degrade to missing', { timeout: 300000 }, () => {
  const dir = mk('resume-detach-neg-');
  const { env } = railEnv(dir);
  const repo = initRepo(dir, env);
  // Seam (test-only, read in dispatch_detached_run; honoured only with the BL-0099
  // switch): the child loses _gb_abs_path.
  env.AUTOPILOT_TEST_ALLOW_HETERO_SEAMS = '1';
  env.AUTOPILOT_TEST_DETACH_DROP_FUNC = '_gb_abs_path';
  // Terminal mode: no resume — the single result is the one that must show the degradation.
  const { res, results } = dispatchDetached(repo, env, 'feat/resume-detach-neg', 'hang-no-commit', {});
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.equal(results.length, 1, `expected one result, got ${results.length}\n${combined}`);
  const gates = results[0].sandbox_gate_bins;
  assert.ok(gates && typeof gates === 'object', combined);
  assert.equal(gates.node, 'missing', `negative control must degrade node to missing when _gb_abs_path does not cross, got ${JSON.stringify(gates.node)}`);
});

// Finding [detached-duplicate-result]: the second timeout hits the resume cap (RESUME_COUNT=1),
// so maybe_resume_on_timeout DECLINES and the parent falls through to the end. Before the fix
// the timed-out result was relayed twice (once before the resume call, once after it declined):
// three result JSONs for two attempts. Now each attempt prints exactly once — two records.
test('detached (DISPATCH_DETACH=1): second timeout is terminal — exactly two result records, no duplicate relay', { timeout: 300000 }, () => {
  const dir = mk('resume-detach-cap-');
  const { env } = railEnv(dir);
  const repo = initRepo(dir, env);

  const { res, results } = dispatchDetached(repo, env, 'feat/resume-detach-cap', 'always-hang', { resumeOnTimeout: true });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;

  // Exactly two attempts (the resume and its timeout) — the cap stops any third dispatch,
  // and the single-relay fix stops the duplicate print of the timed-out result.
  assert.equal(results.length, 2, `expected exactly 2 result JSONs (cap: one resume, no duplicate relay), got ${results.length}\n${combined}`);
  const [first, second] = results;

  assert.equal(first.status, 'failure', combined);
  assert.equal(first.timed_out, true, combined);
  assert.match(String(first.candidate_ref || ''), /^[0-9a-f]{40}$/, combined);

  // The resumed run timed out again but had ALREADY committed its own candidate (the stub
  // commits whenever the history is <= 2 deep), so the cap guard — not a missing candidate —
  // is what terminates the chain. The declined resume must NOT reprint this result.
  assert.equal(second.status, 'failure', `second timeout must be terminal\n${JSON.stringify(second)}\n${combined}`);
  assert.equal(second.timed_out, true, combined);
  assert.equal(second.branch, 'feat/resume-detach-cap', combined);
  assert.equal(second.resumed_from_run, first.run_id, `second run is the (single) resume\n${JSON.stringify(second)}`);
  assert.equal(second.resume_count, 1, combined);
  assert.match(String(second.candidate_ref || ''), /^[0-9a-f]{40}$/, `second attempt must carry its own candidate_ref\n${JSON.stringify(second)}\n${combined}`);
  assert.notStrictEqual(second.candidate_ref, first.candidate_ref, 'the resumed attempt must add a distinct candidate before hanging');
  assert.strictEqual(results[results.length - 1], second);
  // The branch tip is the second candidate: the cap prevented a third dispatch.
  assert.equal(git(repo, ['rev-parse', 'refs/heads/feat/resume-detach-cap'], env), second.candidate_ref);
});
