// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/dispatch-hetero-mode-mismatch.test.js
//
// C6 (Fleet-Task 01MA1HY7AEYEPF35RGCFV7XERG): dispatch-hetero.sh compares what the round NEEDS
// (implementer role, or a brief that asks for a commit) with what the runner ACTUALLY runs under
// (the one cannot-write mode this rail can hand a worker: --sandbox read-only, codex only).
// On mismatch it stamps the run manifest with `mode_mismatch` {requested, runner_mode, runner}
// and prints ONE stderr warn line — RECORD only: no new exit code, nothing blocked.
//
// Negative control: a farm copy of dispatch-hetero.sh with the `dispatch_record_write_mode_mismatch`
// call line removed proves the manifest DOES carry mode_mismatch before the removal and does NOT
// after it (the test's mismatch assertions go red on the mutated rail).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SCRIPTS = __dirname;
const REPO_ROOT = path.resolve(SCRIPTS, '..');
const HETERO = path.join(SCRIPTS, 'dispatch-hetero.sh');

// A valid 26-char ULID (Crockford base32) for the fixture ticket.
const TASK = '01MA1HY7AEYEPF35RGCFV7XERG';

const dirs = [];
function mk(prefix) {
  // The host /tmp can be read-only (dispatch sandboxes); fall back to a writable scratch chain.
  const candidates = [process.env.TMPDIR, os.tmpdir(), '/dev/shm', path.join(REPO_ROOT, '.scratch')];
  let lastErr;
  for (const base of candidates) {
    if (!base) continue;
    try {
      fs.mkdirSync(base, { recursive: true });
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
      dirs.push(dir);
      return dir;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('no writable scratch base');
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

// The read-only seat needs a real fleet binary (prefetch_ticket_into_prompt dies without one)
// and a writable worktree parent OUTSIDE every repo. The fixture repo lives under /dev/shm so
// `git worktree add` can create refs even when the launching checkout's .git is read-only.
function makeWorld(prefix) {
  const root = mk(prefix);
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const bin = path.join(root, 'bin');
  const runs = path.join(root, 'runs');
  const locks = path.join(root, 'locks');
  const worktrees = path.join(root, 'worktrees');
  const sessionMode = path.join(root, 'session-mode');
  const capStore = path.join(root, 'cap-store');
  const livedir = path.join(root, 'livedir');
  const prompt = path.join(root, 'prompt.txt');
  for (const d of [repo, home, tmp, bin, runs, locks, worktrees, sessionMode, capStore, livedir, path.join(home, '.codex')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.chmodSync(locks, 0o700);
  // Minimal codex auth fixture so prepare_managed_codex_home succeeds cleanly.
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"OPENAI_API_KEY":"fixture"}\n', { mode: 0o600 });
  // Deliberately NOT an implementer brief by header/wording (no commit ask in the first 30
  // lines): the needs side of the mismatch case comes from AUTOPILOT_DISPATCH_ROLE=implementer.
  fs.writeFileSync(prompt, 'Inspect environment only. Do not edit files.\n');

  const env = {
    PATH: bin + path.delimiter + (process.env.PATH || '/usr/bin:/bin'),
    HOME: home,
    LANG: 'C.UTF-8',
    TMPDIR: tmp,
    TERM: 'dumb',
    // Rail / test harness control knobs (parent-only):
    AUTOPILOT_TEST_CN_GATE_OFF: '1',
    // The fixture home is outside any fast root; disable the fast-root
    // worktree-location refusal so the mode-mismatch check (not the host disk
    // setting) is what is under test.
    AUTOPILOT_FAST_ROOT: 'off',
    AUTOPILOT_DATA_CLASS_LANE_MODE: 'off',
    AUTOPILOT_NONCLAUDE_HOME_DENY: '0', // bwrap cannot nest here; the deny sandbox is not the subject
    AUTOPILOT_DISPATCH_RUNS_DIR: runs,
    AUTOPILOT_TICKET_LOCK_DIR: locks,
    AUTOPILOT_DISPATCH_USAGE: 'off',
    AUTOPILOT_RUNNER_HOME_FALLBACK: 'off',
    AUTOPILOT_GROK_EFFORT_PROBE: '0',
    AUTOPILOT_ENDPOINT_PREPROBE: 'off',
    AUTOPILOT_SESSION_MODE_DIR: sessionMode,
    ENGINE_CAPABILITY_DIR: capStore,
    AUTOPILOT_HUB_BREAKER: '0',
    AUTOPILOT_LIVE_DIR: livedir,
    DISPATCH_QUIET: '1',
    DISPATCH_DETACH: '0',
    AUTOPILOT_SETTLE_MS: '0',
    AUTOPILOT_EMPTY_GRACE_MS: '0',
    AUTOPILOT_STABLE_POLLS: '1',
    // Match hooks/tests/lib.sh: the disk guard refuses below 20% free; results must not
    // depend on host disk fullness.
    AUTOPILOT_DISK_GUARD_FAKE_STATFS: (() => {
      const f = path.join(root, 'disk-guard-fake-statfs.json');
      fs.writeFileSync(f, '{"free_pct":50}\n');
      return f;
    })(),
    GIT_CONFIG_NOSYSTEM: '1',
  };

  const git = (args) => {
    const res = cp.spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
    assert.strictEqual(res.status, 0, `git ${args.join(' ')}\n${res.stderr || ''}`);
  };
  git(['init', '-q', '-b', 'develop']);
  git(['-c', 'user.name=mode-mismatch-test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base']);
  // The rail prefers origin/develop when the ref exists; a plain fixture repo has no remote.
  git(['symbolic-ref', 'refs/remotes/origin/develop', 'refs/heads/develop']);

  // codex stub: answers `exec --help` with BOTH flags the rail feature-detects
  // (--dangerously-bypass-hook-trust and `-s, --sandbox <MODE>`), --version, then runs "cleanly".
  fs.writeFileSync(path.join(bin, 'codex'), [
    `#!${process.execPath}`,
    "'use strict';",
    "if (process.argv[2] === 'exec' && process.argv[3] === '--help') {",
    "  process.stdout.write('  --dangerously-bypass-hook-trust\\n  -s, --sandbox <MODE>  sandbox policy\\n');",
    '  process.exit(0);',
    '}',
    "if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.146.0\\n'); process.exit(0); }",
    'try { require(\'fs\').readFileSync(0); } catch {}',
    "process.stdout.write('ok\\n');",
    '',
  ].join('\n'), { mode: 0o755 });

  // fleet stub: `task show` answers with an open task (the prefetch + PM gate), `tasks --all`
  // with an empty list (umbrella check), everything else exits 0.
  fs.writeFileSync(path.join(bin, 'fleet'), [
    `#!${process.execPath}`,
    "'use strict';",
    'const a = process.argv.slice(2);',
    "if (a[0] === 'task' && a[1] === 'show') { process.stdout.write(JSON.stringify({ id: a[2], status: 'open', title: 'fixture ticket' }) + '\\n'); process.exit(0); }",
    "if (a[0] === 'tasks' && a.includes('--all') && a.includes('--json')) { process.stdout.write('[]\\n'); process.exit(0); }",
    "if (a[0] === 'whoami') { process.stdout.write(JSON.stringify({ address: 'testns/build/lane--claude', courier: 'build' }) + '\\n'); process.exit(0); }",
    'process.exit(0);',
    '',
  ].join('\n'), { mode: 0o755 });

  return { root, repo, home, tmp, bin, runs, locks, worktrees, prompt, env };
}

function runDispatch(railPath, w, extraEnv, args) {
  const res = cp.spawnSync('bash', [
    railPath,
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
    '--no-campaign',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
    '--timeout', '20s',
    '--prompt-file', w.prompt,
    '--runner', 'codex',
    '--pin-reason', 'test fixture',
    '--model', 'gpt-6.1-terra',
    '--codex-bin', path.join(w.bin, 'codex'),
    '--fleet-task', TASK,
    '--repo-root', w.repo,
    '--worktree-parent', w.worktrees,
    ...args,
  ], {
    cwd: w.repo,
    env: { ...w.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 90000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    rc: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    out: `${res.stdout || ''}\n${res.stderr || ''}`,
  };
}

// The manifest the dispatch just wrote, picked by its OWN branch name: run ids embed a
// timestamp+pid and manifests are rewritten in place, so neither file order nor mtime
// ordering identifies "this run" reliably.
function manifestForBranch(runsDir, branch) {
  const files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.manifest.json'));
  assert.ok(files.length > 0, `no manifest written under ${runsDir}`);
  const hits = [];
  for (const f of files) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
      if (m.branch === branch) hits.push({ f, mtime: fs.statSync(path.join(runsDir, f)).mtimeMs, m });
    } catch { /* torn read: skip */ }
  }
  assert.ok(hits.length > 0, `no manifest for branch ${branch} under ${runsDir}`);
  hits.sort((a, b) => b.mtime - a.mtime);
  return hits[0].m;
}

test('mismatch: implementer role on --sandbox read-only stamps manifest mode_mismatch; rc unchanged', { timeout: 120000 }, () => {
  const w = makeWorld('mode-mm-hit-');
  // Baseline world for "rc unchanged": the SAME dispatch on a rail WITHOUT the C6 recording
  // (a farm copy with the call line removed). Comparing against a pre-C6 rail proves the
  // bookkeeping changed neither the exit code nor the outcome; comparing two runs of the
  // SAME fixed rail would only prove run-to-run determinism.
  const farmRoot = path.join(w.root, 'farm');
  fs.mkdirSync(farmRoot, { recursive: true });
  for (const name of fs.readdirSync(REPO_ROOT)) {
    if (name === 'scripts' || name === '.git') continue;
    fs.symlinkSync(path.join(REPO_ROOT, name), path.join(farmRoot, name));
  }
  const farmScripts = path.join(farmRoot, 'scripts');
  fs.mkdirSync(farmScripts, { recursive: true });
  for (const name of fs.readdirSync(SCRIPTS)) {
    if (name === 'dispatch-hetero.sh') continue;
    fs.symlinkSync(path.join(SCRIPTS, name), path.join(farmScripts, name));
  }
  const src = fs.readFileSync(HETERO, 'utf8');
  const mutated = src.replace(
    '# RECORD-only: a mismatch never refuses, never changes an exit code.\ndispatch_record_write_mode_mismatch\n',
    '# RECORD-only: a mismatch never refuses, never changes an exit code.\n'
  );
  assert.notEqual(mutated, src, 'baseline mutation matched nothing in dispatch-hetero.sh');
  const baseRail = path.join(farmScripts, 'dispatch-hetero.sh');
  fs.writeFileSync(baseRail, mutated, { mode: 0o755 });

  // Baseline: identical scenario, read-only seat, on the pre-C6 rail.
  const base = runDispatch(baseRail, w, { AUTOPILOT_DISPATCH_ROLE: 'implementer' }, ['--sandbox', 'read-only', '--fleet-readonly', '--branch', 'feat/mm-base']);
  const baseManifest = manifestForBranch(w.runs, 'feat/mm-base');
  assert.equal(baseManifest.mode_mismatch, undefined, 'pre-C6 baseline must NOT carry mode_mismatch');

  // The mismatch case: same repo, same role, same flags, on the fixed rail.
  const r = runDispatch(HETERO, w, { AUTOPILOT_DISPATCH_ROLE: 'implementer' }, ['--sandbox', 'read-only', '--fleet-readonly', '--branch', 'feat/mm-ro']);
  const m = manifestForBranch(w.runs, 'feat/mm-ro');
  assert.deepEqual(m.mode_mismatch, {
    requested: 'implementer role',
    runner_mode: 'sandbox read-only',
    runner: 'codex',
  }, `manifest mode_mismatch wrong:\n${JSON.stringify(m)}\n---\n${r.out}`);
  // RECORD only: the dispatch outcome (rc + status) is exactly what the pre-C6 rail produced.
  assert.equal(r.rc, base.rc, `rc changed by the bookkeeping: fixed ${r.rc} vs pre-C6 ${base.rc}\n${r.out}`);
  const statusOf = (s) => { try { return JSON.parse(s.trim()).status; } catch { return null; } };
  assert.equal(statusOf(r.stdout), statusOf(base.stdout), `result status changed: ${r.out}`);
  // ONE warn line on stderr, naming the mismatch.
  const warns = r.stderr.split('\n').filter((l) => l.includes('warn') && l.includes('mode_mismatch'));
  assert.equal(warns.length, 1, `expected exactly one warn line:\n${r.stderr}`);
});

test('consistent: the same read-only seat with a non-implementer role carries NO mode_mismatch', { timeout: 120000 }, () => {
  const w = makeWorld('mode-mm-ok-');
  // Review-class seat on the same read-only runner: a readback is never a write seat.
  const r = runDispatch(HETERO, w, { AUTOPILOT_DISPATCH_ROLE: 'reviewer' }, ['--sandbox', 'read-only', '--fleet-readonly', '--branch', 'feat/mm-review']);
  const m = manifestForBranch(w.runs, 'feat/mm-review');
  assert.equal('mode_mismatch' in m, false, `consistent case must NOT carry mode_mismatch:\n${JSON.stringify(m)}\n---\n${r.out}`);
  const warns = r.stderr.split('\n').filter((l) => l.includes('mode_mismatch'));
  assert.equal(warns.length, 0, `consistent case must not warn:\n${r.stderr}`);
});

test('negative control: removing the dispatch_record_write_mode_mismatch call takes the manifest field away', { timeout: 120000 }, () => {
  const w = makeWorld('mode-mm-neg-');
  // Farm copy of the rail with the recording call line removed (the negative control).
  const farmRoot = path.join(w.root, 'farm');
  fs.mkdirSync(farmRoot, { recursive: true });
  for (const name of fs.readdirSync(REPO_ROOT)) {
    if (name === 'scripts' || name === '.git') continue;
    fs.symlinkSync(path.join(REPO_ROOT, name), path.join(farmRoot, name));
  }
  const farmScripts = path.join(farmRoot, 'scripts');
  fs.mkdirSync(farmScripts, { recursive: true });
  for (const name of fs.readdirSync(SCRIPTS)) {
    if (name === 'dispatch-hetero.sh') continue;
    fs.symlinkSync(path.join(SCRIPTS, name), path.join(farmScripts, name));
  }
  const src = fs.readFileSync(HETERO, 'utf8');
  const mutated = src.replace(
    '# RECORD-only: a mismatch never refuses, never changes an exit code.\ndispatch_record_write_mode_mismatch\n',
    '# RECORD-only: a mismatch never refuses, never changes an exit code.\n'
  );
  assert.notEqual(mutated, src, 'negative-control mutation matched nothing in dispatch-hetero.sh');
  const farmRail = path.join(farmScripts, 'dispatch-hetero.sh');
  fs.writeFileSync(farmRail, mutated, { mode: 0o755 });

  // Fixed rail: the mismatch case DOES stamp the field.
  const rFixed = runDispatch(HETERO, w, { AUTOPILOT_DISPATCH_ROLE: 'implementer' }, ['--sandbox', 'read-only', '--fleet-readonly', '--branch', 'feat/mm-neg-fixed']);
  const mFixed = manifestForBranch(w.runs, 'feat/mm-neg-fixed');
  assert.ok(mFixed.mode_mismatch, `fixed rail must stamp mode_mismatch:\n${JSON.stringify(mFixed)}\n---\n${rFixed.out}`);

  // Mutated rail (call removed): the SAME scenario must NOT stamp it — proving the field
  // comes from the recording line, not from something else in the manifest.
  const rFarm = runDispatch(farmRail, w, { AUTOPILOT_DISPATCH_ROLE: 'implementer' }, ['--sandbox', 'read-only', '--fleet-readonly', '--branch', 'feat/mm-neg-farm']);
  const mFarm = manifestForBranch(w.runs, 'feat/mm-neg-farm');
  assert.equal(mFarm.mode_mismatch, undefined, `negative control failed: mutated rail still stamped mode_mismatch:\n${JSON.stringify(mFarm)}\n---\n${rFarm.out}`);
});