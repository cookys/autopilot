'use strict';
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
//      exit 0, no start event, no hook call (plan §三個故障案例 1);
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
mkdir -p "$runs/$run_id/$attempt"
mode="\${DISPATCH_MODE:-committed}"
maybe_call_hook() {
  local cls="$1" drc="$2"
  [ -n "$hook" ] && [ -x "$hook" ] || return 0
  local receipt="$lane_runs/$rid/$aid/after-run.json"
  local hook_rc=0
  local tmo_num="\${hook_tmo%s}"
  setsid timeout -k 10s "\${tmo_num:-600}" env \\
    LANE_IMPL_JSON="$impl" LANE_BRANCH="$branch" LANE_TICKET="$task" \\
    LANE_DISPATCH_RC="$drc" LANE_REPO_ROOT="\${LANE_TEST_REPO_ROOT:-/}" LANE_HETERO_CLONE="$LANE_TEST_CLONE" \\
    LANE_PREPARED_BRIEF="\${LANE_TEST_BRIEF:-/dev/null}" LANE_BASE_SHA="$base" LANE_TICKET_RUN="$tr" \\
    LANE_RECEIPT="$receipt" LANE_RUN_ID="$rid" LANE_ATTEMPT_ID="$aid" \\
    LANE_ATTEMPT_CLASS="$cls" \\
    "$hook" "$impl" "$branch" "$task" </dev/null >/dev/null 2>&1 || hook_rc=$?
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
    exit 0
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
printf '%s\\n' "class=\${LANE_ATTEMPT_CLASS:-} ticket=\${LANE_TICKET:-} branch=\${LANE_BRANCH:-}" > "$LANE_TEST_HOOK_ENV_FILE"
if [ "\${LANE_ATTEMPT_CLASS:-}" = candidate ] && [ -n "\${LANE_TICKET:-}" ]; then
  bash "\${LANE_TICKET_RUN:-/bin/true}" --brief "\${LANE_PREPARED_BRIEF:-/dev/null}" \\
    --fleet-task "$LANE_TICKET" --branch "$LANE_BRANCH" --from-branch "$LANE_BRANCH" \\
    --repo-root "\${LANE_REPO_ROOT:-/}" \${LANE_BASE_SHA:+--base "$LANE_BASE_SHA"} \\
    --out "$LANE_TEST_OUT_FILE" || exit $?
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
    DISPATCH_MODE: opts.dispatchMode || 'committed',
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
test('fleet seam: lane_busy is a rejection — rejected event, exit 0, no start, no hook', { timeout: 120000 }, () => {
  const w = makeWorld('busy-');
  writeConfig(w, 'alpha');
  writeStubs(w);
  const r = runLane(w, 'alpha', { dispatchMode: 'busy' });
  assert.equal(r.rc, 0, `lane_busy must exit 0\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  const run = runIdDir(w);
  assert.ok(run, 'a run_id dir must exist even for a rejection');
  const events = fs.readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.event === 'rejected'), 'a rejected event must be written');
  assert.ok(!events.some((e) => e.event === 'start'), 'no start event may be fabricated for a rejection');
  assert.ok(!events.some((e) => e.event === 'end'), 'no end event may be fabricated for a rejection');
  assert.ok(!fs.existsSync(path.join(w.root, 'hook-args.txt')), 'the hook must NOT be called on a refusal');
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