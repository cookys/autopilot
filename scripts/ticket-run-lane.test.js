'use strict';
require('./lib/test-tmp').isolateTmp('trl-');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/ticket-run-lane.test.js
//
// The --from-branch intake entry of scripts/ticket-run.sh (plan 2026-12-18-lane-launch.md
// §收尾與分支交接; Fleet-Task 01MA41SAV97XMER5KTQ3ZQJZXB): the lane closeout adapter hands an
// already-delivered branch to ticket-run with --from-branch <branch>; the impl step is skipped
// and the run starts at review. The entry is observed through --dry-run (prints each step's
// command, executes nothing, terminal dry_run) plus the refusal rules that protect it.
//
// Negative controls (each shown red before green):
//   1. a mutant ticket-run.sh that ignores --from-branch (FROM_BRANCH stays 0) makes the
//      impl-skip assertion go red — the dry-run then prints an impl launch line.
//   2. a mutant that drops the --impl-runner/--impl-model refusal makes the combination
//      refusal go red (exit 0 instead of 2).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SCRIPTS = __dirname;
const REPO_ROOT = path.resolve(SCRIPTS, '..');
const TICKET_RUN = path.join(SCRIPTS, 'ticket-run.sh');

// A valid 26-char ULID (Crockford base32) for the fixture ticket.
const TASK = '01MA1HY7AEYEPF35RGCFV7XERG';

function makeWorld(prefix) {
  // HOME and scratch to a fresh temp dir: never the live one, never the repo.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ticket-run-lane-${prefix}-`));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (args) => {
    const r = cp.spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: root } });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  };
  git(['init', '-q', '-b', 'develop']);
  git(['config', 'user.name', 'lane-test']);
  git(['config', 'user.email', 't@t']);
  git(['commit', '-q', '--allow-empty', '-m', 'base']);
  git(['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, 'Make a small clean update.\n');
  return { root, repo, brief };
}

function runTicketRun(w, args, opts = {}) {
  const out = path.join(w.root, 'state.json');
  const argv = ['--brief', w.brief, '--fleet-task', TASK, '--repo-root', w.repo, '--out', out, ...args];
  const r = cp.spawnSync('bash', [opts.script || TICKET_RUN, ...argv], {
    cwd: w.repo,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      PATH: process.env.PATH,
      HOME: w.root,
      TMPDIR: w.root,
      LANG: 'C.UTF-8',
      // The dry-run's review-seat lookup falls back to resolve-dispatch; keep it quiet.
      AUTOPILOT_RESOLVE_DISPATCH: '/bin/true',
    },
  });
  let state = null;
  try { state = JSON.parse(fs.readFileSync(out, 'utf8')); } catch {}
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '', state };
}

test('--from-branch skips the impl step: dry-run prints no impl launch and terminal dry_run', { timeout: 120000 }, () => {
  const w = makeWorld('from-branch-');
  const r = runTicketRun(w, ['--branch', 'lane/x', '--from-branch', 'lane/x', '--review-runner', 'grok', '--review-model', 'grok-4.5', '--dry-run']);
  assert.equal(r.rc, 0, `dry-run must exit 0\n${r.stderr}`);
  assert.match(r.stderr, /impl:\s+skipped \(--from-branch/, 'the impl step must be reported skipped');
  assert.doesNotMatch(r.stderr, /--prompt-file/, 'no impl dispatch launch may be printed with --from-branch');
  assert.ok(r.state, 'the state JSON must be written');
  assert.equal(r.state.terminal, 'dry_run');
  assert.equal(r.state.task, TASK);
});

test('negative control: a mutant that ignores --from-branch prints the impl launch (red on mutant)', { timeout: 120000 }, () => {
  const w = makeWorld('from-branch-neg-');
  // Mutant: FROM_BRANCH is forced back to 0 after the case statement, so the impl step is
  // NOT skipped. The mutant lives in scripts/ so its sibling paths (lib/hot-path.js,
  // resolve-dispatch.sh, …) resolve exactly like the real script.
  const mutant = path.join(SCRIPTS, 'ticket-run-lane-mutant.tmp.sh');
  const src = fs.readFileSync(TICKET_RUN, 'utf8');
  const anchor = 'done\n';
  const at = src.indexOf(anchor, src.indexOf('--dry-run)       DRY_RUN=1; shift ;;'));
  assert.ok(at > 0, 'mutant anchor (arg-parse done) missing');
  fs.writeFileSync(mutant, src.slice(0, at + anchor.length) + 'FROM_BRANCH=0\n' + src.slice(at + anchor.length), { mode: 0o755 });
  try {
    const r = runTicketRun(w, ['--branch', 'lane/x', '--from-branch', 'lane/x', '--review-runner', 'grok', '--review-model', 'grok-4.5', '--dry-run'], { script: mutant });
    // The mutant prints an impl launch line: the skip assertion above would go red on it.
    assert.match(r.stderr, /--prompt-file/, 'mutant must print the impl launch (control proves the real skip is real)');
    assert.doesNotMatch(r.stderr, /impl:\s+skipped/, 'mutant must not report the skip');
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

test('--from-branch with --impl-runner or --impl-model is refused (exit 2)', { timeout: 120000 }, () => {
  const w = makeWorld('from-branch-refuse-');
  const r1 = runTicketRun(w, ['--branch', 'lane/x', '--from-branch', 'lane/x', '--impl-runner', 'grok', '--dry-run']);
  assert.equal(r1.rc, 2, `--impl-runner with --from-branch must refuse\n${r1.stderr}`);
  assert.match(r1.stderr, /--from-branch skips the impl step/);
  const r2 = runTicketRun(w, ['--branch', 'lane/x', '--from-branch', 'lane/x', '--impl-model', 'grok-4.5', '--dry-run']);
  assert.equal(r2.rc, 2, `--impl-model with --from-branch must refuse\n${r2.stderr}`);
  assert.match(r2.stderr, /--from-branch skips the impl step/);
});

test('negative control: a mutant that drops the refusal accepts the combination (red on mutant)', { timeout: 120000 }, () => {
  const w = makeWorld('from-branch-refuse-neg-');
  // Same scripts/-local placement rule as the control above.
  const mutant = path.join(SCRIPTS, 'ticket-run-lane-mutant.tmp.sh');
  const src = fs.readFileSync(TICKET_RUN, 'utf8');
  const guard = 'if [ "$FROM_BRANCH" -eq 1 ]; then\n  if [ -n "$IMPL_RUNNER" ] || [ -n "$IMPL_MODEL" ] || [ -n "$IMPL_ENDPOINT" ]; then';
  assert.ok(src.includes(guard), 'refusal-guard anchor missing');
  fs.writeFileSync(mutant, src.replace(guard, 'if [ "$FROM_BRANCH" -eq 2 ]; then\n  if [ -n "$IMPL_RUNNER" ] || [ -n "$IMPL_MODEL" ] || [ -n "$IMPL_ENDPOINT" ]; then'), { mode: 0o755 });
  try {
    const r = runTicketRun(w, ['--branch', 'lane/x', '--from-branch', 'lane/x', '--impl-runner', 'grok', '--dry-run'], { script: mutant });
    // The mutant accepts the combination: it exits 0 (dry-run) instead of refusing with 2.
    assert.equal(r.rc, 0, 'mutant must NOT refuse (control proves the real refusal is load-bearing)');
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

test('without --from-branch the impl step IS planned (no skip line)', { timeout: 120000 }, () => {
  const w = makeWorld('plain-');
  const r = runTicketRun(w, ['--branch', 'lane/x', '--review-runner', 'grok', '--review-model', 'grok-4.5', '--dry-run']);
  assert.equal(r.rc, 0, `dry-run must exit 0\n${r.stderr}`);
  assert.doesNotMatch(r.stderr, /impl:\s+skipped/, 'a plain run must not skip the impl step');
  assert.match(r.stderr, /\[dry-run\] impl:/, 'the plain run prints its impl launch line');
});