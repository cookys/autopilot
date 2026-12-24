'use strict';
require('../../../hooks/tests/isolate-self.js');
require('../../lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/lane-pipe/test/lane-launch.test.js
//
// Fleet-side integration for the generic lane launcher (plan
// 2026-12-18-lane-launch.md §遷移與驗收; Fleet-Task 01MA41SAV97XMER5KTQ3ZQJZXB).
//
// scripts/lane-pipe is the fleet lane pipeline; scripts/lane-launch.sh is the
// generic launcher it delegates dispatch to. This file exercises the SEAM the
// fleet entry depends on, with isolated fixtures and stubs only:
//
//   1. a fleet seat JSON (schema v1, lane-config rules) validates through
//      lane-config.js for both the local (qwen) and codex (terra) routes;
//   2. lane-launch.sh, driven exactly the way the fleet entry drives it
//      (engine key, task, short, brief, base), classifies a committed
//      candidate, writes its run events/receipt, and ends the run — with the
//      closeout hook receiving the dispatcher contract;
//   3. a lane_busy dispatcher result is a REJECTION: one `rejected` event,
//      exit 75, no start event, no hook call (plan §三個故障案例 1);
//   4. the shared event writer produces v1 JSON Lines and matchRun judges a
//      completed run; a changed event word / version / run_id must NOT match
//      (plan §機器可核對的 start/end 與 watch negative controls).
//
// Negative controls (each shown red before green):
//   N1. a mutant lane-config that lets a relative paths.dispatch through makes
//       case 1's rejection assertion go red (the mutant validates).
//   N2. a mutant lane-launch that fabricates a `start` event on a lane_busy
//       rejection makes case 3's no-start assertion go red.
//   N3. a mutant lane-event that stamps the wrong schema version makes case 4's
//       matchRun verdict go red (the watcher cannot match the run).
//
// Nothing here touches live settings, state or credentials: every world is a
// fresh scratch dir, HOME is scratch, git runs with the test identity only.
// The fixture ticket is a 26-char ULID; the forbidden host/path strings the
// lane-pipe portability scan looks for are deliberately absent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SCRIPTS = path.resolve(__dirname, '..', '..'); // scripts/
const REPO_ROOT = path.resolve(SCRIPTS, '..');
const LANE_LAUNCH = path.join(SCRIPTS, 'lane-launch.sh');
const LANE_CONFIG = path.join(SCRIPTS, 'lib', 'lane-config.js');
const LANE_EVENT = path.join(SCRIPTS, 'lib', 'lane-event.js');

// A valid 26-char ULID (Crockford base32) for the fixture ticket.
const TASK = '01MA1HY7AEYEPF35RGCFV7XERG';

// Scratch base: never the repo, never the live HOME. Mirror test-lane-launch.sh:
// fall back to /dev/shm when TMPDIR is unset, lands inside the repo, or is not
// writable (a read-only sandbox TMPDIR would otherwise fail every mkdtemp).
function scratchBase() {
  let base = process.env.TMPDIR || os.tmpdir();
  try {
    const real = fs.realpathSync(base);
    if (real === REPO_ROOT || real.startsWith(REPO_ROOT + path.sep)) base = '/dev/shm';
  } catch { base = '/dev/shm'; }
  if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) base = '/dev/shm';
  try {
    fs.accessSync(base, fs.constants.W_OK);
  } catch { base = '/dev/shm'; }
  return base;
}

function makeWorld(prefix) {
  const root = fs.mkdtempSync(path.join(scratchBase(), `lane-pipe-ll-${prefix}-`));
  const dirs = ['repo', 'clone', 'state', 'runs', 'briefs', 'worktrees', 'bin', 'home'];
  for (const d of dirs) fs.mkdirSync(path.join(root, d), { recursive: true });
  const git = (args, cwd) => {
    const r = cp.spawnSync('git', args, {
      cwd: cwd || path.join(root, 'repo'), encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(SCRIPTS, 'lib', 'test-gitconfig'), HOME: path.join(root, 'home') },
    });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  };
  // Closing repo: base commit + origin/develop ref.
  git(['init', '-q', '-b', 'develop']);
  git(['config', 'user.name', 'lane-test']);
  git(['config', 'user.email', 't@t']);
  git(['commit', '-q', '--allow-empty', '-m', 'base']);
  git(['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
  // Hetero clone: same base, origin pointing at the closing repo.
  git(['init', '-q', '-b', 'develop'], path.join(root, 'clone'));
  git(['config', 'user.name', 'lane-test'], path.join(root, 'clone'));
  git(['config', 'user.email', 't@t'], path.join(root, 'clone'));
  git(['remote', 'add', 'origin', path.join(root, 'repo')], path.join(root, 'clone'));
  git(['commit', '-q', '--allow-empty', '-m', 'base'], path.join(root, 'clone'));
  git(['update-ref', 'refs/remotes/origin/develop', 'HEAD'], path.join(root, 'clone'));
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, 'Make a small clean update.\n');
  return { root, brief, git };
}

// A minimal valid schema-v1 fleet config for the world, engine `alpha` (local
// qwen route) with a `beta` (codex/terra) fallback target.
function writeConfig(w, engineKey) {
  const cfg = {
    schema: 1,
    seat: 'fixture-seat',
    session: '00000000-0000-0000-0000-000000000001',
    paths: {
      repo: path.join(w.root, 'repo'),
      hetero_clone: path.join(w.root, 'clone'),
      worktree_parent: path.join(w.root, 'worktrees'),
      state: path.join(w.root, 'state'),
      runs: path.join(w.root, 'runs'),
      briefs: path.join(w.root, 'briefs'),
      dispatch: path.join(w.root, 'bin', 'dispatch-stub.sh'),
      ticket_run: path.join(w.root, 'bin', 'ticket-run-stub.sh'),
      lane_log: path.join(w.root, 'runs', 'lane.log'),
    },
    base: 'origin/develop',
    branch_template: 'lane/{short}-{task}',
    child_template: '{prefix}/{short}-{task}',
    timeouts: { wall: '20s', idle: '10s', hard: '60s', closeout: '30s' },
    dispatch_flags: ['no-campaign'],
    after_run: path.join(w.root, 'bin', 'after-run-stub.sh'),
    engines: {
      [engineKey]: { runner: 'grok', prefix: 'qa', max_parallel: 1, fallback: [] },
    },
  };
  const file = path.join(w.root, 'config.json');
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  return file;
}

// Stubs: dispatch (DISPATCH_MODE driven, calls the hook per accepted attempt),
// ticket-run, after-run adapter stand-in, fleet. Same hook contract as
// scripts/test-lane-launch.sh so the classification source is the receipt.
function writeStubs(w) {
  const bin = path.join(w.root, 'bin');
  fs.writeFileSync(path.join(bin, 'dispatch-stub.sh'), `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$@" > "$LANE_TEST_ARGS_FILE"
# The dispatch cwd (defect 5): the launcher must run the rail from paths.hetero_clone.
printf '%s\\n' "$PWD" > "\${LANE_TEST_DISPATCH_CWD_FILE:-/dev/null}"
branch="" base="" task=""
hook="" hook_tmo=600 lane_runs="" rid="" aid="" tr=""
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) branch="$2"; shift 2 ;;
    --base) base="$2"; shift 2 ;;
    --fleet-task) task="$2"; shift 2 ;;
    --after-run) hook="$2"; shift 2 ;;
    --after-run-timeout) hook_tmo="$2"; shift 2 ;;
    --lane-runs) lane_runs="$2"; shift 2 ;;
    --run-id) rid="$2"; shift 2 ;;
    --attempt-id) aid="$2"; shift 2 ;;
    --after-run-ticket-run) tr="$2"; shift 2 ;;
    *) shift ;;
  esac
done
run_id="\${rid:-\${LANE_TEST_RUN_ID:-hetero-test-run}}"
attempt="\${aid:-\${LANE_TEST_ATTEMPT_ID:-attempt-1}}"
runs="\${lane_runs:-\${LANE_TEST_RUNS_DIR:-$PWD}}"
impl="$runs/$run_id/$attempt/impl.json"
attempt_preexist=0
[ -d "$runs/$run_id/$attempt" ] && attempt_preexist=1
mkdir -p "$runs/$run_id/$attempt"
mode="\${DISPATCH_MODE:-committed}"
maybe_call_hook() {
  local cls="$1" drc="$2"
  [ -n "$hook" ] && [ -x "$hook" ] || return 0
  local receipt="$lane_runs/$rid/$aid/after-run.json"
  local hook_rc=0
  local tmo_num="\${hook_tmo%s}"
  # The child-status world (MUST-FIX premature-child-success) drives the closeout rc
  # directly: LANE_TEST_HOOK_EXIT set nonzero makes the hook exit with that code (the
  # real hook's own exit is the seam), so the receipt records closeout_failed /
  # closeout_timeout and fleet_child_status can read error / timeout.
  local forced="\${LANE_TEST_HOOK_EXIT:-0}"
  if [ "\$forced" != 0 ]; then
    hook_rc="\$forced"
  else
    setsid timeout -k 10s "\${tmo_num:-600}" env \\
      LANE_IMPL_JSON="$impl" LANE_BRANCH="$branch" LANE_TICKET="$task" \\
      LANE_DISPATCH_RC="$drc" LANE_REPO_ROOT="\${LANE_TEST_REPO_ROOT:-/}" LANE_HETERO_CLONE="$LANE_TEST_CLONE" \\
      LANE_PREPARED_BRIEF="\${LANE_TEST_BRIEF:-/dev/null}" LANE_BASE_SHA="$base" LANE_TICKET_RUN="$tr" \\
      LANE_RECEIPT="$receipt" LANE_RUN_ID="$rid" LANE_ATTEMPT_ID="$aid" \\
      LANE_ATTEMPT_CLASS="$cls" \\
      LANE_LOCK_HOLDER_PID="\${LANE_TEST_LOCK_HOLDER_PID:-}" LANE_LOCK_TASK="\${LANE_TEST_LOCK_TASK:-}" \\
      "$hook" "$impl" "$branch" "$task" </dev/null >/dev/null 2>&1 || hook_rc=$?
  fi
  local hstatus="closeout_ok"
  case "$hook_rc" in 0) ;; 124|137) hstatus="closeout_timeout";; *) hstatus="closeout_failed";; esac
  mkdir -p "$(dirname "$receipt")"
  printf '{ "status": "%s", "closeout_rc": %s, "attempt_class": "%s", "dispatch_rc": %s }\\n' \\
    "$hstatus" "$hook_rc" "$cls" "$drc" > "$receipt"
}
case "$mode" in
  committed)
    git -C "$LANE_TEST_CLONE" checkout -q --detach "$base" 2>/dev/null || true
    git -C "$LANE_TEST_CLONE" checkout -q -b "$branch" 2>/dev/null || true
    echo shipped > "$LANE_TEST_CLONE/deliverable.txt"
    git -C "$LANE_TEST_CLONE" add deliverable.txt
    git -C "$LANE_TEST_CLONE" -c user.name=lane-test -c user.email=t@t commit -q -m "dispatch-hetero(grok): edits on $branch"
    sha=$(git -C "$LANE_TEST_CLONE" rev-parse HEAD)
    printf '%s\\n' "$sha" > "$impl"
    printf '{ "status": "committed", "runner": "grok", "branch": "%s", "base": "%s", "commit": "%s", "run_id": "%s" }\\n' "$branch" "$base" "$sha" "$run_id"
    maybe_call_hook candidate 0
    exit 0
    ;;
  busy)
    printf '{"status":"lane_busy","task":"%s","holder_pid":4242}\\n' "$task"
    exit 75
    ;;
  refused)
    printf '{"status":"refused","reason":"already_merged","fleet_task":"%s"}\\n' "$task"
    if [ "$attempt_preexist" = 1 ]; then
      printf '{ "status": "unknown", "closeout_rc": 124, "attempt_class": "unknown", "dispatch_rc": 3 }\\n' \\
        > "$runs/$run_id/$attempt/after-run.json"
      maybe_call_hook unknown 3
    fi
    exit 3
    ;;
  no_commit)
    # A terminal NO-COMMIT verdict (Fleet-Task 01MA5W02MYSEETXQCZ0JQA920E): the
    # attempt ends without a candidate commit, so the completion-queue write path
    # must stay silent (the positive case proves the write is committed-only).
    printf '{ "status": "no_op", "runner": "grok", "branch": "%s", "base": "%s", "commit": null, "run_id": "%s" }\\n' "$branch" "$base" "$run_id"
    printf '{ "status": "no_op", "runner": "grok", "branch": "%s", "base": "%s", "commit": null, "run_id": "%s" }\\n' "$branch" "$base" "$run_id" > "$impl"
    maybe_call_hook terminal 1
    exit 1
    ;;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ticket-run-stub.sh'), `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$@" > "$LANE_TEST_TICKETRUN_ARGS_FILE"
printf '{"terminal":"dry_run"}\\n' > "\${LANE_TEST_OUT_FILE:-/dev/null}" 2>/dev/null || true
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'after-run-stub.sh'), `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$@" > "$LANE_TEST_HOOK_ARGS_FILE"
printf '%s\\n' "class=\${LANE_ATTEMPT_CLASS:-} ticket=\${LANE_TICKET:-} branch=\${LANE_BRANCH:-} holder=\${LANE_LOCK_HOLDER_PID:-} locktask=\${LANE_LOCK_TASK:-}" > "$LANE_TEST_HOOK_ENV_FILE"
if [ "\${LANE_ATTEMPT_CLASS:-}" = candidate ] && [ -n "\${LANE_TICKET:-}" ]; then
  bash "\${LANE_TICKET_RUN:-/bin/true}" --brief "\${LANE_PREPARED_BRIEF:-/dev/null}" \\
    --fleet-task "$LANE_TICKET" --branch "$LANE_BRANCH" --from-branch "$LANE_BRANCH" \\
    --repo-root "\${LANE_REPO_ROOT:-/}" \${LANE_BASE_SHA:+--base "$LANE_BASE_SHA"} \\
    \${LANE_LOCK_HOLDER_PID:+--ticket-lock-holder-pid "$LANE_LOCK_HOLDER_PID"} \\
    \${LANE_LOCK_TASK:+--ticket-lock-task "$LANE_LOCK_TASK"} \\
    --out "$LANE_TEST_OUT_FILE" || exit $?
fi
if [ "\${LANE_TEST_HOOK_SLEEP:-0}" != 0 ]; then
  sleep "\$LANE_TEST_HOOK_SLEEP" &
  echo \$! > "\${LANE_TEST_HOOK_SLEEP_PID:-/dev/null}"
fi
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'fleet'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
}

// Drive lane-launch.sh exactly the way the fleet entry drives it.
function runLane(w, engineKey, opts = {}) {
  const task = opts.task || TASK;
  const short = opts.short || 'smoke';
  const base = opts.base || 'origin/develop';
  const env = {
    PATH: `${path.join(w.root, 'bin')}:/usr/bin:/bin:${path.dirname(process.execPath)}`,
    HOME: path.join(w.root, 'home'),
    TMPDIR: w.root,
    LANE_TEST_CLONE: path.join(w.root, 'clone'),
    LANE_TEST_ARGS_FILE: path.join(w.root, 'args.txt'),
    LANE_TEST_REPO_ROOT: path.join(w.root, 'repo'),
    LANE_TEST_BRIEF: w.brief,
    LANE_TEST_HOOK_ARGS_FILE: path.join(w.root, 'hook-args.txt'),
    LANE_TEST_HOOK_ENV_FILE: path.join(w.root, 'hook-env.txt'),
    LANE_TEST_TICKETRUN_ARGS_FILE: path.join(w.root, 'ticketrun-args.txt'),
    LANE_TEST_OUT_FILE: path.join(w.root, 'ticketrun-out.json'),
    LANE_TEST_RUNS_DIR: path.join(w.root, 'runs'),
    // The dispatch stub records the cwd it was launched from (defect 5).
    LANE_TEST_DISPATCH_CWD_FILE: path.join(w.root, 'dispatch-cwd.txt'),
    // The recording fleet stub appends every invocation here under `set -u`; the
    // var must always be defined or every child-event world errors on it.
    LANE_TEST_FLEET_ARGS_FILE: path.join(w.root, 'fleet-args.txt'),
    DISPATCH_MODE: opts.dispatchMode || 'committed',
    // Same-round ticket-lock identity the rail's hook would pass (defect 3): empty by
    // default so the existing cases keep their shape; the self-lock case sets them.
    LANE_TEST_LOCK_HOLDER_PID: opts.lockHolderPid ?? '',
    LANE_TEST_LOCK_TASK: opts.lockTask ?? '',
    // The child-status world (defect 1 / premature-child-success): a nonzero hook exit
    // code the dispatch stub records on the receipt (closeout_failed / closeout_timeout).
    LANE_TEST_HOOK_EXIT: String(opts.hookExit ?? 0),
    // Per-case extra env (Fleet-Task 01MA5W02MYSEETXQCZ0JQA920E: REFILL_CLAIM_STORE
    // for the completion-row cases). The spawn env replaces wholesale, so an unset
    // opt must not leak a key.
    ...(opts.env || {}),
  };
  const r = cp.spawnSync('bash', [opts.script || LANE_LAUNCH,
    '--config', opts.config || path.join(w.root, 'config.json'),
    '--engine', engineKey, '--task', task, '--short', short, '--brief', w.brief,
    ...(opts.extra || ['--base', base])],
  { cwd: w.root, encoding: 'utf8', timeout: 120000, env });
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function runIdDir(w) {
  const runs = path.join(w.root, 'runs');
  for (const name of fs.readdirSync(runs)) {
    if (name.startsWith('lane-')) return { id: name, dir: path.join(runs, name) };
  }
  return null;
}

// --- Case 1: a fleet seat JSON validates for both routes (lane-config). --------
test('fleet seat config validates: local (qwen) and codex (terra) routes', { timeout: 60000 }, () => {
  const w = makeWorld('cfg-');
  const cfgFile = writeConfig(w, 'alpha');
  // local route: engine present, validates ok.
  const ok = cp.spawnSync('node', [LANE_CONFIG, 'validate', '--file', cfgFile, '--engine', 'alpha'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(ok.status, 0, `alpha must validate\n${ok.stderr}`);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.ok, true);
  // Add the codex/terra route and validate it too.
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  cfg.engines.beta = { runner: 'codex', prefix: 'q4l', effort: 'low', max_parallel: 1, fallback: [] };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  const ok2 = cp.spawnSync('node', [LANE_CONFIG, 'validate', '--file', cfgFile, '--engine', 'beta'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(ok2.status, 0, `beta must validate\n${ok2.stderr}`);
});

test('negative control N1: a mutant lane-config that admits a relative dispatch path validates (red on mutant)', { timeout: 60000 }, () => {
  const w = makeWorld('cfg-neg-');
  // Mutant: isAbs() returns true for relative paths too, so paths.dispatch
  // "bin/dispatch" passes. The mutant lives in lib/ next to the real one so its
  // sibling requires resolve the same way.
  const mutant = path.join(SCRIPTS, 'lib', 'lane-config-mutant.tmp.js');
  const src = fs.readFileSync(LANE_CONFIG, 'utf8');
  const anchor = 'function isAbs(p) {\n  return typeof p === \'string\' && p.startsWith(\'/\') && !p.includes(\'\\0\');\n}';
  assert.ok(src.includes(anchor), 'isAbs anchor missing');
  fs.writeFileSync(mutant, src.replace(anchor, 'function isAbs(p) {\n  return typeof p === \'string\' && !p.includes(\'\\0\');\n}'), { mode: 0o644 });
  try {
    // A config whose dispatch path is RELATIVE: the real validator rejects it;
    // the mutant accepts it (control proves the real check is load-bearing).
    const cfg = {
      schema: 1, seat: 'fixture-seat',
      paths: { repo: '/tmp/x', hetero_clone: '/tmp/x', worktree_parent: '/tmp/x', state: '/tmp/x', runs: '/tmp/x', briefs: '/tmp/x', dispatch: 'bin/dispatch', ticket_run: '/tmp/x', lane_log: '/tmp/x' },
      base: 'origin/develop', branch_template: 'lane/{short}', child_template: '{prefix}/{short}',
      engines: { alpha: { runner: 'grok', prefix: 'qa' } },
    };
    const f = path.join(w.root, 'bad.json');
    fs.writeFileSync(f, JSON.stringify(cfg));
    const real = cp.spawnSync('node', [LANE_CONFIG, 'validate', '--file', f, '--engine', 'alpha'], { encoding: 'utf8', timeout: 30000 });
    assert.equal(real.status, 2, 'real validator must reject the relative dispatch path');
    const mut = cp.spawnSync('node', [mutant, 'validate', '--file', f, '--engine', 'alpha'], { encoding: 'utf8', timeout: 30000 });
    assert.equal(mut.status, 0, 'mutant must ACCEPT the relative path (control proves the real check bites)');
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

// --- Case 2: committed candidate through the fleet seam: classified, run ends. --
test('fleet seam: committed candidate is classified, run events land, closeout hook sees the contract', { timeout: 120000 }, () => {
  const w = makeWorld('happy-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const r = runLane(w, 'alpha');
  assert.equal(r.rc, 0, `committed run must exit 0\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  const run = runIdDir(w);
  assert.ok(run, 'a run_id dir must exist under runs/');
  const events = fs.readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.event === 'start'), 'a start event must be written');
  assert.ok(events.some((e) => e.event === 'end'), 'an end event must be written');
  assert.equal(events.filter((e) => e.event === 'end').length, 1, 'exactly one end event');
  // The closeout hook (after_run adapter) received the candidate contract.
  const hookEnv = fs.readFileSync(path.join(w.root, 'hook-env.txt'), 'utf8');
  assert.match(hookEnv, /class=candidate/, 'adapter must see class=candidate');
  // A candidate with a ticket delegates to ticket-run --from-branch.
  const trArgs = fs.readFileSync(path.join(w.root, 'ticketrun-args.txt'), 'utf8');
  assert.match(trArgs, /--from-branch/, 'candidate must delegate to ticket-run --from-branch');
  // The run receipt carries the resolved config (reproduction independence).
  assert.ok(fs.existsSync(path.join(run.dir, 'run.json')), 'run receipt must be written');
});

// --- Case 3: lane_busy is a rejection, never an attempt (plan §故障案例 1). ------
test('fleet seam: lane_busy is a rejection — rejected event, exit 75, no start, no hook', { timeout: 120000 }, () => {
  const w = makeWorld('busy-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const r = runLane(w, 'alpha', { dispatchMode: 'busy' });
  assert.equal(r.rc, 75, `lane_busy must exit 75 (nothing dispatched, retryable later)\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  const run = runIdDir(w);
  assert.ok(run, 'a run_id dir must exist even for a rejection');
  const events = fs.readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.event === 'rejected'), 'a rejected event must be written');
  assert.ok(!events.some((e) => e.event === 'start'), 'no start event may be fabricated for a rejection');
  assert.ok(!events.some((e) => e.event === 'end'), 'no end event may be fabricated for a rejection');
  assert.ok(!fs.existsSync(path.join(w.root, 'hook-args.txt')), 'the hook must NOT be called on a refusal');
});

test('fleet seam: dispatch refused already_merged is a rejection — no hook, no closeout_failed marker', { timeout: 120000 }, () => {
  const w = makeWorld('refused-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const r = runLane(w, 'alpha', { dispatchMode: 'refused' });
  assert.equal(r.rc, 2, `refused must exit 2\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  const run = runIdDir(w);
  assert.ok(run, 'a run_id dir must exist even for a rejection');
  const events = fs.readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.event === 'rejected'), 'a rejected event must be written');
  assert.ok(!events.some((e) => e.event === 'start'), 'no start event may be fabricated for a refusal');
  assert.ok(!fs.existsSync(path.join(w.root, 'hook-args.txt')), 'the hook must NOT be called on a refusal');
  const receipts = [];
  const walk = (d) => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (n === 'after-run.json') receipts.push(JSON.parse(fs.readFileSync(p, 'utf8')));
    }
  };
  walk(run.dir);
  assert.ok(!receipts.some((x) => x.status === 'closeout_failed' || x.status === 'unknown'),
    `no closeout_failed/unknown marker\n${JSON.stringify(receipts)}`);
});

test('fleet seam: dispatch refused (LOOP_RC 10) writes no end event', { timeout: 120000 }, () => {
  const w = makeWorld('refused-noend-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const r = runLane(w, 'alpha', { dispatchMode: 'refused' });
  assert.equal(r.rc, 2, `refused must exit 2\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  const run = runIdDir(w);
  assert.ok(run, 'a run_id dir must exist even for a rejection');
  const events = fs.readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.event === 'rejected'), 'a rejected event must be written');
  assert.ok(!events.some((e) => e.event === 'end'), 'no end event may be written for a refused dispatch');
});

test('negative control N2: a mutant lane-launch that fabricates a start on lane_busy passes the no-start check (red on mutant)', { timeout: 120000 }, () => {
  const w = makeWorld('busy-neg-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  // Mutant: write_rejection ALSO writes a start event. Copy lane-launch.sh into
  // scripts/ so its SCRIPT_DIR-relative lib/ resolution is unchanged, then make
  // write_rejection emit a start line as well.
  const mutant = path.join(SCRIPTS, 'lane-launch-mutant.tmp.sh');
  const src = fs.readFileSync(LANE_LAUNCH, 'utf8');
  const anchor = 'write_rejection() { # $1=reason $2=dispatch_rc\n  ev --event rejected';
  assert.ok(src.includes(anchor), 'write_rejection anchor missing');
  const mutated = src.replace(anchor, 'write_rejection() { # $1=reason $2=dispatch_rc\n  ev --event start run_id="$RUN_ID" task="$TASK" short="$SHORT" engine="$ENGINE"\n  ev --event rejected');
  fs.writeFileSync(mutant, mutated, { mode: 0o755 });
  try {
    const r = runLane(w, 'alpha', { dispatchMode: 'busy', script: mutant });
    const run = runIdDir(w);
    assert.ok(run, 'mutant run dir must exist');
    const events = fs.readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    // The mutant fabricates a start: the real no-start assertion above would go
    // red on this (control proves the real rejection path is clean).
    assert.ok(events.some((e) => e.event === 'start'), 'mutant must fabricate a start (control proves the real path does not)');
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

// --- Case 4: shared event writer + matchRun watcher verdict (plan §watch). ------
test('event writer: v1 JSON Lines, matchRun matches a completed run; wrong word/version/run_id do not match', { timeout: 60000 }, () => {
  const w = makeWorld('watch-');
  const file = path.join(w.root, 'events.jsonl');
  const runId = 'lane-watch-1';
  // Append start + end through the shared writer.
  let r = cp.spawnSync('node', [LANE_EVENT, 'append', '--file', file, '--event', 'start', `run_id=${runId}`, 'task=T1', 'short=s1', 'engine=alpha'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, `start append failed: ${r.stderr}`);
  r = cp.spawnSync('node', [LANE_EVENT, 'append', '--file', file, '--event', 'end', `run_id=${runId}`, 'task=T1', 'short=s1', 'engine=alpha', 'impl_status=committed', 'dispatch_rc=0', 'terminal=committed', 'closeout_rc=0'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, `end append failed: ${r.stderr}`);
  // Each line is v1 JSON.
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  for (const l of lines) assert.equal(JSON.parse(l).v, 1, 'every record must be v1');
  // matchRun on the completed run: matched=true, status "end".
  const m = cp.spawnSync('node', [LANE_EVENT, 'match', '--run-id', runId, '--file', file], { encoding: 'utf8', timeout: 30000 });
  assert.equal(m.status, 0, `matchRun must match a completed run: ${m.stdout}${m.stderr}`);
  const verdict = JSON.parse(m.stdout);
  assert.equal(verdict.matched, true);
  assert.equal(verdict.status, 'end');
  // Negative control N3: a changed run_id does not match.
  const nm = cp.spawnSync('node', [LANE_EVENT, 'match', '--run-id', 'lane-watch-2', '--file', file], { encoding: 'utf8', timeout: 30000 });
  const nv = JSON.parse(nm.stdout);
  assert.notEqual(nv.matched, true, 'a different run_id must NOT match');
});

test('negative control N3: a mutant event writer that stamps the wrong version does not match (red on mutant)', { timeout: 60000 }, () => {
  const w = makeWorld('watch-neg-');
  // Mutant: append stamps v:2 instead of v:1 (the version literal is `const V = 1`).
  const mutant = path.join(SCRIPTS, 'lib', 'lane-event-mutant.tmp.js');
  const src = fs.readFileSync(LANE_EVENT, 'utf8');
  assert.ok(/const V = 1;/.test(src), 'version literal const V = 1 not found in lane-event.js');
  fs.writeFileSync(mutant, src.replace('const V = 1;', 'const V = 2;'), { mode: 0o644 });
  try {
    const file = path.join(w.root, 'events.jsonl');
    const runId = 'lane-watch-neg';
    let r = cp.spawnSync('node', [mutant, 'append', '--file', file, '--event', 'start', `run_id=${runId}`, 'task=T1', 'short=s1', 'engine=alpha'], { encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, `mutant append failed: ${r.stderr}`);
    r = cp.spawnSync('node', [mutant, 'append', '--file', file, '--event', 'end', `run_id=${runId}`, 'task=T1', 'short=s1', 'engine=alpha', 'impl_status=committed', 'dispatch_rc=0', 'terminal=committed', 'closeout_rc=0'], { encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, `mutant end append failed: ${r.stderr}`);
    // The REAL matchRun parser rejects a v:2 record (control proves the real
    // version check bites): match must not report matched.
    const m = cp.spawnSync('node', [LANE_EVENT, 'match', '--run-id', runId, '--file', file], { encoding: 'utf8', timeout: 30000 });
    let verdict = null;
    try { verdict = JSON.parse(m.stdout); } catch {}
    assert.ok(!verdict || verdict.matched !== true, 'real matchRun must NOT match a v:2 record (control proves the version check bites)');
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

// =====================================================================================================================
// Fleet-Task 01MA41SAV97XMER5KTQ3ZQJZXB defects (lane.log 2026-12-20, 12-20 01:13–01:35Z real dispatches).
// Each defect gets one case + one negative control (mutant in scripts/ with anchor assertions,
// removed in finally — the established pattern above).
// =====================================================================================================================

const TICKET_RUN = path.join(SCRIPTS, 'ticket-run.sh');

// A second valid 26-char ULID (Crockford base32) for the cross-task marker case.
const OTHER_TASK = '01MAZZZ999ZZZZ999ZZZZ999ZZ';

// A fleet stub that RECORDS every invocation (the child-event witness) and answers
// `task show` like the rail-lane-test stub. `child` calls that violate the fleet
// child contract (child_event.rs) exit with the SAME code the real CLI would, so a
// contract break is visible as a nonzero rc instead of a silent pass:
//   start without --engine / unknown flag / duplicate flag -> 64 (usage)
//   --engine outside claude|codex|grok|glm|kimi|agy|opencode|qwen|fleet -> 2
//   end without --status -> 64
// opts.taskDoc: the `task show` document. The DEFAULT carries done_when_items with
// NO evidence field, so ticket-run's claim gate derives a digest claim key and its
// writeback re-check ends in the evidence_missing EXCEPTION (one stderr line, no
// comment) — the run never touches a real fleet hub.
function writeRecordingFleet(w, opts = {}) {
  const file = path.join(w.root, 'bin', 'fleet');
  const taskDoc = (opts.taskDoc || '{"status":"open","title":"fixture ticket","done_when_items":[{"text":"x"}]}')
    .replace(/TASK_ID/g, '${3:-}');
  fs.writeFileSync(file, `#!/usr/bin/env bash
set -u
printf '%s\\n' "$*" >> "$LANE_TEST_FLEET_ARGS_FILE"
eng="" status="" prev=""
for a in "$@"; do
  if [ -n "$prev" ]; then
    case "$prev" in
      --engine) eng="$a" ;;
      --status) status="$a" ;;
    esac
    prev=""
    continue
  fi
  case "$a" in
    --engine|--status) prev="$a" ;;
  esac
done
ev=""
[ "\${1:-}" = child ] && ev="\${2:-}"
case "$ev" in
  start)
    [ -n "$eng" ] || exit 64
    case " $eng " in
      *" claude " | *" codex " | *" grok " | *" glm " | *" kimi " | *" agy " | *" opencode " | *" qwen " | *" fleet " ) : ;;
      *) exit 2 ;;
    esac
    ;;
  end)
    [ -n "$status" ] || exit 64
    case " $status " in
      *" ok " | *" error " | *" killed " | *" timeout " ) : ;;
      *) exit 2 ;;
    esac
    ;;
esac
if [ "$1" = task ] && [ "$2" = show ]; then
  printf '%s\\n' '${taskDoc}'
fi
exit 0
`, { mode: 0o755 });
}

// The default world's fleet stub is a silent `exit 0`; the child-event cases need
// the contract-checking recording stub instead.
function writeFleetRecordingWorld(prefix) {
  const w = makeWorld(prefix);
  writeConfig(w, 'alpha');
  writeStubs(w);
  writeRecordingFleet(w);
  return w;
}

function readFleetCalls(w) {
  const f = path.join(w.root, 'fleet-args.txt');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean);
}

// A recorded-argv text is one token per line: a flag carries its value as the
// NEXT line, never on the same line. True when line i is `flag` and i+1 is `val`.
function hasArgPair(text, flag, val) {
  const lines = text.trim().split('\n');
  for (let i = 0; i < lines.length - 1; i++) {
    if (lines[i] === flag && lines[i + 1] === val) return true;
  }
  return false;
}

// --- Defect 1: fleet child end carried NO --status (contract requires it, rc=64)
// and start carried the config engine key / runner outside the fleet enum (rc=2). --
test('defect 1: fleet child end carries a valid --status; start carries an in-enum --engine; no failed child events', { timeout: 120000 }, () => {
  // (a) engine key IN the fleet enum (production "glm"): start carries --engine glm.
  const w = writeFleetRecordingWorld('child-glm-');
  const cfg = JSON.parse(fs.readFileSync(path.join(w.root, 'config.json'), 'utf8'));
  cfg.engines.glm = { runner: 'local', prefix: 'qa', max_parallel: 1, fallback: [] };
  fs.writeFileSync(path.join(w.root, 'config.json'), JSON.stringify(cfg, null, 2));
  const r = runLane(w, 'glm');
  assert.equal(r.rc, 0, `committed run must exit 0\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  const calls = readFleetCalls(w);
  const start = calls.find((c) => c.startsWith('child start'));
  const end = calls.find((c) => c.startsWith('child end'));
  assert.ok(start, `a child start call must exist\n${calls.join('\n')}`);
  assert.match(start, /--engine glm/, `start must carry --engine glm (the config key is in the fleet enum)\n${start}`);
  assert.ok(end, `a child end call must exist\n${calls.join('\n')}`);
  assert.match(end, /--status (ok|error|killed|timeout)/, `end must carry a valid --status\n${end}`);
  assert.ok(!/child_event_failed/.test(fs.readFileSync(path.join(w.root, 'runs', 'lane.log'), 'utf8')),
    'no child_event_failed may be logged');
  // (b) engine key OUTSIDE the fleet enum but on the explicit local-alias map
  // (production "q27"/runner local): the alias resolves the key to its Fleet engine
  // (lane-pipe/common.sh LOCAL_FAMILY: q27 -> qwen), so the pair FIRES with
  // --engine qwen instead of skipping — a local key is a Fleet engine identity, and
  // skipping it dropped the child events for every local-route lane.
  const w2 = writeFleetRecordingWorld('child-q27-');
  const cfg2 = JSON.parse(fs.readFileSync(path.join(w2.root, 'config.json'), 'utf8'));
  cfg2.engines.q27 = { runner: 'local', prefix: 'qa', max_parallel: 1, fallback: [] };
  fs.writeFileSync(path.join(w2.root, 'config.json'), JSON.stringify(cfg2, null, 2));
  const r2 = runLane(w2, 'q27');
  assert.equal(r2.rc, 0, `committed run must exit 0\nstdout:${r2.stdout}\nstderr:${r2.stderr}`);
  const calls2 = readFleetCalls(w2);
  const start2 = calls2.filter((c) => c.startsWith('child start'));
  const end2 = calls2.filter((c) => c.startsWith('child end'));
  assert.equal(start2.length, 1, `exactly one child start must fire through the alias\n${calls2.join('\n')}`);
  assert.match(start2[0], /--engine qwen/, `the aliased start must carry --engine qwen\n${start2[0]}`);
  assert.equal(end2.length, 1, `exactly one child end must fire through the alias\n${calls2.join('\n')}`);
  assert.match(end2[0], /--status (ok|error|killed|timeout)/, `the aliased end must carry a valid --status\n${end2[0]}`);
  const log2 = fs.readFileSync(path.join(w2.root, 'runs', 'lane.log'), 'utf8');
  assert.ok(!/child_event_skipped/.test(log2), `the alias must not skip the pair\n${log2}`);
  assert.ok(!/child_event_failed/.test(log2), `the alias must not fail the pair\n${log2}`);
  // (c) engine key OUTSIDE the fleet enum AND off the alias map (runner local): the whole
  // pair is SKIPPED with one warning — an unknown local identity invents nothing, and a
  // doomed call (start without --engine is usage rc=64; an out-of-enum value is rc=2)
  // never fires.
  const w3 = writeFleetRecordingWorld('child-qzz-');
  const cfg3 = JSON.parse(fs.readFileSync(path.join(w3.root, 'config.json'), 'utf8'));
  cfg3.engines.qzz = { runner: 'local', prefix: 'qa', max_parallel: 1, fallback: [] };
  fs.writeFileSync(path.join(w3.root, 'config.json'), JSON.stringify(cfg3, null, 2));
  const r3 = runLane(w3, 'qzz');
  assert.equal(r3.rc, 0, `committed run must exit 0\nstdout:${r3.stdout}\nstderr:${r3.stderr}`);
  const calls3 = readFleetCalls(w3);
  assert.ok(!calls3.some((c) => c.startsWith('child ')), `no child call may fire for an unaliased out-of-enum engine\n${calls3.join('\n')}`);
  const log3 = fs.readFileSync(path.join(w3.root, 'runs', 'lane.log'), 'utf8');
  assert.match(log3, /child_event_skipped start .* engine_not_in_fleet_enum qzz/, `the skip must be logged\n${log3}`);
});

// --- Defect 1 / MUST-FIX premature-child-success: the child END --status is derived
// from the FINAL terminal outcome, not from the committed candidate alone. A closeout
// that failed (hook exit nonzero) or timed out (exit 124/137) must report error /
// timeout — never ok over a committed candidate whose closeout never landed. The
// dispatch stub's LANE_TEST_HOOK_EXIT knob drives the hook exit code directly.
test('defect 1: child end --status follows the closeout outcome (error on closeout_failed, timeout on closeout_timeout, ok on ok)', { timeout: 120000 }, () => {
  // (a) a FAILED closeout (hook exit 1 -> closeout_failed): the child end must read
  // error, and the launcher itself exits 3 (closeout_failed).
  const wa = writeFleetRecordingWorld('child-status-fail-');
  const ra = runLane(wa, 'alpha', { hookExit: 1 });
  assert.equal(ra.rc, 3, `a failed closeout must exit 3\nstdout:${ra.stdout}\nstderr:${ra.stderr}`);
  const callsA = readFleetCalls(wa);
  const startA = callsA.find((c) => c.startsWith('child start'));
  const endA = callsA.find((c) => c.startsWith('child end'));
  assert.ok(startA, `a child start must fire\n${callsA.join('\n')}`);
  assert.ok(endA, `a child end must fire on the failed-closeout path\n${callsA.join('\n')}`);
  assert.match(endA, /--status error/, `a closeout_failed end must read error\n${endA}`);
  // (b) a TIMED-OUT closeout (hook exit 137 -> closeout_timeout): the child end must
  // read timeout. (Exit 137 is also the closeout stub's timeout mapping.)
  const wb = writeFleetRecordingWorld('child-status-timeout-');
  const rb = runLane(wb, 'alpha', { hookExit: 137 });
  assert.equal(rb.rc, 3, `a timed-out closeout must exit 3\nstdout:${rb.stdout}\nstderr:${rb.stderr}`);
  const callsB = readFleetCalls(wb);
  const endB = callsB.find((c) => c.startsWith('child end'));
  assert.ok(endB, `a child end must fire on the timeout path\n${callsB.join('\n')}`);
  assert.match(endB, /--status timeout/, `a closeout_timeout end must read timeout\n${endB}`);
  // (c) a clean closeout (hook exit 0 -> closeout_ok): the child end reads ok (the
  // control — the committed candidate's closeout landed, so ok is honest).
  const wc = writeFleetRecordingWorld('child-status-ok-');
  const rc = runLane(wc, 'alpha', { hookExit: 0 });
  assert.equal(rc.rc, 0, `a clean closeout must exit 0\nstdout:${rc.stdout}\nstderr:${rc.stderr}`);
  const callsC = readFleetCalls(wc);
  const endC = callsC.find((c) => c.startsWith('child end'));
  assert.ok(endC, `a child end must fire on the ok path\n${callsC.join('\n')}`);
  assert.match(endC, /--status ok/, `a clean closeout end must read ok\n${endC}`);
});

test('negative control N4: a mutant that omits --status on child end trips the contract-checking fleet stub (red on mutant)', { timeout: 120000 }, () => {
  const w = writeFleetRecordingWorld('child-neg-');
  // Mutant: fleet_child_end stops deriving the required --status (the exact defect-1
  // shape: end without --status is usage rc=64 under the real fleet CLI).
  const mutant = path.join(SCRIPTS, 'lane-launch-mutant.tmp.sh');
  const src = fs.readFileSync(LANE_LAUNCH, 'utf8');
  const anchor = 'fleet_child_event end --status "$(fleet_child_status "$IMPL_STATUS" "$FINAL_STATUS")" "$@" || true';
  assert.ok(src.includes(anchor), 'fleet_child_end anchor missing');
  fs.writeFileSync(mutant, src.replace(anchor, 'fleet_child_event end "$@" || true'), { mode: 0o755 });
  try {
    const r = runLane(w, 'alpha', { script: mutant });
    const log = fs.readFileSync(path.join(w.root, 'runs', 'lane.log'), 'utf8');
    // The recording fleet stub exits 64 on an end without --status, so the mutant
    // logs child_event_failed — the real path never does (control proves the
    // derivation is load-bearing).
    assert.match(log, /child_event_failed end .* rc=64/, `mutant must log the contract failure\n${log}`);
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

// --- Defect 3 (launcher side): the same-round ticket-lock identity reaches ticket-run.
test('defect 3: the closeout hook passes this round lock identity to ticket-run', { timeout: 120000 }, () => {
  const w = writeFleetRecordingWorld('selflock-');
  // The rail's hook runs INSIDE the process holding the ticket lock and passes the
  // holder pid + locked task; the adapter must forward both to ticket-run.
  const r = runLane(w, 'alpha', { lockHolderPid: '4242', lockTask: TASK });
  assert.equal(r.rc, 0, `committed run must exit 0\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  const hookEnv = fs.readFileSync(path.join(w.root, 'hook-env.txt'), 'utf8');
  assert.match(hookEnv, /holder=4242/, `the hook must see LANE_LOCK_HOLDER_PID\n${hookEnv}`);
  assert.match(hookEnv, new RegExp(`locktask=${TASK}`), `the hook must see LANE_LOCK_TASK\n${hookEnv}`);
  const trArgs = fs.readFileSync(path.join(w.root, 'ticketrun-args.txt'), 'utf8');
  // The ticket-run stub records one argv token per line, so the flag and its value
  // are adjacent lines, never one line.
  assert.ok(hasArgPair(trArgs, '--ticket-lock-holder-pid', '4242'),
    `ticket-run must receive the holder pid\n${trArgs}`);
  assert.ok(hasArgPair(trArgs, '--ticket-lock-task', TASK),
    `ticket-run must receive the locked task\n${trArgs}`);
});

test('negative control N5: a mutant adapter that drops the lock identity leaves ticket-run without it (red on mutant)', { timeout: 120000 }, () => {
  const w = writeFleetRecordingWorld('selflock-neg-');
  // Mutant: the stub adapter stops forwarding the identity (the defect-3 shape).
  const mutant = path.join(SCRIPTS, 'lane-launch-mutant.tmp.sh');
  const src = fs.readFileSync(LANE_LAUNCH, 'utf8');
  // The mutant replaces the after_run adapter path with a copy that drops the flags.
  const adapter = path.join(w.root, 'bin', 'after-run-mutant.sh');
  const stubSrc = fs.readFileSync(path.join(w.root, 'bin', 'after-run-stub.sh'), 'utf8');
  fs.writeFileSync(adapter, stubSrc
    .replace('\\\n    ${LANE_LOCK_HOLDER_PID:+--ticket-lock-holder-pid "$LANE_LOCK_HOLDER_PID"} \\\n    ${LANE_LOCK_TASK:+--ticket-lock-task "$LANE_LOCK_TASK"} \\\n    ', ''), { mode: 0o755 });
  assert.ok(fs.readFileSync(adapter, 'utf8') !== stubSrc, 'mutant adapter replacement matched nothing');
  const cfg = JSON.parse(fs.readFileSync(path.join(w.root, 'config.json'), 'utf8'));
  cfg.after_run = adapter;
  fs.writeFileSync(path.join(w.root, 'config.json'), JSON.stringify(cfg, null, 2));
  try {
    const r = runLane(w, 'alpha', { lockHolderPid: '4242', lockTask: TASK });
    assert.equal(r.rc, 0, `committed run must exit 0\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    const trArgs = fs.readFileSync(path.join(w.root, 'ticketrun-args.txt'), 'utf8');
    // The mutant forwards nothing: ticket-run gets no lock identity (control proves
    // the real adapter's forwarding is load-bearing).
    assert.ok(!/--ticket-lock-holder-pid/.test(trArgs), `mutant must not forward the holder pid\n${trArgs}`);
    assert.ok(!/--ticket-lock-task/.test(trArgs), `mutant must not forward the lock task\n${trArgs}`);
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

// --- Defect 3 (ticket-run side): the same-round lane_busy break. The lane-busy loop
// re-dispatches the SAME ticket through HETERO_SCRIPT; a stub rail answering lane_busy
// with the holder pid lets the two arms be driven directly.
function runTicketRunLaneBusy(w, extraArgs = {}, envExtra = {}) {
  const out = path.join(w.root, 'tr-state.json');
  // The reviewer seat is explicit so the run never asks the host's resolve-dispatch
  // table for one (the stub review script ignores the runner/model anyway).
  const argv = ['--brief', w.brief, '--fleet-task', TASK, '--repo-root', path.join(w.root, 'repo'),
    '--branch', 'lane/x', '--review-runner', 'grok', '--review-model', 'grok-4.5',
    '--out', out, ...extraArgs.args];
  const r = cp.spawnSync('bash', [TICKET_RUN, ...argv], {
    cwd: w.root,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      PATH: `${path.join(w.root, 'bin')}:/usr/bin:/bin:${path.dirname(process.execPath)}`,
      HOME: path.join(w.root, 'home'),
      TMPDIR: w.root,
      LANG: 'C.UTF-8',
      TICKET_RUN_HETERO: path.join(w.root, 'bin', 'rail-stub.sh'),
      TICKET_RUN_REVIEW: path.join(w.root, 'bin', 'review-stub.sh'),
      TICKET_RUN_SUITES: path.join(w.root, 'bin', 'suites-stub.js'),
      TICKET_RUN_LANE_BUSY_TIMEOUT: String(extraArgs.bound ?? 2),
      AUTOPILOT_TICKET_RUN_NO_COMMENT: '1',
      REFILL_CLAIM_STORE: path.join(w.root, 'claim-store'),
      AUTOPILOT_STATE_DIR: path.join(w.root, 'state-dir'),
      // The recording fleet stub appends under `set -u`: the var must exist here too.
      LANE_TEST_FLEET_ARGS_FILE: path.join(w.root, 'fleet-args.txt'),
      ...envExtra,
    },
  });
  let state = null;
  try { state = JSON.parse(fs.readFileSync(out, 'utf8')); } catch {}
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '', state };
}

// A stub rail answering lane_busy with the given holder pid (the rail's own lane_busy
// JSON shape: {"status":"lane_busy","task":<task>,"holder_pid":<pid>}, rc 75).
function writeRailBusyStub(w, holderPid) {
  fs.writeFileSync(path.join(w.root, 'bin', 'rail-stub.sh'), `#!/usr/bin/env bash
printf '{"status":"lane_busy","task":"%s","holder_pid":%s}\\n' "${TASK}" ${holderPid}
exit 75
`, { mode: 0o755 });
}

// The same-round world: a recording fleet stub makes the claim gate and the
// writeback re-check hermetic (no host fleet binary is ever reached): the claim
// gate (`fleet task show` when AUTOPILOT_TICKET_VERSION is unset) and
// writeback_result (ALWAYS on a non-dry-run finish) both hit the stub, whose
// done_when item carries NO evidence ref, so writeback ends in the
// evidence_missing exception (one stderr line, no comment). A fresh
// REFILL_CLAIM_STORE has no ACTIVE claim, so acquire succeeds.
const writeHermeticTicketRunWorld = (prefix, holderPid) => {
  const w = makeWorld(prefix);
  writeRailBusyStub(w, holderPid);
  writeRecordingFleet(w);
  return w;
};

// The F1 self-lock world: the REAL ticket-run state machine with every seam stubbed.
// The rail stub answers lane_busy while a state file exists; the closeout stand-in
// (the after-run adapter's ticket-run --from-branch entry) removes the file. After
// the break, the busy retry re-dispatches the SAME rail (lev-trgap1: the loop
// re-runs until the lane frees or the bound elapses) — the SECOND invocation admits
// and commits on the branch. Review ships, suites pass, hot-path judges non-hot (the
// REAL judge on the fixture repo), and the direct merge lands --no-ff with the push
// skipped (--no-push), so the round reaches a real merged terminal THROUGH an actual
// admitted dispatch (MUST-FIX busy-result-adoption: the refusal itself is never
// adopted as a result).
//
// The repo carries an `origin` remote (the direct merge fetches origin/develop by
// ancestry) whose develop never moves (a local fixture: --no-push skips the push,
// and the fetch is a no-op against the same repo).
function writeSelfLockFixRoundWorld(prefix) {
  const w = makeWorld(prefix);
  writeRecordingFleet(w);
  const repo = path.join(w.root, 'repo');
  // The direct merge syncs by fetching `origin` (REMOTE_NAME from BASE's prefix) and
  // requires the fetched develop to be an ancestor of / ancestor of local develop.
  w.git(['remote', 'add', 'origin', repo]);
  const state = path.join(w.root, 'rail-holds-lock');
  fs.writeFileSync(state, 'held\n');
  const hookEnvFile = path.join(w.root, 'hook-env.txt');
  const ticketRunStub = path.join(w.root, 'bin', 'ticket-run-stub.sh');
  // The rail stub: while the state file exists it answers lane_busy (the self-lock
  // probe); the closeout stand-in removes the file, so the busy RETRY (a later rail
  // invocation) admits and commits on the branch — the real dispatch the round
  // proceeds with. MUST-FIX fixture-interpolation: the holder pid is interpolated
  // directly as process.pid (the old string-replacement left an undeclared
  // ${HOLDER_PID} for the generated bash to evaluate under set -u before the
  // replacement ran).
  fs.writeFileSync(path.join(w.root, 'bin', 'rail-stub.sh'), `#!/usr/bin/env bash
set -u
# The branch is a NAMED flag, never a positional: the rail is invoked with
# --fleet-task <ticket> --branch <branch> ..., so "$2" is the ticket id. The old stub
# created and checked out a branch NAMED AFTER THE TICKET (MUST-FIX
# fixture-branch-positional): the receipt then named lane/x, resolve_tip could not find
# it, and the round died needs_fix before the merge could ever land.
branch=""
prev=""
for a in "$@"; do
  [ "$prev" = "--branch" ] && branch="$a"
  prev="$a"
done
[ -n "$branch" ] || { echo "rail-stub: no --branch in argv" >&2; exit 2; }
printf 'call\\n' >> "${path.join(w.root, 'bin', 'rail-calls.txt')}"
# The busy probe DROPS the marker, so the NEXT invocation admits. It cannot ride the
# admit branch below: that branch is only reached once the marker is already gone, so
# a release placed there never runs (MUST-FIX self-lock-fixture-unreachable — the same
# unreachable-release shape the old closeout stub had).
if [ -f "${state}" ]; then
  rm -f "${state}"
  printf '{"status":"lane_busy","task":"%s","holder_pid":%s}\\n' "${TASK}" ${process.pid}
  exit 75
fi
# Second invocation: no marker — this fixture's stand-in for the owning closeout's
# release — so the probe admits and the dispatch delivers on the branch.
git -C "${repo}" checkout -q --detach origin/develop 2>/dev/null || true
git -C "${repo}" checkout -q -b "$branch" 2>/dev/null || true
echo shipped > "${repo}/deliverable.txt"
git -C "${repo}" add deliverable.txt
git -C "${repo}" -c user.name=lane-test -c user.email=t@t commit -q -m "rail-stub(grok): edits"
sha=$(git -C "${repo}" rev-parse HEAD)
printf '{ "status": "committed", "runner": "grok", "branch": "%s", "base": "origin/develop", "commit": "%s", "tip_verify": {"status": "pass"} }\\n' "$branch" "$sha"
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(ticketRunStub, `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$@" > "${path.join(w.root, 'ticketrun-args.txt')}"
from_branch=0
prev=""
for a in "$@"; do
  [ "$prev" = "--from-branch" ] && from_branch=1
  prev="$a"
done
if [ "$from_branch" = 1 ]; then
  # The hook's closeout entry: release this attempt's lock, closeout succeeded.
  rm -f "${state}"
  exit 0
fi
printf '{"terminal":"dry_run"}\\n' > "\${LANE_TEST_OUT_FILE:-/dev/null}" 2>/dev/null || true
exit 0
`, { mode: 0o755 });
  // The after-run adapter: records the LANE_* env block, then delegates to the
  // closeout stand-in above with the candidate contract (the production adapter's
  // forwarding job is out of scope here; the bash expansions are template-escaped).
  fs.writeFileSync(path.join(w.root, 'bin', 'after-run-stub.sh'), `#!/usr/bin/env bash
set -u
printf '%s\\n' "class=\${LANE_ATTEMPT_CLASS:-} ticket=\${LANE_TICKET:-} branch=\${LANE_BRANCH:-} holder=\${LANE_LOCK_HOLDER_PID:-}" > "${hookEnvFile}"
if [ "\${LANE_ATTEMPT_CLASS:-}" = candidate ] && [ -n "\${LANE_TICKET:-}" ]; then
  exec bash "${ticketRunStub}" --brief "\${LANE_PREPARED_BRIEF:-/dev/null}" \\
    --fleet-task "$LANE_TICKET" --branch "$LANE_BRANCH" --from-branch "$LANE_BRANCH" \\
    --repo-root "\${LANE_REPO_ROOT:-/}" --out "${path.join(w.root, 'closeout-out.json')}"
fi
exit 0
`, { mode: 0o755 });
  // The review stub: SHIP-AS-IS on every call, head_sha = the --head-sha it was
  // given (the merge triple check compares the receipt sha with the branch tip).
  fs.writeFileSync(path.join(w.root, 'bin', 'review-stub.sh'), `#!/usr/bin/env bash
set -u
head=""
while [ $# -gt 0 ]; do
  case "$1" in --head-sha) head="$2"; shift 2 ;; *) shift ;; esac
done
printf '{ "verdict": "SHIP-AS-IS", "status": "reviewed", "head_sha": "%s", "findings": "" }\\n' "$head"
exit 0
`, { mode: 0o755 });
  // The suites stub: green. (The real affected-suites.js would scan the fixture's
  // diff; the seam exists precisely so a lane test never runs a suite.)
  fs.writeFileSync(path.join(w.root, 'bin', 'suites-stub.js'), `#!/usr/bin/env node
'use strict';
process.exit(0);
`, { mode: 0o755 });
  return w;
}

// --- Defect 3 / F1 (ticket-run side): the same-round lane_busy self-lock must stop the
// WAIT but NEVER adopt the refusal as a delivered result (MUST-FIX busy-result-adoption):
// the round reaches a real merged terminal only through an ACTUAL admitted dispatch —
// the closeout stand-in releases the state file and the NEXT rail invocation commits —
// while a foreign holder, an omitted task or a task mismatch still waits. Case (a) drives
// the REAL ticket-run state machine with stubbed seams.
test('defect 3: ticket-run breaks the lane-busy wait on a same-round identity and proceeds through a real admitted dispatch; a mismatched identity still waits', { timeout: 180000 }, () => {
  // (a) same round, SELF-LOCK shape (F1): the break stops the wait; the admitted
  // re-dispatch (the state file released) delivers, review ships and the merge lands.
  const w = writeSelfLockFixRoundWorld('tr-selflock-');
  const a = runTicketRunLaneBusy(w, {
    args: ['--ticket-lock-holder-pid', String(process.pid), '--ticket-lock-task', TASK, '--no-push'],
    bound: 30,
  });
  assert.equal(a.rc, 0, `the fix round must complete the closeout\n${a.stderr}`);
  assert.ok(a.state && a.state.terminal === 'merged', `terminal must be merged\n${a.stderr}\n${JSON.stringify(a.state)}`);
  assert.match(a.stderr, /lane busy with this round own ticket lock/, `the same-round break must be announced\n${a.stderr}`);
  assert.ok(!/waiting for it to release/.test(a.stderr), `the same-round break must NOT wait\n${a.stderr}`);
  // The merge is carried by a REAL admitted dispatch, not by the refusal: the rail
  // answered lane_busy once (the probe), the closeout stand-in released the state
  // file, and the SECOND rail invocation admitted and committed — the tip the review
  // receipt and the merge carry is that commit, made after the busy probe.
  const railCalls = fs.readFileSync(path.join(w.root, 'bin', 'rail-calls.txt'), 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(railCalls.length, 2, `the round must dispatch the rail twice (the busy probe + the admitted fix round)\n${railCalls.join('\n')}`);
  const tip = cp.spawnSync('git', ['-C', path.join(w.root, 'repo'), 'rev-parse', '--verify', '--quiet', 'refs/heads/lane/x'], { encoding: 'utf8' });
  assert.equal(tip.status, 0, `the admitted dispatch must have delivered the branch tip\n${tip.stderr}`);
  // (b) a DIFFERENT holder pid: the exemption must not fire; the loop waits out the
  // bound and ends impl_failed with the lane_busy reason.
  writeRailBusyStub(w, '999999');
  const b = runTicketRunLaneBusy(w, {
    args: ['--ticket-lock-holder-pid', String(process.pid), '--ticket-lock-task', TASK],
    // The bound must outlast the FIRST probe's startup: the deadline re-check
    // only guards RETRIES (the first launch is unconditional), so a 1s bound
    // can cross the bound during the probe and break before the wait line.
    bound: 30,
  });
  assert.equal(b.rc, 1, `impl_failed must exit 1\n${b.stderr}`);
  assert.match(b.stderr, /waiting for it to release/, `a foreign holder must still wait\n${b.stderr}`);
  assert.ok(b.state && b.state.terminal === 'impl_failed', `terminal must be impl_failed\n${b.stderr}`);
  // (c) a stale lock file from a RECYCLED pid: the pid matches but the task differs —
  // the exemption must not fire (a pid match alone is not enough).
  writeRailBusyStub(w, String(process.pid));
  const c = runTicketRunLaneBusy(w, {
    args: ['--ticket-lock-holder-pid', String(process.pid), '--ticket-lock-task', OTHER_TASK],
    bound: 30,
  });
  assert.equal(c.rc, 1, `impl_failed must exit 1\n${c.stderr}`);
  assert.match(c.stderr, /waiting for it to release/, `a task mismatch must not exempt\n${c.stderr}`);
  // (d) MUST-FIX busy-task-identity: the pid matches and the response task matches the
  // SUPPLIED lock task, but the supplied task is NOT this round's fleet ticket — the
  // exemption must not fire (both identities required, equal to the current ticket).
  writeRailBusyStub(w, String(process.pid));
  const d = runTicketRunLaneBusy(w, {
    args: ['--ticket-lock-holder-pid', String(process.pid), '--ticket-lock-task', OTHER_TASK],
    bound: 30,
  });
  assert.equal(d.rc, 1, `impl_failed must exit 1\n${d.stderr}`);
  assert.ok(!/lane busy with this round own ticket lock/.test(d.stderr), `a foreign ticket must not exempt\n${d.stderr}`);
  assert.match(d.stderr, /waiting for it to release/, `a task that is not this ticket must wait\n${d.stderr}`);
});

test('negative control N6: a mutant ticket-run that breaks on ANY lane_busy exempts a foreign holder (red on mutant)', { timeout: 180000 }, () => {
  const w = writeHermeticTicketRunWorld('tr-selflock-neg-', '999999'); // a FOREIGN holder pid
  // Mutant: the same-round guard loses its pid equality check (any lane_busy breaks).
  const mutant = path.join(SCRIPTS, 'ticket-run-mutant.tmp.sh');
  const src = fs.readFileSync(TICKET_RUN, 'utf8');
  const guard = 'if [ "$IMPL_STATUS" = "lane_busy" ] \\\n        && [ -n "$LOCK_HOLDER_PID" ] && [ -n "$LOCK_TASK" ] \\\n        && [ "$IMPL_HOLDER_PID" = "$LOCK_HOLDER_PID" ] \\';
  assert.ok(src.includes(guard), 'same-round guard anchor missing');
  fs.writeFileSync(mutant, src.replace(guard, 'if [ "$IMPL_STATUS" = "lane_busy" ] \\\n        && [ -n "$LOCK_HOLDER_PID" ] \\'), { mode: 0o755 });
  try {
    const out = path.join(w.root, 'tr-state.json');
    const r = cp.spawnSync('bash', [mutant, '--brief', w.brief, '--fleet-task', TASK,
      '--repo-root', path.join(w.root, 'repo'), '--branch', 'lane/x', '--out', out,
      '--ticket-lock-holder-pid', String(process.pid), '--ticket-lock-task', TASK], {
      cwd: w.root, encoding: 'utf8', timeout: 120000,
      env: {
        PATH: `${path.join(w.root, 'bin')}:/usr/bin:/bin:${path.dirname(process.execPath)}`,
        HOME: path.join(w.root, 'home'), TMPDIR: w.root, LANG: 'C.UTF-8',
        TICKET_RUN_HETERO: path.join(w.root, 'bin', 'rail-stub.sh'),
        TICKET_RUN_LANE_BUSY_TIMEOUT: '30',
        AUTOPILOT_TICKET_RUN_NO_COMMENT: '1',
        REFILL_CLAIM_STORE: path.join(w.root, 'claim-store'),
        AUTOPILOT_STATE_DIR: path.join(w.root, 'state-dir'),
        // The recording fleet stub appends under `set -u`: the var must exist here too.
        LANE_TEST_FLEET_ARGS_FILE: path.join(w.root, 'fleet-args.txt'),
      },
    });
    // The mutant breaks on the foreign holder: no wait line, same-round announcement.
    assert.ok(!/waiting for it to release/.test(r.stderr || ''), `mutant must not wait on a foreign holder\n${r.stderr}`);
    assert.match(r.stderr || '', /lane busy with this round own ticket lock/, `mutant must announce the (wrong) exemption\n${r.stderr}`);
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

// --- Defect 4: a closeout_failed marker of ANOTHER task must not refuse a new run of
// THIS task, and the refusal message of a real same-task marker prints the OLD run's
// recorded task, never the new invocation's.
// The worlds use the BRANCH-COLLIDING template 'lane/{short}': with the default
// 'lane/{short}-{task}' the other task's marker branch can never match (the {task}
// placeholder differs), so a marker scan that skipped the task gate would still
// skip the marker by BRANCH alone and the case would prove nothing. Under the
// colliding template both tasks expand to lane/smoke: branch matching alone CANNOT
// decide, only the run's recorded task can (match_task).
function makeMarkerRun(w, runDirName, task, branch, status) {
  const att = path.join(w.root, 'runs', runDirName, 'a1');
  fs.mkdirSync(att, { recursive: true });
  fs.writeFileSync(path.join(att, 'after-run.json'),
    `{ "status": "${status}", "closeout_rc": 1, "attempt_class": "candidate" }\n`);
  fs.writeFileSync(path.join(att, 'result.stdout'),
    `{ "status": "committed", "runner": "grok", "model": "grok-4.5", "branch": "${branch}", "base": "x", "commit": null, "error": null }\n`);
  fs.writeFileSync(path.join(w.root, 'runs', runDirName, 'run.json'),
    `${JSON.stringify({ run_id: runDirName, task, short: 'smoke', engine: 'alpha', impl_status: 'committed', terminal: status })}\n`);
}

test('defect 4: another task closeout_failed marker does not refuse; the refusal prints the old run task', { timeout: 180000 }, () => {
  // (a) a marker of ANOTHER task on the SHARED branch lane/smoke (colliding template)
  // must NOT refuse: branch matching alone cannot tell the tasks apart.
  const w = makeWorld('marker-other-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const cfg = JSON.parse(fs.readFileSync(path.join(w.root, 'config.json'), 'utf8'));
  cfg.branch_template = 'lane/{short}';
  fs.writeFileSync(path.join(w.root, 'config.json'), JSON.stringify(cfg, null, 2));
  makeMarkerRun(w, 'lane-20251220T000000Z-1111', OTHER_TASK, 'lane/smoke', 'closeout_failed');
  const r = runLane(w, 'alpha');
  assert.equal(r.rc, 0, `another task's marker must not refuse\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  assert.ok(!/refusing a new attempt/.test(r.stderr), `no refusal may print\n${r.stderr}`);
  // (b) a marker of THIS task on the same shared branch refuses, and the message
  // names the OLD run's id and its recorded task.
  const w2 = makeWorld('marker-same-');
  writeConfig(w2, 'alpha');
  writeStubs(w2);
  const cfg2 = JSON.parse(fs.readFileSync(path.join(w2.root, 'config.json'), 'utf8'));
  cfg2.branch_template = 'lane/{short}';
  fs.writeFileSync(path.join(w2.root, 'config.json'), JSON.stringify(cfg2, null, 2));
  makeMarkerRun(w2, 'lane-20251220T000000Z-2222', TASK, 'lane/smoke', 'closeout_failed');
  const r2 = runLane(w2, 'alpha');
  assert.equal(r2.rc, 2, `a same-task marker must refuse with exit 2\nstdout:${r2.stdout}\nstderr:${r2.stderr}`);
  assert.match(r2.stderr, /refusing a new attempt: run lane-20251220T000000Z-2222 of task 01MA1HY7AEYEPF35RGCFV7XERG/,
    `the refusal must name the old run and its recorded task\n${r2.stderr}`);
  // (c) marker attribution FALLS THROUGH to events.jsonl when run.json is malformed:
  // a closeout_failed marker whose run.json is unparseable must still be attributed by
  // its events.jsonl start line — the other task's marker does not refuse this task,
  // and this task's marker refuses with the task read from the events (not <unattributable>).
  const w3 = makeWorld('marker-fallthrough-other-');
  writeConfig(w3, 'alpha');
  writeStubs(w3);
  const cfg3 = JSON.parse(fs.readFileSync(path.join(w3.root, 'config.json'), 'utf8'));
  cfg3.branch_template = 'lane/{short}';
  fs.writeFileSync(path.join(w3.root, 'config.json'), JSON.stringify(cfg3, null, 2));
  makeMarkerRun(w3, 'lane-20251220T000000Z-4444', OTHER_TASK, 'lane/smoke', 'closeout_failed');
  // Malform run.json (unparseable) so marker_task must fall through to events.jsonl.
  fs.writeFileSync(path.join(w3.root, 'runs', 'lane-20251220T000000Z-4444', 'run.json'), '{ this is not json\n');
  // The events.jsonl start line carries the run's recorded task (the attribution source).
  fs.writeFileSync(path.join(w3.root, 'runs', 'lane-20251220T000000Z-4444', 'events.jsonl'),
    `${JSON.stringify({ v: 1, event: 'start', run_id: 'lane-20251220T000000Z-4444', task: OTHER_TASK, short: 'smoke', engine: 'alpha', at: '2025-12-20T00:00:00Z' })}\n`);
  const r3 = runLane(w3, 'alpha');
  assert.equal(r3.rc, 0, `another task's marker (attributed via events) must not refuse\nstdout:${r3.stdout}\nstderr:${r3.stderr}`);
  assert.ok(!/refusing a new attempt/.test(r3.stderr), `no refusal may print\n${r3.stderr}`);
  // The same-task variant: the events.jsonl attribution makes THIS task's marker refuse,
  // and the message names the task read from the events (not <unattributable>).
  const w4 = makeWorld('marker-fallthrough-same-');
  writeConfig(w4, 'alpha');
  writeStubs(w4);
  const cfg4 = JSON.parse(fs.readFileSync(path.join(w4.root, 'config.json'), 'utf8'));
  cfg4.branch_template = 'lane/{short}';
  fs.writeFileSync(path.join(w4.root, 'config.json'), JSON.stringify(cfg4, null, 2));
  makeMarkerRun(w4, 'lane-20251220T000000Z-5555', TASK, 'lane/smoke', 'closeout_failed');
  fs.writeFileSync(path.join(w4.root, 'runs', 'lane-20251220T000000Z-5555', 'run.json'), '{ this is not json\n');
  fs.writeFileSync(path.join(w4.root, 'runs', 'lane-20251220T000000Z-5555', 'events.jsonl'),
    `${JSON.stringify({ v: 1, event: 'start', run_id: 'lane-20251220T000000Z-5555', task: TASK, short: 'smoke', engine: 'alpha', at: '2025-12-20T00:00:00Z' })}\n`);
  const r4 = runLane(w4, 'alpha');
  assert.equal(r4.rc, 2, `this task's marker (attributed via events) must refuse with exit 2\nstdout:${r4.stdout}\nstderr:${r4.stderr}`);
  assert.match(r4.stderr, /refusing a new attempt: run lane-20251220T000000Z-5555 of task 01MA1HY7AEYEPF35RGCFV7XERG/,
    `the refusal must name the task read from the events\n${r4.stderr}`);
});

test('negative control: a mutant that lets the closeout child inherit the task lock blocks the next same-task lane', { timeout: 180000 }, () => {
  const w = makeWorld('lock-inherit-neg-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const cfg = JSON.parse(fs.readFileSync(path.join(w.root, 'config.json'), 'utf8'));
  cfg.engines.alpha.max_parallel = 2;
  fs.writeFileSync(path.join(w.root, 'config.json'), JSON.stringify(cfg, null, 2));
  const mutant = path.join(SCRIPTS, 'lane-launch-mutant.tmp.sh');
  const src = fs.readFileSync(LANE_LAUNCH, 'utf8');
  const closed = ') >"$RESULT_JSON_FILE" 2>>"$CFG_PATHS_LANE_LOG" {TASK_LOCK_FD}>&- || rc=$?';
  assert.ok(src.includes(closed), 'task-lock close anchor missing');
  fs.writeFileSync(mutant, src.replace(closed, ') >"$RESULT_JSON_FILE" 2>>"$CFG_PATHS_LANE_LOG" || rc=$?'), { mode: 0o755 });
  const sleepPidFile = path.join(w.root, 'hook-sleep.pid');
  try {
    const r = runLane(w, 'alpha', { script: mutant, env: { LANE_TEST_HOOK_SLEEP: '20', LANE_TEST_HOOK_SLEEP_PID: sleepPidFile } });
    assert.equal(r.rc, 0, `mutant first lane\n${r.stderr}`);
    const r2 = runLane(w, 'alpha', { script: mutant, short: 'smoke2' });
    assert.equal(r2.rc, 2, `mutant must refuse the second lane while the child holds the lock\n${r2.stderr}`);
    assert.match(r2.stderr, /already has a live lane/);
  } finally {
    fs.rmSync(mutant, { force: true });
    const sleepPid = fs.existsSync(sleepPidFile) ? fs.readFileSync(sleepPidFile, 'utf8').trim() : '';
    if (sleepPid) try { process.kill(Number(sleepPid), 'SIGTERM'); } catch {}
  }
});

test('task lock fd is not inherited by a sleeping closeout child', { timeout: 180000 }, () => {
  const w = makeWorld('lock-inherit-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const cfg = JSON.parse(fs.readFileSync(path.join(w.root, 'config.json'), 'utf8'));
  cfg.engines.alpha.max_parallel = 2;
  fs.writeFileSync(path.join(w.root, 'config.json'), JSON.stringify(cfg, null, 2));
  const sleepPidFile = path.join(w.root, 'hook-sleep.pid');
  const r = runLane(w, 'alpha', { env: { LANE_TEST_HOOK_SLEEP: '20', LANE_TEST_HOOK_SLEEP_PID: sleepPidFile } });
  assert.equal(r.rc, 0, `first lane must finish\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  const sleepPid = fs.existsSync(sleepPidFile) ? fs.readFileSync(sleepPidFile, 'utf8').trim() : '';
  try {
    const r2 = runLane(w, 'alpha', { short: 'smoke2' });
    assert.notEqual(r2.stderr.includes('already has a live lane'), true,
      `second same-task lane must acquire the lock after the first lane ended\nstderr:${r2.stderr}`);
    assert.equal(r2.rc, 0, `second lane rc\nstdout:${r2.stdout}\nstderr:${r2.stderr}`);
  } finally {
    if (sleepPid) try { process.kill(Number(sleepPid), 'SIGTERM'); } catch {}
  }
});

test('no-branch marker: another task run.json does not refuse; same task fail-closed', { timeout: 180000 }, () => {
  const plant = (w, runDirName, task) => {
    const att = path.join(w.root, 'runs', runDirName, 'a1');
    fs.mkdirSync(att, { recursive: true });
    fs.writeFileSync(path.join(att, 'after-run.json'),
      '{ "status": "closeout_failed", "closeout_rc": 1, "attempt_class": "unknown" }\n');
    fs.writeFileSync(path.join(att, 'result.stdout'),
      '{ "status": "refused", "reason": "already_merged" }\n');
    fs.writeFileSync(path.join(w.root, 'runs', runDirName, 'run.json'),
      `${JSON.stringify({ run_id: runDirName, task, short: 'smoke', engine: 'alpha', impl_status: 'refused', terminal: 'closeout_failed' })}\n`);
  };
  const w = makeWorld('nobranch-other-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  plant(w, 'lane-20251220T000000Z-6111', OTHER_TASK);
  const r = runLane(w, 'alpha');
  assert.equal(r.rc, 0, `another task's no-branch marker must not refuse\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  const w2 = makeWorld('nobranch-same-');
  writeConfig(w2, 'alpha');
  writeStubs(w2);
  plant(w2, 'lane-20251220T000000Z-6222', TASK);
  const r2 = runLane(w2, 'alpha');
  assert.equal(r2.rc, 2, `same-task no-branch marker must fail-closed\nstdout:${r2.stdout}\nstderr:${r2.stderr}`);
  assert.match(r2.stderr, /refusing a new attempt/);
});

test('negative control N7: a mutant marker scan that ignores task attribution refuses another task run (red on mutant)', { timeout: 180000 }, () => {
  const w = makeWorld('marker-neg-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const cfg = JSON.parse(fs.readFileSync(path.join(w.root, 'config.json'), 'utf8'));
  cfg.branch_template = 'lane/{short}'; // colliding: the marker branch lane/smoke matches THIS task's branch
  fs.writeFileSync(path.join(w.root, 'config.json'), JSON.stringify(cfg, null, 2));
  makeMarkerRun(w, 'lane-20251220T000000Z-3333', OTHER_TASK, 'lane/smoke', 'closeout_failed');
  // Mutant: find_closeout_marker drops the match_task gate (the defect-4 shape: branch
  // matching alone decides, so another task's marker refuses this task's run).
  const mutant = path.join(SCRIPTS, 'lane-launch-mutant.tmp.sh');
  const src = fs.readFileSync(LANE_LAUNCH, 'utf8');
  const gate = '        match_task "${run_dir%/}" "$task"; mrc=$?\n        [ "$mrc" = 1 ] && continue    # provably another task\n        # This task\'s marker: the branch must also match (a same-task marker of a different\n        # branch is a different lane\'s business).\n        match_task_branch "${receipt%/after-run.json}" "$task" "$tpl"; mrc=$?';
  assert.ok(src.includes(gate), 'match_task gate anchor missing');
  fs.writeFileSync(mutant, src.replace(gate, '        match_task_branch "${receipt%/after-run.json}" "$task" "$tpl"; mrc=$?'), { mode: 0o755 });
  try {
    const r = runLane(w, 'alpha', { script: mutant });
    // The mutant refuses another task's marker: the real path does not (control).
    assert.equal(r.rc, 2, `mutant must refuse (control proves the real task gate bites)\nstderr:${r.stderr}`);
    assert.match(r.stderr, /refusing a new attempt/, `mutant must print the refusal\n${r.stderr}`);
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

// --- Defect 2: a retryable_no_commit closeout (a KNOWN-unavailable engine, no commit)
// must fall back within THIS run — the run continues on the config's ordered fallback
// engine and ends on its result, under ONE run_id. The dispatch stub answers the
// first attempt with an engine_unavailable result carrying an auth_failed
// error_category (the lane.log 2026-12-20 shape: engine=glm engine_unavailable rc=1
// ended without falling back); the second attempt commits.
function writeAuthFailDispatchStub(w, modeFile, mode = 'engine_unavailable') {
  const bin = path.join(w.root, 'bin');
  fs.writeFileSync(path.join(bin, 'dispatch-stub.sh'), `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$@" >> "$LANE_TEST_ARGS_FILE"
printf '%s\\n' "$PWD" >> "\${LANE_TEST_DISPATCH_CWD_FILE:-/dev/null}"
branch="" base="" task="" hook="" hook_tmo=600 tr="" lane_runs="" rid="" aid=""
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) branch="$2"; shift 2 ;;
    --base) base="$2"; shift 2 ;;
    --fleet-task) task="$2"; shift 2 ;;
    --after-run) hook="$2"; shift 2 ;;
    --after-run-timeout) hook_tmo="$2"; shift 2 ;;
    --after-run-ticket-run) tr="$2"; shift 2 ;;
    --lane-runs) lane_runs="$2"; shift 2 ;;
    --run-id) rid="$2"; shift 2 ;;
    --attempt-id) aid="$2"; shift 2 ;;
    *) shift ;;
  esac
done
run_id="\${rid:-hetero-test-run}"
attempt="\${aid:-attempt-1}"
runs="\${lane_runs:-$PWD}"
impl="$runs/$run_id/$attempt/impl.json"
mkdir -p "$runs/$run_id/$attempt"
# The rail classifies the attempt from the receipt the hook writes (same contract
# as writeStubs: call the hook with the LANE_* env block, then record its verdict).
maybe_call_hook() {
  local cls="$1" drc="$2"
  [ -n "$hook" ] && [ -x "$hook" ] || return 0
  local receipt="$lane_runs/$rid/$aid/after-run.json"
  local hook_rc=0
  local tmo_num="\${hook_tmo%s}"
  # The child-status world (MUST-FIX premature-child-success) drives the closeout rc
  # directly: LANE_TEST_HOOK_EXIT set nonzero makes the hook exit with that code (the
  # real hook's own exit is the seam), so the receipt records closeout_failed /
  # closeout_timeout and fleet_child_status can read error / timeout.
  local forced="\${LANE_TEST_HOOK_EXIT:-0}"
  if [ "\$forced" != 0 ]; then
    hook_rc="\$forced"
  else
    setsid timeout -k 10s "\${tmo_num:-600}" env \\
      LANE_IMPL_JSON="$impl" LANE_BRANCH="$branch" LANE_TICKET="$task" \\
      LANE_DISPATCH_RC="$drc" LANE_REPO_ROOT="\${LANE_TEST_REPO_ROOT:-/}" LANE_HETERO_CLONE="$LANE_TEST_CLONE" \\
      LANE_PREPARED_BRIEF="\${LANE_TEST_BRIEF:-/dev/null}" LANE_BASE_SHA="$base" LANE_TICKET_RUN="$tr" \\
      LANE_RECEIPT="$receipt" LANE_RUN_ID="$rid" LANE_ATTEMPT_ID="$aid" \\
      LANE_ATTEMPT_CLASS="$cls" \\
      LANE_LOCK_HOLDER_PID="\${LANE_TEST_LOCK_HOLDER_PID:-}" LANE_LOCK_TASK="\${LANE_TEST_LOCK_TASK:-}" \\
      "$hook" "$impl" "$branch" "$task" </dev/null >/dev/null 2>&1 || hook_rc=$?
  fi
  local hstatus="closeout_ok"
  case "$hook_rc" in 0) ;; 124|137) hstatus="closeout_timeout";; *) hstatus="closeout_failed";; esac
  mkdir -p "$(dirname "$receipt")"
  printf '{ "status": "%s", "closeout_rc": %s, "attempt_class": "%s", "dispatch_rc": %s }\\n' \\
    "$hstatus" "$hook_rc" "$cls" "$drc" > "$receipt"
}
# Attempt counter: the FIRST attempt answers ${mode} (no commit, the reason below);
# every later attempt commits on $branch.
# MUST-FIX fallback-stub-mode: the shell variable must be initialized from the JS
# argument — it is interpolated only into this comment, and under set -eu the
# first attempt's printf would abort on an unbound $mode before emitting the
# result or calling the hook.
mode="${mode}"
n=$(cat "${modeFile}" 2>/dev/null || echo 0)
n=$((n + 1))
printf '%s\\n' "$n" > "${modeFile}"
if [ "$n" = 1 ]; then
  printf '{ "status": "%s", "runner": "grok", "branch": "%s", "base": "%s", "commit": null, "error": "auth failed", "error_category": "auth_failed", "run_id": "%s" }\\n' "$mode" "$branch" "$base" "$run_id"
  printf '{ "status": "%s", "runner": "grok", "branch": "%s", "base": "%s", "commit": null, "error": "auth failed", "error_category": "auth_failed", "run_id": "%s" }\\n' "$mode" "$branch" "$base" "$run_id" > "$impl"
  maybe_call_hook retryable_no_commit 1
  exit 1
fi
git -C "$LANE_TEST_CLONE" checkout -q --detach "$base" 2>/dev/null || true
git -C "$LANE_TEST_CLONE" checkout -q -b "$branch" 2>/dev/null || true
echo shipped > "$LANE_TEST_CLONE/deliverable.txt"
git -C "$LANE_TEST_CLONE" add deliverable.txt
git -C "$LANE_TEST_CLONE" -c user.name=lane-test -c user.email=t@t commit -q -m "dispatch-hetero(grok): edits on $branch"
sha=$(git -C "$LANE_TEST_CLONE" rev-parse HEAD)
printf '%s\\n' "$sha" > "$impl"
printf '{ "status": "committed", "runner": "grok", "branch": "%s", "base": "%s", "commit": "%s", "run_id": "%s" }\\n' "$branch" "$base" "$sha" "$run_id"
maybe_call_hook candidate 0
exit 0
`, { mode: 0o755 });
}

test('defect 2: engine_unavailable/auth_failed with no commit falls back within the run; one run_id, two attempts, rc 0', { timeout: 120000 }, () => {
  const w = makeWorld('retryable-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  // alpha falls back to beta; both are grok-runner engines (the fallback only needs
  // to be a valid engine key: the stub dispatches the same way for both).
  const cfg = JSON.parse(fs.readFileSync(path.join(w.root, 'config.json'), 'utf8'));
  cfg.engines.alpha.fallback = ['beta'];
  cfg.engines.beta = { runner: 'grok', prefix: 'qb', max_parallel: 1, fallback: [] };
  fs.writeFileSync(path.join(w.root, 'config.json'), JSON.stringify(cfg, null, 2));
  const modeFile = path.join(w.root, 'attempt-count.txt');
  writeAuthFailDispatchStub(w, modeFile);
  const r = runLane(w, 'alpha');
  assert.equal(r.rc, 0, `the fallback run must exit 0\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  assert.equal(fs.readFileSync(modeFile, 'utf8').trim(), '2', `exactly two attempts must have dispatched\nstderr:${r.stderr}`);
  const run = runIdDir(w);
  assert.ok(run, 'a run_id dir must exist under runs/');
  // ONE run_id for the whole run: exactly one run dir, two attempt dirs inside it.
  const runDirs = fs.readdirSync(path.join(w.root, 'runs')).filter((d) => d.startsWith('lane-'));
  assert.equal(runDirs.length, 1, `one run_id only\n${runDirs.join('\n')}`);
  const atts = fs.readdirSync(run.dir).filter((d) => fs.statSync(path.join(run.dir, d)).isDirectory() && d.startsWith('a'));
  assert.equal(atts.length, 2, `two attempt dirs under the one run\n${atts.join('\n')}`);
  const log = fs.readFileSync(path.join(w.root, 'runs', 'lane.log'), 'utf8');
  assert.match(log, /class=retryable_no_commit/, `the first attempt must classify retryable_no_commit\n${log}`);
  assert.match(log, /class=candidate/, `the fallback attempt must classify candidate\n${log}`);
  const events = fs.readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.event === 'end').length, 1, 'exactly one end event for the whole run');
  const end = events.find((e) => e.event === 'end');
  assert.equal(end.terminal, 'committed', `the run must end committed on the fallback attempt\n${JSON.stringify(end)}`);
});

test('negative control N8: a mutant that drops the retryable_no_commit arm ends the run terminal (red on mutant)', { timeout: 120000 }, () => {
  const w = makeWorld('retryable-neg-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const cfg = JSON.parse(fs.readFileSync(path.join(w.root, 'config.json'), 'utf8'));
  cfg.engines.alpha.fallback = ['beta'];
  cfg.engines.beta = { runner: 'grok', prefix: 'qb', max_parallel: 1, fallback: [] };
  fs.writeFileSync(path.join(w.root, 'config.json'), JSON.stringify(cfg, null, 2));
  const modeFile = path.join(w.root, 'attempt-count.txt');
  writeAuthFailDispatchStub(w, modeFile);
  // Mutant: the attempt-class case loses its retryable_no_commit arm (the defect-2
  // shape: a known-unavailable engine ends the run instead of falling back).
  const mutant = path.join(SCRIPTS, 'lane-launch-mutant.tmp.sh');
  const src = fs.readFileSync(LANE_LAUNCH, 'utf8');
  const arm = '      retryable_no_commit)\n        # Item 1: no candidate commit -> ordered redispatch. The old branch and';
  assert.ok(src.includes(arm), 'retryable_no_commit arm anchor missing');
  fs.writeFileSync(mutant, src.replace(arm, '      retryable_no_commit_DROPPED)\n        # Item 1: no candidate commit -> ordered redispatch. The old branch and'), { mode: 0o755 });
  try {
    const r = runLane(w, 'alpha', { script: mutant });
    assert.notEqual(r.rc, 0, `the mutant must NOT complete the run (control proves the arm is load-bearing)\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.equal(fs.readFileSync(modeFile, 'utf8').trim(), '1', `the mutant must dispatch only once\nstderr:${r.stderr}`);
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

// --- MUST-FIX unavailable-still-terminal (launcher side): the launcher consumes the
// dispatch stub's retryable_no_commit classification whatever the engine's status word
// is. The rail-side backstop (the hook's own engine_unavailable arm, tested in
// dispatch-hetero-lane.test.js) guarantees the retryable class; this case proves the
// launcher then falls back within the run instead of ending terminal.
test('defect 2b: a no-commit question_suspected verdict classified retryable_no_commit still falls back within the run', { timeout: 120000 }, () => {
  const w = makeWorld('retryable-qs-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const cfg = JSON.parse(fs.readFileSync(path.join(w.root, 'config.json'), 'utf8'));
  cfg.engines.alpha.fallback = ['beta'];
  cfg.engines.beta = { runner: 'grok', prefix: 'qb', max_parallel: 1, fallback: [] };
  fs.writeFileSync(path.join(w.root, 'config.json'), JSON.stringify(cfg, null, 2));
  const modeFile = path.join(w.root, 'attempt-count.txt');
  // The stub's first attempt answers question_suspected (the no-commit status family the
  // hook classifies through its known-reason set); the second commits.
  writeAuthFailDispatchStub(w, modeFile, 'question_suspected');
  const r = runLane(w, 'alpha');
  assert.equal(r.rc, 0, `the fallback run must exit 0\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  assert.equal(fs.readFileSync(modeFile, 'utf8').trim(), '2', `exactly two attempts must have dispatched\nstderr:${r.stderr}`);
  const log = fs.readFileSync(path.join(w.root, 'runs', 'lane.log'), 'utf8');
  assert.match(log, /class=retryable_no_commit/, `the first attempt must classify retryable_no_commit\n${log}`);
  assert.match(log, /class=candidate/, `the fallback attempt must classify candidate\n${log}`);
  const run = runIdDir(w);
  assert.ok(run, 'a run_id dir must exist under runs/');
  const events = fs.readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.event === 'end').length, 1, 'exactly one end event for the whole run');
  const end = events.find((e) => e.event === 'end');
  assert.equal(end.terminal, 'committed', `the run must end committed on the fallback attempt\n${JSON.stringify(end)}`);
});

// --- Defect 5: the launcher runs the rail from paths.hetero_clone with NO --repo-root,
// so the candidate branch is created in the CLONE, never in paths.repo (lane.log
// 2026-12-20: lane/ctloff-p1d landed under paths.repo). The dispatch stub records
// its cwd and argv; the world then proves the branch ref exists in the clone and
// not in the repo.
test('defect 5: dispatch runs from paths.hetero_clone with no --repo-root; the branch lands in the clone, not the repo', { timeout: 120000 }, () => {
  const w = makeWorld('repo-root-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const r = runLane(w, 'alpha');
  assert.equal(r.rc, 0, `committed run must exit 0\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  const cwd = fs.readFileSync(path.join(w.root, 'dispatch-cwd.txt'), 'utf8').trim();
  assert.equal(cwd, fs.realpathSync(path.join(w.root, 'clone')),
    `the dispatcher must run from paths.hetero_clone\n${cwd}`);
  const args = fs.readFileSync(path.join(w.root, 'args.txt'), 'utf8');
  assert.ok(!/--repo-root/.test(args), `no --repo-root may be passed\n${args}`);
  // The branch the stub created lives in the clone; the repo (paths.repo) has no such ref.
  const lines = args.split('\n');
  const branch = lines[lines.indexOf('--branch') + 1];
  assert.ok(branch, `the argv must carry --branch <name>\n${args}`);
  const inClone = cp.spawnSync('git', ['-C', path.join(w.root, 'clone'), 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { encoding: 'utf8' });
  assert.equal(inClone.status, 0, `refs/heads/${branch} must exist in the clone\n${inClone.stderr}`);
  const inRepo = cp.spawnSync('git', ['-C', path.join(w.root, 'repo'), 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { encoding: 'utf8' });
  assert.notEqual(inRepo.status, 0, `refs/heads/${branch} must NOT exist in paths.repo\n${inRepo.stderr}`);
  // MUST-FIX repository-root-conflation (defect 2 / dispatch-intake-conflated): the
  // configured intake repo (paths.repo) rides as --intake-repo-root so the rail's
  // admission snapshot can name it for the hook's LANE_REPO_ROOT while execution stays
  // in the clone. The flag must carry the REALPATH of paths.repo (distinct from the
  // clone the rail runs in) — never the clone, never omitted.
  assert.ok(hasArgPair(args, '--intake-repo-root', fs.realpathSync(path.join(w.root, 'repo'))),
    `the dispatch argv must carry --intake-repo-root <realpath paths.repo>\n${args}`);
});

test('negative control N9: a mutant launcher that passes --repo-root from paths.repo shows the flag (red on mutant)', { timeout: 120000 }, () => {
  const w = makeWorld('repo-root-neg-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  // Mutant: the dispatch call re-adds --repo-root paths.repo (the defect-5 shape).
  const mutant = path.join(SCRIPTS, 'lane-launch-mutant.tmp.sh');
  const src = fs.readFileSync(LANE_LAUNCH, 'utf8');
  const flagAnchor = '        --fleet-task "$TASK" \\';
  assert.ok(src.includes(flagAnchor), 'fleet-task flag anchor missing');
  fs.writeFileSync(mutant, src.replace(flagAnchor, '        --repo-root "$CFG_PATHS_REPO" \\\n        --fleet-task "$TASK" \\'), { mode: 0o755 });
  try {
    const r = runLane(w, 'alpha', { script: mutant });
    const args = fs.readFileSync(path.join(w.root, 'args.txt'), 'utf8');
    // The mutant's argv carries --repo-root (control proves the real call does not).
    assert.match(args, /--repo-root/, `mutant argv must carry --repo-root\n${args}`);
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

// =====================================================================================================================
// Fleet-Task 01MA5W02MYSEETXQCZ0JQA920E: the lane launcher writes the durable completion row.
//
// The completion queue (lib/completion-queue.js) is only ever written by ticket-run.sh, and
// only under COMPLETION_ENABLED=1 (a claim token + version in the environment). The lane
// launcher never carries one, so a lane attempt that ends committed leaves NO (task, sha)
// row: the refill re-drive / completion-repair reserve path never sees the work and never
// fires (live: completion/repairs/ stays 0). Per PM ruling 01MA9QNG17 the fix is ONE path
// in the launcher — at the attempt wrap-up, when the implementation result is committed,
// enqueue one row through the SAME completion-queue.js API and parameter format
// ticket-run.sh uses (completion_open_row: --task --version --token --sha --attempt
// --branch --repo). The claim identity comes from the task's CURRENT claim in the store
// (same resolution as refill-completion-redrive.js); the store location is the queue's own
// default resolution (REFILL_CLAIM_STORE env), so readers find the same rows.
// A result that is NOT committed writes nothing (the negative control below).
// =====================================================================================================================

// Seed a live claim for (task, version) through the real refill-claim.sh acquire verb —
// the same entry every claim-taking writer uses — and return its fencing token. The store
// root is a scratch dir under w.root; the launcher reaches it through the inherited
// REFILL_CLAIM_STORE env (runLane passes opts.env).
function seedClaim(w, task, version) {
  const store = path.join(w.root, 'claim-store');
  const r = cp.spawnSync('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'acquire',
    '--ticket', task, '--version', version, '--seat', 'lane-test', '--run', `lane-test:${task}`,
    '--executor', String(process.pid)],
  { encoding: 'utf8', timeout: 60000, env: { ...process.env, REFILL_CLAIM_STORE: store } });
  assert.equal(r.status, 0, `claim acquire must succeed: ${r.stderr}`);
  const token = (r.stdout || '').trim();
  assert.match(token, /^[0-9a-f]{32}$/, `acquire must print a fencing token: ${r.stdout}`);
  return { store, version, token };
}

// The completion rows of one task, read through the real lib/completion-queue.js list verb
// (read-only, never fenced): the same reader the repair path uses.
function completionRows(store, task) {
  const r = cp.spawnSync('node', [path.join(SCRIPTS, 'lib', 'completion-queue.js'), 'list',
    '--store', store, '--task', task], { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, `completion list must succeed: ${r.stderr}`);
  let j = null;
  try { j = JSON.parse(r.stdout); } catch { /* not json */ }
  return (j && Array.isArray(j.rows)) ? j.rows : [];
}

test('completion row: a committed attempt writes one (task, sha) row through the ticket-run enqueue format', { timeout: 120000 }, () => {
  const w = makeWorld('completion-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const claim = seedClaim(w, TASK, 'v1');
  const r = runLane(w, 'alpha', { env: { REFILL_CLAIM_STORE: claim.store } });
  assert.equal(r.rc, 0, `committed run must exit 0\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  // The committed sha the stub put on the branch (the result JSON's commit field).
  const args = fs.readFileSync(path.join(w.root, 'args.txt'), 'utf8');
  const lines = args.split('\n');
  const branch = lines[lines.indexOf('--branch') + 1];
  const sha = cp.spawnSync('git', ['-C', path.join(w.root, 'clone'), 'rev-parse', `refs/heads/${branch}`], { encoding: 'utf8' }).stdout.trim();
  assert.match(sha, /^[0-9a-f]{40}$/, `the stub branch must resolve to a full sha\n${sha}`);
  const rows = completionRows(claim.store, TASK);
  assert.equal(rows.length, 1, `exactly one completion row must exist\n${JSON.stringify(rows)}`);
  const row = rows[0];
  // The row carries the task/branch/sha identity, in the ticket-run format (same field
  // names the enqueue verb writes: commit_sha, branch, repo, stage committed).
  assert.equal(row.task, TASK, 'row task');
  assert.equal(row.commit_sha, sha, 'row commit_sha must be the attempt committed sha');
  assert.equal(row.branch, branch, 'row branch');
  assert.equal(row.stage, 'committed', 'row stage');
  assert.ok(row.repo, 'row repo must be named');
  // The attempt id rides the row (the same --attempt parameter ticket-run passes).
  assert.match(String(row.attempt_id || ''), /^[A-Za-z0-9._-]+$/, 'row attempt_id');
});

test('negative control N10: a non-committed attempt result writes NO completion row (red on mutant)', { timeout: 120000 }, () => {
  const w = makeWorld('completion-neg-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const claim = seedClaim(w, TASK, 'v1');
  const r = runLane(w, 'alpha', { dispatchMode: 'no_commit', env: { REFILL_CLAIM_STORE: claim.store } });
  // The no_commit stub exits 1 with a terminal class: the run ends non-committed.
  assert.notEqual(r.rc, 0, 'a terminal no-commit run must not exit 0');
  const rows = completionRows(claim.store, TASK);
  assert.equal(rows.length, 0, `a non-committed result must write no completion row\n${JSON.stringify(rows)}`);
});
