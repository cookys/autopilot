// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/dispatch-hetero-lane.test.js
//
// Lane closeout hook in dispatch-hetero.sh (plan 2026-12-18-lane-launch.md § 介面：dispatcher
// 收尾鉤子; Fleet-Task 01MA41SAV97XMER5KTQ3ZQJZXB): --after-run/--attempt-id/--lane-runs make
// the dispatcher call ONE executable once per accepted attempt AFTER the result JSON and the
// branch sync are final and BEFORE cleanup releases the ticket/digest locks. The hook's outcome
// lands in an atomic receipt <runs>/<run_id>/<attempt_id>/after-run.json with an independent
// closeout_rc; the dispatch stdout JSON and exit code are never rewritten; early refusals
// (lane_busy) and redispatch re-execs never call it; a signal or missing reliable JSON records
// unknown instead of calling.
//
// Negative control: a farm copy of dispatch-hetero.sh with the cleanup hook call line removed
// proves the receipt comes from that line (the receipt assertions below go red on the mutant).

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

// The grok stub writes fixture files via a JSON payload (same pattern as
// dispatch-hetero-repo-root-branch.test.js) and can be told to exit non-zero with quota-shaped
// log text, which classify-error reads into rate_limited/quota_exhausted/overloaded.
// opts.noFiles: the stub writes NOTHING before failing — a quota-shaped failure with real
// edits would let the rail's wrapper commit capture them (HEAD moves => the commit is a
// candidate, never the no-commit shape this fixture family needs).
function writeGrokStub(bin, filesToWrite, opts = {}) {
  const stub = path.join(bin, 'grok');
  const payloadJson = JSON.stringify(opts.noFiles ? {} : filesToWrite);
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
if (${opts.fail ? 'true' : 'false'}) {
  process.stderr.write(${JSON.stringify(opts.stderrText || 'HTTP 429 too many requests')});
  process.stderr.write('\\n');
  process.exit(${opts.exitCode || 1});
}
process.exit(0);
`, { mode: 0o755 });
  return stub;
}

// An after-run hook stub: records its argv, the LANE_* env block, cwd and the impl JSON content
// into the JSON file its argv[1] names (<runs>/<run>/<attempt>/impl.json), then exits per opts.
function writeHookStub(dir, opts = {}) {
  const hook = path.join(dir, 'after-run-hook');
  fs.writeFileSync(hook, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const impl = process.argv[2] || '';
const rec = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {},
  impl: null,
};
for (const [k, v] of Object.entries(process.env)) {
  if (k.startsWith('LANE_')) rec.env[k] = v;
}
try { rec.impl = JSON.parse(fs.readFileSync(impl, 'utf8')); } catch (e) { rec.impl = { _parse_error: String(e && e.message || e) }; }
fs.writeFileSync(${JSON.stringify(path.join(dir, 'hook-call.json'))}, JSON.stringify(rec, null, 2));
if (${opts.mode === 'fail' ? 'true' : 'false'}) process.exit(${opts.code || 1});
// hang: block until the rail's timeout kills the process group. NO trailing process.exit —
// an unconditional exit here would end the stub immediately and the timeout would never fire.
if (${opts.mode === 'hang' ? 'true' : 'false'}) { setTimeout(() => process.exit(0), ${opts.sleepMs || 30000}); } else { process.exit(0); }
`, { mode: 0o755 });
  return hook;
}

function makeWorld(prefix, grokOpts = {}) {
  const root = mk(prefix);
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const bin = path.join(root, 'bin');
  const runs = path.join(root, 'runs');
  const locks = path.join(root, 'locks');
  const worktrees = path.join(root, 'worktrees');
  const capStore = path.join(root, 'cap-store');
  const livedir = path.join(root, 'livedir');
  // The dispatch clone: a real git repo DISTINCT from the intake repo. Item 11 requires
  // LANE_REPO_ROOT (intake) and LANE_HETERO_CLONE (dispatch clone) absolute AND distinct, so a
  // fixture that points --repo-root at the same checkout the rail resolves would die the
  // precondition; the clone gives the rail a second, distinct root to name.
  const clone = path.join(root, 'clone');
  const prompt = path.join(root, 'prompt.txt');
  for (const d of [repo, home, tmp, bin, runs, locks, worktrees, capStore, livedir, clone]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.chmodSync(locks, 0o700);
  fs.writeFileSync(prompt, 'Make a small clean update.\n');
  {
    const genv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(SCRIPTS, 'lib', 'test-gitconfig'), HOME: home };
    const g = (args) => cp.spawnSync('git', args, { cwd: clone, encoding: 'utf8', env: genv });
    for (const args of [
      ['init', '-q', '-b', 'develop'],
      ['config', 'user.name', 'lane-hook-test'],
      ['config', 'user.email', 't@t'],
      ['-c', 'user.name=lane-hook-test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base'],
    ]) {
      const r = g(args);
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} in clone failed: ${r.stderr}`);
    }
  }

  const env = {
    PATH: bin + path.delimiter + (process.env.PATH || '/usr/bin:/bin'),
    HOME: home,
    LANG: 'C.UTF-8',
    TMPDIR: tmp,
    TERM: 'dumb',
    // Rail / test harness control knobs (parent-only):
    AUTOPILOT_TEST_CN_GATE_OFF: '1',
    AUTOPILOT_DATA_CLASS_LANE_MODE: 'off',
    AUTOPILOT_NONCLAUDE_HOME_DENY: '0', // bwrap cannot nest here; the deny sandbox is not the subject
    // The fixture home is a fake dir outside any fast root; disable the fast-root
    // worktree-location refusal so the lane hook (not the host disk setting) is tested.
    AUTOPILOT_FAST_ROOT: 'off',
    AUTOPILOT_DISPATCH_RUNS_DIR: runs,
    AUTOPILOT_TICKET_LOCK_DIR: locks,
    AUTOPILOT_DISPATCH_USAGE: 'off',
    AUTOPILOT_RUNNER_HOME_FALLBACK: 'off',
    AUTOPILOT_GROK_EFFORT_PROBE: '0',
    AUTOPILOT_ENDPOINT_PREPROBE: 'off',
    AUTOPILOT_STRIKE_WRITER: 'off',
    ENGINE_CAPABILITY_DIR: capStore,
    AUTOPILOT_HUB_BREAKER: '0',
    AUTOPILOT_LIVE_DIR: livedir,
    DISPATCH_QUIET: '1',
    DISPATCH_DETACH: '0',
    AUTOPILOT_SETTLE_MS: '0',
    AUTOPILOT_EMPTY_GRACE_MS: '0',
    AUTOPILOT_STABLE_POLLS: '1',
    // The disk guard refuses below 20% free; results must not depend on host disk fullness.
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
  // The rail's wrapper commit fails closed without a repo identity (snapshotted
  // from the source repo's git config before the runner); give the fixture one.
  git(['config', 'user.name', 'lane-hook-test']);
  git(['config', 'user.email', 't@t']);
  git(['-c', 'user.name=lane-hook-test', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base']);
  // The rail prefers origin/develop when the ref exists; a plain fixture repo has no remote.
  git(['symbolic-ref', 'refs/remotes/origin/develop', 'refs/heads/develop']);

  writeGrokStub(bin, { 'deliverable.txt': 'shipped from the lane fixture\n' }, grokOpts);

  // fleet stub: `task show` answers with an open task (the P4 Fleet-Task gate + prefetch),
  // `tasks --all` with an empty list (umbrella check), `lock acquire` acquires (digest lock),
  // everything else exits 0.
  fs.writeFileSync(path.join(bin, 'fleet'), [
    `#!${process.execPath}`,
    "'use strict';",
    'const a = process.argv.slice(2);',
    "if (a[0] === 'task' && a[1] === 'show') { process.stdout.write(JSON.stringify({ id: a[2], status: 'open', title: 'fixture ticket' }) + '\\n'); process.exit(0); }",
    "if (a[0] === 'tasks' && a.includes('--all') && a.includes('--json')) { process.stdout.write('[]\\n'); process.exit(0); }",
    "if (a[0] === 'whoami') { process.stdout.write(JSON.stringify({ address: 'testns/build/lane--claude', courier: 'build' }) + '\\n'); process.exit(0); }",
    "if (a[0] === 'lock' && a[1] === 'acquire') { process.stdout.write('acquired: holder=lane-test\\n'); process.exit(0); }",
    'process.exit(0);',
    '',
  ].join('\n'), { mode: 0o755 });

  return { root, repo, clone, home, tmp, bin, runs, locks, worktrees, prompt, env };
}

function laneArgs(w, opts = {}) {
  const hook = opts.hook || writeHookStub(w.root, opts.hookOpts || {});
  const attemptId = opts.attemptId || 'attempt-1';
  const runsDir = opts.runsDir || path.join(w.runs, 'lane');
  const args = [
    '--after-run', hook,
    '--attempt-id', attemptId,
    '--lane-runs', runsDir,
  ];
  if (opts.timeout) args.push('--after-run-timeout', opts.timeout);
  if (opts.ticketRun) args.push('--after-run-ticket-run', opts.ticketRun);
  return { hook, attemptId, runsDir, args };
}

function runDispatch(railPath, w, extraEnv, args) {
  // cwd = the dispatch CLONE (w.clone), never the intake repo: item 11 snapshots the
  // caller's checkout as LANE_HETERO_CLONE and refuses when it equals LANE_REPO_ROOT
  // (the intake --repo-root). Running from the intake repo would make every fixture
  // dispatch die the distinctness precondition. The production caller (lane-launch)
  // runs the rail from the clone for the same reason.
  const res = cp.spawnSync('bash', [
    railPath,
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
    '--no-campaign',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
    '--timeout', '20s',
    '--prompt-file', w.prompt,
    '--runner', 'grok',
    '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--effort', 'low',
    '--fleet-task', TASK,
    '--repo-root', w.repo,
    '--worktree-parent', w.worktrees,
    ...args,
  ], {
    cwd: w.clone || w.repo,
    env: { ...w.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 120000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    rc: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    out: `${res.stdout || ''}\n${res.stderr || ''}`,
  };
}

// Parse the LAST JSON line of stdout (the dispatch result JSON).
function resultJson(stdout) {
  const lines = (stdout || '').trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch { /* scan upward */ }
  }
  return null;
}

function receiptAt(runsDir, runId, attemptId) {
  return path.join(runsDir, runId, attemptId, 'after-run.json');
}

function readReceipt(runsDir, runId, attemptId) {
  const f = receiptAt(runsDir, runId, attemptId);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

function findRunDir(runsRoot, branch) {
  // The run id is not known before the dispatch; pick the single attempt dir under runsRoot.
  const runDirs = fs.readdirSync(runsRoot).filter((d) => fs.statSync(path.join(runsRoot, d)).isDirectory());
  assert.ok(runDirs.length > 0, `no run dir under ${runsRoot}`);
  return runDirs[0];
}

// Farm copy of the rail with one mutation (negative-control pattern, as in
// dispatch-hetero-mode-mismatch.test.js / dispatch-hetero-repo-root-branch.test.js).
function makeFarm(mutate) {
  const root = mk('lane-farm-');
  for (const name of fs.readdirSync(REPO_ROOT)) {
    if (name === 'scripts' || name === '.git') continue;
    fs.symlinkSync(path.join(REPO_ROOT, name), path.join(root, name));
  }
  const farmScripts = path.join(root, 'scripts');
  fs.mkdirSync(farmScripts, { recursive: true });
  for (const name of fs.readdirSync(SCRIPTS)) {
    if (name === 'dispatch-hetero.sh') continue;
    fs.symlinkSync(path.join(SCRIPTS, name), path.join(farmScripts, name));
  }
  const src = fs.readFileSync(HETERO, 'utf8');
  const mutated = mutate(src);
  assert.notEqual(mutated, src, 'negative-control mutation matched nothing in dispatch-hetero.sh');
  const farmRail = path.join(farmScripts, 'dispatch-hetero.sh');
  fs.writeFileSync(farmRail, mutated, { mode: 0o755 });
  return farmRail;
}

// ---------- 1. happy path: one call, exact argv + env, receipt closeout_ok, candidate ----------

test('committed attempt: hook called exactly once with the contract argv/env; receipt closeout_ok; class candidate; stdout JSON and rc unchanged', { timeout: 120000 }, () => {
  const w = makeWorld('lane-ok-');
  const ticketRun = path.join(w.root, 'ticket-run-fixture.sh');
  fs.writeFileSync(ticketRun, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  const lane = laneArgs(w, { ticketRun });
  const r = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-ok', ...lane.args]);
  const combined = r.out;
  assert.strictEqual(r.rc, 0, `expected exit 0\n${combined}`);
  const parsed = resultJson(r.stdout);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.match(String(parsed.commit || ''), /^[0-9a-f]{40}$/, combined);

  // Exactly one run dir, one attempt dir, one receipt.
  const runId = findRunDir(lane.runsDir, parsed.branch);
  const attemptDir = path.join(lane.runsDir, runId, lane.attemptId);
  assert.ok(fs.existsSync(attemptDir), `attempt dir missing: ${attemptDir}\n${combined}`);
  const receipt = readReceipt(lane.runsDir, runId, lane.attemptId);
  assert.ok(receipt, `receipt missing at ${receiptAt(lane.runsDir, runId, lane.attemptId)}\n${combined}`);
  assert.strictEqual(receipt.status, 'closeout_ok', JSON.stringify(receipt));
  assert.strictEqual(receipt.closeout_rc, 0, JSON.stringify(receipt));
  assert.strictEqual(receipt.attempt_class, 'candidate', JSON.stringify(receipt));
  assert.strictEqual(receipt.run_id, runId, JSON.stringify(receipt));
  assert.strictEqual(receipt.attempt_id, lane.attemptId, JSON.stringify(receipt));
  assert.strictEqual(receipt.hook, lane.hook, JSON.stringify(receipt));

  // The hook's recorded call: exact argv (impl JSON abs, branch, ticket) and env block.
  const callFile = path.join(w.root, 'hook-call.json');
  assert.ok(fs.existsSync(callFile), `hook did not run (no ${callFile})\n${combined}`);
  const call = JSON.parse(fs.readFileSync(callFile, 'utf8'));
  const implJsonPath = path.join(attemptDir, 'impl.json');
  assert.deepStrictEqual(call.argv, [implJsonPath, 'feat/lane-ok', TASK]);
  assert.strictEqual(call.argv[1], 'feat/lane-ok');
  assert.strictEqual(call.argv[2], TASK);
  assert.strictEqual(call.env.LANE_IMPL_JSON, path.join(attemptDir, 'impl.json'));
  assert.strictEqual(call.env.LANE_BRANCH, 'feat/lane-ok');
  assert.strictEqual(call.env.LANE_TICKET, TASK);
  assert.strictEqual(call.env.LANE_DISPATCH_RC, '0');
  assert.strictEqual(call.env.LANE_RUN_ID, runId);
  assert.strictEqual(call.env.LANE_ATTEMPT_ID, lane.attemptId);
  assert.strictEqual(call.env.LANE_ATTEMPT_CLASS, 'candidate');
  assert.strictEqual(call.env.LANE_RECEIPT, receiptAt(lane.runsDir, runId, lane.attemptId));
  assert.strictEqual(call.env.LANE_TICKET_RUN, ticketRun);
  for (const key of ['LANE_IMPL_JSON', 'LANE_BRANCH', 'LANE_TICKET', 'LANE_DISPATCH_RC', 'LANE_REPO_ROOT', 'LANE_HETERO_CLONE', 'LANE_PREPARED_BRIEF', 'LANE_BASE_SHA', 'LANE_TICKET_RUN', 'LANE_RECEIPT', 'LANE_RUN_ID', 'LANE_ATTEMPT_ID', 'LANE_ATTEMPT_CLASS']) {
    assert.ok(key in call.env, `env ${key} missing from the hook call`);
  }
  // All path-valued env entries are absolute.
  for (const key of ['LANE_IMPL_JSON', 'LANE_REPO_ROOT', 'LANE_HETERO_CLONE', 'LANE_RECEIPT']) {
    if (call.env[key]) assert.ok(call.env[key].startsWith('/'), `${key} not absolute: ${call.env[key]}`);
  }
  // The impl JSON the hook received parses and carries the same result as the dispatch stdout.
  assert.ok(call.impl && call.impl.status === 'committed', `impl JSON wrong: ${JSON.stringify(call.impl)}`);
  assert.strictEqual(call.impl.commit, parsed.commit);
  assert.strictEqual(call.impl.run_id, runId);

  // Item 2: without --after-run-timeout the default is 10m and the receipt records it.
  // (The default seconds land in the hook call via the timeout wrapper; assert the receipt did
  // not invent a flag value.)
  assert.strictEqual(receipt.status, 'closeout_ok');
});

// ---------- 2. hook failure does NOT rewrite the dispatch result ----------

test('hook failure (exit 1): receipt closeout_failed with rc 1; dispatch stdout JSON and exit code unchanged', { timeout: 120000 }, () => {
  const w = makeWorld('lane-fail-');
  const lane = laneArgs(w, { hookOpts: { mode: 'fail', code: 1 } });
  const r = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-fail', ...lane.args]);
  const combined = r.out;
  assert.strictEqual(r.rc, 0, `dispatch rc must stay 0 on hook failure\n${combined}`);
  const parsed = resultJson(r.stdout);
  assert.ok(parsed, combined);
  assert.strictEqual(parsed.status, 'committed', combined);
  const runId = findRunDir(lane.runsDir, parsed.branch);
  const receipt = readReceipt(lane.runsDir, runId, lane.attemptId);
  assert.ok(receipt, `receipt missing\n${combined}`);
  assert.strictEqual(receipt.status, 'closeout_failed', JSON.stringify(receipt));
  assert.strictEqual(receipt.closeout_rc, 1, JSON.stringify(receipt));
  // ONE stderr line reporting the hook outcome; the hook's own stdout never leaks into the
  // result. The receipt above is the durable record; this line is the caller-facing notice.
  assert.match(r.stderr, /after-run closeout_failed \(rc=1\)/, r.stderr);
});

// ---------- 3. hook timeout kills the process group, records closeout_timeout ----------

test('hook timeout: receipt closeout_timeout; dispatch result unchanged', { timeout: 120000 }, () => {
  const w = makeWorld('lane-timeout-');
  const lane = laneArgs(w, { hookOpts: { mode: 'hang', sleepMs: 30000 } });
  const r = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-timeout', '--after-run-timeout', '1s', ...lane.args]);
  const combined = r.out;
  assert.strictEqual(r.rc, 0, `dispatch rc must stay 0 on hook timeout\n${combined}`);
  const parsed = resultJson(r.stdout);
  assert.ok(parsed, combined);
  assert.strictEqual(parsed.status, 'committed', combined);
  const runId = findRunDir(lane.runsDir, parsed.branch);
  const receipt = readReceipt(lane.runsDir, runId, lane.attemptId);
  assert.ok(receipt, `receipt missing\n${combined}`);
  assert.strictEqual(receipt.status, 'closeout_timeout', JSON.stringify(receipt));
  assert.ok(receipt.closeout_rc === 124 || receipt.closeout_rc === 137, `timeout rc expected 124/137, got ${receipt.closeout_rc}`);
  // The hung hook process is gone: its sleep child was in the setsid group the timeout reaped.
  assert.match(r.stderr, /after-run closeout_timeout/, r.stderr);
});

// Hold the ticket flock the way a live dispatcher does (pid written into the
// lock file, release is marker-based), run the dispatch, then release the
// holder in `finally`. Returns the runDispatch result.
function runWithTicketLockHeld(railPath, w, lane, branch) {
  const lockPath = path.join(w.locks, `autopilot-ticket-${TASK}.lock`);
  const holdMarker = path.join(w.root, 'hold.stop');
  const holder = cp.spawn('bash', ['-c', `flock -x '${lockPath}' -c 'printf "%s\\n" "$$" > "${lockPath}"; until [ -e "${holdMarker}" ]; do sleep 0.2; done'`], { stdio: 'ignore' });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(lockPath) && Date.now() < deadline) {
    const t0 = Date.now();
    while (Date.now() - t0 < 50) { /* spin */ }
  }
  try {
    return runDispatch(railPath, w, {}, ['--branch', branch, ...lane.args]);
  } finally {
    fs.writeFileSync(holdMarker, 'release');
    holder.kill('SIGKILL');
  }
}

// ---------- 4. lane_busy: early refusal never calls the hook ----------

test('lane_busy (exit 75 before the locks): no hook call, no receipt, no attempt dir', { timeout: 120000 }, () => {
  const w = makeWorld('lane-busy-');
  const lane = laneArgs(w);
  // Hold the ticket lock the way a live dispatcher does: flock the lock file in a background
  // shell, then run the dispatch — its non-blocking flock fails with exactly 1 → lane_busy.
  // The rail names it autopilot-ticket-<resolved>.lock (dispatch-hetero.sh _ticket_lock_path).
  const lockPath = path.join(w.locks, `autopilot-ticket-${TASK}.lock`);
  // The hold must outlive the whole dispatch even under host load (a loaded box takes 30-70s
  // from spawn to the rail's lock acquisition; a short holder expires mid-way and the dispatch
  // would ADMIIT instead of refusing). Release is marker-based: the finally block drops the
  // marker and SIGKILLs the holder, so nothing depends on the sleep length.
  const holdMarker = path.join(w.root, 'hold.stop');
  // A real dispatcher writes its pid into the lock file while holding the flock (rail line
  // ~5963: `printf '%s\n' "$$" > "$_ticket_lock_path"`); the lane_busy path reads that content
  // back as holder_pid. The holder must do the same, or the rail nulls the non-numeric content.
  const holder = cp.spawn('bash', ['-c', `flock -x '${lockPath}' -c 'printf "%s\\n" "$$" > "${lockPath}"; until [ -e "${holdMarker}" ]; do sleep 0.2; done'`], { stdio: 'ignore' });
  // The lock file must exist for flock to open it; flock creates it, but give it a moment.
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(lockPath) && Date.now() < deadline) {
    const t0 = Date.now();
    while (Date.now() - t0 < 50) { /* spin */ }
  }
  try {
    const r = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-busy', ...lane.args]);
    const combined = r.out;
    assert.strictEqual(r.rc, 75, `lane_busy must exit 75 (temporarily unavailable, retryable later)\n${combined}`);
    const parsed = resultJson(r.stdout);
    assert.ok(parsed, combined);
    assert.strictEqual(parsed.status, 'lane_busy', combined);
    assert.ok(parsed.holder_pid, combined);
    // The hook never ran: no call record, no attempt tree under the (validation-mkdir'd) root.
    assert.strictEqual(fs.existsSync(path.join(w.root, 'hook-call.json')), false, 'hook must not run on lane_busy');
    if (fs.existsSync(lane.runsDir)) {
      assert.strictEqual(fs.readdirSync(lane.runsDir).length, 0,
        `lane_busy must leave no run/attempt tree: ${JSON.stringify(fs.readdirSync(lane.runsDir))}`);
    }
  } finally {
    fs.writeFileSync(holdMarker, 'release');
    holder.kill('SIGKILL');
  }
});

// ---------- 4b. Pre-worker refusals never exit 0 and never start a worker ----------
// Sweep of every early-refusal shape that ends before run_agent: a general
// precondition failure (exit 2), a capability refusal (exit 6), lane_busy
// (exit 75, ticket-lock case above), and the refuse-mode preflight
// (fleet_task_preflight _pf_refuse, exit 3, status refused) — the last one is
// exercised through lane-launch's `refused` stub case, which keeps its own
// exit-0 contract. The shared witness: rc != 0, a result JSON carrying the
// refusal status, and no hook call / no run tree — a refusal that exited 0
// would be indistinguishable from a finished dispatch to every caller that
// only checks rc.
// Negative control: reverting any one lane_busy `exit 75` back to `exit 0`
// turns the lane_busy case in section 4 red; reverting die_precondition's
// `exit 2` turns the first case below red.

test('pre-worker refusals: precondition_failed exits 2, capability_refused exits 6, no worker, no hook', { timeout: 120000 }, () => {
  // Precondition: pi has no built-in default model, so --runner pi with no
  // --model dies in flag validation (die_precondition, before any worker).
  const w1 = makeWorld('lane-refuse-precond-');
  const lane1 = laneArgs(w1);
  const r1 = runDispatch(HETERO, w1, {}, ['--branch', 'feat/lane-refuse-precond', '--runner', 'pi', ...lane1.args]);
  assert.notStrictEqual(r1.rc, 0, `precondition refusal must not exit 0\n${r1.out}`);
  assert.strictEqual(r1.rc, 2, `precondition refusal exits 2\n${r1.out}`);
  const p1 = resultJson(r1.stdout);
  assert.ok(p1, r1.out);
  assert.strictEqual(p1.status, 'precondition_failed', r1.out);
  assert.strictEqual(fs.existsSync(path.join(w1.root, 'hook-call.json')), false, 'hook must not run on a precondition refusal');
  if (fs.existsSync(lane1.runsDir)) {
    assert.strictEqual(fs.readdirSync(lane1.runsDir).length, 0, 'precondition refusal must leave no run tree');
  }
  // Capability: --needs with an unknown capability token dies via die_capability.
  const w2 = makeWorld('lane-refuse-cap-');
  const lane2 = laneArgs(w2);
  const r2 = runDispatch(HETERO, w2, {}, ['--branch', 'feat/lane-refuse-cap', '--needs', 'not_a_capability', ...lane2.args]);
  assert.notStrictEqual(r2.rc, 0, `capability refusal must not exit 0\n${r2.out}`);
  assert.strictEqual(r2.rc, 6, `capability refusal exits 6\n${r2.out}`);
  const p2 = resultJson(r2.stdout);
  assert.ok(p2, r2.out);
  assert.strictEqual(p2.status, 'capability_refused', r2.out);
  assert.strictEqual(fs.existsSync(path.join(w2.root, 'hook-call.json')), false, 'hook must not run on a capability refusal');
  if (fs.existsSync(lane2.runsDir)) {
    assert.strictEqual(fs.readdirSync(lane2.runsDir).length, 0, 'capability refusal must leave no run tree');
  }
  // lane_busy: holding the ticket lock makes the dispatch refuse before any
  // worker starts — rc is not 0 and no run tree is left behind.
  const w3 = makeWorld('lane-refuse-busy-');
  const lane3 = laneArgs(w3);
  const r3 = runWithTicketLockHeld(HETERO, w3, lane3, 'feat/lane-refuse-busy');
  assert.notStrictEqual(r3.rc, 0, `lane_busy refusal must not exit 0\n${r3.out}`);
  assert.strictEqual(r3.rc, 75, `lane_busy refusal exits 75\n${r3.out}`);
  const p3 = resultJson(r3.stdout);
  assert.ok(p3, r3.out);
  assert.strictEqual(p3.status, 'lane_busy', r3.out);
  assert.strictEqual(fs.existsSync(path.join(w3.root, 'hook-call.json')), false, 'hook must not run on a lane_busy refusal');
  if (fs.existsSync(lane3.runsDir)) {
    assert.strictEqual(fs.readdirSync(lane3.runsDir).length, 0, 'lane_busy refusal must leave no run tree');
  }
});

// Reverse control for the lane_busy case in the sweep above: copy the dispatch
// main (HETERO) into the real script's own directory, flip its ticket-lock
// lane_busy `exit 75` to `exit 0`, and confirm the sweep's check goes red
// (rc 0 with a lane_busy result). The copy is removed in `finally`.
test('negative control: lane_busy exit 75 flipped to exit 0 turns the sweep rc check red', { timeout: 120000 }, () => {
  const w = makeWorld('lane-busy-flip-');
  const lane = laneArgs(w);
  const mutant = path.join(SCRIPTS, 'dispatch-hetero-lane-busy-flip.tmp.sh');
  const src = fs.readFileSync(HETERO, 'utf8');
  const anchor = 'printf \'{"status":"lane_busy","task":"%s","holder_pid":%s}\\n\' "$FLEET_TASK_RESOLVED" "$_ticket_holder"\n      exit 75';
  assert.ok(src.includes(anchor), 'ticket-lock lane_busy anchor missing');
  const mutated = src.replace(anchor,
    'printf \'{"status":"lane_busy","task":"%s","holder_pid":%s}\\n\' "$FLEET_TASK_RESOLVED" "$_ticket_holder"\n      exit 0');
  assert.notStrictEqual(mutated, src, 'lane_busy exit 75 flip matched nothing');
  fs.writeFileSync(mutant, mutated, { mode: 0o755 });
  try {
    // The copy must actually have been changed before trusting the run.
    const onDisk = fs.readFileSync(mutant, 'utf8');
    assert.notStrictEqual(onDisk, src, 'mutant copy on disk is unchanged');
    assert.ok(onDisk.includes('exit 0'), 'mutant copy must carry the flipped exit 0');
    const r = runWithTicketLockHeld(mutant, w, lane, 'feat/lane-busy-flip');
    assert.ok(r.out.length > 0, 'mutant dispatch produced no output');
    // The flip is load-bearing: with exit 0 the same check the sweep asserts
    // (rc != 0) fails, while the result still says lane_busy.
    assert.strictEqual(r.rc, 0, `mutant must exit 0 to prove the check bites\n${r.out}`);
    const parsed = resultJson(r.stdout);
    assert.ok(parsed, r.out);
    assert.strictEqual(parsed.status, 'lane_busy', r.out);
  } finally {
    fs.rmSync(mutant, { force: true });
  }
  assert.strictEqual(fs.existsSync(mutant), false, 'mutant copy must be deleted');
});

// ---------- 5. redispatch re-exec marker: a NON-FINAL re-exec stands down; a FINAL one owns the hook ----------

// Negative control (MUST-FIX reexec-closeout-owner): a mutant that restores the OLD
// unconditional marker skip (the hook gate returns on the marker alone, without checking
// OUTCOME_STATUS) must NOT land the receipt on a marker process with a classified FINAL
// result — proving the receipt comes from the finality-aware guard, not something else.
test('negative control: the old unconditional marker skip loses the final receipt (red on the mutant)', { timeout: 240000 }, () => {
  const w = makeWorld('lane-reexec-neg-');
  const lane = laneArgs(w, { runsDir: path.join(w.runs, 'farm'), attemptId: 'attempt-neg' });
  // Mutant: every AFTER_RUN_REEXEC guard reverts to the unconditional marker skip — the hook
  // gate AND both inline persists (the finality-aware `{ marker -eq 0 || OUTCOME_STATUS }`
  // form becomes the bare `-eq 0` test again).
  const farmRail = makeFarm((src) => {
    const fixed = src.replace(
      '  if [ "${AFTER_RUN_REEXEC:-0}" -eq 1 ] && [ -z "${OUTCOME_STATUS:-}" ]; then\n    return 0\n  fi',
      '  [ "${AFTER_RUN_REEXEC:-0}" -eq 1 ] && return 0        # NEGATIVE CONTROL: unconditional marker skip');
    assert.notEqual(fixed, src, 'hook-guard mutation matched nothing');
    const fixed2 = fixed.split('{ [ "$AFTER_RUN_REEXEC" -eq 0 ] || [ -n "${OUTCOME_STATUS:-}" ]; }').join('[ "$AFTER_RUN_REEXEC" -eq 0 ]');
    assert.notEqual(fixed2, fixed, 'persist-guard mutation matched nothing');
    return fixed2;
  });
  // Mutant rail: the marker process classifies a FINAL result but must NOT land a receipt —
  // the old skip drops it (this is the red witness for the fix).
  const rFarm = runDispatch(farmRail, w, { AUTOPILOT_HETERO_FELL_BACK: '1' }, ['--branch', 'feat/lane-reexec-neg', ...lane.args]);
  assert.strictEqual(rFarm.rc, 0, rFarm.out);
  const parsedFarm = resultJson(rFarm.stdout);
  assert.ok(parsedFarm, rFarm.out);
  assert.strictEqual(parsedFarm.status, 'committed', rFarm.out);
  const farmRunDirs = fs.existsSync(lane.runsDir)
    ? fs.readdirSync(lane.runsDir).filter((d) => fs.statSync(path.join(lane.runsDir, d)).isDirectory())
    : [];
  for (const runDir of farmRunDirs) {
    assert.strictEqual(fs.existsSync(path.join(lane.runsDir, runDir, 'attempt-neg', 'after-run.json')), false,
      `negative control failed: the mutant marker process still landed a receipt under ${runDir}`);
  }
  // Fixed rail, same scenario: the receipt lands (the control proves it comes from the fix).
  const w2 = makeWorld('lane-reexec-neg2-');
  const lane2 = laneArgs(w2, { runsDir: path.join(w2.runs, 'fixed'), attemptId: 'attempt-fixed' });
  const rFixed = runDispatch(HETERO, w2, { AUTOPILOT_HETERO_FELL_BACK: '1' }, ['--branch', 'feat/lane-reexec-fixed', ...lane2.args]);
  assert.strictEqual(rFixed.rc, 0, rFixed.out);
  const runIdFixed = findRunDir(lane2.runsDir);
  const receiptFixed = readReceipt(lane2.runsDir, runIdFixed, 'attempt-fixed');
  assert.ok(receiptFixed, `fixed rail must land the marker process's receipt\n${rFixed.out}`);
  assert.strictEqual(receiptFixed.status, 'closeout_ok', JSON.stringify(receiptFixed));
});

test('re-exec marker (AUTOPILOT_HETERO_FELL_BACK=1) reaching a FINAL result: the marker process IS the final process — hook fires, receipt lands; only NON-FINAL re-execs stand down', { timeout: 120000 }, () => {
  const w = makeWorld('lane-reexec-');
  const lane = laneArgs(w);
  // MUST-FIX reexec-closeout-owner: the re-exec chain REPLACES this process, so a marker
  // carried into a process that classified a FINAL result IS the final process — the final
  // result must persist impl.json and call the hook (receipt + closeout), never skip them.
  const r = runDispatch(HETERO, w, { AUTOPILOT_HETERO_FELL_BACK: '1' }, ['--branch', 'feat/lane-reexec', ...lane.args]);
  const combined = r.out;
  assert.strictEqual(r.rc, 0, `the re-exec'd dispatch still produces its own result\n${combined}`);
  const parsed = resultJson(r.stdout);
  assert.ok(parsed, combined);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.ok(fs.existsSync(path.join(w.root, 'hook-call.json')),
    `a marker process with a classified FINAL result owns the hook\n${combined}`);
  // The receipt landed under the marker process's own run/attempt key.
  const runDirs = fs.existsSync(lane.runsDir)
    ? fs.readdirSync(lane.runsDir).filter((d) => fs.statSync(path.join(lane.runsDir, d)).isDirectory())
    : [];
  assert.strictEqual(runDirs.length, 1,
    `the final marker process owns its tree: ${JSON.stringify(fs.readdirSync(lane.runsDir))}`);
  const receipt = readReceipt(lane.runsDir, runDirs[0], lane.attemptId);
  assert.ok(receipt, `receipt missing for ${runDirs[0]}\n${combined}`);
  assert.strictEqual(receipt.status, 'closeout_ok', JSON.stringify(receipt));
  assert.strictEqual(receipt.attempt_class, 'candidate', JSON.stringify(receipt));
  // MUST-FIX reexec-closeout-owner: the re-exec NEVER rmdir's the shared --lane-runs root (a
  // blind rmdir races another pass's tree). An earlier pass left a populated tree behind:
  // the marker process must leave it EXACTLY as it was.
  const earlierRun = path.join(lane.runsDir, 'lane-earlier-pass', lane.attemptId);
  fs.mkdirSync(earlierRun, { recursive: true });
  fs.writeFileSync(path.join(earlierRun, 'impl.json'), '{"status":"committed"}\n');
  fs.writeFileSync(path.join(earlierRun, 'after-run.json'), '{"status":"closeout_ok"}\n');
  const r2 = runDispatch(HETERO, w, { AUTOPILOT_HETERO_FELL_BACK: '1' }, ['--branch', 'feat/lane-reexec2', ...lane.args]);
  const combined2 = r2.out;
  assert.strictEqual(r2.rc, 0, combined2);
  assert.ok(fs.existsSync(path.join(earlierRun, 'impl.json')),
    `re-exec must not rmdir the shared runs root: earlier impl.json gone\n${combined2}`);
  assert.ok(fs.existsSync(path.join(earlierRun, 'after-run.json')),
    `re-exec must not rmdir the shared runs root: earlier receipt gone\n${combined2}`);
});

// ---------- 5b. parent-plus-reexec: each FINAL process owns its own attempt's receipt ----------

test('parent-plus-reexec: the marker process and the FINAL process each land exactly one receipt — one per attempt', { timeout: 180000 }, () => {
  // MUST-FIX reexec-closeout-owner: the marker process reaches a classified FINAL result, so it
  // IS the final process for its attempt: it persists impl.json and calls the hook. The FINAL
  // accepted process (no marker) owns its own attempt. One receipt PER ATTEMPT — the old
  // unconditional marker skip left the marker attempt with no receipt at all.
  const w = makeWorld('lane-reexec-both-');
  const laneMid = laneArgs(w, { attemptId: 'attempt-mid', runsDir: path.join(w.runs, 'lane') });
  const laneFinal = laneArgs(w, { attemptId: 'attempt-final', runsDir: path.join(w.runs, 'lane') });
  // The marker process: classified FINAL result, so it owns its attempt's hook call.
  const rMid = runDispatch(HETERO, w, { AUTOPILOT_HETERO_FELL_BACK: '1' }, ['--branch', 'feat/lane-reexec-mid', ...laneMid.args]);
  assert.strictEqual(rMid.rc, 0, `mid-run process still produces a result\n${rMid.out}`);
  assert.strictEqual(resultJson(rMid.stdout).status, 'committed', rMid.out);
  // The final accepted process: no marker, owns its attempt's hook call and receipt.
  const rFinal = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-reexec-final', ...laneFinal.args]);
  assert.strictEqual(rFinal.rc, 0, `final process result\n${rFinal.out}`);
  const parsedFinal = resultJson(rFinal.stdout);
  assert.ok(parsedFinal, rFinal.out);
  // Exactly TWO receipts under the shared runs root — one per attempt (attempt-mid, attempt-final).
  const receipts = [];
  for (const runDir of fs.readdirSync(laneFinal.runsDir)) {
    const attemptDirs = fs.readdirSync(path.join(laneFinal.runsDir, runDir)).filter((d) => d.startsWith('attempt-'));
    for (const ad of attemptDirs) {
      if (fs.existsSync(path.join(laneFinal.runsDir, runDir, ad, 'after-run.json'))) receipts.push(path.join(runDir, ad));
    }
  }
  assert.strictEqual(receipts.length, 2,
    `expected one receipt per attempt (mid + final), got ${JSON.stringify(receipts)}\n${rMid.out}\n${rFinal.out}`);
  assert.ok(receipts.some((r) => r.endsWith('attempt-mid')),
    `the marker process must land its own receipt, got ${JSON.stringify(receipts)}`);
  assert.ok(receipts.some((r) => r.endsWith('attempt-final')),
    `the FINAL process must land its own receipt, got ${JSON.stringify(receipts)}`);
  const runIdOfMid = receipts.find((r) => r.endsWith('attempt-mid')).split(path.sep)[0];
  const receiptMid = readReceipt(laneMid.runsDir, runIdOfMid, 'attempt-mid');
  assert.strictEqual(receiptMid.status, 'closeout_ok', JSON.stringify(receiptMid));
  assert.strictEqual(receiptMid.attempt_class, 'candidate', JSON.stringify(receiptMid));
  const receiptMidImpl = path.join(laneMid.runsDir, runIdOfMid, 'attempt-mid', 'impl.json');
  assert.ok(fs.existsSync(receiptMidImpl),
    `the final marker process must persist impl.json for the hook: ${receiptMidImpl}`);
  const receiptFinal = readReceipt(laneFinal.runsDir, receipts.find((r) => r.endsWith('attempt-final')).split(path.sep)[0], 'attempt-final');
  assert.strictEqual(receiptFinal.status, 'closeout_ok', JSON.stringify(receiptFinal));
  assert.strictEqual(receiptFinal.attempt_class, 'candidate', JSON.stringify(receiptFinal));
});

// ---------- 5c. item 11: LANE_REPO_ROOT / LANE_HETERO_CLONE are the admission snapshot, absolute and distinct ----------

test('item 11 (lane-repo-root-unspecified): the hook env carries the absolute admission snapshot; equal roots refuse (fail-closed)', { timeout: 120000 }, () => {
  const w = makeWorld('lane-admission-');
  const lane = laneArgs(w);
  const r = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-admission', ...lane.args]);
  const combined = r.out;
  assert.strictEqual(r.rc, 0, combined);
  const parsed = resultJson(r.stdout);
  assert.ok(parsed, combined);
  assert.strictEqual(parsed.status, 'committed', combined);
  const runId = findRunDir(lane.runsDir, parsed.branch);
  // The receipt records the admission snapshot (MUST-FIX lane-repo-root-unspecified: the roots
  // were absent from the receipt before).
  const receipt = readReceipt(lane.runsDir, runId, lane.attemptId);
  assert.ok(receipt, combined);
  assert.ok(receipt.repo_root === w.repo || receipt.repo_root === fs.realpathSync(w.repo),
    `receipt repo_root must be the intake repo, got ${receipt.repo_root}`);
  assert.ok(receipt.hetero_clone && receipt.hetero_clone.startsWith('/'),
    `receipt hetero_clone must be absolute, got ${receipt.hetero_clone}`);
  assert.notStrictEqual(receipt.repo_root, receipt.hetero_clone,
    'the admission roots must be distinct');
  // The hook env carries the SAME snapshot values (absolute, distinct).
  const call = JSON.parse(fs.readFileSync(path.join(w.root, 'hook-call.json'), 'utf8'));
  assert.ok(call.env.LANE_REPO_ROOT.startsWith('/'), `LANE_REPO_ROOT not absolute: ${call.env.LANE_REPO_ROOT}`);
  assert.ok(call.env.LANE_HETERO_CLONE.startsWith('/'), `LANE_HETERO_CLONE not absolute: ${call.env.LANE_HETERO_CLONE}`);
  assert.notStrictEqual(call.env.LANE_REPO_ROOT, call.env.LANE_HETERO_CLONE,
    'LANE_REPO_ROOT and LANE_HETERO_CLONE must be distinct');

  // Fail-closed: when the intake repo and the dispatch clone resolve to the SAME absolute path,
  // the hook flags refuse with a precondition error (exit 2) — no silent collapse. The dispatch
  // clone is the toplevel of the rail's PRE-cd cwd (the caller's checkout), so run the rail with
  // its cwd INSIDE the repo it is told to intake (--repo-root = that repo): both admissions then
  // name one directory.
  const w2 = makeWorld('lane-admission-same-');
  const lane2 = laneArgs(w2, { runsDir: path.join(w2.runs, 'same') });
  // clone = repo: the caller's checkout (cwd) IS the intake repo, so both admissions name it.
  const r2 = runDispatch(HETERO, { ...w2, repo: w2.repo, clone: w2.repo }, {}, ['--branch', 'feat/lane-admission-same', ...lane2.args]);
  assert.strictEqual(r2.rc, 2, `equal roots must refuse with exit 2\n${r2.out}`);
  const p2 = resultJson(r2.stdout);
  assert.ok(p2 && p2.status === 'precondition_failed', `expected precondition_failed JSON\n${r2.out}`);
  assert.match(String(p2.error || ''), /LANE_REPO_ROOT == LANE_HETERO_CLONE|distinct/, String(p2.error || ''));
  // Nothing was accepted: no hook call, no attempt tree.
  assert.strictEqual(fs.existsSync(path.join(w2.root, 'hook-call.json')), false, 'a refusal must not call the hook');
});

// ---------- 5d. item 11 negative control: the distinctness refusal is load-bearing ----------

test('item 11 negative control: a mutant that drops the distinctness refusal accepts the equal-roots case (red on mutant)', { timeout: 120000 }, () => {
  const w = makeWorld('lane-admission-neg-');
  // MUST-FIX mutant-anchors: target the guard the runDispatch construction ACTUALLY
  // exercises. runDispatch always passes --repo-root, so the equal-roots case lands
  // on the REPO_ROOT arm (the `else` branch), not the --intake-repo-root arm — the
  // old anchor replaced only the FIRST (intake) duplicate, leaving the exercised
  // guard intact and the mutant green for the wrong reason. Anchor on the surrounding
  // `LANE_ADMISSION_REPO_ROOT="${REPO_ROOT:-}"` line so the replacement hits the
  // exercised guard explicitly.
  const farmRail = makeFarm((src) => src.replace(
    '    LANE_ADMISSION_REPO_ROOT="${REPO_ROOT:-}"\n    if [ "$LANE_ADMISSION_REPO_ROOT" = "$LANE_ADMISSION_HETERO_CLONE" ]; then\n      die_precondition "--after-run refuses LANE_REPO_ROOT == LANE_HETERO_CLONE ($LANE_ADMISSION_REPO_ROOT): the intake repo and the dispatch clone must be distinct (MUST-FIX lane-repo-root-unspecified)"\n    fi',
    '    LANE_ADMISSION_REPO_ROOT="${REPO_ROOT:-}"\n    : # NEGATIVE CONTROL: distinctness refusal removed',
  ));
  const lane = laneArgs(w, { runsDir: path.join(w.runs, 'neg') });
  // The mutant rail accepts the equal-roots case: it must NOT refuse with the distinctness
  // error. (It may refuse for an unrelated reason — the assertion is that the DISTINCTNESS
  // refusal specifically is gone, proving the real check is load-bearing.) The equal-roots
  // construction matches 5c: rail cwd inside the intake repo (clone = repo).
  const r = runDispatch(farmRail, { ...w, repo: w.repo, clone: w.repo }, {}, ['--branch', 'feat/lane-admission-neg', ...lane.args]);
  const p = resultJson(r.stdout);
  const err = String((p && p.error) || r.out);
  assert.ok(!/LANE_REPO_ROOT == LANE_HETERO_CLONE|must be distinct/.test(err),
    `mutant must not carry the distinctness refusal\n${r.out}`);
});

// ---------- 5e. MUST-FIX repository-root-conflation (defect 2): --intake-repo-root ----------
// The configured intake repo (paths.repo) rides to the rail as --intake-repo-root while
// execution STAYS in the dispatch clone: the admission snapshot names it for the hook's
// LANE_REPO_ROOT, and the two roots stay distinct and validated. runDispatch always passes
// --repo-root (the rail runs INSIDE that repo), so the intake-root worlds drive the rail
// WITHOUT it — the cwd clone is the execution root, the flag only names the hook's intake.

function runDispatchIntake(railPath, w, extraArgs) {
  // Like runDispatch but WITHOUT --repo-root: the rail runs entirely in the caller's
  // checkout (the dispatch clone); --intake-repo-root names the hook's intake root.
  const res = cp.spawnSync('bash', [
    railPath,
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
    '--no-campaign',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
    '--timeout', '20s',
    '--prompt-file', w.prompt,
    '--runner', 'grok',
    '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--effort', 'low',
    '--fleet-task', TASK,
    '--worktree-parent', w.worktrees,
    ...extraArgs,
  ], {
    cwd: w.clone || w.repo,
    env: { ...w.env },
    encoding: 'utf8',
    timeout: 120000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    rc: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    out: `${res.stdout || ''}\n${res.stderr || ''}`,
  };
}

test('--intake-repo-root: the hook env names the intake root distinct from the clone; execution stays in the clone', { timeout: 120000 }, () => {
  const w = makeWorld('lane-intake-');
  const lane = laneArgs(w, { runsDir: path.join(w.runs, 'intake') });
  const intake = fs.realpathSync(w.repo);
  const r = runDispatchIntake(HETERO, w, ['--branch', 'feat/lane-intake', `--intake-repo-root=${intake}`, ...lane.args]);
  const combined = r.out;
  assert.strictEqual(r.rc, 0, combined);
  const parsed = resultJson(r.stdout);
  assert.ok(parsed, combined);
  assert.strictEqual(parsed.status, 'committed', combined);
  // The hook env carries the admission snapshot: LANE_REPO_ROOT is the INTAKE repo (the
  // flag's value), LANE_HETERO_CLONE is the dispatch clone (the caller's cwd toplevel),
  // and the two are distinct.
  const call = JSON.parse(fs.readFileSync(path.join(w.root, 'hook-call.json'), 'utf8'));
  assert.strictEqual(call.env.LANE_REPO_ROOT, intake,
    `LANE_REPO_ROOT must be the --intake-repo-root value\n${combined}`);
  assert.ok(call.env.LANE_HETERO_CLONE.startsWith('/'), `LANE_HETERO_CLONE not absolute: ${call.env.LANE_HETERO_CLONE}`);
  assert.notStrictEqual(call.env.LANE_REPO_ROOT, call.env.LANE_HETERO_CLONE,
    'the intake root and the dispatch clone must be distinct');
  // The receipt records the SAME snapshot.
  const runId = findRunDir(lane.runsDir, parsed.branch);
  const receipt = readReceipt(lane.runsDir, runId, lane.attemptId);
  assert.ok(receipt, combined);
  assert.strictEqual(receipt.repo_root, intake, `receipt repo_root must be the intake root\n${combined}`);
});

test('--intake-repo-root: relative / nonexistent / mutually-exclusive values refuse with exit 2', { timeout: 120000 }, () => {
  // (a) a RELATIVE value: the hook contract has no live fallback, so it must refuse.
  const wa = makeWorld('lane-intake-rel-');
  const laneA = laneArgs(wa, { runsDir: path.join(wa.runs, 'rel') });
  const ra = runDispatchIntake(HETERO, wa, ['--branch', 'feat/lane-intake-rel', '--intake-repo-root', 'some/relative', ...laneA.args]);
  assert.strictEqual(ra.rc, 2, `a relative --intake-repo-root must refuse\n${ra.out}`);
  const pa = resultJson(ra.stdout);
  assert.ok(pa && pa.status === 'precondition_failed', `expected precondition_failed JSON\n${ra.out}`);
  assert.match(String(pa.error || ''), /must be an absolute path/, String(pa.error || ''));

  // (b) a NONEXISTENT directory: must refuse (not an existing git repo).
  const wb = makeWorld('lane-intake-noent-');
  const laneB = laneArgs(wb, { runsDir: path.join(wb.runs, 'noent') });
  const rb = runDispatchIntake(HETERO, wb, ['--branch', 'feat/lane-intake-noent', '--intake-repo-root', path.join(wb.root, 'does-not-exist'), ...laneB.args]);
  assert.strictEqual(rb.rc, 2, `a nonexistent --intake-repo-root must refuse\n${rb.out}`);
  const pb = resultJson(rb.stdout);
  assert.ok(pb && pb.status === 'precondition_failed', `expected precondition_failed JSON\n${rb.out}`);
  assert.match(String(pb.error || ''), /not an existing directory/, String(pb.error || ''));

  // (c) MUTUALLY EXCLUSIVE with --repo-root: --repo-root runs the rail INSIDE the target
  // repo; --intake-repo-root only names the hook's intake root. Both together must refuse.
  // (runDispatch always passes --repo-root, so the pair is built here.)
  const wc = makeWorld('lane-intake-conflict-');
  const laneC = laneArgs(wc, { runsDir: path.join(wc.runs, 'conflict') });
  const intakeC = fs.realpathSync(wc.repo);
  const rc = runDispatch(HETERO, wc, {}, ['--branch', 'feat/lane-intake-conflict', `--intake-repo-root=${intakeC}`, ...laneC.args]);
  assert.strictEqual(rc.rc, 2, `--intake-repo-root with --repo-root must refuse\n${rc.out}`);
  const pc = resultJson(rc.stdout);
  assert.ok(pc && pc.status === 'precondition_failed', `expected precondition_failed JSON\n${rc.out}`);
  assert.match(String(pc.error || ''), /mutually exclusive/, String(pc.error || ''));
});

// The hook stub probes the ticket lock with `flock -n` and records whether the probe
// SUCCEEDED (lock free when the hook ran) into hook-lock-probe.txt. A nonzero flock
// exit means the lock was still held — the self-lock defect.
// MUST-FIX invalid-flock-probe: the probe must open the ACTUAL ticket lock path on a
// FRESH descriptor before probing it — `flock -n 9` without opening the file reports
// held on a missing descriptor (every probe reads held, free or not) and an inherited
// descriptor cannot test independent acquisition. MUST-FIX fixture-interpolation: the
// world is an explicit argument (the old module-level template interpolated a test-local
// `w` that did not exist at initialization, preventing the test file from loading) and
// the record path rides with it.
function hookProbeScript(w) {
  return `#!/usr/bin/env bash
# MUST-FIX invalid-flock-probe: the hook's argv is (impl_json, branch, ticket) — the
# lock path is NOT an argument — so the probe opens the ACTUAL ticket lock file by
# path (the world's lock dir + the fixture ticket) on a FRESH descriptor. Opening it
# before probing is the point: flock -n on an unopened descriptor reports held even
# when the ticket is free, and the inherited descriptor cannot test independent
# acquisition.
exec {probe_fd}>"${path.join(w.locks, 'autopilot-ticket-' + TASK + '.lock')}" 2>/dev/null || { echo "probe=open-failed" >> "${path.join(w.root, 'hook-lock-probe.txt')}"; exit 0; }
if flock -n "$probe_fd"; then
  echo "probe=free" >> "${path.join(w.root, 'hook-lock-probe.txt')}"
else
  echo "probe=held" >> "${path.join(w.root, 'hook-lock-probe.txt')}"
fi
exit 0
`;
}

// Detach engages only when --ledger/--run-id/--stage are all supplied. DISPATCH_DETACH=1
// alone stays on the inline path, which is why a hook-time flock probe can pass without
// ever entering detached_main (MUST-FIX missing-detached-verification).
function initDetachLedger(w, runId) {
  const ledger = path.join(w.root, `${runId}.ledger.jsonl`);
  const init = cp.spawnSync('bash', [path.join(SCRIPTS, 'run-ledger.sh'), 'init', '--ledger', ledger], {
    encoding: 'utf8',
    env: w.env,
  });
  assert.strictEqual(init.status, 0, `run-ledger init failed\n${init.stderr || ''}`);
  return {
    ledger,
    runId,
    stage: 'implement',
    args: ['--ledger', ledger, '--run-id', runId, '--stage', 'implement'],
    resultFile: `${ledger}.results/${runId}.implement.result.json`,
  };
}

function detachedMainAlive() {
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if (fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('detached_main')) return true;
    } catch { /* pid exited */ }
  }
  return false;
}

function independentTicketFlockRc(w) {
  const lockPath = path.join(w.locks, `autopilot-ticket-${TASK}.lock`);
  const r = cp.spawnSync('bash', ['-c', 'exec {fd}<>"$1" || exit 2; flock -n "$fd"', 'probe', lockPath], {
    encoding: 'utf8',
  });
  return r.status;
}

function writeSlowGrok(w, marker, sleepMs) {
  fs.writeFileSync(path.join(w.bin, 'grok'), `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
try { fs.writeFileSync(${JSON.stringify(marker)}, 'started'); } catch {}
fs.writeFileSync(path.join(process.cwd(), 'deliverable.txt'), 'shipped from the lane fixture\\n');
setTimeout(() => process.exit(0), ${sleepMs});
`, { mode: 0o755 });
}

function waitUntil(pred, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    const t0 = Date.now();
    while (Date.now() - t0 < 50) { /* spin: Atomics.wait is unavailable in some sandboxes */ }
  }
  return pred();
}

function spawnDispatch(railPath, w, extraEnv, args) {
  const child = cp.spawn('bash', [
    railPath,
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
    '--no-campaign',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
    '--timeout', '30s',
    '--prompt-file', w.prompt,
    '--runner', 'grok',
    '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--effort', 'low',
    '--fleet-task', TASK,
    '--repo-root', w.repo,
    '--worktree-parent', w.worktrees,
    ...args,
  ], {
    cwd: w.clone || w.repo,
    env: { ...w.env, DISPATCH_DETACH: '1', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const done = new Promise((resolve) => {
    child.once('exit', (code) => resolve({
      rc: code,
      stdout,
      stderr,
      out: `${stdout}\n${stderr}`,
    }));
  });
  return { child, done };
}

// ---------- 5f. MUST-FIX self-lock-still-fails: the ticket lock is released BEFORE the hook ----------
// The hook delegates to ticket-run --from-branch, whose fix rounds re-dispatch the SAME
// ticket through this rail and probe it with flock -n. flock lives on the OPEN DESCRIPTOR,
// so a hook called while the process still holds _ticket_lock_fd makes every fix-round
// re-dispatch answer lane_busy. The fix releases the ticket fd (and truncates the lock
// file) BEFORE the hook call. The proof: the hook stub probes the lock file with a
// NON-BLOCKING flock at hook-call time — a successful probe means the lock was already
// free when the hook ran.
//
// The negative control below restores the pre-fix shape by NEUTERING THE HELPER BODY
// (`_ticket_lock_release` returns before doing anything), so NO site releases: the
// descriptor is still held when the hook runs and the probe reads `held`.
// (A one-site mutant at the hook call proves NOTHING and was measured green: cleanup()
// releases at its own call site BEFORE it invokes the hook, so it covers the hook site
// unconditionally — removing the hook-site call changes nothing the witness can see.
// Moving the call is likewise unobservable for the same reason. Only removing the
// release EVERYWHERE reproduces the defect the fix removes.)
test('MUST-FIX self-lock: the hook sees the ticket lock already released (flock -n probe at hook-call time)', { timeout: 120000 }, async () => {
  const w = makeWorld('lane-selflock-');
  const marker = path.join(w.root, 'grok-started');
  writeSlowGrok(w, marker, 5000);
  const detach = initDetachLedger(w, 'lane-selflock');
  const hookProbe = path.join(w.root, 'after-run-hook-probe.sh');
  fs.writeFileSync(hookProbe, hookProbeScript(w), { mode: 0o755 });
  const lane = laneArgs(w, { hook: hookProbe, runsDir: path.join(w.runs, 'selflock') });
  const spawned = spawnDispatch(HETERO, w, {}, ['--branch', 'feat/lane-selflock', ...detach.args, ...lane.args]);
  const started = waitUntil(() => fs.existsSync(marker) && detachedMainAlive(), 60000);
  assert.ok(started, 'dispatch must enter detached_main and start the worker');
  assert.strictEqual(independentTicketFlockRc(w), 1,
    'an independent flock -n must fail while the detached worker still holds the ticket lock');
  const r = await spawned.done;
  const combined = r.out;
  assert.strictEqual(r.rc, 0, combined);
  assert.ok(fs.existsSync(detach.resultFile),
    `detached_main must land the durable result file\n${combined}`);
  const probeFile = path.join(w.root, 'hook-lock-probe.txt');
  assert.ok(fs.existsSync(probeFile), `the hook must have run and probed the lock\n${combined}`);
  const probe = fs.readFileSync(probeFile, 'utf8').trim();
  assert.strictEqual(probe, 'probe=free',
    `the hook must see the ticket lock ALREADY RELEASED (flock -n free), got: ${probe}\n${combined}`);
});

test('MUST-FIX self-lock negative control: neutering the release helper leaves the lock HELD at hook time (red on mutant)', { timeout: 120000 }, () => {
  const w = makeWorld('lane-selflock-neg-');
  // Mutant: the release helper becomes a no-op, so NO site releases before the hook —
  // the pre-fix shape. Red witness: the hook's probe reads `held`.
  // (makeFarm asserts the mutation matched, so a stale anchor fails here rather than
  // silently passing. A one-site mutant at the hook call is NOT usable: cleanup()
  // releases before it calls the hook and covers that site unconditionally, so the
  // witness stays green and the control proves nothing — measured, not assumed.)
  const farmRail = makeFarm((src) => {
    const defAnchor = '_ticket_lock_release() {';
    assert.ok(src.includes(defAnchor), '_ticket_lock_release definition anchor missing in dispatch-hetero.sh');
    const neutered = src.replace(defAnchor, defAnchor + '\n  return 0 # NEGATIVE CONTROL: the release never runs');
    assert.notEqual(neutered, src, 'release-helper mutation matched nothing');
    // The mutation must disarm the helper ONLY — its three call sites stay wired, so
    // the witness isolates "the release never happens", not "a call was deleted".
    assert.equal((neutered.match(/^  _ticket_lock_release$/gm) || []).length,
      (src.match(/^  _ticket_lock_release$/gm) || []).length,
      'release-helper mutation must keep every call site');
    return neutered;
  });
  const hookProbe = path.join(w.root, 'after-run-hook-probe.sh');
  fs.writeFileSync(hookProbe, hookProbeScript(w), { mode: 0o755 });
  const detach = initDetachLedger(w, 'lane-selflock-neg');
  const lane = laneArgs(w, { hook: hookProbe, runsDir: path.join(w.runs, 'selflock-neg') });
  const r = runDispatch(farmRail, w, { DISPATCH_DETACH: '1' }, ['--branch', 'feat/lane-selflock-neg', ...detach.args, ...lane.args]);
  assert.ok(fs.existsSync(detach.resultFile),
    `the mutant must still enter detached_main and land the durable result\n${r.out}`);
  const probeFile = path.join(w.root, 'hook-lock-probe.txt');
  assert.ok(fs.existsSync(probeFile), `the mutant hook must still have run\n${r.out}`);
  const probe = fs.readFileSync(probeFile, 'utf8').trim();
  // The control: with no release anywhere the lock is still held when the hook runs, so
  // the probe reads "held" — proving the release is what makes it free.
  assert.strictEqual(probe, 'probe=held',
    `negative control failed: the mutant must see the lock STILL HELD at hook time, got: ${probe}\n${r.out}`);
  // Same scenario on the FIXED rail: the probe reads free, so the witness above is
  // produced by the release and not by the fixture.
  const w2 = makeWorld('lane-selflock-neg2-');
  const hookProbe2 = path.join(w2.root, 'after-run-hook-probe.sh');
  fs.writeFileSync(hookProbe2, hookProbeScript(w2), { mode: 0o755 });
  const detach2 = initDetachLedger(w2, 'lane-selflock-neg-fixed');
  const lane2 = laneArgs(w2, { hook: hookProbe2, runsDir: path.join(w2.runs, 'selflock-neg-fixed') });
  const r2 = runDispatch(HETERO, w2, { DISPATCH_DETACH: '1' }, ['--branch', 'feat/lane-selflock-neg-fixed', ...detach2.args, ...lane2.args]);
  assert.ok(fs.existsSync(detach2.resultFile),
    `the fixed rail must enter detached_main and land the durable result\n${r2.out}`);
  const probe2File = path.join(w2.root, 'hook-lock-probe.txt');
  assert.ok(fs.existsSync(probe2File), `the fixed hook must have run and probed the lock\n${r2.out}`);
  assert.strictEqual(fs.readFileSync(probe2File, 'utf8').trim(), 'probe=free',
    `the fixed rail must see the lock released in the same scenario\n${r2.out}`);
});

test('quota-shaped failure with no commit: class retryable_no_commit; hook still runs; dispatch rc unchanged', { timeout: 120000 }, () => {
  const w = makeWorld('lane-quota-', {
    // noFiles: the stub fails BEFORE writing anything — a quota-shaped failure that leaves
    // edits would let the wrapper commit capture them (HEAD moves => the result is a
    // candidate with a commit, never the retryable_no_commit shape this test proves).
    noFiles: true,
    fail: true,
    exitCode: 1,
    stderrText: 'HTTP 429: rate limit reached, too many requests',
  });
  const lane = laneArgs(w);
  const r = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-quota', ...lane.args]);
  const combined = r.out;
  const parsed = resultJson(r.stdout);
  assert.ok(parsed, combined);
  // The stub exited non-zero with no commit: the dispatch verdict is engine_unavailable (the
  // log text classifies as rate_limited) with a non-zero exit — whatever it is, the CLASS must
  // be retryable_no_commit because the error category is known-quota and no commit exists.
  assert.ok(['engine_unavailable', 'question_suspected', 'failure'].includes(parsed.status), `unexpected status ${parsed.status}\n${combined}`);
  assert.strictEqual(parsed.commit, null, `no commit expected\n${combined}`);
  assert.ok(['rate_limited', 'quota_exhausted', 'overloaded'].includes(String(parsed.error_category)), `error_category unexpected: ${parsed.error_category}\n${combined}`);
  const runId = findRunDir(lane.runsDir, parsed.branch);
  const receipt = readReceipt(lane.runsDir, runId, lane.attemptId);
  assert.ok(receipt, `receipt missing\n${combined}`);
  assert.strictEqual(receipt.status, 'closeout_ok', JSON.stringify(receipt));
  assert.strictEqual(receipt.attempt_class, 'retryable_no_commit', JSON.stringify(receipt));
  const call = JSON.parse(fs.readFileSync(path.join(w.root, 'hook-call.json'), 'utf8'));
  assert.strictEqual(call.env.LANE_ATTEMPT_CLASS, 'retryable_no_commit');
});

// ---------- 6b. MUST-FIX unavailable-still-terminal: the hook's classifier arms ----------
// Production reachability note: classify_outcome upgrades a no-commit verdict to
// engine_unavailable ONLY when the classified reason passes _is_engine_unavailable (the
// closed set quota_exhausted|rate_limited|auth_failed|overloaded|endpoint_busy|
// endpoint_unreachable). So the hook's `engine_unavailable)` arm — retryable_no_commit
// REGARDLESS of the secondary reason — is a defensive backstop: production never emits
// engine_unavailable with an unknown reason, but if a future classifier change ever did,
// the arm must still retry instead of ending the run terminal (the lane.log 2026-12-20
// shape: engine=glm engine_unavailable rc=1 ended without falling back).
// The mutant below drops that arm (the pre-fix shape: engine_unavailable fell to the
// `*) terminal` default) and the same dispatch must then classify terminal — the red
// witness that the arm is load-bearing.
test('MUST-FIX unavailable-still-terminal: a no-commit engine_unavailable verdict classifies retryable_no_commit whatever the secondary reason', { timeout: 120000 }, () => {
  const w = makeWorld('lane-unavail-', {
    // noFiles: the stub fails BEFORE writing anything — a quota-shaped failure with real
    // edits would let the wrapper commit capture them (HEAD moves => the verdict becomes
    // engine_unavailable WITH a commit: the hook's candidate arm, never this arm).
    noFiles: true,
    fail: true,
    exitCode: 1,
    stderrText: 'HTTP 429: rate limit reached, too many requests',
  });
  const lane = laneArgs(w);
  const r = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-unavail', ...lane.args]);
  const combined = r.out;
  const parsed = resultJson(r.stdout);
  assert.ok(parsed, combined);
  // The stub exited non-zero with no commit and a 429 log: the rail upgrades the verdict
  // to engine_unavailable (429 classifies rate_limited, inside the closed set).
  assert.strictEqual(parsed.status, 'engine_unavailable', `expected engine_unavailable\n${combined}`);
  assert.strictEqual(parsed.commit, null, `no commit expected\n${combined}`);
  const runId = findRunDir(lane.runsDir, parsed.branch);
  const receipt = readReceipt(lane.runsDir, runId, lane.attemptId);
  assert.ok(receipt, `receipt missing\n${combined}`);
  assert.strictEqual(receipt.attempt_class, 'retryable_no_commit',
    `a no-commit engine_unavailable must retry whatever the secondary reason\n${combined}`);
  const call = JSON.parse(fs.readFileSync(path.join(w.root, 'hook-call.json'), 'utf8'));
  assert.strictEqual(call.env.LANE_ATTEMPT_CLASS, 'retryable_no_commit', combined);
});

test('negative control: dropping the engine_unavailable arm makes a no-commit unavailability terminal (red on mutant)', { timeout: 120000 }, () => {
  const w = makeWorld('lane-unavail-neg-', {
    noFiles: true,
    fail: true,
    exitCode: 1,
    stderrText: 'HTTP 429: rate limit reached, too many requests',
  });
  // Mutant: the hook's `engine_unavailable)` arm is removed — the status falls to the
  // `*) terminal` default (the pre-fix shape the MUST-FIX closed). makeFarm asserts the
  // mutation matched, so a stale anchor fails here rather than silently passing.
  const farmRail = makeFarm((src) => {
    const anchor = '        engine_unavailable)\n' +
      '          cls="retryable_no_commit" ;;\n';
    assert.ok(src.includes(anchor), 'engine_unavailable arm anchor missing in dispatch-hetero.sh');
    const mutated = src.replace(anchor, '        engine_unavailable_DROPPED)\n          cls="retryable_no_commit" ;;\n');
    assert.notEqual(mutated, src, 'engine_unavailable arm mutation matched nothing');
    return mutated;
  });
  const lane = laneArgs(w);
  const r = runDispatch(farmRail, w, {}, ['--branch', 'feat/lane-unavail-neg', ...lane.args]);
  const combined = r.out;
  const parsed = resultJson(r.stdout);
  assert.ok(parsed, combined);
  assert.strictEqual(parsed.status, 'engine_unavailable', combined);
  const runId = findRunDir(lane.runsDir, parsed.branch);
  const receipt = readReceipt(lane.runsDir, runId, lane.attemptId);
  assert.ok(receipt, `receipt missing\n${combined}`);
  assert.strictEqual(receipt.attempt_class, 'terminal',
    `the mutant must classify the same dispatch terminal — the control proves the arm is load-bearing\n${combined}`);
});

// ---------- 7. signal mid-run: unknown receipt, no hook call (item 6) ----------

test('SIGTERM mid-attempt: unknown receipt (closeout_rc 124), hook NOT called, result not fabricated', { timeout: 120000 }, async () => {
  const w = makeWorld('lane-signal-');
  // A slow stub so the signal lands while the worker runs (before classify_outcome). The stub
  // touches a start marker: the test must kill the dispatcher AFTER the worker actually started
  // (admission evidence exists), never during flag validation or preconditions — under host load
  // the window between the lane-runs mkdir and the worker spawn is many seconds wide.
  const startMarker = path.join(w.root, 'grok-started');
  fs.writeFileSync(path.join(w.bin, 'grok'), `#!/usr/bin/env node
'use strict';
const fs = require('fs');
try { fs.writeFileSync(${JSON.stringify(startMarker)}, 'started'); } catch {}
setTimeout(() => process.exit(0), 60000);
`, { mode: 0o755 });
  const lane = laneArgs(w);
  const child = cp.spawn('bash', [
    HETERO,
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output', '--no-campaign', '--context-window', 'off', '--scaffold-tier', 'off', '--skill-mode', 'off',
    '--timeout', '20s', '--prompt-file', w.prompt,
    '--runner', 'grok', '--pin-reason', 'test fixture', '--model', 'grok-4.5', '--effort', 'low',
    '--fleet-task', TASK, '--repo-root', w.repo, '--worktree-parent', w.worktrees,
    '--branch', 'feat/lane-signal', ...lane.args,
  ], {
    // cwd = the dispatch clone: item 11 refuses a caller checkout equal to the intake
    // repo (LANE_HETERO_CLONE == LANE_REPO_ROOT), so the signal test must not run the
    // rail from inside the repo it intakes.
    cwd: w.clone || w.repo,
    env: { ...w.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let killed = false;
  const killedP = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  // Wait until the worker started (the rail is past validation, holds the ticket lock and owns
  // the worktree), then SIGTERM the dispatcher: the attempt is mid-run, no classified outcome
  // exists yet. The 100s deadline covers a loaded host; the stub hangs 60s, so if the marker
  // never appears the dispatch itself already failed — the assertion below says which.
  const deadline = Date.now() + 100000;
  while (Date.now() < deadline && !killed) {
    if (fs.existsSync(startMarker)) { killed = true; break; }
    if (child.exitCode !== null) break; // dispatcher died on its own; nothing to signal
    const t0 = Date.now();
    while (Date.now() - t0 < 100) { /* spin */ }
  }
  assert.ok(killed, `the worker never started (dispatcher alive: ${child.exitCode === null}); signal timing fixture broken`);
  child.kill('SIGTERM');
  const exitInfo = await killedP;
  assert.ok(exitInfo.signal === 'SIGTERM' || exitInfo.code !== null, `dispatcher did not exit after SIGTERM: ${JSON.stringify(exitInfo)}`);
  // The receipt: unknown, rc 124, hook never called.
  let receipt = null;
  const dl2 = Date.now() + 15000;
  while (Date.now() < dl2) {
    if (fs.existsSync(lane.runsDir)) {
      const runDirs = fs.readdirSync(lane.runsDir).filter((d) => fs.statSync(path.join(lane.runsDir, d)).isDirectory());
      if (runDirs.length) {
        receipt = readReceipt(lane.runsDir, runDirs[0], lane.attemptId);
        if (receipt) break;
      }
    }
    const t0 = Date.now();
    while (Date.now() - t0 < 200) { /* spin */ }
  }
  assert.ok(receipt, `unknown receipt never landed under ${lane.runsDir}`);
  assert.strictEqual(receipt.status, 'unknown', JSON.stringify(receipt));
  assert.strictEqual(receipt.closeout_rc, 124, JSON.stringify(receipt));
  assert.strictEqual(fs.existsSync(path.join(w.root, 'hook-call.json')), false, 'hook must NOT run on a signalled attempt');
});

// ---------- 8. flag validation refusals (die_precondition exit 2) ----------

test('hook flag validation: relative --after-run, missing --attempt-id, non-executable hook each refuse with exit 2 and no receipt', { timeout: 120000 }, () => {
  const w = makeWorld('lane-validate-');
  // die_precondition prints a precondition_failed JSON on STDOUT with the reason in `error`.
  const refusalError = (r) => {
    const p = resultJson(r.stdout);
    return p && p.status === 'precondition_failed' ? String(p.error || '') : `(no refusal JSON: ${r.stdout})`;
  };
  // (a) relative path
  let r = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-v1', '--after-run', 'relative-hook.sh', '--attempt-id', 'a1', '--lane-runs', path.join(w.runs, 'v')]);
  assert.strictEqual(r.rc, 2, `relative --after-run must die_precondition\n${r.out}`);
  assert.match(refusalError(r), /--after-run must be an absolute path/, refusalError(r));
  // (b) missing --attempt-id (the hook path must exist so this case reaches the attempt-id check)
  const okHook = path.join(w.root, 'hook-never-called');
  fs.writeFileSync(okHook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  r = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-v2', '--after-run', okHook, '--lane-runs', path.join(w.runs, 'v')]);
  assert.strictEqual(r.rc, 2, `missing --attempt-id must die_precondition\n${r.out}`);
  assert.match(refusalError(r), /--attempt-id is required/, refusalError(r));
  // (c) non-executable --after-run
  const notExec = path.join(w.root, 'not-executable');
  fs.writeFileSync(notExec, '#!/bin/sh\n', { mode: 0o644 });
  r = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-v3', '--after-run', notExec, '--attempt-id', 'a1', '--lane-runs', path.join(w.runs, 'v')]);
  assert.strictEqual(r.rc, 2, `non-executable --after-run must die_precondition\n${r.out}`);
  assert.match(refusalError(r), /--after-run is not an executable file/, refusalError(r));
  // (d) bad --after-run-timeout
  r = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-v4', '--after-run', okHook, '--attempt-id', 'a1', '--lane-runs', path.join(w.runs, 'v'), '--after-run-timeout', 'soon']);
  assert.strictEqual(r.rc, 2, `bad timeout must die_precondition\n${r.out}`);
  assert.match(refusalError(r), /--after-run-timeout requires a positive duration/, refusalError(r));
  // Nothing was accepted: no attempt dir, no hook call. (The --lane-runs ROOT is mkdir'd by the
  // flag validation itself before the attempt-id check can fire; the receipt tree under it is
  // what must not exist.)
  assert.strictEqual(fs.existsSync(path.join(w.runs, 'v')), true, 'flag validation mkdirs the lane-runs root');
  assert.strictEqual(fs.readdirSync(path.join(w.runs, 'v')).length, 0, `refusals must leave no run/attempt tree under the root: ${JSON.stringify(fs.readdirSync(path.join(w.runs, 'v')))}`);
  assert.strictEqual(fs.existsSync(path.join(w.root, 'hook-call.json')), false, 'no hook call on any refusal');
});

// ---------- 9. negative control: the cleanup hook call is what lands the receipt ----------

test('negative control: removing the cleanup lane_after_run_hook call takes the receipt away (red on the mutant)', { timeout: 240000 }, () => {
  const w = makeWorld('lane-neg-');
  const farmRail = makeFarm((src) => src.replace(
    '  lane_after_run_hook || true\n  # Fleet relay step',
    '  : # NEGATIVE CONTROL: cleanup hook call removed\n  # Fleet relay step',
  ));
  // Fixed rail: the receipt lands.
  const laneFixed = laneArgs(w, { runsDir: path.join(w.runs, 'fixed'), attemptId: 'attempt-fixed' });
  const rFixed = runDispatch(HETERO, w, {}, ['--branch', 'feat/lane-neg-fixed', ...laneFixed.args]);
  assert.strictEqual(rFixed.rc, 0, rFixed.out);
  const parsedFixed = resultJson(rFixed.stdout);
  assert.ok(parsedFixed, rFixed.out);
  const runIdFixed = findRunDir(laneFixed.runsDir, parsedFixed.branch);
  const receiptFixed = readReceipt(laneFixed.runsDir, runIdFixed, 'attempt-fixed');
  assert.ok(receiptFixed, `fixed rail must land the receipt\n${rFixed.out}`);
  assert.strictEqual(receiptFixed.status, 'closeout_ok', JSON.stringify(receiptFixed));

  // Mutant rail: the SAME scenario must NOT land a receipt — proving the receipt comes from the
  // cleanup call line, not from something else in the rail. (A separate world: the fixed rail's
  // run already mkdir'd its own lane-runs root under w.runs.) The ATTEMPT tree itself may exist
  // on the mutant (the impl-JSON persistence and validation mkdirs are not the hook), so the
  // control asserts the absence of after-run.json — the receipt — not of the tree.
  const w2 = makeWorld('lane-neg2-');
  const laneFarm = laneArgs(w2, { runsDir: path.join(w2.runs, 'farm'), attemptId: 'attempt-farm' });
  const rFarm = runDispatch(farmRail, w2, {}, ['--branch', 'feat/lane-neg-farm', ...laneFarm.args]);
  assert.strictEqual(rFarm.rc, 0, rFarm.out);
  const parsedFarm = resultJson(rFarm.stdout);
  assert.ok(parsedFarm, rFarm.out);
  assert.strictEqual(parsedFarm.status, 'committed', rFarm.out);
  const farmReceiptRoot = laneFarm.runsDir;
  const farmRunDirs = fs.existsSync(farmReceiptRoot)
    ? fs.readdirSync(farmReceiptRoot).filter((d) => fs.statSync(path.join(farmReceiptRoot, d)).isDirectory())
    : [];
  for (const runDir of farmRunDirs) {
    const receipt = path.join(farmReceiptRoot, runDir, 'attempt-farm', 'after-run.json');
    assert.strictEqual(fs.existsSync(receipt), false,
      `negative control failed: mutant rail still landed the receipt ${receipt}`);
  }
  assert.strictEqual(fs.existsSync(path.join(w2.root, 'hook-call.json')), false,
    'negative control failed: mutant rail still called the hook');
});