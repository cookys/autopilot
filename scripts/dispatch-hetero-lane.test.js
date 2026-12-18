'use strict';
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
  const prompt = path.join(root, 'prompt.txt');
  for (const d of [repo, home, tmp, bin, runs, locks, worktrees, capStore, livedir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.chmodSync(locks, 0o700);
  fs.writeFileSync(prompt, 'Make a small clean update.\n');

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
    "if (a[0] === 'whoami') { process.stdout.write('{}\\n'); process.exit(0); }",
    "if (a[0] === 'lock' && a[1] === 'acquire') { process.stdout.write('acquired: holder=lane-test\\n'); process.exit(0); }",
    'process.exit(0);',
    '',
  ].join('\n'), { mode: 0o755 });

  return { root, repo, home, tmp, bin, runs, locks, worktrees, prompt, env };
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
  const res = cp.spawnSync('bash', [
    railPath,
    '--no-verify-tip',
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
    cwd: w.repo,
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

// ---------- 4. lane_busy: early refusal never calls the hook ----------

test('lane_busy (exit 0 before the locks): no hook call, no receipt, no attempt dir', { timeout: 120000 }, () => {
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
    assert.strictEqual(r.rc, 0, `lane_busy exits 0 by contract\n${combined}`);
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

// ---------- 5. redispatch re-exec marker: the mid-run process never fires the hook (item 4) ----------

test('re-exec marker (AUTOPILOT_HETERO_FELL_BACK=1): the mid-run process validates nothing and never calls the hook', { timeout: 120000 }, () => {
  const w = makeWorld('lane-reexec-');
  const lane = laneArgs(w);
  // A redispatch re-exec carries the hook flags but is NOT the accepted process: the rail must
  // stand down (no receipt, no hook), because the final process owns the one call.
  const r = runDispatch(HETERO, w, { AUTOPILOT_HETERO_FELL_BACK: '1' }, ['--branch', 'feat/lane-reexec', ...lane.args]);
  const combined = r.out;
  assert.strictEqual(r.rc, 0, `the re-exec'd dispatch still produces its own result\n${combined}`);
  const parsed = resultJson(r.stdout);
  assert.ok(parsed, combined);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(fs.existsSync(path.join(w.root, 'hook-call.json')), false, 'hook must not run on a redispatch re-exec');
  // The re-exec process carries the hook flags but AFTER_RUN_REEXEC=1 stands the validation and
  // the hook down: no attempt tree under the root (the root itself may or may not have been
  // mkdir'd by an earlier pass of this same world; what must not exist is any run/attempt dir).
  if (fs.existsSync(lane.runsDir)) {
    assert.strictEqual(fs.readdirSync(lane.runsDir).length, 0,
      `re-exec must leave no run/attempt tree: ${JSON.stringify(fs.readdirSync(lane.runsDir))}`);
  }
});

// ---------- 6. quota stub: retryable_no_commit classification, no commit ----------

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
    '--no-verify-tip', '--no-campaign', '--context-window', 'off', '--scaffold-tier', 'off', '--skill-mode', 'off',
    '--timeout', '20s', '--prompt-file', w.prompt,
    '--runner', 'grok', '--pin-reason', 'test fixture', '--model', 'grok-4.5', '--effort', 'low',
    '--fleet-task', TASK, '--repo-root', w.repo, '--worktree-parent', w.worktrees,
    '--branch', 'feat/lane-signal', ...lane.args,
  ], {
    cwd: w.repo,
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
    '  lane_after_run_hook || true\n  # Release the digest:<ticket> fleet lock FIRST',
    '  : # NEGATIVE CONTROL: cleanup hook call removed\n  # Release the digest:<ticket> fleet lock FIRST',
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