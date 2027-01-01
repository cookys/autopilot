'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/dispatch-hetero-offload.test.js
//
// Plan 2026-12-20-ctl-dispatch-offload.md §4 P2 / §5 item 2, plus the later publish
// public guard / bundle readback / remote-reason rounds. The offload rail in
// dispatch-hetero.sh: when the target seat resolves (env FLEET_TRAIN_BUILD_HOST >
// operator config dispatch.train_build_host), the dispatch is sent to the target as
// a fleet task carrying a structured payload, polled through `fleet task show`
// (the real fleet has no `watch --task` usage), read back through the terminal
// receipt line (task update = the progress field) plus the
// `[offload:json] <ref>` comment, fetched back from origin WITHOUT force (head must
// equal this round's receipt sha) or from the candidate fleet bundle when the
// executor shipped one, re-derived locally, and printed as the standard result JSON
// plus an appended `offload` block. Non-committed/failed receipts refuse with the
// remote reason either in the JSON or on stderr; publish destinations are guarded
// before any task is created (public-repo refusal, pushurl/alias checks).
//
// The fleet CLI is a stub (style: ticket-run-completion-gates.test.js — a script
// answering only the verbs the rail calls, recording every call); a local bare repo
// is the origin. The stub also simulates the build-host executor: on `dispatch`
// it materialises the executor side (commit the branch on origin or ship a bundle,
// write the result JSON artifact, answer on the task: terminal receipt line first,
// then the `[offload:json]` comment — in that order), with refusal/error/control-code
// variants for negative controls.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SCRIPTS = __dirname;
const REPO_ROOT = path.resolve(SCRIPTS, '..');
const HETERO = path.join(SCRIPTS, 'dispatch-hetero.sh');
const FAKE_TASK = path.join(REPO_ROOT, 'hooks', 'tests', 'lib', 'fake-fleet-task.js');

const dirs = [];
function mk(prefix) {
  // The host /tmp can be read-only (dispatch sandboxes); fall back to a writable scratch chain
  // (same shape as dispatch-hetero-lane.test.js / dispatch-hetero-mode-mismatch.test.js).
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

const GIT_ID = ['GIT_AUTHOR_NAME=offload-test', 'GIT_AUTHOR_EMAIL=t@t',
  'GIT_COMMITTER_NAME=offload-test', 'GIT_COMMITTER_EMAIL=t@t'];

function git(cwd, args, env, opts = {}) {
  const res = cp.spawnSync('git', args, { cwd, encoding: 'utf8', env });
  if (!opts.allowFail) {
    assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed:\n${res.stderr || ''}${res.error || ''}`);
  }
  return opts.raw ? res : (res.stdout || '').trim();
}

// The consuming repo (the caller's clone of origin) and a local bare origin.
function initMainAndClone(dir, env) {
  const mainRepo = path.join(dir, 'main-repo');
  const cloneRepo = path.join(dir, 'clone-repo');
  const originDir = path.join(dir, 'origin.git');
  fs.mkdirSync(mainRepo, { recursive: true });

  git(mainRepo, ['init', '-q', '-b', 'develop'], env);
  git(mainRepo, ['config', 'user.name', 'offload-test'], env);
  git(mainRepo, ['config', 'user.email', 't@t'], env);
  fs.writeFileSync(path.join(mainRepo, 'README.md'), 'base\n');
  git(mainRepo, ['add', 'README.md'], env);
  git(mainRepo, ['commit', '-q', '-m', 'base'], env);
  const baseSha = git(mainRepo, ['rev-parse', 'HEAD'], env);

  // Publish the base to the bare origin, then clone it as the consuming repo.
  git(dir, ['init', '-q', '--bare', '-b', 'develop', originDir], env);
  git(mainRepo, ['remote', 'add', 'origin', originDir], env);
  git(mainRepo, ['push', '-q', 'origin', 'develop'], env);
  git(dir, ['clone', '-q', originDir, cloneRepo], env);
  git(cloneRepo, ['config', 'user.name', 'offload-test'], env);
  git(cloneRepo, ['config', 'user.email', 't@t'], env);

  return { mainRepo, cloneRepo, originDir, baseSha };
}

function railEnv(dir, opts = {}) {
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
  if (opts.pollInterval !== undefined) env.AUTOPILOT_OFFLOAD_POLL_SECONDS = String(opts.pollInterval);
  if (opts.readTimeout !== undefined) env.AUTOPILOT_OFFLOAD_READ_TIMEOUT_SECONDS = String(opts.readTimeout);
  if (opts.acceptWait !== undefined) env.AUTOPILOT_OFFLOAD_ACCEPT_WAIT_SECONDS = String(opts.acceptWait);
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
  env.AUTOPILOT_NONCLAUDE_HOME_DENY = '0';
  env.DISPATCH_QUIET = '1';
  env.AUTOPILOT_DISPATCH_ROLE = 'probe-offload-fixture';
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
  // worktree parent (exit 3) — the rail maps that to "cannot resolve worktree placement".
  // Same guard as scripts/test-lane-launch.sh (commit 118fb70872) and hooks/tests/lib.sh.
  env.AUTOPILOT_FAST_ROOT = 'off';
  for (const key of [
    'AUTOPILOT_PARENT_RUN_ID',
    'AUTOPILOT_ROOT_RUN_ID',
    'AUTOPILOT_WORKTREE_ROOT_RUN_ID',
    'AUTOPILOT_PARENT_SESSION_ID',
    'AUTOPILOT_DISPATCH_DEPTH',
    'AUTOPILOT_MISSION_ROOT_RUN_ID',
    'ENGINE_CAPABILITY_FILE',
    'FLEET_TRAIN_BUILD_HOST',
  ]) delete env[key];
  env.PATH = bin + path.delimiter + (env.PATH || '');
  // Default no-op runner binaries on PATH: the rail's runner-selection preflight
  // refuses a dispatch whose runner binary is missing, and this host may not ship
  // one (74 fixture tests answered precondition_failed: grok/codex binary not found
  // without them). codex must also answer the `exec --help` capability probe
  // (stub style: hooks/tests/campaign-dispatch-projection.test.sh). A test needing
  // specific runner behavior writes its own stub over these paths after
  // setupFixture returns.
  const runnerStub = {
    grok: `#!/usr/bin/env node
'use strict';
process.exit(0);
`,
    codex: `#!/usr/bin/env bash
case "$1 $2" in
  "exec --help") printf -- '--dangerously-bypass-approvals-and-sandbox\\n--dangerously-bypass-hook-trust\\n'; exit 0 ;;
  *) exit 0 ;;
esac
`,
  };
  // cc-shim / local spellings: the isolated PATH carries no Claude Code CLI.
  runnerStub.claude = '#!/usr/bin/env bash\nexit 0\n';
  for (const [runnerBin, stub] of Object.entries(runnerStub)) {
    fs.writeFileSync(path.join(bin, runnerBin), stub, { mode: 0o755 });
  }
  if (opts.target) env.FLEET_TRAIN_BUILD_HOST = opts.target;
  return { env, bin };
}

// The executor simulation the stub runs on `dispatch`. Modes:
//   ok        — commit the branch on origin, push it, publish the result JSON artifact,
//               answer: terminal receipt line (task update) first, [offload:json] after.
//   diverged  — same, plus a SECOND unrelated commit pushed to the same branch after
//               the receipt sha was recorded: the head the ctl fetches back will NOT
//               equal this round's receipt sha (fail closed).
//   nofetch   — only the receipt line, no artifact: the ctl must refuse unreadable.
//   refused   — the executor refused the run: NO commit, NO branch publication, NO push;
//               the answer is a refused terminal receipt (sha=-) plus the result artifact.
//   publish_fail — the executor's own push to <remote> is rejected (diverged same-name
//               branch on origin): the --publish-branch receipt must be refused.
//   stale_base — the executor commits on a checkout that does NOT descend from the
//               submitted base_sha (an unrelated root commit): the receipt and artifact
//               are otherwise mutually consistent, so only the ctl's base-ancestry
//               check can catch it (fail closed).
function executorScript(w, opts) {
  const mode = opts.executor || 'ok';
  const receiptStatus = opts.receiptStatus || 'committed';
  // forceNoSha: a committed receipt that carries sha=- (negative control — the ctl must
  // refuse instead of skipping branch verification); receiptRunId: the run id the terminal
  // line names when opts.receiptRunId is given (negative control for a receipt from
  // another run). Default: the run id the ctl SUBMITTED (payload.run_id) — a well-behaved
  // executor echoes it on both the receipt line and the artifact.
  const forceNoSha = opts.forceNoSha === true;
  const receiptRunId = opts.receiptRunId || null;
  // artifactRunId: the run id the ARTIFACT carries. Default: the run id the ctl
  // SUBMITTED (echoed from payload.run_id) — the well-behaved executor. Set it to a
  // DIFFERENT value with a matching receiptRunId to build the mutually consistent
  // WRONG-RUN pair the ctl's submitted-run binding must refuse.
  const artifactRunId = opts.artifactRunId || null;
  const stderrNoise = opts.stderrNoise === true;
  const splitReceipt = opts.splitReceipt === true;
  const terminalState = opts.terminalState || null;
  const showFails = opts.showFails === true;
  const showFailPattern = opts.showFailPattern || null;
  const showHangFirst = opts.showHangFirst === true;
  const showRefAfterSuccess = typeof opts.showRefAfterSuccess === 'number' ? opts.showRefAfterSuccess : null;
  const commentField = opts.commentField === 'body' ? 'body' : 'text';
  const reasonComment = opts.reasonComment || null;
  const showSilentFails = opts.showSilentFails === true;
  const declinedAtEol = opts.declinedAtEol === true;
  const resultError = opts.resultError || null;
  // resultErrorNull / resultErrorMissing: override the artifact's error field
  // with null or omit the key entirely (the remote gave no reason).
  const resultErrorNull = opts.resultErrorNull === true;
  const resultErrorMissing = opts.resultErrorMissing === true;
  // pushControl: the executor ALSO pushes the branch to origin in bundle mode
  // (the pre-bundle behaviour the push-count assertion guards against).
  const pushControl = opts.pushControl === true;
  // legacyIntake: a build host from before the receipt moved to a comment. The line is in the progress
  // field and the task is never closed. Default: today's intake, receipt and ref as comments, then the
  // close, which replaces the progress.
  const legacyIntake = opts.legacyIntake === true;
  return `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const cp = require('child_process');
const path = require('path');
const w = ${JSON.stringify(w)};
const mode = ${JSON.stringify(mode)};
const receiptStatus = ${JSON.stringify(receiptStatus)};
const forceNoSha = ${JSON.stringify(forceNoSha)};
const receiptRunId = ${JSON.stringify(receiptRunId)};
const artifactRunId = ${JSON.stringify(artifactRunId)};
const stderrNoise = ${JSON.stringify(stderrNoise)};
const splitReceipt = ${JSON.stringify(splitReceipt)};
const terminalState = ${JSON.stringify(terminalState)};
const showFails = ${JSON.stringify(showFails)};
const showFailPattern = ${JSON.stringify(showFailPattern)};
const showHangFirst = ${JSON.stringify(showHangFirst)};
const showRefAfterSuccess = ${JSON.stringify(showRefAfterSuccess)};
const commentField = ${JSON.stringify(commentField)};
const reasonComment = ${JSON.stringify(reasonComment)};
const showSilentFails = ${JSON.stringify(showSilentFails)};
const declinedAtEol = ${JSON.stringify(declinedAtEol)};
const pushControl = ${JSON.stringify(pushControl)};
const legacyIntake = ${JSON.stringify(legacyIntake)};
const digestLock = ${JSON.stringify(opts.digestLock === true)};
const keptDoc = ${JSON.stringify(opts.keptDoc || null)};
const verdictDoc = ${JSON.stringify(opts.verdict || null)};
const resultError = ${JSON.stringify(resultError)};
const resultErrorNull = ${JSON.stringify(resultErrorNull)};
const resultErrorMissing = ${JSON.stringify(resultErrorMissing)};
// lane_busy modes (Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R): the remote rail's
// digest-lock refusal. lane_busy = the shape the build-host intake publishes AFTER
// its normalizeNonCommittedResult repair (run_id re-bound from the payload, a
// one-line error naming the digest lock and the holder); lane_busy_raw = the
// UNREPAIRED shape (no run_id, error null) — the negative control that must be
// refused with bad:run_id_missing.
const laneBusy = mode === 'lane_busy' || mode === 'lane_busy_raw';
const INTAKE_MODULE = ${JSON.stringify(path.join(SCRIPTS, 'offload-intake.js'))};
const watchCountFile = w.calls + '.watch';

const GIT_ID = ${JSON.stringify(GIT_ID)};
function git(cwd, args) {
  const env = { ...process.env };
  // The hostile-env test sets protocol.*.allow=never on the dispatch call;
  // the executor's own fixture git (clone/commit/bundle) must run on a clean
  // env, or the stub dies before answering — the ctl's scrub is what is under
  // test, not the stub's fixture setup.
  for (const k of Object.keys(env)) {
    if (k === 'GIT_ALLOW_PROTOCOL' || k === 'GIT_CONFIG_COUNT' || k.startsWith('GIT_CONFIG_KEY_') || k.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[k];
    }
  }
  for (const kv of GIT_ID) { const i = kv.indexOf('='); env[kv.slice(0, i)] = kv.slice(i + 1); }
  // spawnSync fails with ENOENT before exec when the cwd does not exist: the clone calls below
  // pass the destination as the cwd (git clone accepts an existing empty target), and the
  // destination does not exist yet. Make it first.
  fs.mkdirSync(cwd, { recursive: true });
  return cp.spawnSync('git', args, { cwd, encoding: 'utf8', env });
}
function log(line) { fs.appendFileSync(w.calls, line + '\\n'); }
function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

const args = process.argv.slice(2);
if (args[0] === 'dispatch') {
  // The rail's send verb: fleet dispatch <target> [flags] <text>. The payload JSON is
  // the LAST line of the positional task text (first line = the title); stdin is
  // recorded too, to prove the payload no longer rides on it.
  const body = readStdin();
  const text = String(args[args.length - 1] || '');
  log('dispatch ' + args.slice(1, -1).join(' ') + ' <text:' + text.length + ' bytes>');
  let payload = null;
  try { payload = JSON.parse(text.split('\\n').pop()); } catch { payload = null; }
  fs.writeFileSync(w.payload, JSON.stringify(payload));
  fs.writeFileSync(w.text, text);
  fs.writeFileSync(w.stdin, body);
  if (mode === 'send_fails') {
    // Negative control: the send itself fails (rc != 0) — the controller must refuse
    // with offload_target_unavailable and never fall back to a local run.
    log('dispatch failed (send_fails mode)');
    process.stderr.write('ts=2026-12-31T00:00:00Z fleet-courierd: warning: unknown config key ignored\\n');
    process.stderr.write('fleet: hub refused the dispatch\\n');
    process.exit(7);
  }
  // A real fleet task id is a ULID: Crockford base32 (no I, L, O, U), 26 chars — the happy path
  // asserts offload.task against that shape, so the stub must not invent an id outside it.
  // The real CLI answers with a success JSON line (ok:true, message_id) — the shape the
  // controller's structured id read prefers over a raw ULID scan.
  const taskId = '01M0FF40ADTESTTASK0000000A';
  const branch = payload && payload.branch ? payload.branch : 'feat/offload';

  if (mode === 'publish_fail') {
    // Diverge a same-name branch on origin so the executor's non-force push is rejected.
    // (The rail never reaches a committed outcome here: the local run refuses before any
    // fleet task is created, so nothing is answered on the task.)
    const mainRepo = w.mainRepo;
    git(mainRepo, ['checkout', '-q', '-b', branch]);
    fs.writeFileSync(path.join(mainRepo, 'diverged.txt'), 'diverged on origin\\n');
    git(mainRepo, ['add', 'diverged.txt']);
    git(mainRepo, ['commit', '-q', '-m', 'diverged']);
    git(mainRepo, ['push', '-q', 'origin', 'refs/heads/' + branch]);
    git(mainRepo, ['checkout', '-q', 'develop']);
    process.stdout.write(JSON.stringify({ ok: true, message_id: taskId }) + '\\n');
    process.exit(0);
  }

  // Materialise the executor side: commit the branch on origin. A refused executor
  // publishes NOTHING: no commit, no branch, no push (sha stays empty → receipt sha=-).
  // stale_base: the commit is made on a checkout that does NOT descend from the
  // submitted base_sha (a fresh unrelated repo) — a mutually consistent receipt+artifact
  // pair the ctl's base-ancestry check must still refuse.
  const clone = path.join(w.dir, mode === 'stale_base' ? 'executor-clone-stale' : 'executor-clone');
  let co;
  if (mode === 'stale_base' || mode === 'precondition_raw') {
    const staleDir = path.join(w.dir, mode === 'stale_base' ? 'stale-orphan' : 'precondition-raw');
    fs.mkdirSync(staleDir, { recursive: true });
    git(staleDir, ['init', '-q', '-b', 'develop']);
    co = { status: 0 };
  } else {
    co = git(clone, ['clone', '-q', w.origin, clone]);
  }
  let head = '';
  if (mode !== 'refused' && !laneBusy && mode !== 'precondition_raw' && co.status === 0) {
    const workDir = mode === 'stale_base' ? path.join(w.dir, 'stale-orphan') : clone;
    git(workDir, ['config', 'user.name', 'executor']);
    git(workDir, ['config', 'user.email', 'e@e']);
    fs.writeFileSync(path.join(workDir, 'offloaded.txt'), 'from the build host\\n');
    git(workDir, ['add', 'offloaded.txt']);
    git(workDir, ['commit', '-q', '-m', 'offloaded']);
    const co2 = git(workDir, ['checkout', '-q', '-b', branch]);
    if (co2.status === 0) {
      // Bundle modes ship the candidate as a fleet bundle, never a push to
      // origin — the negative control for the push path. The branch must NOT
      // land on origin in these modes.
      const bundleMode = mode === 'bundle' || mode === 'bundle_bad' || mode === 'bundle_mismatch' || mode === 'bundle_upload_fail';
      if (!bundleMode) {
        if (mode === 'stale_base') {
          // Publish the orphan commit under the branch name on the real origin: the ctl
          // fetches it, head == receipt sha, but it never contained the submitted base.
          git(workDir, ['remote', 'add', 'origin', w.origin]);
          git(workDir, ['push', '-q', 'origin', 'refs/heads/' + branch]);
        } else {
          git(workDir, ['push', '-q', 'origin', 'refs/heads/' + branch]);
        }
      } else if (pushControl) {
        // Push-control negative control: restore the pre-bundle push for bundle
        // modes so the pre-receive count must go red (a push-then-delete leaves
        // no ref, so only the count catches it).
        git(workDir, ['push', '-q', 'origin', 'refs/heads/' + branch]);
      } else {
        // Bundle modes: the executor ships the candidate as a fleet bundle instead of
        // pushing the branch to origin. The bundle is created below, once head is
        // known (the bundle block after the receipt doc is written); here only the
        // push is skipped — the branch must NOT land on origin in these modes.
      }
      head = git(workDir, ['rev-parse', 'HEAD']).stdout.trim();
      fs.writeFileSync(w.head, head);
    }
  }

  if (mode === 'diverged') {
    // A second, unrelated commit lands on the same branch AFTER the executor push:
    // the branch head the ctl fetches back will NOT equal the receipt sha.
    const clone2 = path.join(w.dir, 'executor-clone2');
    const co3 = git(clone2, ['clone', '-q', w.origin, clone2]);
    if (co3.status === 0) {
      git(clone2, ['config', 'user.name', 'executor2']);
      git(clone2, ['config', 'user.email', 'e2@e2']);
      git(clone2, ['checkout', '-q', branch]);
      fs.writeFileSync(path.join(clone2, 'another.txt'), 'another round\\n');
      git(clone2, ['add', 'another.txt']);
      git(clone2, ['commit', '-q', '-m', 'another round']);
      git(clone2, ['push', '-q', 'origin', 'refs/heads/' + branch]);
    }
  }

  // Answer on the task: terminal receipt line FIRST (task update = progress field),
  // then the [offload:json] comment. The receipt sha is this round's commit; a refused
  // run publishes nothing, so its sha is "-" and its artifact carries branch/commit null.
  // forceNoSha: the receipt line claims <receiptStatus> but sha=- (negative control).
  // The well-behaved executor echoes the run id the ctl SUBMITTED (payload.run_id) on
  // BOTH the receipt line and the artifact; receiptRunId overrides the receipt side
  // only (a receipt from another run — the ctl must refuse that pair too).
  const sha = forceNoSha ? '' : (mode === 'nofetch' ? head : head);
  const submittedRunId = payload && payload.run_id ? payload.run_id : 'offload-executor-run';
  const receiptRun = receiptRunId || submittedRunId;
    if (terminalState) {
    // Terminal-state fixture: the remote task is already in a terminal state
    // (state fixture) but carries NO receipt pair — the ctl must refuse
    // offload_remote_failed fast, not wait out the bound.
    fs.writeFileSync(w.stateFile, terminalState);
    fs.writeFileSync(w.receiptLine, '');
    if (receiptStatus === 'declined') {
      fs.writeFileSync(w.receiptLine, declinedAtEol
        ? '[dispatch:implementer] ' + receiptRun + ' declined'
        : '[dispatch:implementer] ' + receiptRun + ' declined sha=- log=-');
    }
    process.stdout.write(JSON.stringify({ ok: true, message_id: taskId }) + '\\n');
    process.exit(0);
  }
  fs.writeFileSync(w.receiptLine, '[dispatch:implementer] ' + receiptRun + ' ' + receiptStatus + ' sha=' + (sha || '-') + ' log=-');
  if (mode !== 'nofetch') {
    // splitReceipt: publish the result artifact and the terminal line now, but hold
    // the [offload:json] comment until a later poll read (two events, separately).
    const refused = laneBusy || mode === 'refused' || mode === 'precondition_raw';
    let doc = {
      status: receiptStatus,
      runner: 'grok',
      model: 'grok-4.5',
      branch: refused ? null : branch,
      base: payload && payload.base ? payload.base : null,
      commit: refused ? null : (sha || null),
      files_changed: refused ? 0 : 1,
      insertions: refused ? 0 : 1,
      deletions: 0,
      worktree: null,
      agent_log: null,
      error: refused ? 'executor refused the run' : null,
      run_id: artifactRunId || submittedRunId,
    };
    if (mode === 'precondition_raw') {
      // The die_precondition shape the REAL rail emits: the branch field is the
      // requested-branch STRING (the ctl's validator answers bad:branch_not_null
      // unless the intake normalized the document before upload).
      doc.branch = branch;
      doc.error = 'remote data class gate refused the run';
    }
    if (mode === 'lane_busy') {
      // The digest-lock refusal document the REAL rail emits
      // ({"status":"lane_busy","task":...,"digest_holder":...}, exit 75). The
      // published shape is whatever the REAL intake repair
      // (offload-intake.js normalizeNonCommittedResult, required — never re-copied)
      // makes of it, so removing the repair turns the fixed-shape test below red
      // into exactly the raw refusal. lane_busy_raw skips the repair entirely: the
      // unrepaired shape (frozen fields filled, error null, NO run_id) the ctl must
      // refuse with bad:run_id_missing — the incident's masked reason.
      const raw = {
        status: receiptStatus,
        task: payload && payload.task ? payload.task : null,
        digest_holder: 'ns/other-host/build-courier',
      };
      const intake = require(INTAKE_MODULE);
      doc = intake.normalizeNonCommittedResult(raw, {
        task: raw.task,
        base: payload && payload.base ? payload.base : null,
        runner: 'grok',
        model: 'grok-4.5',
        runId: submittedRunId,
      });
    } else if (mode === 'lane_busy_raw') {
      doc.error = null;
      delete doc.run_id;
    }
    // keptDoc: the rail's own document for a commit that failed its checks, brought to the wire
    // shape by the REAL intake repair (same rule as lane_busy above).
    if (keptDoc) {
      doc = require(INTAKE_MODULE).normalizeNonCommittedResult({ ...doc, ...keptDoc }, {
        base: doc.base, branch, runId: submittedRunId, repoRoot: '/srv/clone-of-repo',
      });
    }
    if (refused && resultError) doc.error = resultError;
    if (verdictDoc) doc.verify_verdict = verdictDoc;
    if (resultErrorNull) doc.error = null;
    if (resultErrorMissing) delete doc.error;
    // Bundle modes: the executor ships the candidate as a fleet bundle instead of
    // pushing the branch to origin. The bundle is created locally, logged with
    // the 'bundle ' marker, and the result doc carries offload_bundle. The
    // receipt sha stays the real commit; the branch is NOT pushed to origin, so
    // the ctl can only read the candidate back through the bundle. The git()
    // helper reports status 0 even when a command failed on the clone (the
    // harness wraps git with GIT_ID env), so branch on fs.existsSync +
    // rev-parse --verify instead of the return value.
    if (!refused && (mode === 'bundle' || mode === 'bundle_bad' || mode === 'bundle_mismatch' || mode === 'bundle_upload_fail') && head) {
      // payload.base is the symbolic base (e.g. "origin/develop"), not a sha.
      // Resolve the real base sha from the executor clone: the tip's parent is
      // the submitted base for these one-commit fixtures (baseSha from init).
      const baseSha = (git(clone, ['rev-parse', 'HEAD~1']).stdout || '').trim();
      const base = /^[0-9a-f]{40}$/.test(baseSha) ? baseSha : null;
      const bundlePath = w.bundle;
      let bundleOk = false;
      // git bundle create needs a NAMED ref as the positive ref — a bare sha
      // fails with "Refusing to create empty bundle". Point a throwaway ref
      // at the tip, bundle from it, then delete exactly it.
      const tipRef = 'refs/offload-bundle/' + head;
      git(clone, ['update-ref', tipRef, head]);
      const mkBundle = (out, args) => {
        git(clone, ['bundle', 'create', out, ...args]);
        return fs.existsSync(out) && fs.statSync(out).size > 0;
      };
      if (base && mkBundle(bundlePath, [tipRef, '^' + base])) {
        bundleOk = true;
        // bundle_mismatch serves a valid bundle for the BASE commit instead.
        if (mode === 'bundle_mismatch') {
          const baseRef = 'refs/offload-bundle/' + base;
          git(clone, ['update-ref', baseRef, base]);
          mkBundle(w.bundle.replace(/\.bundle$/, '-base.bundle'), [baseRef]);
          git(clone, ['update-ref', '-d', baseRef]);
        }
      } else if (mkBundle(bundlePath, [tipRef])) {
        bundleOk = true;
      }
      git(clone, ['update-ref', '-d', tipRef]);
      if (!bundleOk) {
        // A bundle-mode executor that cannot create the bundle is a broken
        // fixture, not a refusal — surface it loudly instead of falling back
        // to the legacy origin fetch.
        process.stderr.write('executor bundle fixture failed: bundle create produced no file\\n');
        process.exit(9);
      }
      let bundleRef = 'c'.repeat(64);
      try { bundleRef = require('crypto').createHash('sha256').update(fs.readFileSync(bundlePath)).digest('hex'); } catch { /* keep fallback */ }
      log('bundle ' + bundlePath + ' ref=' + bundleRef);
      doc.offload_bundle = { ref: bundleRef, commit: head, base: base || null };
    }
    fs.writeFileSync(w.result, JSON.stringify(doc));
    log((legacyIntake ? 'task update ' : 'task comment ') + taskId + ' ' + fs.readFileSync(w.receiptLine, 'utf8'));
    if (!splitReceipt && showRefAfterSuccess === null) {
      log('task comment ' + taskId + ' [offload:json] ' + 'a'.repeat(64));
      fs.writeFileSync(w.ref, 'a'.repeat(64));
    }
  } else {
    log((legacyIntake ? 'task update ' : 'task comment ') + taskId + ' ' + fs.readFileSync(w.receiptLine, 'utf8'));
  }
  if (stderrNoise) {
    // A diagnostic ULID on stderr must never be taken as the created task id.
    process.stderr.write('warn: diagnostic 01M0FF40ADTESTTASK0000000B extra\\n');
  }
  process.stdout.write(JSON.stringify({ ok: true, message_id: taskId }) + '\\n');
  process.exit(0);
}
// Negative control (red): the REAL fleet CLI has no 'task create' subcommand — it prints
// its usage line and exits non-zero. The stub answers the removed verb exactly so, which
// makes a rail regression to the old call shape fail the send here (and the send-verb
// test asserts the log never contains it).
if (args[0] === 'task' && args[1] === 'create') {
  log('task create ' + args.slice(2).join(' '));
  process.stdout.write('usage: fleet task list\\n');
  process.stderr.write('error: unknown command "task create"\\n');
  process.exit(2);
}
if (args[0] === 'task' && args[1] === 'update') {
  log('task update ' + args.slice(2).join(' '));
  process.exit(0);
}
if (args[0] === 'task' && args[1] === 'comment') {
  log('task comment ' + args.slice(2).join(' '));
  process.exit(0);
}
// The run-record write (offload_run_record in the rail): fleet task progress <original_id>
// running "[run-record] engine=... run=... result=... commit=...". Logged like every other
// verb so a test can count the writes. (No backticks here: this comment sits INSIDE the
// template literal that generates the stub, and a backtick would close it.)
if (args[0] === 'task' && args[1] === 'progress') {
  log('task progress ' + args.slice(2).join(' '));
  process.exit(0);
}
if (args[0] === 'task' && args[1] === 'accept') {
  log('task accept ' + args[2]);
  if (legacyIntake || !fs.existsSync(w.ref)) { process.stderr.write('refused: not_result_reported\\n'); process.exit(1); }
  fs.writeFileSync(w.ref + '.accepted', '');
  process.exit(0);
}
// The execution-channel close fallback (offload_close_child in the rail): when accept is
// refused — the child never reported a result, so the result_reported state was never
// reached — the close falls back to reject --abandon. Default: success (rc 0), logged like
// every other verb. The rejectFails flag forces the failure the fail-soft warning asserts.
if (args[0] === 'task' && args[1] === 'reject') {
  log('task reject ' + args.slice(2).join(' '));
  if (${JSON.stringify(opts.rejectFails === true)}) { process.stderr.write('refused: hub unreachable\\n'); process.exit(1); }
  process.exit(0);
}
if (args[0] === 'task' && args[1] === 'show') {
  log('task show ' + args.slice(2).join(' '));
  const taskId = args[2];
  let showN = 0;
  try { showN = Number(fs.readFileSync(w.showCountFile, 'utf8')) || 0; } catch { showN = 0; }
  showN += 1;
  fs.writeFileSync(w.showCountFile, String(showN));
  if (showHangFirst && showN === 1) {
    // First read hangs: the wait timeout must kill it and count one failure.
    // Sleep 30s (well past the 1s read cap in this test) and exit 0 with no
    // output when it finally wakes: the only way the wait recovers is the
    // per-read cap killing it, so dropping the cap would stall the whole
    // dispatch for 30s and break the elapsed assertion below.
    setTimeout(() => process.exit(0), 30000);
    return;
  }
  if (showSilentFails) {
    // Silent read failure: no stdout, no stderr, non-zero rc (the shape a
    // timeout-killed read leaves). OFFLOAD_WAIT_ERROR must be filled from
    // the exit code, never left empty for ctl_gate to misread as a verdict.
    process.exit(124);
  }
  if (showFailPattern) {
    const shouldFail = showFailPattern[(showN - 1) % showFailPattern.length] === 'F';
    if (shouldFail) {
      process.stderr.write('fleet: task show: hub unreachable\\n');
      process.exit(1);
    }
  } else if (showFails) {
    // The read fails on stderr, like a hub error — the ctl must stop after
    // 3 consecutive failures, never retry forever.
    process.stderr.write('fleet: task show: hub unreachable\\n');
    process.exit(1);
  }
  let progressText = '';
  const receipt = fs.existsSync(w.receiptLine) ? fs.readFileSync(w.receiptLine, 'utf8') : '';
  if (legacyIntake) progressText = receipt;
  let state = 'running';
  if (fs.existsSync(w.stateFile)) state = fs.readFileSync(w.stateFile, 'utf8').trim() || 'running';
  if (splitReceipt) {
    // Hold the [offload:json] comment until the second poll read.
    let n = 0;
    try { n = Number(fs.readFileSync(w.showSplitCountFile, 'utf8')) || 0; } catch { n = 0; }
    n += 1;
    fs.writeFileSync(w.showSplitCountFile, String(n));
    if (n >= 2 && !fs.existsSync(w.ref)) {
      log('task comment ' + taskId + ' [offload:json] ' + 'a'.repeat(64));
      fs.writeFileSync(w.ref, 'a'.repeat(64));
    }
  }
  const comments = [];
  if (showRefAfterSuccess !== null) {
    let successN = 0;
    try { successN = Number(fs.readFileSync(w.showSuccessCountFile, 'utf8')) || 0; } catch { successN = 0; }
    successN += 1;
    fs.writeFileSync(w.showSuccessCountFile, String(successN));
    if (successN >= showRefAfterSuccess && !fs.existsSync(w.ref)) {
      log('task comment ' + taskId + ' [offload:json] ' + 'a'.repeat(64));
      fs.writeFileSync(w.ref, 'a'.repeat(64));
    }
  }
  if (reasonComment) comments.push({ [commentField]: reasonComment });
  if (receipt && !legacyIntake) comments.push({ [commentField]: receipt });
  if (!legacyIntake && state === 'running') progressText = 'offload-intake: 已接單';
  if (!legacyIntake && fs.existsSync(w.ref)) {
    state = fs.existsSync(w.ref + '.accepted') ? 'done' : 'result_reported';
    progressText = 'offload-intake: 已回報\\n[stage:review/auto]';
  }
  if (fs.existsSync(w.ref)) comments.push({ [commentField]: '[offload:json] ' + fs.readFileSync(w.ref, 'utf8').trim() });
  // The task body in the real format: title, blank line, one JSON line, and
  // the Fleet-Task trailer fleet appends on creation. stdout is prefixed
  // with two warning lines — the ctl must parse from the first '{'.
  const text = 'hetero offload: feat/offload\\n\\n' + JSON.stringify({ schema: 1, kind: 'hetero_dispatch' }) + '\\nFleet-Task: ' + taskId + ' (put this line as a git trailer on commits for this task)';
  if (stderrNoise) process.stderr.write('warn: task show diagnostic {not json\\n');
  process.stdout.write('warn: fleet hub sync lag\\n');
  process.stdout.write('warn: fleet: reconnecting courier\\n');
  process.stdout.write(JSON.stringify({
    task_id: taskId,
    state: state,
    title: 'hetero offload: feat/offload',
    body: text,
    progress: progressText,
    comments: comments,
  }) + '\\n');
  process.exit(0);
}
if (args[0] === 'watch') {
  log('watch ' + args.slice(1).join(' '));
  // The real fleet watch only accepts --pid, --until-file or --until. A
  // --task without one of those is rejected exactly like the real CLI.
  const hasSelector = args.includes('--pid') || args.includes('--until-file') || args.includes('--until');
  if (!hasSelector) {
    process.stderr.write('fleet: error: one of --pid, --until-file, --until is required\\n');
    process.exit(2);
  }
  process.exit(0);
}
if (args[0] === 'upload') {
  log('upload ' + args.slice(2).join(' '));
  // The real fleet upload returns the blob sha256 as ref (skills/fleet-usage/SKILL.md).
  // The stub derives it from the uploaded file (args[1]: args[0] is 'upload', args[2] is
  // '--summary') so the ref is a real sha256 — the rail's large-brief path pins the ref
  // to one (style: fleet-tools-regress.js).
  const upPath = args[1];
  let ref = 'b'.repeat(64);
  try { ref = require('crypto').createHash('sha256').update(fs.readFileSync(upPath)).digest('hex'); } catch { /* keep the fallback */ }
  process.stdout.write(ref + '\\n');
  process.exit(0);
}
if (args[0] === 'fetch') {
  log('fetch ' + args.slice(2).join(' '));
  const dest = args[2];
  // Real-CLI contract (pinned against the real fleet fetch CLI by the contract test
  // below): an EXISTING destination is refused before any connection unless
  // --overwrite. The ctl must therefore never fetch onto a pre-created file.
  if (fs.existsSync(dest) && !args.includes('--overwrite')) {
    process.stderr.write('fleet fetch: refused: exists (the output file exists; pass --overwrite to replace it)\\n');
    process.exit(1);
  }
  // The ctl fetches the result artifact FIRST (args[1] is the artifact ref,
  // 'a'.repeat(64)) and only later the bundle ref. Serve the result for the
  // artifact ref; bundle refs are the sha256 of the uploaded bundle.
  if (mode === 'fetch_result_fails' && args[1] === 'a'.repeat(64)) {
    process.stderr.write('fleet fetch: refused: blob_not_found\\n');
    process.exit(1);
  }
  if (fs.existsSync(w.result) && args[1] === 'a'.repeat(64)) {
    fs.copyFileSync(w.result, dest);
    process.exit(0);
  }
  // bundle_upload_fail: the fleet upload was rejected, so the ctl must refuse
  // on the bundle fetch — serve nothing.
  if (mode === 'bundle_upload_fail') {
    process.stderr.write('fleet: upload failed: blob rejected\\n');
    process.exit(1);
  }
  // bundle mode: serve the exact bytes the executor uploaded.
  if (mode === 'bundle' && fs.existsSync(w.bundle)) {
    fs.copyFileSync(w.bundle, dest);
    process.exit(0);
  }
  if (mode === 'bundle_bad' && fs.existsSync(w.bundle)) {
    // Corrupt the bundle before serving it (negative control): the ctl verify
    // must refuse, never report committed.
    fs.writeFileSync(dest, 'corrupted bundle bytes\\n');
    process.exit(0);
  }
  if (mode === 'bundle_mismatch' && fs.existsSync(w.bundle)) {
    // Serve a VALID bundle, but for a different commit (the base, not the
    // receipt sha): verify passes, the fetch lands a different head — the ctl
    // must refuse on the head != receipt sha check.
    const baseBundle = w.bundle.replace(/\.bundle$/, '-base.bundle');
    if (fs.existsSync(baseBundle)) { fs.copyFileSync(baseBundle, dest); process.exit(0); }
  }
  if (fs.existsSync(w.result)) {
    fs.copyFileSync(w.result, dest);
    process.exit(0);
  }
  process.exit(1);
}
if (digestLock && args[0] === 'lock') {
  // The hub's lock table, one file: acquire writes the row, release drops it.
  log('lock ' + args.slice(1).join(' '));
  if (args[1] === 'acquire') { fs.writeFileSync(w.lockRow, args[2]); process.stdout.write('acquired: ' + args[2] + '\\n'); }
  if (args[1] === 'list' && fs.existsSync(w.lockRow)) {
    process.stdout.write(JSON.stringify([{ name: fs.readFileSync(w.lockRow, 'utf8'), state: 'ACTIVE', mine: true, holder: 'build' }]) + '\\n');
  }
  if (args[1] === 'release') { fs.rmSync(w.lockRow, { force: true }); process.stdout.write('released: ' + args[2] + '\\n'); }
  process.exit(0);
}
if (args[0] === 'whoami') {
  log('whoami ' + args.slice(1).join(' '));
  process.stdout.write(JSON.stringify({ address: 'testns/build/lane--claude', courier: 'build' }) + '\\n');
  process.exit(0);
}
log('unknown ' + args.join(' '));
process.exit(0);
`;
}

function setupFixture(dir, opts = {}) {
  const { env, bin } = railEnv(dir, opts);
  const { mainRepo, cloneRepo, originDir, baseSha } = initMainAndClone(dir, env);
  const w = {
    dir,
    origin: originDir,
    mainRepo,
    cloneRepo,
    baseSha,
    calls: path.join(dir, 'fleet-calls.log'),
    payload: path.join(dir, 'payload.json'),
    text: path.join(dir, 'task-text.txt'),
    stdin: path.join(dir, 'task-stdin.txt'),
    result: path.join(dir, 'result.json'),
    ref: path.join(dir, 'ref.txt'),
    head: path.join(dir, 'head.txt'),
    receiptLine: path.join(dir, 'receipt-line.txt'),
    stateFile: path.join(dir, 'task-state.txt'),
    showCountFile: path.join(dir, 'task-show-count.txt'),
    showSplitCountFile: path.join(dir, 'task-show-split-count.txt'),
    showSuccessCountFile: path.join(dir, 'task-show-success-count.txt'),
    bundle: path.join(dir, 'candidate.bundle'),
    lockRow: path.join(dir, 'digest-lock-row.txt'),
  };
  // Push-counting pre-receive hook on the bare origin: the bundle path must
  // never push, and a push-then-delete would leave no ref behind — only this
  // count catches it. The hook lives on the fixture origin only.
  if (opts.preReceiveCount) {
    const hook = path.join(originDir, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nprintf "1\\n" >> "' + path.join(dir, 'push-count') + '"\nexit 0\n', { mode: 0o755 });
  }
  const binDir = path.join(dir, 'bin');
  const fleetBin = path.join(binDir, 'fleet');
  fs.writeFileSync(fleetBin, executorScript(w, opts), { mode: 0o755 });
  // BOTH names, both priorities: the rail resolves the fleet CLI through
  // AUTOPILOT_FLEET_BIN (higher priority) with FLEET_BIN as the fallback. Setting only
  // FLEET_BIN leaves an ambient AUTOPILOT_FLEET_BIN override in the environment free to
  // send test tasks through a REAL fleet executable — the fixture must own both.
  env.FLEET_BIN = fleetBin;
  env.AUTOPILOT_FLEET_BIN = fleetBin;
  return { env, bin, w, mainRepo, cloneRepo, originDir, baseSha, fleetBin };
}

function dispatch(cwd, env, branch, opts = {}) {
  const prompt = path.join(opts.promptDir || path.dirname(cwd), `prompt-${branch.replace(/[^A-Za-z0-9_-]/g, '_')}.txt`);
  const brief = opts.brief || 'Make a small clean update.\n';
  fs.writeFileSync(prompt, brief);
  const args = [
    opts.railPath || HETERO,
  ];
  // A strict-contract fixture names its own seat (the contract pins model/runner and
  // the checker refuses a caller --model that disagrees); the default fixture keeps
  // the grok pin.
  if (opts.strictContract) {
    // The contract pins the seat (checker resolved_engine.model = gpt-5.3-codex-spark,
    // role implementer); a caller-supplied --model/--runner must agree or the strict
    // preflight refuses before the offload decision.
    args.push('--runner', 'codex', '--model', 'gpt-5.3-codex-spark', '--pin-reason', 'test fixture');
  } else if (opts.modelOnly) {
    // A bare model name: no --runner, no --endpoint. The rail has to pick the seat.
    args.push('--pin-reason', 'test fixture', '--model', opts.modelOnly);
  } else if (opts.noEngine) {
    // No engine flags at all: the rail's own selection logic picks the seat, and the
    // offload payload must carry runner/model as null (the executor picks its own).
    args.push('--pin-reason', 'test fixture');
  } else {
    args.push('--runner', opts.runner || 'grok', '--pin-reason', 'test fixture', '--model', opts.model || 'grok-4.5');
  }
  if (opts.endpoint) args.push('--endpoint', opts.endpoint);
  if (opts.base) args.push('--base', opts.base);
  args.push(
    '--prompt-file', prompt,
    '--branch', branch,
    '--effort', 'low',
    '--timeout', '15s',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
  );
  if (opts.repoRoot) args.push('--repo-root', opts.repoRoot);
  if (opts.publishBranch) args.push('--publish-branch', opts.publishBranch);
  if (opts.fleetTask) args.push('--fleet-task', opts.fleetTask);
  if (opts.strictContract && opts.contractFile) {
    args.push('--strict-contract', '--contract-file', opts.contractFile);
  }
  if (opts.runId) args.push('--run-id', opts.runId);
  if (opts.timeout) {
    const idx = args.indexOf('--timeout');
    if (idx >= 0) args[idx + 1] = opts.timeout;
  }
  const res = cp.spawnSync('bash', args, {
    encoding: 'utf8',
    cwd,
    timeout: opts.spawnTimeout || 90000,
    // autoPublish: the entry-owned auto-push flag (Fleet-Task 01MATM9N9QED9CK59VGQ7T1CK0).
    // dispatch.js spawns the rail with this; a fixture that sets it exercises the auto path
    // WITHOUT passing --publish-branch (which would own the push and refuse on failure).
    env: opts.autoPublish ? { ...env, AUTOPILOT_ENTRY_AUTO_PUBLISH: '1' } : env,
  });
  let parsed = null;
  const stdoutLines = (res.stdout || '').trim().split('\n').filter(Boolean);
  for (let i = stdoutLines.length - 1; i >= 0; i--) {
    try { parsed = JSON.parse(stdoutLines[i]); break; } catch { /* scan upward */ }
  }
  return { res, parsed };
}

function countLines(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; }
}

// (a) happy path: target set → payload received with the expected fields, no new
// .claude/worktrees dirs on the caller, the branch fetches back from the bare origin
// with head == the receipt sha, fleet fetch returns the complete result JSON, and the
// output carries every frozen-contract field plus the appended offload block.
test('offload happy path: payload received, no local worktree, head==receipt sha, offload block appended', { timeout: 90000 }, () => {
  const dir = mk('offload-ok-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w, cloneRepo } = fx;

  const wtDir = path.join(cloneRepo, '.claude', 'worktrees');
  const worktreesBefore = fs.existsSync(wtDir) ? fs.readdirSync(wtDir).length : 0;

  // The prompt file dispatch() writes lives next to the clone (opts.promptDir unset):
  // read it back for the exact inline-brief equality assertion below.
  const promptPath = path.join(path.dirname(cloneRepo), 'prompt-feat_offload-ok.txt');
  // What the dispatch entry reads to know the work is not in a local worktree.
  const stateFile = path.join(dir, 'entry.state');
  env.AUTOPILOT_ENTRY_STATE_FILE = stateFile;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-ok');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);

  // Frozen contract fields present.
  for (const k of ['status', 'runner', 'model', 'branch', 'base', 'commit', 'files_changed', 'insertions', 'deletions', 'error']) {
    assert.ok(k in parsed, `missing frozen field ${k}\n${combined}`);
  }
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : 'missing', 'offloaded\n', combined);
  assert.strictEqual(parsed.branch, 'feat/offload-ok', combined);
  assert.match(String(parsed.commit || ''), /^[0-9a-f]{40}$/, combined);

  // The offload provenance block is appended (KR3: existing fields never removed).
  assert.ok(parsed.offload && typeof parsed.offload === 'object', `missing offload block\n${combined}`);
  assert.strictEqual(parsed.offload.target, 'ns/build/courier', combined);
  assert.strictEqual(parsed.offload.source, 'env', combined);
  assert.match(String(parsed.offload.task || ''), /^[0-9A-HJKMNP-TV-Z]{26}$/, combined);
  assert.strictEqual(parsed.offload.receipt_status, 'committed', combined);
  assert.match(String(parsed.offload.receipt_sha || ''), /^[0-9a-f]{40}$/, combined);
  assert.match(String(parsed.offload.artifact_ref || ''), /^[0-9a-f]{64}$/, combined);
  // receipt sha == fetched head == the commit reported.
  assert.strictEqual(parsed.offload.receipt_sha, parsed.commit, combined);
  // MUST-FIX offload-skipped-sync-field: omitting --repo-root still stamps
  // repo_root_branch (null-on-skip). The happy-path artifact must carry the field.
  assert.ok('repo_root_branch' in parsed, `omitting --repo-root must still stamp repo_root_branch\n${combined}`);
  assert.strictEqual(parsed.repo_root_branch, null, combined);

  // Local re-derivation of the stats: the executor reported 1 file / 1 insertion, and
  // the local re-derivation over the fetched commit must match (invariant 2).
  assert.strictEqual(parsed.files_changed, 1, combined);
  assert.strictEqual(parsed.insertions, 1, combined);
  assert.strictEqual(parsed.deletions, 0, combined);

  // The branch is fetchable on the caller and its head equals the receipt sha.
  const head = git(cloneRepo, ['rev-parse', 'refs/remotes/origin/feat/offload-ok'], env);
  assert.strictEqual(head, parsed.commit, combined);

  // No new .claude/worktrees dirs on the caller (KR1: the offload decision precedes placement).
  const worktreesAfter = fs.existsSync(wtDir) ? fs.readdirSync(wtDir).length : 0;
  assert.strictEqual(worktreesAfter, worktreesBefore, 'caller created worktree dirs on the offload path');

  // The payload the stub received carries the contract fields.
  assert.ok(fs.existsSync(w.payload), 'payload file was not written');
  const payload = JSON.parse(fs.readFileSync(w.payload, 'utf8'));
  assert.strictEqual(payload.schema, 1);
  assert.strictEqual(payload.kind, 'hetero_dispatch');
  assert.strictEqual(payload.branch, 'feat/offload-ok');
  assert.strictEqual(payload.runner, 'grok');
  assert.strictEqual(payload.model, 'grok-4.5');
  assert.strictEqual(payload.effort, 'low');
  assert.ok(payload.base_sha, 'payload.base_sha must be set');
  assert.ok(payload.timeouts && typeof payload.timeouts === 'object', 'payload.timeouts missing');
  assert.ok(typeof payload.wall_seconds === 'number', 'payload.wall_seconds must be a number');
  // EXACT inline brief equality: command substitution used to strip the trailing newline
  // from the prompt file, so the builder now reads the file inside Node. Assert the byte
  // for byte — a lost newline fails here, not silently on the executor.
  assert.strictEqual(typeof payload.brief, 'string', 'payload.brief must be inline for a small brief');
  const briefOnDisk = fs.readFileSync(promptPath, 'utf8');
  assert.strictEqual(payload.brief, briefOnDisk,
    `payload.brief must equal the prompt file byte-for-byte (trailing newline included)\ngot: ${JSON.stringify(payload.brief)}`);
  // Absent means no upload happened. The payload is built with a `null` STRING literal for
  // unset members ("null" !== null), which the fleet parser on the real path would reject —
  // so the stub rejects it here too instead of letting the test pass on a wire-incompatible payload.
  assert.ok(payload.brief_ref === null || payload.brief_ref === undefined,
    'a small brief must not carry a brief_ref (got the string "null" on the wire)', JSON.stringify(payload.brief_ref));
});

// (b) ordering: the executor's terminal receipt line is published BEFORE the
// [offload:json] ref comment. The stub records call order; assert the receipt line
// precedes the comment on the task.
test('offload base not on origin: refused before any task is created; pushing it lets the same dispatch through', { timeout: 90000 }, () => {
  const dir = mk('offload-base-unpushed-');
  const { env, cloneRepo } = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  fs.writeFileSync(path.join(cloneRepo, 'local-only.txt'), 'not pushed\n');
  git(cloneRepo, ['add', 'local-only.txt'], env);
  git(cloneRepo, ['commit', '-q', '-m', 'local only'], env);
  const base = git(cloneRepo, ['rev-parse', 'HEAD'], env);
  const first = dispatch(cloneRepo, env, 'feat/offload-unpushed', { base });
  const out = `${first.res.stdout || ''}\n${first.res.stderr || ''}`;
  assert.strictEqual(first.res.status, 3, out);
  assert.match(out, /offload_base_not_pushed/);
  const log = path.join(dir, 'fleet-calls.log');
  assert.ok(!fs.existsSync(log) || !/^dispatch /m.test(fs.readFileSync(log, 'utf8')), 'no task may be created');
  git(cloneRepo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop'], env);
  const second = dispatch(cloneRepo, env, 'feat/offload-unpushed', { base });
  assert.strictEqual(second.res.status, 0, `${second.res.stdout}\n${second.res.stderr}`);
});

test('offload base unverifiable: a failing fetch is refused with the git error, not as an unpushed base', { timeout: 90000 }, () => {
  const dir = mk('offload-base-fetchfail-');
  const { env, cloneRepo } = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  fs.writeFileSync(path.join(cloneRepo, 'local-only.txt'), 'not pushed\n');
  git(cloneRepo, ['add', 'local-only.txt'], env);
  git(cloneRepo, ['commit', '-q', '-m', 'local only'], env);
  git(cloneRepo, ['remote', 'set-url', 'origin', path.join(dir, 'gone.git')], env);
  const { res } = dispatch(cloneRepo, env, 'feat/offload-fetchfail');
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 3, out);
  assert.match(out, /offload_base_fetch_failed/);
  assert.match(out, /gone\.git/);
});

test('offload base check asks origin as it is now: a deleted branch does not count, an untracked one does, no origin refuses', { timeout: 120000 }, () => {
  const dir = mk('offload-base-current-');
  const { env, cloneRepo } = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  fs.writeFileSync(path.join(cloneRepo, 'side.txt'), 'side\n');
  git(cloneRepo, ['add', 'side.txt'], env);
  git(cloneRepo, ['commit', '-q', '-m', 'side'], env);
  const base = git(cloneRepo, ['rev-parse', 'HEAD'], env);
  git(cloneRepo, ['push', '-q', 'origin', 'HEAD:refs/heads/side'], env);
  // only develop is tracked, as in a single-branch clone
  git(cloneRepo, ['config', 'remote.origin.fetch', '+refs/heads/develop:refs/remotes/origin/develop'], env);
  git(cloneRepo, ['update-ref', '-d', 'refs/remotes/origin/side'], env, { allowFail: true });
  const onSide = dispatch(cloneRepo, env, 'feat/offload-side', { base });
  // the fake executor works from develop, so only the pre-dispatch check is asserted here
  assert.match(onSide.res.stderr, /offload: dispatched to /, `${onSide.res.stdout}\n${onSide.res.stderr}`);
  git(cloneRepo, ['update-ref', 'refs/remotes/origin/side', base], env);
  git(path.join(dir, 'origin.git'), ['update-ref', '-d', 'refs/heads/side'], env);
  const gone = dispatch(cloneRepo, env, 'feat/offload-gone', { base });
  assert.match(`${gone.res.stdout}\n${gone.res.stderr}`, /offload_base_not_pushed/);
  git(cloneRepo, ['remote', 'remove', 'origin'], env);
  const none = dispatch(cloneRepo, env, 'feat/offload-noorigin', { base });
  assert.strictEqual(none.res.status, 3, `${none.res.stdout}\n${none.res.stderr}`);
  assert.match(`${none.res.stdout}\n${none.res.stderr}`, /offload_base_remote_unverifiable/);
});

test('offload base fetch error: userinfo is removed up to the last @', { timeout: 90000 }, () => {
  const dir = mk('offload-base-redact-');
  const { env, cloneRepo } = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const real = cp.spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8', env }).stdout.trim();
  const shim = path.join(dir, 'git-shim');
  fs.mkdirSync(shim);
  fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\ncase "$*" in *offload-base-check*) echo "fatal: unable to access 'https://user:pa@ss@example.com/repo?sig=qqzz'" >&2; exit 128 ;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
  const { res } = dispatch(cloneRepo, { ...env, PATH: `${shim}:${env.PATH}` }, 'feat/offload-redact');
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.match(out, /offload_base_fetch_failed.*https:\/\/example\.com\/repo/);
  assert.doesNotMatch(out, /ss@example|user:pa|qqzz/);
});

test('offload ordering: terminal receipt line precedes the [offload:json] comment', { timeout: 90000 }, () => {
  const dir = mk('offload-order-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w, cloneRepo } = fx;

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-order');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);

  // The stub logged the executor's task-side writes in order.
  const calls = fs.readFileSync(w.calls, 'utf8');
  const updateIdx = calls.search(/^task comment \S+ \[dispatch:/m);
  const commentIdx = calls.search(/^task comment \S+ \[offload:json\]/m);
  assert.ok(updateIdx >= 0, `no terminal line recorded\n${calls}`);
  assert.ok(commentIdx >= 0, `no task comment ([offload:json]) recorded\n${calls}`);
  assert.ok(updateIdx < commentIdx, `terminal line must precede the [offload:json] comment\n${calls}`);

  // The terminal line itself carries this round's receipt sha. (The stub logs the executor-side
  // writes prefixed with the fleet call it mirrors — "task comment <id> <line>"; strip that prefix before asserting on the line itself.)
  const line = calls.slice(updateIdx).split('\n')[0].replace(/^task comment \S+ /, '');
  assert.match(line, /^\[dispatch:implementer\] /, combined);
  assert.match(line, /sha=[0-9a-f]{40}/, combined);
});

// ── the run-record on the ORIGINAL task (stopgap B, Fleet-Task 01MB00HT0CS4ETQY28QCA86QNG) ──
// The a-代跑 result used to live only on the CHILD task, which is the executor channel:
// scripts/offload-intake.js reads `fleet task show <child>` and answers there, so the
// dispatch itself stays. What was missing is the record on the ticket the run was ORDERED
// from. Two cases: bound → exactly one `task progress <original> running "[run-record] ..."`
// carrying engine/run/result/commit and the offload still completing; unbound → no such
// call at all and one reason line on stderr (a silent skip is how a record gets lost).
//
// Negative control: deleting the offload_run_record call in offload_run turns the first
// test red on the missing call, and the second test's reason line with it.
const RR_TICKET = '01M0FF40ADTESTTASK0000000R';

test('offload run-record: a bound original task receives exactly one task_progress record and the run still completes', { timeout: 90000 }, () => {
  const dir = mk('offload-runrecord-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', pollInterval: 1 });
  const { env, w, cloneRepo } = fx;
  // Named here, never searched for: the runner of this suite may export its own directory.
  env.AUTOPILOT_TICKET_LOCK_DIR = path.join(dir, 'ticket-locks');

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-runrecord', { fleetTask: RR_TICKET });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  // The record is ADDITIVE: the run itself must still complete exactly as before.
  assert.strictEqual(res.status, 0, `the record must not change the exit code\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.match(String(parsed.commit || ''), /^[0-9a-f]{40}$/, combined);

  const calls = fs.readFileSync(w.calls, 'utf8');
  const records = calls.split('\n').filter((l) => l.startsWith(`task progress ${RR_TICKET} `));
  assert.strictEqual(records.length, 1, `exactly ONE run-record on ${RR_TICKET} is expected\n${calls}`);
  const note = records[0].replace(/^task progress \S+ running /, '');
  assert.match(note, /^\[run-record\] /, `the record must carry the [run-record] marker\n${note}`);
  // engine / run / result / commit, in that order, one line, no embedded newline.
  assert.match(note, /engine=grok\/grok-4\.5/, `the record must name the engine\n${note}`);
  assert.match(note, / run=\S+ /, `the record must name the run\n${note}`);
  assert.match(note, / result=committed /, `the record must carry the receipt status\n${note}`);
  // The commit sha is 40 hex and fleet refuses any write carrying a 32+ hex run
  // (secret_detected / long_hex_run), so the record carries the shortHex cut — the same
  // 16 chars lib/fleet-task.js sends for every other sha it writes.
  assert.match(note, new RegExp(` commit=${parsed.commit.slice(0, 16)}( |$)`),
    `the record must carry this round's commit sha\n${note}`);
  assert.doesNotMatch(note, /[0-9a-fA-F]{32,}/, `the record must carry no 32+ hex run (fleet would refuse it)\n${note}`);
  assert.ok(!note.includes('\n'), `the record is one line\n${JSON.stringify(note)}`);
  // The child stays the executor channel: it is still answered on, and it is NOT where the
  // record went (the record names the ORIGINAL id, the child id is a different ULID).
  const childId = String((parsed.offload || {}).task || '');
  assert.ok(childId && childId !== RR_TICKET, `the executor child must be its own task\n${combined}`);
  assert.ok(calls.includes(`task comment ${childId} [dispatch:`), `the child must still carry the receipt\n${calls}`);
  // One stderr line says where the record went and why the child is still there.
  assert.match(res.stderr || '', /run-record: wrote task_progress on original task 01M0FF40ADTESTTASK0000000R/, combined);
  assert.match(res.stderr || '', /child task .* kept as executor channel/, combined);
});

test('offload run-record (unbound): no original task means no record and one reason line on stderr', { timeout: 90000 }, () => {
  const dir = mk('offload-runrecord-unbound-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', pollInterval: 1 });
  const { env, w, cloneRepo } = fx;
  // No --fleet-task and no AUTOPILOT_FLEET_TASK: the rail resolves an EMPTY original task.
  delete env.AUTOPILOT_FLEET_TASK;
  delete env.AUTOPILOT_UPSTREAM_TASK_ID;

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-runrecord-unbound');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `the unbound path is not a failure\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);

  const calls = fs.readFileSync(w.calls, 'utf8');
  assert.ok(!/^task progress /m.test(calls), `no task may receive a run-record when no original task is bound\n${calls}`);
  // The reason is ON stderr: a skipped record has to be visible, never silent.
  assert.match(res.stderr || '', /run-record: no original task found \(HETERO_FLEET_TASK_ID unset\); offload result not recorded on a task/, combined);
});

// The record write is FAIL-SOFT by contract: a fleet that refuses it must not change the
// caller's exit code, its result JSON, or TIP_VERIFY_RESULT_JSON. Driven through the real
// rail with a fleet stub that refuses ONLY `task progress` — the refusal has to actually
// fire, or the test proves nothing (a note that never trips the scan would pass either way).
test('offload run-record is fail-soft: a refused record write leaves the run and its result untouched', { timeout: 90000 }, () => {
  const dir = mk('offload-runrecord-refused-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', pollInterval: 1 });
  const { env, cloneRepo, fleetBin } = fx;
  env.AUTOPILOT_TICKET_LOCK_DIR = path.join(dir, 'ticket-locks');
  // Every call is recorded, then delegated to the fixture stub — replacing the stub
  // outright would make the rail answer precondition_failed before it reaches the record.
  const fleetLog = path.join(dir, 'fleet-rec.log');
  const fleetFixture = path.join(dir, 'fleet-fixture.sh');
  fs.copyFileSync(fleetBin, fleetFixture);
  fs.writeFileSync(fleetBin, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${fleetLog}"
if [ "$1 $2" = "task progress" ]; then
  printf "refused: secret_detected: matched credential pattern 'long_hex_run'\\n" >&2
  exit 1
fi
exec node "${fleetFixture}" "$@"
`, { mode: 0o755 });

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-runrecord-refused', { fleetTask: RR_TICKET });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  // A refused record is a LOGGING GAP, never a lost run: same exit, same committed result,
  // same sha as the healthy fixture above.
  assert.strictEqual(res.status, 0, `a refused record must not change the exit code\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.match(String(parsed.commit || ''), /^[0-9a-f]{40}$/, combined);
  // The attempt was made and the failure is visible — swallowed, not silent.
  const log = fs.existsSync(fleetLog) ? fs.readFileSync(fleetLog, 'utf8') : '';
  assert.ok(log.includes(`task progress ${RR_TICKET} running [run-record]`),
    `the run-record must still be ATTEMPTED\n${log}`);
  assert.match(res.stderr || '', /run-record write on task .* failed/, `the refusal must reach stderr\n${combined}`);
  // ...and the "wrote" line must NOT claim success on a refused write.
  assert.doesNotMatch(res.stderr || '', /run-record: wrote task_progress/, combined);
});

// ── the execution-channel child auto-close (r2, Fleet-Task 01MB00HT0CS4ETQY28QCA86QNG) ──
// The --parent offload child (and the --root new ctl-gate child) is a CHANNEL: every terminal
// shape — success, failure, killed, timeout — must end the child and leave ONE result line on
// the ORIGINAL ticket; no output is still a result (commit=-). The success path records and
// closes at its own sites; every post-submission refusal funnels through offload_refuse into
// offload_close_child (record if not already recorded, accept, else reject --abandon).

// (1) the child stopped without committing: the stub child ends in a terminal state with NO
// receipt pair — the ctl refuses offload_remote_failed, and the funnel must (a) write exactly
// one run-record with result=refused:offload_remote_failed and commit=- on the ORIGINAL ticket,
// and (b) close the child: accept is refused (no result was ever reported → not_result_reported)
// so the close falls back to reject --abandon — the log proves the degradation.
test('offload close: a child that stopped without output is closed and the original gets one no-output record', { timeout: 90000 }, () => {
  const dir = mk('offload-close-child-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', terminalState: 'failed', pollInterval: 1 });
  const { env, w, cloneRepo } = fx;
  delete env.AUTOPILOT_FLEET_TASK;
  delete env.AUTOPILOT_UPSTREAM_TASK_ID;
  const started = Date.now();
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-close-child', { fleetTask: RR_TICKET });
  const elapsed = Date.now() - started;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 3, `a terminal child without the receipt pair refuses\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.reason, 'offload_remote_failed', combined);
  assert.ok(elapsed < 30000, `the close must not wait out the bound, elapsed=${elapsed}ms`);

  const calls = fs.readFileSync(w.calls, 'utf8');
  const child = String((parsed.offload || {}).task || '');
  assert.ok(child, `the refusal JSON must name the child channel task\n${combined}`);
  // (a) exactly ONE record on the original ticket: the refused result, commit=- (nothing produced).
  const records = calls.split('\n').filter((l) => l.startsWith(`task progress ${RR_TICKET} `));
  assert.strictEqual(records.length, 1, `the original ticket gets exactly ONE run-record\n${calls}`);
  const note = records[0].replace(/^task progress \S+ running /, '');
  assert.match(note, /^\[run-record\] engine=grok\/grok-4\.5 run=\S+ result=refused:offload_remote_failed commit=-( reason=.*)?$/,
    `the record names the no-output refusal and commit=-\n${note}`);
  // (b) accept was tried FIRST, then the reject --abandon fallback closed the child.
  // (The stub logs `task accept <id>` and `task reject <id> <flags>` — match each exactly.)
  const acceptIdx = calls.search(new RegExp(`^task accept ${child}$`, 'm'));
  const rejectIdx = calls.search(new RegExp(`^task reject ${child} `, 'm'));
  assert.ok(acceptIdx >= 0, `the close must try accept first\n${calls}`);
  assert.ok(rejectIdx >= 0, `accept was refused (no result was ever reported) — the close must fall back to reject --abandon\n${calls}`);
  assert.ok(acceptIdx < rejectIdx, `accept precedes the reject fallback\n${calls}`);
  assert.match(calls.slice(rejectIdx).split('\n')[0], /--abandon/, `the fallback is a reject --abandon\n${calls}`);
});

// (2) the timeout shape: the wait bound expires without the receipt pair (offload_wait_timeout
// refusal). Driving the full rail to its wait bound is untestable (bound = wall + 300s courier
// grace + the remote's tip verify), so the funnel is exercised where the timeout refusal is
// MADE: offload_refuse with the post-submission state, through a fake fleet that refuses accept
// (not_result_reported) and answers reject. The extracted functions are the rail's own (same
// style as the ticket-lock helper tests below): a removed funnel line turns this red.
test('offload close funnel: a wait timeout records commit=- and closes the child accept→reject --abandon', () => {
  const dir = mk('offload-close-timeout-');
  const src = fs.readFileSync(HETERO, 'utf8');
  const extract = (name) => {
    const at = src.indexOf(`\n${name}() {`);
    assert.ok(at >= 0, `the rail carries ${name}`);
    const end = src.indexOf('\n}\n', at);
    assert.ok(end > at, `${name} is a whole function`);
    return src.slice(at + 1, end + 3);
  };
  const fns = ['_offload_record_field', 'offload_fleet_bin', 'offload_capture',
    'offload_run_record', 'offload_close_child', 'offload_refuse'].map(extract).join('\n\n');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const fleetLog = path.join(dir, 'fleet-close.log');
  const fleetBin = path.join(bin, 'fleet');
  fs.writeFileSync(fleetBin, [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> "${fleetLog}"`,
    'case "$1 $2" in',
    '  "task accept") printf \'refused: not_result_reported\\n\' >&2; exit 1 ;;',
    '  "task reject") exit 0 ;;',
    '  "task progress") exit 0 ;;',
    'esac',
    'exit 0',
  ].join('\n'), { mode: 0o755 });
  const script = [
    'set -uo pipefail',
    fns,
    '_flat_json_escape() { printf %s "$1"; }',
    'record_task_fail_line() { :; }',
    'current_runner_name() { printf grok; }',
    'OFFLOAD_PHASE="submitted"',
    'OFFLOAD_TASK_ID="01M0FF40ADTESTTASK0000000A"',
    'OFFLOAD_RECORD_DONE=""',
    'OFFLOAD_CHILD_CLOSED=""',
    'RUNNER="grok"; MODEL="grok-4.5"; BASE=""; BRANCH=""; REPO_ROOT_BRANCH_JSON="null"',
    `HETERO_FLEET_TASK_ID="${RR_TICKET}"`,
    'DISPATCH_RUN_ID="r-close-timeout"',
    'OFFLOAD_TARGET="ns/build/courier"; OFFLOAD_TARGET_SOURCE="env"; IS_PI=0; EFFECTIVE_SKILL_MODE="off"; SKILLS_INJECTED_JSON="[]"',
    'offload_refuse "offload_wait_timeout" "offload task 01M0FF40ADTESTTASK0000000A produced no terminal receipt line within its bound; timeout shape"',
  ].join('\n');
  const scriptFile = path.join(dir, 'funnel.sh');
  fs.writeFileSync(scriptFile, script, { mode: 0o755 });
  const run = cp.spawnSync('bash', [scriptFile], { encoding: 'utf8', env: { ...process.env, AUTOPILOT_FLEET_BIN: fleetBin, FLEET_BIN: fleetBin } });
  // The refusal still exits 3 and prints the refused JSON: the funnel never changes the outcome.
  assert.strictEqual(run.status, 3, `the timeout refusal must still exit 3\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /"status": "refused", "reason": "offload_wait_timeout"/, `the refusal JSON is untouched\n${run.stdout}`);

  const log = fs.readFileSync(fleetLog, 'utf8').split('\n').filter(Boolean);
  // Exactly ONE record on the original ticket: the timeout refusal, commit=-, and it lands
  // BEFORE the close (record-then-close is the funnel's order).
  const records = log.filter((l) => l.startsWith(`task progress ${RR_TICKET} `));
  assert.strictEqual(records.length, 1, `exactly ONE run-record on ${RR_TICKET}\n${log.join('\n')}`);
  assert.match(records[0], new RegExp(`^task progress ${RR_TICKET} running \\[run-record\\] engine=grok/grok-4\\.5 run=r-close-timeout result=refused:offload_wait_timeout commit=-(\\s+reason=.*)?$`),
    `the timeout record carries the refusal and commit=-\n${records[0]}`);
  const acceptIdx = log.findIndex((l) => l === 'task accept 01M0FF40ADTESTTASK0000000A --note dispatch-hetero: offload task 01M0FF40ADTESTTASK0000000A produced no terminal receipt line within its bound; timeout shape');
  const rejectIdx = log.findIndex((l) => l.startsWith('task reject 01M0FF40ADTESTTASK0000000A '));
  assert.ok(acceptIdx > records.length - 1 && acceptIdx >= 0, `accept is tried AFTER the record\n${log.join('\n')}`);
  assert.ok(rejectIdx > acceptIdx, `accept was refused — the close falls back to reject --abandon\n${log.join('\n')}`);
  assert.match(log[rejectIdx], /--abandon/, `the fallback is a reject --abandon\n${log[rejectIdx]}`);
  // One close, one record: no second accept/reject/record after the fallback.
  assert.strictEqual(log.filter((l) => l.startsWith('task reject ')).length, 1, `the child is closed exactly once\n${log.join('\n')}`);
});

// (2b) the timeout shape THROUGH the real wait: offload_wait_for_task with a controlled
// short bound (poll 1s, bound 2s) against a task show that never yields a receipt pair,
// then the offload_run caller pattern (`if ! wait; then offload_refuse offload_wait_timeout`).
// A funnel test that calls offload_refuse directly would still pass if the wait stopped
// invoking it — this one pins the wait → refuse → record + close chain end to end.
test('offload close funnel: a real wait bound expiring records commit=- and closes the child', () => {
  const dir = mk('offload-close-waittimeout-');
  const src = fs.readFileSync(HETERO, 'utf8');
  const extract = (name) => {
    const at = src.indexOf(`\n${name}() {`);
    assert.ok(at >= 0, `the rail carries ${name}`);
    const end = src.indexOf('\n}\n', at);
    assert.ok(end > at, `${name} is a whole function`);
    return src.slice(at + 1, end + 3);
  };
  const fns = ['_offload_record_field', 'offload_fleet_bin', 'offload_capture',
    'offload_poll_seconds', 'offload_read_outer_timeout', 'offload_wait_for_task',
    'offload_run_record', 'offload_close_child', 'offload_refuse'].map(extract).join('\n\n');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const fleetLog = path.join(dir, 'fleet-close.log');
  const fleetBin = path.join(bin, 'fleet');
  fs.writeFileSync(fleetBin, [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> "${fleetLog}"`,
    'case "$1 $2" in',
    '  "task show") printf \'{"task":{"state":"running","comments":[]}}\' ;;',
    '  "task accept") printf \'refused: not_result_reported\\n\' >&2; exit 1 ;;',
    '  "task reject") exit 0 ;;',
    '  "task progress") exit 0 ;;',
    'esac',
    'exit 0',
  ].join('\n'), { mode: 0o755 });
  const script = [
    'set -uo pipefail',
    fns,
    '_flat_json_escape() { printf %s "$1"; }',
    'record_task_fail_line() { :; }',
    'current_runner_name() { printf grok; }',
    'OFFLOAD_PHASE="submitted"',
    'OFFLOAD_TASK_ID="01M0FF40ADTESTTASK0000000B"',
    'OFFLOAD_RECORD_DONE=""',
    'OFFLOAD_CHILD_CLOSED=""',
    'RUNNER="grok"; MODEL="grok-4.5"; BASE=""; BRANCH=""; REPO_ROOT_BRANCH_JSON="null"',
    `HETERO_FLEET_TASK_ID="${RR_TICKET}"`,
    'DISPATCH_RUN_ID="r-close-waittimeout"',
    'OFFLOAD_TARGET="ns/build/courier"; OFFLOAD_TARGET_SOURCE="env"; IS_PI=0; EFFECTIVE_SKILL_MODE="off"; SKILLS_INJECTED_JSON="[]"',
    'if ! offload_wait_for_task "$AUTOPILOT_FLEET_BIN" "01M0FF40ADTESTTASK0000000B" 2 "offload_pair"; then',
    '  offload_refuse "offload_wait_timeout" "offload task 01M0FF40ADTESTTASK0000000B produced no terminal receipt line / [offload:json] ref within its bound (2s); the remote run continues within its own limits"',
    'fi',
  ].join('\n');
  const scriptFile = path.join(dir, 'waittimeout.sh');
  fs.writeFileSync(scriptFile, script, { mode: 0o755 });
  const run = cp.spawnSync('bash', [scriptFile], { encoding: 'utf8', env: { ...process.env, AUTOPILOT_FLEET_BIN: fleetBin, FLEET_BIN: fleetBin, AUTOPILOT_OFFLOAD_POLL_SECONDS: '1', AUTOPILOT_OFFLOAD_READ_TIMEOUT_SECONDS: '5' } });
  assert.strictEqual(run.status, 3, `the wait timeout refusal must still exit 3\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /"status": "refused", "reason": "offload_wait_timeout"/, `the refusal JSON is untouched\n${run.stdout}`);

  const log = fs.readFileSync(fleetLog, 'utf8').split('\n').filter(Boolean);
  assert.ok(log.some((l) => l.startsWith('task show ')), `the wait must poll task show\n${log.join('\n')}`);
  const records = log.filter((l) => l.startsWith(`task progress ${RR_TICKET} `));
  assert.strictEqual(records.length, 1, `exactly ONE run-record on ${RR_TICKET}\n${log.join('\n')}`);
  assert.match(records[0], new RegExp(`^task progress ${RR_TICKET} running \\[run-record\\] engine=grok/grok-4\\.5 run=r-close-waittimeout result=refused:offload_wait_timeout commit=-(\\s+reason=.*)?$`),
    `the wait-timeout record carries the refusal and commit=-\n${records[0]}`);
  const acceptIdx = log.findIndex((l) => l.startsWith('task accept 01M0FF40ADTESTTASK0000000B '));
  const rejectIdx = log.findIndex((l) => l.startsWith('task reject 01M0FF40ADTESTTASK0000000B '));
  assert.ok(acceptIdx >= 0 && rejectIdx > acceptIdx, `accept precedes the reject --abandon fallback\n${log.join('\n')}`);
  assert.match(log[rejectIdx], /--abandon/, `the fallback is a reject --abandon\n${log[rejectIdx]}`);
  assert.strictEqual(log.filter((l) => l.startsWith('task reject ')).length, 1, `the child is closed exactly once\n${log.join('\n')}`);
});

// (3) a bound original task that was never dispatched (the dispatch itself failed): the funnel
// has no child id — it records dispatch_failed on the original and closes nothing. Same
// function-extraction harness as (2): phase submitted, OFFLOAD_TASK_ID still empty.
test('offload close funnel: a failed dispatch records dispatch_failed on the original and closes nothing', () => {
  const dir = mk('offload-close-nodispatch-');
  const src = fs.readFileSync(HETERO, 'utf8');
  const extract = (name) => {
    const at = src.indexOf(`\n${name}() {`);
    assert.ok(at >= 0, `the rail carries ${name}`);
    const end = src.indexOf('\n}\n', at);
    assert.ok(end > at, `${name} is a whole function`);
    return src.slice(at + 1, end + 3);
  };
  const fns = ['_offload_record_field', 'offload_fleet_bin', 'offload_capture',
    'offload_run_record', 'offload_close_child', 'offload_refuse'].map(extract).join('\n\n');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const fleetLog = path.join(dir, 'fleet-close.log');
  const fleetBin = path.join(bin, 'fleet');
  fs.writeFileSync(fleetBin, [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> "${fleetLog}"`,
    'exit 0',
  ].join('\n'), { mode: 0o755 });
  const script = [
    'set -uo pipefail',
    fns,
    '_flat_json_escape() { printf %s "$1"; }',
    'record_task_fail_line() { :; }',
    'current_runner_name() { printf grok; }',
    'OFFLOAD_PHASE="submitted"',
    'OFFLOAD_TASK_ID=""',
    'OFFLOAD_RECORD_DONE=""',
    'OFFLOAD_CHILD_CLOSED=""',
    'RUNNER="grok"; MODEL="grok-4.5"; BASE=""; BRANCH=""; REPO_ROOT_BRANCH_JSON="null"',
    `HETERO_FLEET_TASK_ID="${RR_TICKET}"`,
    'DISPATCH_RUN_ID="r-close-nodispatch"',
    'OFFLOAD_TARGET="ns/build/courier"; OFFLOAD_TARGET_SOURCE="env"; IS_PI=0; EFFECTIVE_SKILL_MODE="off"; SKILLS_INJECTED_JSON="[]"',
    'offload_refuse "offload_target_unavailable" "fleet dispatch on ns/build/courier failed (rc=7)"',
  ].join('\n');
  const scriptFile = path.join(dir, 'funnel.sh');
  fs.writeFileSync(scriptFile, script, { mode: 0o755 });
  const run = cp.spawnSync('bash', [scriptFile], { encoding: 'utf8', env: { ...process.env, AUTOPILOT_FLEET_BIN: fleetBin, FLEET_BIN: fleetBin } });
  assert.strictEqual(run.status, 3, `the refusal still exits 3\n${run.stdout}\n${run.stderr}`);
  const log = fs.readFileSync(fleetLog, 'utf8').split('\n').filter(Boolean);
  const records = log.filter((l) => l.startsWith(`task progress ${RR_TICKET} `));
  assert.strictEqual(records.length, 1, `exactly ONE dispatch_failed record on ${RR_TICKET}\n${log.join('\n')}`);
  assert.match(records[0], /result=dispatch_failed commit=-( reason=.*)?$/, `the record is the dispatch failure with commit=-\n${records[0]}`);
  // No child exists: no accept, no reject — the close is impossible and must not be attempted.
  assert.ok(!log.some((l) => l.startsWith('task accept ')), `no accept may be attempted without a child id\n${log.join('\n')}`);
  assert.ok(!log.some((l) => l.startsWith('task reject ')), `no reject may be attempted without a child id\n${log.join('\n')}`);
});

// (c) large brief: the payload carries a `fleet upload` artifact ref, never a
// truncated body (invariant 4: the contract is the prompt).
test('offload large brief: payload carries an upload artifact ref, not a truncated body', { timeout: 90000 }, () => {
  const dir = mk('offload-bigbrief-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w, cloneRepo } = fx;

  // A brief over the 60000-byte inline cap.
  const bigBrief = 'x'.repeat(70000) + '\n';
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-big', { brief: bigBrief });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);

  const calls = fs.readFileSync(w.calls, 'utf8');
  assert.ok(calls.includes('upload '), `large brief must go through fleet upload\n${calls}`);
  const payload = JSON.parse(fs.readFileSync(w.payload, 'utf8'));
  // Absent means the rail did not inline a body. The payload builder emits `null` STRING
  // literals for unset members; a wire "null" is not the contract, but the assertion here is
  // about the brief field, so accept absent or literal-null and keep the message precise.
  assert.ok(payload.brief === null || payload.brief === undefined,
    'a large brief must NOT be inline', JSON.stringify(String(payload.brief).slice(0, 40)));
  assert.match(String(payload.brief_ref || ''), /^[0-9a-f]{64}$/, `payload.brief_ref must be the upload ref — the blob sha256 of the uploaded brief\\n${combined}`);
  // The ref is the sha256 of the brief file, not a marker the stub invented: the rail must
  // have passed the prompt path through to fleet upload (invariant 4: contract is the prompt).
  const crypto = require('crypto');
  const expectedRef = crypto.createHash('sha256').update(bigBrief).digest('hex');
  assert.strictEqual(payload.brief_ref, expectedRef, `payload.brief_ref must equal the sha256 of the uploaded brief\\n${combined}`);
});

// (d) result JSON readback: a refused remote result (no branch) comes back through the
// artifact ref with the frozen fields validated; the ctl exits non-zero. The executor
// actually REFUSED (mode 'refused'): nothing was committed or pushed, so the ctl must
// NOT fetch any branch and the receipt sha stays null — branch verification is restricted
// to committed receipts.
test('offload readback: refused result (no branch) is validated field-by-field', { timeout: 90000 }, () => {
  const dir = mk('offload-refused-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'refused', receiptStatus: 'refused' });
  const { env, w, cloneRepo } = fx;

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-refused');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  // A refused remote result is a non-zero exit on the ctl (the run did not commit).
  assert.notStrictEqual(res.status, 0, `expected non-zero exit for a refused remote result\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  // Frozen fields present and validated; refused results carry no branch.
  for (const k of ['status', 'runner', 'model', 'branch', 'base', 'commit', 'files_changed', 'insertions', 'deletions', 'error']) {
    assert.ok(k in parsed, `missing frozen field ${k}\n${combined}`);
  }
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.strictEqual(parsed.branch, null, `a refused receipt carries no branch\n${combined}`);
  assert.strictEqual(parsed.commit, null, `a refused receipt carries no commit\n${combined}`);
  assert.ok(parsed.offload && typeof parsed.offload === 'object', `missing offload block\n${combined}`);
  assert.strictEqual(parsed.offload.receipt_status, 'refused', combined);
  assert.strictEqual(parsed.offload.receipt_sha, null, `a refused receipt sha must be null\n${combined}`);
  // Branch verification is restricted to committed receipts: the refused run published
  // nothing, so the ctl must not have fetched the (nonexistent) branch from origin.
  // (git fetch runs on the ctl, not through the fleet stub, so probe the origin ref
  // directly: a fetch of a branch the executor never published would have created it.
  // GIT_ALLOW_PROTOCOL is scrubbed by the fixture env, so allow the local file transport.)
  const headOnOrigin = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet',
    'refs/heads/feat/offload-refused'], { cwd: fx.originDir, encoding: 'utf8', env: fx.env });
  assert.strictEqual((headOnOrigin.stdout || '').trim(), '',
    `a refused receipt must not leave or fetch a branch on origin\n${combined}`);
});

test('offload readback: a committed receipt with sha=- is refused (no branch verification)', { timeout: 90000 }, () => {
  const dir = mk('offload-committed-nosha-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', receiptStatus: 'committed', forceNoSha: true });
  const { env, w, cloneRepo } = fx;

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-committed-nosha');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  // A committed receipt with sha=- carries NO verified commit: the ctl must refuse,
  // never skip branch verification and exit successfully.
  assert.notStrictEqual(res.status, 0, `expected non-zero exit for a committed receipt with sha=-\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.ok(parsed.offload && typeof parsed.offload === 'object', `missing offload block\n${combined}`);
  const errText = `${parsed.error || ''}`;
  assert.match(errText, /sha|commit|binding/i, `refusal must name the missing commit sha\n${combined}`);
});

test('offload readback: an artifact from another run (run_id mismatch) is refused', { timeout: 90000 }, () => {
  const dir = mk('offload-wrong-run-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', receiptRunId: 'some-other-run-id' });
  const { env, w, cloneRepo } = fx;

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-wrong-run', { runId: '01JZZCTLTESTRUNID0000000A' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  // The receipt names a run id ('some-other-run-id') that differs from the run id THIS
  // round submitted: the pair is not bound to this round — refuse.
  assert.notStrictEqual(res.status, 0, `expected non-zero exit for a run_id mismatch\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.match(`${parsed.error || ''}`, /run_id|binding|invalid|validation/i, combined);
});

// NEGATIVE CONTROL for the submitted-run binding (review MUST-FIX offload-run-binding):
// a MUTUALLY CONSISTENT receipt+artifact pair from ANOTHER run — both sides carry the
// same wrong run id, their status/branch/commit all agree, and the commit equals the
// fetched head — must STILL be refused, because the run id the ctl SUBMITTED (sent in
// the payload, echoed back on the receipt) is the binding identity. Comparing the
// artifact only against the receipt would pass this pair.
// MUST-FIX offload-sync-before-binding: the run carries --repo-root. The ctl must
// refuse WITHOUT syncing: a consistent wrong-run pair used to install the other
// round's commit into --repo-root before the validator ran, so the local branch in
// --repo-root must stay UNCHANGED (absent) after the refusal.
test('offload readback: a mutually consistent wrong-run pair is refused (submitted-run binding)', { timeout: 90000 }, () => {
  const dir = mk('offload-wrongrun-pair-');
  const wrongRun = 'some-other-round-run';
  const fx = setupFixture(dir, {
    target: 'ns/build/courier',
    executor: 'ok',
    receiptRunId: wrongRun,
    artifactRunId: wrongRun,
  });
  const { env, w, cloneRepo, mainRepo } = fx;

  // The ctl submits ITS OWN run id (the payload's run_id); the executor pair above
  // ignores it and answers as another round. --repo-root points at the main repo so
  // the pre-fix sync would have installed the wrong round's commit there.
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-wrongrun-pair', {
    runId: '01JZZCTLTESTRUNID0000000A',
    repoRoot: mainRepo,
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit for a consistent wrong-run pair\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  // The refusal must name the run binding, not a generic failure.
  const errText = `${parsed.error || ''}`;
  assert.match(errText, /run_id|run id|binding|invalid|validation/i, combined);
  // MUST-FIX offload-sync-before-binding: the local branch in --repo-root must remain
  // UNCHANGED — the refusal happened before any sync could install another round's commit.
  const localBranch = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-wrongrun-pair'],
    { cwd: mainRepo, encoding: 'utf8', env });
  assert.strictEqual((localBranch.stdout || '').trim(), '',
    `the refused wrong-run pair must NOT install the branch into --repo-root\n${combined}`);
  // Sanity: the pair really was internally consistent (receipt run id == artifact run
  // id, both != the submitted one) — otherwise this test proves nothing about binding.
  const payload = JSON.parse(fs.readFileSync(w.payload, 'utf8'));
  assert.ok(payload.run_id, 'payload must carry the submitted run_id');
  assert.notStrictEqual(payload.run_id, wrongRun, 'fixture must differ from the submitted run id');
  const receiptLine = fs.readFileSync(w.receiptLine, 'utf8');
  assert.match(receiptLine, new RegExp(wrongRun), `receipt must carry the wrong run id\n${receiptLine}`);
  const artifact = JSON.parse(fs.readFileSync(w.result, 'utf8'));
  assert.strictEqual(artifact.run_id, wrongRun, 'artifact must carry the same wrong run id');
});

test('offload readback: a missing [offload:json] ref is a refusal (non-zero exit)', { timeout: 90000 }, () => {
  const dir = mk('offload-noref-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'nofetch', pollInterval: 1 });
  const { env, w, cloneRepo } = fx;

  // The poll wait bound is wall_seconds + a 300s courier grace
  // (offload_wait_seconds_bound), so an incomplete pair would wait ~301s.
  // The remote task is already terminal, which refuses offload_remote_failed
  // after the initial read plus 2 re-reads — the same refusal shape, fast.
  fs.writeFileSync(w.stateFile, 'failed');
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-noref', { spawnTimeout: 90000 });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit when the artifact ref is missing\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.ok(parsed.offload && typeof parsed.offload === 'object', `missing offload block\n${combined}`);
  // MUST-FIX offload-skipped-sync-field: a missing-artifact refusal without --repo-root
  // still stamps repo_root_branch (null-on-skip).
  assert.ok('repo_root_branch' in parsed, `missing-artifact refusal must stamp repo_root_branch\n${combined}`);
  assert.strictEqual(parsed.repo_root_branch, null, combined);
});

// receipt sha binding: the branch is fast-forwarded by another round AFTER the
// executor's receipt line — the head the ctl fetches back does NOT equal this round's
// receipt sha, so the ctl refuses (fail closed; another round's commits are never
// reported as this round's result).
test('offload receipt binding: a branch fast-forwarded after the receipt is refused', { timeout: 90000 }, () => {
  const dir = mk('offload-binding-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'diverged' });
  const { env, w, cloneRepo } = fx;

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-binding');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit when head != receipt sha\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.ok(parsed.offload && typeof parsed.offload === 'object', `missing offload block\n${combined}`);
  // The refusal reason must name the receipt binding, not a generic failure.
  const errText = `${parsed.error || ''} ${parsed.offload && parsed.offload.refused ? parsed.offload.refused : ''}`;
  assert.match(errText, /receipt|head|sha|fast-forward|binding/i, combined);
});

// --publish-branch: a committed run pushes the candidate branch to the remote BEFORE
// the closeout terminal line. A diverged same-name remote branch is a refused receipt —
// committed is never reported when the push did not land.
test('--publish-branch: committed run pushes the branch to the remote before the terminal line', { timeout: 90000 }, () => {
  const dir = mk('offload-publish-');
  const fx = setupFixture(dir, { target: null, executor: 'ok' });
  const { env, w, cloneRepo, originDir } = fx;
  // A local grok stub so the local rail can actually run.
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.cwd(), 'deliverable.txt'), 'shipped locally\\n');
process.exit(0);
`, { mode: 0o755 });

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-pub', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  // The branch landed on the remote (non-force push before the terminal line).
  const remoteHead = git(originDir, ['rev-parse', 'refs/heads/feat/offload-pub'], env);
  assert.strictEqual(remoteHead, parsed.commit, combined);
});

test('--publish-branch: a diverged same-name remote branch is a refused receipt', { timeout: 90000 }, () => {
  const dir = mk('offload-pubdiv-');
  const fx = setupFixture(dir, { target: null, executor: 'ok' });
  const { env, w, cloneRepo, mainRepo, originDir } = fx;
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.cwd(), 'deliverable.txt'), 'shipped locally\\n');
process.exit(0);
`, { mode: 0o755 });

  // Diverge a same-name branch on origin FIRST: the local run's non-force push will be rejected.
  git(mainRepo, ['checkout', '-q', '-b', 'feat/offload-pubdiv'], env);
  fs.writeFileSync(path.join(mainRepo, 'diverged.txt'), 'diverged on origin\n');
  git(mainRepo, ['add', 'diverged.txt'], env);
  git(mainRepo, ['commit', '-q', '-m', 'diverged'], env);
  git(mainRepo, ['push', '-q', 'origin', 'refs/heads/feat/offload-pubdiv'], env);
  git(mainRepo, ['checkout', '-q', 'develop'], env);
  const divergedSha = git(originDir, ['rev-parse', 'refs/heads/feat/offload-pubdiv'], env);

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-pubdiv', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  // committed is NEVER reported when the push did not land: a refused receipt.
  assert.notStrictEqual(parsed ? parsed.status : null, 'committed', `committed must not be reported on a failed push\n${combined}`);
  assert.strictEqual(parsed ? parsed.status : null, 'refused', combined);
  // The diverged remote branch is untouched.
  assert.strictEqual(git(originDir, ['rev-parse', 'refs/heads/feat/offload-pubdiv'], env), divergedSha, combined);
});

// ── auto-publish (Fleet-Task 01MATM9N9QED9CK59VGQ7T1CK0) ──
// dispatch.js spawns the rail with AUTOPILOT_ENTRY_AUTO_PUBLISH=1 and never passes
// --publish-branch, so the rail must auto-push a committed branch to origin itself. Unlike
// the explicit path, a failed auto-push does NOT refuse the receipt: committed stays, the
// unpublished sha is reported, and the bound task gets a comment.

// A local grok stub so the local rail can actually run (writes a file => a real commit).
const AUTO_PUBLISH_GROK = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
fs.writeFileSync(process.cwd() + '/deliverable.txt', 'shipped locally\\n');
process.exit(0);
`;

test('auto-publish (entry flag): committed run without --publish-branch pushes origin', { timeout: 90000 }, () => {
  const dir = mk('offload-apub-');
  const fx = setupFixture(dir, { target: null, executor: 'ok' });
  const { env, cloneRepo, originDir } = fx;
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), AUTO_PUBLISH_GROK, { mode: 0o755 });

  // autoPublish only: NO publishBranch — the rail must decide to push on its own.
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-apub', { autoPublish: true });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.publish_unpublished, false, `a landed push must not be flagged\n${combined}`);
  // The branch landed on origin at exactly the reported commit.
  const remoteHead = git(originDir, ['rev-parse', 'refs/heads/feat/offload-apub'], env);
  assert.strictEqual(remoteHead, parsed.commit, combined);
});

test('auto-publish (entry flag): push failure keeps committed and comments on the task', { timeout: 90000 }, () => {
  const dir = mk('offload-apubfail-');
  const fx = setupFixture(dir, { target: null, executor: 'ok' });
  const { env, cloneRepo, mainRepo, originDir, fleetBin } = fx;
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), AUTO_PUBLISH_GROK, { mode: 0o755 });

  // Diverge a same-name branch on origin FIRST: the local run's non-force push is rejected.
  git(mainRepo, ['checkout', '-q', '-b', 'feat/offload-apubdiv'], env);
  fs.writeFileSync(path.join(mainRepo, 'diverged.txt'), 'diverged on origin\n');
  git(mainRepo, ['add', 'diverged.txt'], env);
  git(mainRepo, ['commit', '-q', '-m', 'diverged'], env);
  git(mainRepo, ['push', '-q', 'origin', 'refs/heads/feat/offload-apubdiv'], env);
  git(mainRepo, ['checkout', '-q', 'develop'], env);
  const divergedSha = git(originDir, ['rev-parse', 'refs/heads/feat/offload-apubdiv'], env);

  // A recording fleet stub: every call's argv is appended to its own log, then the call is
  // delegated to the fixture stub so the verbs the rail depends on (notably `whoami`, which
  // answers the ctl-host detection) keep working. Replacing the stub outright would make the
  // rail answer precondition_failed before it ever reaches the closeout.
  const fleetLog = path.join(dir, 'fleet-rec.log');
  const fleetFixture = path.join(dir, 'fleet-fixture.sh');
  fs.copyFileSync(fleetBin, fleetFixture);
  fs.writeFileSync(fleetBin, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${fleetLog}"\nexec node "${fleetFixture}" "$@"\n`, { mode: 0o755 });

  const taskId = '01MATM9N9QED9CK59VGQ7T1CK0';
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-apubdiv', { autoPublish: true, fleetTask: taskId });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  // committed is KEPT (unlike --publish-branch, which refuses): the operator needs the sha.
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.match(String(parsed.commit || ''), /^[0-9a-f]{40}$/, `the unpublished commit must still be reported\n${combined}`);
  assert.strictEqual(parsed.publish_unpublished, true, `a failed auto-push must be flagged\n${combined}`);
  // The diverged remote branch is untouched (non-force, no history rewrite).
  assert.strictEqual(git(originDir, ['rev-parse', 'refs/heads/feat/offload-apubdiv'], env), divergedSha, combined);
  // The recovery is bound to the task: a comment naming the branch and the sha.
  const log = fs.existsSync(fleetLog) ? fs.readFileSync(fleetLog, 'utf8') : '';
  const commentLines = log.split('\n').filter(l => l.startsWith(`task comment ${taskId}`));
  assert.ok(commentLines.length >= 1, `expected a task comment on ${taskId}\n${log}`);
  assert.ok(commentLines.some(l => l.includes('有提交未推')), `the comment must say the commit is unpublished\n${commentLines.join('\n')}`);
  assert.ok(commentLines.some(l => l.includes('feat/offload-apubdiv')), `the comment must name the branch\n${commentLines.join('\n')}`);
  // Never the push error text or a URL (a configured remote can be credential-bearing).
  assert.ok(!/rejected|error:|fatal|https?:\/\//i.test(commentLines.join('\n')), `the comment must carry no push error text or URL\n${commentLines.join('\n')}`);
});

test('auto-publish (entry flag): without the flag a committed run does not push origin', { timeout: 90000 }, () => {
  const dir = mk('offload-apuboff-');
  const fx = setupFixture(dir, { target: null, executor: 'ok' });
  const { env, cloneRepo, originDir } = fx;
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), AUTO_PUBLISH_GROK, { mode: 0o755 });

  // No autoPublish and no publishBranch: the pre-existing behaviour (branch stays local).
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-apuboff');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.publish_unpublished, false, combined);
  const ls = git(originDir, ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-apuboff'], env, { allowFail: true, raw: true });
  assert.notStrictEqual(ls.status, 0, `the branch must NOT reach origin without the flag\n${ls.stdout || ''}`);
});

test('auto-publish (entry flag): guard refusal marks publish_unpublished without pushing', { timeout: 90000 }, () => {
  const dir = mk('offload-apubguard-');
  const fx = setupFixture(dir, { target: null, executor: 'ok' });
  const { env, cloneRepo, originDir } = fx;
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), AUTO_PUBLISH_GROK, { mode: 0o755 });
  // The public-repo guard refuses publication for an internal (public) repo: the run
  // still commits, but the receipt must say the branch never reached origin.
  pinOriginOffline(cloneRepo, env, dir, fx.originDir);
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeLanesRegistry(dir, 'internal');
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-apubguard', { autoPublish: true });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.publish_unpublished, true, `guard-refused auto-publish must mark publish_unpublished\n${combined}`);
  const ls = git(originDir, ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-apubguard'], env, { allowFail: true, raw: true });
  assert.notStrictEqual(ls.status, 0, `a public repo must never be pushed\n${ls.stdout || ''}`);
});

// KR1 negative control: with the target UNSET the dispatch stays local — the current
// behaviour is unchanged (the local rail runs, no offload block, no fleet task sent).
test('offload unset target: the dispatch stays local and the offload block is absent', { timeout: 90000 }, () => {
  const dir = mk('offload-local-');
  const fx = setupFixture(dir, { target: null });
  const { env, w, cloneRepo } = fx;
  // A local grok stub so the local rail can actually run.
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.cwd(), 'deliverable.txt'), 'shipped locally\\n');
process.exit(0);
`, { mode: 0o755 });

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-local');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  // No offload block: the target was unset, so the local rail ran unchanged.
  assert.strictEqual('offload' in parsed, false, `offload block must be absent when the target is unset\n${combined}`);
  // No fleet task was sent to any target seat.
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  assert.ok(!/^dispatch /m.test(calls), `no fleet dispatch when the target is unset\n${calls}`);
});

// ── review MUST-FIX round (2026-12-20, Fleet-Task 01MA8BP95HTRAZFBRT3WK4MJRN) ──

// Seed a qualified scorecard row + available capability event for the fixture seat
// (gpt-5.3-codex-spark / codex / implementer / effort high / endpoint null), style:
// hooks/tests/dispatch-contract.test.sh setup_qualified_store.
function seedQualifiedStores(dir, env) {
  const store = path.join(dir, 'stores');
  fs.mkdirSync(store, { recursive: true });
  env.ENGINE_SCORECARD_DIR = store;
  env.ENGINE_CAPABILITY_DIR = store;
  const scoreRow = {
    engine: 'gpt-5.3-codex-spark', runner: 'codex', family: 'openai', role: 'implementer',
    model_version: 'v1', version_source: 'manual', corpus_version: 'c@1', harness_version: 'h@1',
    runner_version: 'rv1', prompt_config_hash: 'sha256:x', date: '2026-06-30',
    quality: { corpus_pass: '10/10', false_pass_critical: 0, specificity: '3/3' },
    capability_score: 0.9,
    cost: { source: 'manual', usd_per_mtok_input: 0, usd_per_mtok_output: 0, sample_tokens: 0 },
    latency: { sample_wall_time_s: 0 },
    status: 'qualified', qualified_at: '2026-06-30',
  };
  const capEvent = {
    schema_version: 1,
    observed_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    runner: 'codex', model: 'gpt-5.3-codex-spark', role: 'implementer',
    effort: 'high', endpoint: null, runner_version: 'v1.0.0',
    capability: { quota: { status: 'available', confidence: 'high', ttl_seconds: 3600, reset_at: null, evidence: 'test' } },
  };
  const scoreFile = path.join(dir, 'seed-score.json');
  const capFile = path.join(dir, 'seed-cap.json');
  fs.writeFileSync(scoreFile, JSON.stringify(scoreRow));
  fs.writeFileSync(capFile, JSON.stringify(capEvent));
  const scoreOut = cp.spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'engine-scorecard.js'), 'record', '--file', scoreFile], { encoding: 'utf8', env, cwd: dir });
  assert.strictEqual(scoreOut.status, 0, `scorecard seeding failed: ${scoreOut.stderr || scoreOut.stdout}`);
  const capOut = cp.spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'engine-capability-state.js'), 'record', '--file', capFile], { encoding: 'utf8', env, cwd: dir });
  assert.strictEqual(capOut.status, 0, `capability seeding failed: ${capOut.stderr || capOut.stdout}`);
}

// Build a contract that passes the checker (GO) against the fixture clone's base, so
// the rail reaches the strict-contract decision with a fully validated contract.
// Returns { contractFile, baseSha }.
function buildStrictContractFixture(dir, cloneRepo, env) {
  const specDir = path.join(cloneRepo, 'docs', 'plans');
  fs.mkdirSync(specDir, { recursive: true });
  fs.writeFileSync(path.join(specDir, 'spec.md'), '## Unit spec\nStable body\n');
  const rlDir = path.join(cloneRepo, '.claude');
  fs.mkdirSync(rlDir, { recursive: true });
  // Same override shape as hooks/tests/dispatch-contract.test.sh (the resolver overlays
  // the repo file on the roster template; seat fields are legal only inside an override block).
  fs.writeFileSync(path.join(rlDir, 'review-loop-config.md'),
    '# Review Loop Config\n'
    + '- override: implementer | until 2099-01-01 | test fixture seat\n'
    + '- implementer_engine: gpt-5.3-codex-spark\n'
    + '- implementer_runner: codex\n'
    + '- implementer_effort: high\n'
    + '- override: reviewer | until 2099-01-01 | test fixture seat\n'
    + '- reviewer_engine: claude-opus\n'
    + '- reviewer_runner: claude-native\n'
    + '- reviewer_effort: low\n');
  git(cloneRepo, ['add', '-A'], env);
  git(cloneRepo, ['-c', 'user.name=offload-test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'strict fixture seed'], env);
  const baseSha = git(cloneRepo, ['rev-parse', 'HEAD'], env);
  const contractFile = path.join(dir, 'contract.json');
  fs.writeFileSync(contractFile, JSON.stringify({
    schema: 1,
    unit_id: 'offload-strict-fixture',
    role: 'implementer',
    goal: 'offload strict-contract fixture',
    spec: { path: 'docs/plans/spec.md', section: 'Unit spec' },
    base_sha: baseSha,
    depends_on: [],
    scope: { allow_paths: ['deliverable.txt'], deny_paths: [], max_files: 2, max_diff_lines: 50 },
    go: {
      required_paths: ['docs/plans/spec.md'],
      required_engine_role: 'implementer',
      required_red_command: ['true'],
    },
    no_go: {
      on_missing_spec: 'stop', on_dirty_base: 'stop', on_unknown_engine: 'stop',
      on_quota_unavailable: 'stop', on_scope_violation: 'stop', on_budget_exceeded: 'stop',
      on_clarification_needed: 'stop',
      forbidden_actions: ['push', 'merge', 'network', 'dependency-change'],
    },
    output: { kind: 'commit', paths: ['deliverable.txt'] },
    acceptance: [{ argv: ['true'], exit: 0 }],
    budget: { wall_seconds: 120, max_attempts: 1, max_context_files: 4 },
  }, null, 2));
  return { contractFile, baseSha };
}

// MUST-FIX offload-strict-contract: a strict-contract dispatch with an offload target
// set is REFUSED BEFORE any fleet task is created — the contract enforcement runs on
// the local rail only, and the offload payload carries no contract the executor could
// enforce. A dispatch that reported committed without enforcing its contract is the
// failure this refuses.
test('offload strict contract: refused before task creation when the target is set', { timeout: 90000 }, () => {
  const dir = mk('offload-strict-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w, cloneRepo } = fx;
  seedQualifiedStores(dir, env);
  const { contractFile } = buildStrictContractFixture(dir, cloneRepo, env);

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-strict', {
    strictContract: true,
    contractFile,
    runId: '01JZZOFFLOADSTRICT0000000A',
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  // The contract preflight must have passed (GO) — otherwise this test never reaches
  // the offload decision and proves nothing.
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `strict-contract offload must be refused, not dispatched\n${combined}`);
  const errText = `${parsed.error || ''} ${parsed.reason || ''}`;
  assert.match(errText, /strict|contract/i, `refusal must name the strict-contract binding\n${combined}`);
  // BEFORE task creation: no fleet dispatch on the stub, no payload written.
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  assert.ok(!/^dispatch /m.test(calls), `no fleet dispatch for a strict-contract offload\n${calls}`);
  assert.ok(!fs.existsSync(w.payload), 'no offload payload may be built for a strict-contract offload');
  // Refusal schema: branch null (the controller's own validator rejects a string branch
  // on a non-committed result) and no false activity counters.
  assert.strictEqual(parsed.branch, null, `a refusal carries no branch\n${combined}`);
  assert.strictEqual(parsed.commit, null, combined);
  assert.strictEqual(parsed.dispatcher_called, false, `nothing was dispatched\n${combined}`);
});

// MUST-FIX offload-base-binding: the fetched commit must descend from the submitted
// base_sha. An executor working from a stale checkout (an orphan commit that never
// contained the base) returns a MUTUALLY CONSISTENT receipt+artifact whose commit
// equals the fetched head — only the ancestry check can catch it.
test('offload base binding: a commit not descending from the submitted base is refused', { timeout: 90000 }, () => {
  const dir = mk('offload-stalebase-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'stale_base' });
  const { env, w, cloneRepo, baseSha } = fx;

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-stalebase', { runId: '01JZZOFFLOADBASE00000000A' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit for a stale-base commit\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  const errText = `${parsed.error || ''}`;
  assert.match(errText, /base|stale|descend|ancestor/i, `refusal must name the base binding\n${combined}`);
  // Sanity: the executor really published a commit (head was written) and it does not
  // contain the base — otherwise this proves nothing about ancestry.
  const head = fs.existsSync(w.head) ? fs.readFileSync(w.head, 'utf8').trim() : '';
  assert.ok(/^[0-9a-f]{40}$/.test(head), `fixture must publish a commit\n${combined}`);
  const contains = cp.spawnSync('git', ['merge-base', '--is-ancestor', baseSha, head], { cwd: cloneRepo, encoding: 'utf8', env });
  assert.notStrictEqual(contains.status, 0, 'fixture commit must NOT descend from the base');
});

// MUST-FIX offload-refusal-accounting + offload-refusal-branch: a refusal AFTER task
// creation (the receipt cannot be read back) must NOT certify zero activity: it reports
// the real phase, the task id, dispatcher_called true and null (unknown) counters; and
// every controller-generated refusal carries branch null, the shape the controller's
// own result validator requires for non-committed results.
test('offload refusal accounting: a post-submission refusal reports the phase, task and unknown counters', { timeout: 90000 }, () => {
  const dir = mk('offload-acct-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'nofetch', pollInterval: 1 });
  const { env, w, cloneRepo } = fx;
  // Break the readback AFTER submission: the task carries neither a receipt line nor
  // an [offload:json] ref with content, so the rail refuses offload_result_unreadable.
  fs.writeFileSync(w.receiptLine, '');
  fs.writeFileSync(w.ref, '');
  fs.writeFileSync(w.stateFile, 'failed');

  // The terminal state refuses offload_remote_failed after the initial read
  // plus 2 re-reads, so the spawn budget stays inside the test timeout.
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-acct', { runId: '01JZZOFFLOADACCT0000000A', spawnTimeout: 90000 });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.strictEqual(parsed.branch, null, `a refusal carries no branch (the frozen validator rejects a string branch on a non-committed result)\n${combined}`);
  const off = parsed.offload && typeof parsed.offload === 'object' ? parsed.offload : null;
  assert.ok(off, `missing offload block\n${combined}`);
  // The task WAS created: the receipt must say so — never a false zero.
  assert.strictEqual(off.phase, 'submitted', `phase must be the real post-submission phase\n${combined}`);
  assert.match(String(off.task || ''), /^[0-9A-HJKMNP-TV-Z]{26}$/, `the refusal must name the created task\n${combined}`);
  assert.strictEqual(parsed.dispatcher_called, true, `the dispatcher WAS called (the task exists)\n${combined}`);
  assert.strictEqual(parsed.model_calls, null, 'remote model calls are unknown, not zero');
  assert.strictEqual(parsed.mutation_attempts, null, 'remote mutations are unknown, not zero');
  assert.strictEqual(parsed.gate_attempts, null, 'remote gate attempts are unknown, not zero');
  assert.strictEqual(parsed.resources_created, null, 'remote resources are unknown, not zero');
  // The task send DID happen on the stub (negative control on the accounting claim), as
  // `fleet dispatch <target>` — the verb the fleet CLI actually ships.
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  assert.ok(calls.includes('dispatch ns/build/courier '), `fixture must have dispatched the task\n${calls}`);
});

// MUST-FIX publish-remote-option: a leading-dash --publish-branch value is a Git
// option, not a remote — rejected at the parser (precondition_failed) before any work.
test('--publish-branch: a leading-dash remote value is rejected (git option confusion)', { timeout: 90000 }, () => {
  const dir = mk('offload-pubopt-');
  const fx = setupFixture(dir, { target: null, executor: 'ok' });
  const { env, w, cloneRepo } = fx;
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.cwd(), 'deliverable.txt'), 'shipped locally\\n');
process.exit(0);
`, { mode: 0o755 });

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-pubopt', { publishBranch: '--upload-pack=evil' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'precondition_failed', `a leading-dash remote must die at the parser\n${combined}`);
  const errText = `${parsed.error || ''}`;
  assert.match(errText, /dash|remote|option/i, `the refusal must name the dash/option problem\n${combined}`);
  // No engine ran and no push happened.
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  assert.ok(!/^dispatch /m.test(calls), combined);
});

// ── review MUST-FIX round, take 2 (2026-12-20, Fleet-Task 01MA8BP95HTRAZFBRT3WK4MJRN):
// offload-push-destination, offload-remote-url-disclosure, offload-repo-root ──

// NEGATIVE CONTROL for offload-push-destination + offload-remote-url-disclosure: the
// publish remote's FETCH URL matches origin, but its pushurl points at ANOTHER bare
// repo — `git push <remote>` lands there and the origin readback would never see it.
// The fetch-URL-only check passed this; the guard must refuse BEFORE any task is
// created, naming the remote NAME only — never either raw URL (credential disclosure).
test('offload publish guard: a pushurl diverging from origin is refused before task creation, with no raw URL in the record', { timeout: 90000 }, () => {
  const dir = mk('offload-pushurl-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w, cloneRepo } = fx;

  // A second bare repo is the "other" repository the pushurl would silently publish to.
  const otherDir = path.join(dir, 'other.git');
  git(dir, ['init', '-q', '--bare', '-b', 'develop', otherDir], env);
  // Same fetch URL as origin (the old check passed), pushurl elsewhere (git pushes there).
  git(cloneRepo, ['remote', 'add', 'mirror', fx.originDir], env);
  git(cloneRepo, ['remote', 'set-url', '--push', 'mirror', otherDir], env);

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-pushurl', { publishBranch: 'mirror', runId: '01JZZOFFLOADPUSHURL000A' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `a divergent pushurl must be refused before any task is created\n${combined}`);
  assert.strictEqual(parsed.reason, 'offload_publish_remote_mismatch', combined);
  // BEFORE task creation: the guard runs at payload time, not after submission.
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  assert.ok(!/^dispatch /m.test(calls), `no fleet dispatch for a divergent pushurl\n${calls}`);
  // Nothing landed in the "other" repository either.
  const otherHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-pushurl'],
    { cwd: otherDir, encoding: 'utf8', env });
  assert.strictEqual((otherHead.stdout || '').trim(), '', `the divergent pushurl repo must stay untouched\n${combined}`);
  // DISCLOSURE: the refusal (stdout/stderr) and the task failure record name the
  // remote NAME — never a raw Git URL (the fixture URLs stand in for
  // credential-bearing remotes).
  assert.ok(!combined.includes(otherDir), `the refusal must not disclose the other repo's URL\n${combined}`);
  assert.ok(!combined.includes(fx.originDir), `the refusal must not disclose origin's URL\n${combined}`);
  assert.ok(/mirror/.test(`${parsed.error || ''} ${parsed.reason || ''}`), `the refusal must name the remote\n${combined}`);
});

// POSITIVE CONTROL for the effective-destination guard (MUST-FIX
// offload-positive-guard-fixture): the remote `same` is a GENUINE ALIAS of the
// fixture origin — its fetch URL AND its pushurl both resolve to origin's repository
// (trailing-slash / .git-suffix variants). The dispatch MUST pass --publish-branch
// so the guard actually runs (the old control omitted it and bypassed the guard
// entirely), and the forwarded payload must name the alias — a guard that refused
// valid aliases would fail this test.
test('offload publish guard: a genuine origin alias with pushurl variants passes and is forwarded', { timeout: 90000 }, () => {
  const dir = mk('offload-pushurl-ok-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w, cloneRepo, originDir } = fx;

  // origin's URL (as configured in the clone) ends in .git; the alias variants below
  // are the trailing-slash and .git forms of that SAME path.
  const originUrl = git(cloneRepo, ['remote', 'get-url', 'origin'], env);
  assert.ok(originUrl.endsWith('.git'), `fixture origin must end in .git (got ${originUrl})`);
  git(cloneRepo, ['remote', 'add', 'same', `${originDir}/`], env);
  git(cloneRepo, ['remote', 'set-url', '--push', 'same', originUrl], env);

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-pushurl-ok', { publishBranch: 'same' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `same-repo pushurl variants must not be refused\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.match(String(parsed.commit || ''), /^[0-9a-f]{40}$/, combined);
  // The guard validated `same` and the payload FORWARDED the alias name verbatim:
  // without publishBranch the control never exercised the guard at all.
  const payload = JSON.parse(fs.readFileSync(w.payload, 'utf8'));
  assert.strictEqual(payload.publish_branch, 'same',
    `the payload must forward the validated alias remote name\n${combined}`);
});

// MUST-FIX offload-repo-root: the caller runs from a SEPARATE CLONE with --repo-root
// pointing at the main repository. The readback must fetch INTO --repo-root and the
// main repo must RECEIVE the verified candidate branch as a local ref — the old code
// fetched into the caller's clone and exited, so the main repository never got it.
// The result carries repo_root_branch (the local-rail contract fields).
// MUST-FIX offload-sync-mutable-ref: the sync fetches the VERIFIED RECEIPT SHA, so
// the local branch lands exactly at the receipt sha even though the sync source is a
// git dir whose mutable origin ref could be advanced by a concurrent fetch.
test('offload repo-root: --repo-root receives the verified candidate branch the clone does not hold', { timeout: 90000 }, () => {
  const dir = mk('offload-reporoot-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w, cloneRepo, mainRepo } = fx;

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-reporoot', { repoRoot: mainRepo });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.match(String(parsed.commit || ''), /^[0-9a-f]{40}$/, combined);
  // The repo-root sync contract fields are reported on the result.
  assert.strictEqual(parsed.repo_root_branch, 'feat/offload-reporoot', combined);
  assert.ok(!('repo_root_branch_error' in parsed) || parsed.repo_root_branch_error == null,
    `a successful sync carries no error\n${combined}`);
  // The main repository (--repo-root) RECEIVED the candidate branch as a local ref.
  const mainBranch = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-reporoot'],
    { cwd: mainRepo, encoding: 'utf8', env });
  assert.strictEqual((mainBranch.stdout || '').trim(), parsed.commit,
    `--repo-root must hold the verified candidate branch at the receipt sha\n${combined}`);
  // MUST-FIX offload-sync-mutable-ref: the sha-pinned sync must also hold the receipt
  // sha as the commit object identity (the fetch source was the receipt sha, not the
  // mutable remote-tracking ref).
  assert.strictEqual(git(mainRepo, ['rev-parse', 'feat/offload-reporoot^{commit}'], env), parsed.commit,
    `the synced local branch must resolve to the receipt sha commit\n${combined}`);
});

// MUST-FIX offload-repo-root, failure shape: the verified branch cannot sync into
// --repo-root (a diverged local branch there blocks the non-force mirror fetch). The
// run stays committed (the local rail's shape: a failed sync is a warning + error
// field, never a failed run) and the refusal-visible fields report the sync failure.
test('offload repo-root: a diverged local branch in --repo-root reports repo_root_branch_error without failing the run', { timeout: 90000 }, () => {
  const dir = mk('offload-reporoot-div-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w, cloneRepo, mainRepo, baseSha } = fx;

  // A same-name branch in the main repo that does NOT contain the executor's commit:
  // the non-force mirror fetch into refs/heads/<branch> is rejected (diverged).
  git(mainRepo, ['checkout', '-q', '-b', 'feat/offload-reporoot-div'], env);
  fs.writeFileSync(path.join(mainRepo, 'diverged-main.txt'), 'diverged in the main repo\n', env);
  git(mainRepo, ['add', 'diverged-main.txt'], env);
  git(mainRepo, ['-c', 'user.name=offload-test', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'diverged main'], env);
  git(mainRepo, ['checkout', '-q', 'develop'], env);

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-reporoot-div', { repoRoot: mainRepo });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `a failed sync must not fail the committed run\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.repo_root_branch, null, `a failed sync reports null\n${combined}`);
  assert.ok(typeof parsed.repo_root_branch_error === 'string' && parsed.repo_root_branch_error.length > 0,
    `a failed sync must carry repo_root_branch_error\n${combined}`);
  assert.ok(/fetch|repo.?root|rc=|non-fast-forward|rejected/i.test(parsed.repo_root_branch_error),
    `the sync error must name the fetch failure\n${combined}`);
  // Sanity: the diverged main branch was untouched.
  const stillDiverged = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-reporoot-div'],
    { cwd: mainRepo, encoding: 'utf8', env });
  assert.ok((stillDiverged.stdout || '').trim(), `the diverged local branch must survive\n${combined}`);
});

function writeLocalGrokStub(dir) {
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.cwd(), 'deliverable.txt'), 'shipped locally\\n');
process.exit(0);
`, { mode: 0o755 });
}

// GIT_SSH_COMMAND stand-in for an SCP-style origin: git invokes
// `$GIT_SSH_COMMAND <host> git-upload-pack '<path>'`. Ignore the host and the
// remote path and serve the fixture's local bare origin instead, so a committed
// receipt never triggers a real SSH fetch.
function writeGitSshOriginStub(dir, originDir) {
  const stub = path.join(dir, 'bin', 'git-ssh-origin');
  const quoted = originDir.replace(/'/g, `'\\''`);
  fs.writeFileSync(stub, `#!/bin/sh
origin='${quoted}'
cmd=""
for arg in "$@"; do
  case "$arg" in
    git-upload-pack*|git-receive-pack*) cmd="$arg" ;;
  esac
done
case "$cmd" in
  git-upload-pack*) exec git-upload-pack "$origin" ;;
  git-receive-pack*) exec git-receive-pack "$origin" ;;
esac
echo "git-ssh-origin: unexpected args: $*" >&2
exit 1
`, { mode: 0o755 });
  return stub;
}

// ── review MUST-FIX round, take 3 (2026-12-20, Fleet-Task 01MA8BP95HTRAZFBRT3WK4MJRN):
// offload-scp-remote, publish-unconfigured-path, offload-relative-remote-root,
// offload-same-repo-sync ──

// MUST-FIX offload-scp-remote: a standard SCP-style origin with a nested repository
// path (git@host:org/repo.git) contains a slash AFTER the colon. Classifying any
// slash as a local path made the origin-only guard treat that URL as a missing
// directory and refuse even --publish-branch origin, before any task was created.
test('offload publish guard: an SCP-style origin with a nested repository path is accepted', { timeout: 90000 }, () => {
  const dir = mk('offload-scp-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w, cloneRepo } = fx;

  const scpUser = 'git';
  // A non-github host: under the publish_public_guard policy an UNREGISTERED repo whose
  // push destination host is github.com is refused before task creation, which would
  // mask the SCP classifier this test exercises (fleet 01MA8BP95HTRAZFBRT3WK4MJRN).
  const scpHost = 'git.example.com';
  const scpOrigin = scpUser + '@' + scpHost + ':org/nested/repo.git';
  // The guard resolves the scp host through `ssh -G`: the fake keeps the fixture
  // hermetic (identity mapping — git.example.com stays itself).
  writeFakeSsh(dir, {});
  git(cloneRepo, ['remote', 'set-url', 'origin', scpOrigin], env);
  git(cloneRepo, ['remote', 'set-url', '--push', 'origin', scpOrigin], env);
  // Keep the SCP URL (the classifier under test) but never leave the fixture:
  // a committed receipt fetches origin, and a dropped SSH path would hang past
  // this test's 90s timeout. The stub serves the local bare origin.
  env.GIT_SSH_COMMAND = writeGitSshOriginStub(dir, fx.originDir);

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-scp', {
    publishBranch: 'origin',
    runId: '01JZZOFFLOADSCPREMOTE000A',
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  // The slash-anywhere classifier refused this as a missing local directory
  // (offload_publish_remote_mismatch) and never created a task. After the fix the
  // SCP URL is URL-shaped, origin matches origin, and the guard lets the task through.
  assert.notStrictEqual(parsed.reason, 'offload_publish_remote_mismatch',
    `an SCP-style nested origin must not be classified as a local path\n${combined}`);
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  assert.ok(/^dispatch /m.test(calls),
    `the SCP-style origin must pass the publish guard and create a task\n${combined}\n${calls}`);
  assert.strictEqual(res.status, 0, `the hermetic SCP fetch must finish the run\n${combined}`);
  assert.strictEqual(parsed.status, 'committed',
    `the stubbed SCP origin must fetch the committed branch back\n${combined}`);
});

// MUST-FIX publish-unconfigured-path: `git push -- ../other.git` succeeds against a
// filesystem destination that is not a configured remote. The shared helper must
// require `git remote get-url --push` of the supplied name before pushing.
test('--publish-branch: an unconfigured filesystem destination is refused and never pushed', { timeout: 90000 }, () => {
  const dir = mk('offload-unconf-');
  const fx = setupFixture(dir, { target: null, executor: 'ok' });
  const { env, cloneRepo } = fx;
  writeLocalGrokStub(dir);

  const otherDir = path.join(dir, 'other.git');
  git(dir, ['init', '-q', '--bare', '-b', 'develop', otherDir], env);
  const relDest = path.relative(cloneRepo, otherDir);
  assert.ok(relDest && !path.isAbsolute(relDest), `fixture destination must be a relative path, got ${relDest}`);

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-unconf', { publishBranch: relDest });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.notStrictEqual(parsed.status, 'committed',
    `an unconfigured filesystem destination must not report committed\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  const otherHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-unconf'],
    { cwd: otherDir, encoding: 'utf8', env });
  assert.strictEqual((otherHead.stdout || '').trim(), '',
    `the unconfigured destination must stay untouched\n${combined}`);
});

// MUST-FIX offload-relative-remote-root: origin on --repo-root is a relative path.
// Resolving that path against the caller's cwd (or a --repo-root subdirectory)
// rejects a valid origin. Identity must resolve from the selected repository's
// Git working directory.
test('offload publish guard: a relative origin on --repo-root resolves from that repository', { timeout: 90000 }, () => {
  const dir = mk('offload-relroot-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w, cloneRepo, mainRepo, originDir } = fx;

  const relFromMain = path.relative(mainRepo, originDir);
  git(mainRepo, ['remote', 'set-url', 'origin', relFromMain], env);
  git(mainRepo, ['remote', 'set-url', '--push', 'origin', relFromMain], env);
  // A subdirectory of --repo-root: process cwd after the rail cds there is NOT the
  // Git working directory, so a cwd-relative existence check misses ../origin.git.
  const sub = path.join(mainRepo, 'nested-cwd');
  fs.mkdirSync(sub, { recursive: true });

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-relroot', {
    publishBranch: 'origin',
    repoRoot: sub,
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `relative origin on --repo-root must not be refused\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  const payload = JSON.parse(fs.readFileSync(w.payload, 'utf8'));
  assert.strictEqual(payload.publish_branch, 'origin', combined);
});

// MUST-FIX offload-same-repo-sync: --repo-root equal to the caller's clone must
// skip local branch synchronization, matching the documented contract. Scheduling
// sync whenever REPO_ROOT is nonempty created or advanced a local branch the
// contract promises to leave alone.
test('offload repo-root: --repo-root equal to the caller clone skips sync and reports repo_root_branch null', { timeout: 90000 }, () => {
  const dir = mk('offload-sameroot-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, cloneRepo } = fx;

  const before = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-sameroot'],
    { cwd: cloneRepo, encoding: 'utf8', env });
  assert.strictEqual((before.stdout || '').trim(), '', 'fixture clone must not already hold the candidate branch');

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-sameroot', { repoRoot: cloneRepo });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.repo_root_branch, null,
    `same-repository --repo-root must report repo_root_branch null\n${combined}`);
  assert.strictEqual('repo_root_branch_error' in parsed, false, combined);
  const after = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-sameroot'],
    { cwd: cloneRepo, encoding: 'utf8', env });
  assert.strictEqual((after.stdout || '').trim(), '',
    `same-repository --repo-root must not create or advance the local candidate branch\n${combined}`);
});

// MUST-FIX offload-mixed-output: a diagnostic on stderr must not make resolver JSON
// unparseable. Wrap `node` so offload-target.js still prints valid JSON on stdout
// and a warning on stderr.
test('offload mixed output: resolver stderr warning does not break target JSON', { timeout: 90000 }, () => {
  const dir = mk('offload-mix-resolve-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, cloneRepo } = fx;
  const realNode = process.execPath;
  fs.writeFileSync(path.join(dir, 'bin', 'node'), `#!/usr/bin/env bash
if printf '%s\\n' "$@" | grep -q 'offload-target.js'; then
  echo 'warn: resolver diagnostic' >&2
fi
exec '${realNode.replace(/'/g, `'\\''`)}' "$@"
`, { mode: 0o755 });

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-mix-resolve');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `resolver stderr must not make target JSON unreadable\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.offload && parsed.offload.target, 'ns/build/courier', combined);
});

test('offload mixed output: dispatch/show stderr is not parsed as machine stdout', { timeout: 90000 }, () => {
  const dir = mk('offload-mix-fleet-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', stderrNoise: true });
  const { env, cloneRepo } = fx;

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-mix-fleet');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `fleet stderr must not break task id / task JSON parse\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.offload && parsed.offload.task, '01M0FF40ADTESTTASK0000000A',
    `task id must come from stdout, not a diagnostic ULID on stderr\n${combined}`);
});

// The send verb: the rail creates the task with `fleet dispatch <target>` — the only
// task-creating verb the fleet CLI actually ships. RED control: the stub answers the
// removed `task create` the way the real CLI does (usage + exit 2), so a regression to
// the old call shape fails the send (offload_target_unavailable) instead of passing.
test('offload send verb: fleet dispatch <target> with the payload intact, never task create', { timeout: 90000 }, () => {
  const dir = mk('offload-sendverb-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w, cloneRepo, fleetBin } = fx;

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-send');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.strictEqual(parsed && parsed.status, 'committed', combined);

  const calls = fs.readFileSync(w.calls, 'utf8');
  // GREEN: the send went out as `fleet dispatch <target>`. A resolved size rides as
  // --size (the hub refuses a dispatch without one); this fixture resolves none — the
  // size source contract is "never guessed" — and an explicit parent/root is always
  // carried (a shell dispatch has no current task to inherit a parent from).
  assert.match(calls, /^dispatch ns\/build\/courier /m,
    `send must be \`fleet dispatch <target> ...\`\n${calls}`);
  assert.match(calls, / --parent [0-9A-HJKMNP-TV-Z]{26} | --root new /m,
    `send must carry an explicit parent or root\n${calls}`);
  // RED control armed: the stub refuses the removed verb exactly like the real CLI.
  const probe = cp.spawnSync(fleetBin, ['task', 'create', 'x', '--to', 'y'], { encoding: 'utf8', env });
  assert.strictEqual(probe.status, 2, `the stub must answer the removed verb like the real CLI\n${probe.stdout || ''}`);
  assert.match(probe.stdout || '', /usage: fleet task list/);
  assert.ok(!calls.includes('task create'), `the rail must never call the removed task create verb\n${calls}`);

  // The payload rode in the task text (the positional argument), never on stdin.
  const stdin = fs.readFileSync(w.stdin, 'utf8');
  assert.strictEqual(stdin, '', 'the payload must not ride on stdin any more');
  const text = fs.readFileSync(w.text, 'utf8');
  const payload = JSON.parse(text.split('\n').pop());
  assert.strictEqual(payload.schema, 1);
  assert.strictEqual(payload.kind, 'hetero_dispatch');
  assert.strictEqual(payload.branch, 'feat/offload-send');
});

// The send failed (the shim exits non-zero): the controller refuses with
// offload_target_unavailable — never a silent local fallback. The phase is already
// "submitted" when the send is attempted (the ambiguity contract: the task may exist
// server-side), so the refusal reports the submitted phase, no task id (none came
// back) and unknown counters — never a false zero.
test('offload send failure: a non-zero fleet dispatch refuses offload_target_unavailable', { timeout: 90000 }, () => {
  const dir = mk('offload-sendfail-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'send_fails' });
  const { env, cloneRepo } = fx;

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-sendfail');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  // fleet's own refusal is what gets reported, not the config warning printed before it.
  assert.match(parsed.error, /failed \(rc=7; the task may exist server-side\): fleet: hub refused the dispatch /, combined);
  assert.match(res.stderr, /offload refused .*may exist server-side.*hub refused the dispatch/, combined);
  assert.strictEqual(parsed.reason, 'offload_target_unavailable', combined);
  assert.strictEqual(parsed.branch, null, combined);
  assert.strictEqual(parsed.offload && parsed.offload.task, null,
    `no id back means the refusal claims no task\n${combined}`);
  assert.strictEqual(parsed.offload && parsed.offload.phase, 'submitted', combined);
  assert.strictEqual(parsed.dispatcher_called, true, combined);
  assert.strictEqual(parsed.model_calls, null, 'remote model calls are unknown, not zero');
});

// MUST-FIX offload-receipt-race: the terminal progress update can land before
// the separate [offload:json] comment arrives. The controller must keep
// polling `fleet task show` until both records land, within the original
// deadline — never refuse a healthy dispatch on the first incomplete read.
test('offload receipt race: terminal progress then later artifact comment still succeeds', { timeout: 90000 }, () => {
  const dir = mk('offload-race-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', splitReceipt: true, pollInterval: 1 });
  const { env, w, cloneRepo } = fx;

  const started = Date.now();
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-race');
  const elapsed = Date.now() - started;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `split receipt/comment arrival must not refuse a healthy dispatch\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  const calls = fs.readFileSync(w.calls, 'utf8');
  const showLines = calls.split('\n').filter((l) => l.startsWith('task show '));
  assert.ok(showLines.length >= 2, `controller must re-read the task after the first incomplete read\n${calls}`);
  // The poll interval is real: the two reads are at least one interval apart.
  assert.ok(elapsed >= 1000, `the two poll reads must be separated by the poll interval, elapsed=${elapsed}ms`);
  // The real fleet has no `watch --task`; the controller must never call it.
  assert.ok(!/^watch /m.test(calls), `the controller must never call fleet watch\n${calls}`);
});

function writeLocalGrokStubForPublish(dir) {
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.cwd(), 'deliverable.txt'), 'shipped locally\\n');
process.exit(0);
`, { mode: 0o755 });
}

// MUST-FIX publish-unbounded-wait: a stalled git push must not outlive the remaining
// dispatch deadline. The wrapper sleeps on push; the helper must time out and refuse.
test('--publish-branch: a stalled push is bounded by the remaining dispatch deadline', { timeout: 90000 }, () => {
  const dir = mk('offload-pubhang-');
  const fx = setupFixture(dir, { target: null, executor: 'ok' });
  const { env, cloneRepo } = fx;
  writeLocalGrokStubForPublish(dir);
  const realGit = cp.spawnSync('bash', ['-lc', 'command -v git'], { encoding: 'utf8' }).stdout.trim() || '/usr/bin/git';
  fs.writeFileSync(path.join(dir, 'bin', 'git'), `#!/usr/bin/env bash
for a in "$@"; do
  if [ "$a" = "push" ]; then
    sleep 40
    break
  fi
done
exec '${realGit.replace(/'/g, `'\\''`)}' "$@"
`, { mode: 0o755 });

  const started = Date.now();
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-pubhang', {
    publishBranch: 'origin',
    timeout: '3s',
    spawnTimeout: 25000,
  });
  const elapsed = Date.now() - started;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(elapsed < 20000, `stalled push must be killed by the remaining deadline, elapsed=${elapsed}ms\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.notStrictEqual(parsed.status, 'committed',
    `a timed-out publication must not report committed\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
});

// MUST-FIX publish-extra-tags: push.followTags must not publish unrelated annotated tags.
test('--publish-branch: push.followTags does not publish an unrelated annotated tag', { timeout: 90000 }, () => {
  const dir = mk('offload-pubtags-');
  const fx = setupFixture(dir, { target: null, executor: 'ok' });
  const { env, cloneRepo, originDir } = fx;
  writeLocalGrokStubForPublish(dir);
  git(cloneRepo, ['config', 'push.followTags', 'true'], env);
  git(cloneRepo, ['tag', '-a', 'local-only-tag', '-m', 'stay local'], env);

  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-pubtags', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  const remoteHead = git(originDir, ['rev-parse', 'refs/heads/feat/offload-pubtags'], env);
  assert.strictEqual(remoteHead, parsed.commit, combined);
  const remoteTag = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/tags/local-only-tag'],
    { cwd: originDir, encoding: 'utf8', env });
  assert.strictEqual((remoteTag.stdout || '').trim(), '',
    `an unpublished annotated tag must stay local when push.followTags is enabled\n${combined}`);
  const localTag = git(cloneRepo, ['rev-parse', 'refs/tags/local-only-tag'], env);
  assert.ok(localTag, `the annotated tag must still exist locally\n${combined}`);
});

test('offload receipt deadline: the poll wait stays inside the remaining budget', () => {
  const src = fs.readFileSync(HETERO, 'utf8');
  assert.match(src, /offload_capture timeout "\$\(offload_read_outer_timeout "\$remaining"\)" "\$fleet_bin" task show/);
  assert.doesNotMatch(src, /offload_capture timeout 60 "\$fleet_bin" task show/);
  assert.doesNotMatch(src, /fleet_bin" watch --task/);
  assert.doesNotMatch(src, /outer=\$\(\(secs \+ 60\)\)/);
  assert.match(src, /produced the receipt pair after the original deadline/);
});

// The stub answers `watch --task` the way the real fleet does (rejection),
// so a regression to the removed wait shape fails loudly in every fixture.
test('offload stub: fleet watch --task is rejected like the real fleet', { timeout: 90000 }, () => {
  const dir = mk('offload-watch-reject-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const { env, w } = fx;
  const probe = cp.spawnSync(fx.fleetBin, ['watch', '--task', '01M0FF40ADTESTTASK0000000A', '--timeout', '5'], { encoding: 'utf8', env });
  assert.notStrictEqual(probe.status, 0, 'watch --task must be rejected');
  assert.match(`${probe.stdout || ''}${probe.stderr || ''}`, /one of --pid, --until-file, --until is required/);
  const ok = cp.spawnSync(fx.fleetBin, ['watch', '--until-file', '/nonexistent'], { encoding: 'utf8', env });
  assert.strictEqual(ok.status, 0, 'watch with a real selector is accepted');
  // The rejected --task call is recorded, the accepted one too.
  const calls = fs.readFileSync(w.calls, 'utf8');
  assert.match(calls, /^watch --task /m);
  assert.match(calls, /^watch --until-file /m);
});

// A remote task that ends in a terminal state without the receipt pair:
// the ctl refuses offload_remote_failed fast (initial read + 2 re-reads),
// carrying the remote's reason, well inside the wait bound.
test('offload remote failure: terminal state without the receipt pair refuses offload_remote_failed fast', { timeout: 90000 }, () => {
  const dir = mk('offload-remote-fail-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', terminalState: 'failed', pollInterval: 1 });
  const { env, w, cloneRepo } = fx;
  const started = Date.now();
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-remote-fail');
  const elapsed = Date.now() - started;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit for a terminal task without the receipt pair\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.strictEqual(parsed.reason, 'offload_remote_failed', combined);
  assert.ok(elapsed < 5000, `terminal-state refusal must be fast (poll 1s + 2 re-reads), elapsed=${elapsed}ms`);
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  const showLines = calls.split('\n').filter((l) => l.startsWith('task show '));
  assert.ok(showLines.length >= 3, `terminal state must be re-read at most 2 times before refusing\n${calls}`);
  assert.ok(showLines.length <= 5, `terminal-state reads must stay bounded\n${calls}`);
});

// A declined receipt line ends the wait immediately — no [offload:json] ref
// needed — and the refusal carries the remote's reason.
test('offload remote failure: a declined receipt refuses immediately with the remote reason', { timeout: 90000 }, () => {
  const dir = mk('offload-declined-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'nofetch', receiptStatus: 'declined', pollInterval: 1, terminalState: 'running' });
  const { env, w, cloneRepo } = fx;
  const started = Date.now();
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-declined');
  const elapsed = Date.now() - started;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit for a declined receipt\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.strictEqual(parsed.reason, 'offload_remote_failed', combined);
  assert.ok(elapsed < 5000, `declined receipt must end the wait immediately, elapsed=${elapsed}ms`);
});

// Three consecutive task-show failures stop the wait (no infinite retry).
test('offload poll: three consecutive task show failures stop the wait', { timeout: 90000 }, () => {
  const dir = mk('offload-show-fails-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', showFails: true, pollInterval: 1 });
  const { env, w, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-show-fails');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit when task show always fails\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.match(`${parsed.error || ''}`, /task show|hub unreachable/, combined);
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  // Only the wait's reads (the created task id) count; an unrelated
  // prefetch read of another id must not inflate the count.
  const showLines = calls.split('\n').filter((l) => l.startsWith('task show 01M0FF40ADTESTTASK0000000A '));
  assert.strictEqual(showLines.length, 3, `exactly 3 wait reads before the wait stops\n${calls}`);
});

// A failed first read followed by successes must reset the failure count: with
// the receipt held back until the third successful read, the wait must finish
// normally instead of treating the stale rc as three consecutive failures.
test('offload poll: a failure followed by successes recovers and completes', { timeout: 90000 }, () => {
  const dir = mk('offload-poll-recover-');
  const fx = setupFixture(dir, {
    target: 'ns/build/courier', executor: 'ok', pollInterval: 1,
    showFailPattern: ['F', 'S', 'S', 'S'], showRefAfterSuccess: 3,
  });
  const { env, w, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-poll-recover');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0 after a transient read failure\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  const showLines = calls.split('\n').filter((l) => l.startsWith('task show 01M0FF40ADTESTTASK0000000A '));
  assert.ok(showLines.length >= 4, `recovery must read at least fail+3 successes\n${calls}`);
});

// Fail/success interleaving never reaches three consecutive failures.
test('offload poll: interleaved failures and successes never count as consecutive', { timeout: 90000 }, () => {
  const dir = mk('offload-poll-interleave-');
  const fx = setupFixture(dir, {
    target: 'ns/build/courier', executor: 'ok', pollInterval: 1,
    showFailPattern: ['F', 'S', 'F', 'S', 'F', 'S'], showRefAfterSuccess: 3,
  });
  const { env, w, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-poll-interleave');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0 for interleaved read failures\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  const showLines = calls.split('\n').filter((l) => l.startsWith('task show 01M0FF40ADTESTTASK0000000A '));
  assert.ok(showLines.length >= 6, `interleaved failures must keep polling\n${calls}`);
});

// A hung single read is cut by the per-read cap (shortened only for this test)
// and counted as one failure; the next read completes the wait.
test('offload poll: a hung single read is capped and retried, not consuming the whole wait', { timeout: 90000 }, () => {
  const dir = mk('offload-poll-hang-');
  const fx = setupFixture(dir, {
    target: 'ns/build/courier', executor: 'ok', pollInterval: 1,
    showHangFirst: true, readTimeout: 1,
  });
  const { env, w, cloneRepo } = fx;
  const started = Date.now();
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-poll-hang');
  const elapsed = Date.now() - started;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0 after a hung first read is capped\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  // The stub sleeps 30s and exits 0 when it wakes, so only the 1s per-read
  // cap can cut it: without the cap the whole wait would stall for 30s.
  assert.ok(elapsed < 10000, `hung read must be cut by the per-read timeout, elapsed=${elapsed}ms`);
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  const showLines = calls.split('\n').filter((l) => l.startsWith('task show 01M0FF40ADTESTTASK0000000A '));
  assert.ok(showLines.length >= 2, `a hung read must be followed by a retry\n${calls}`);
});

// Negative control for the per-read cap: the cap is min(60, remaining), so a
// test-shortened cap must not exceed the remaining budget.
test('offload poll: per-read cap is min(read cap, remaining budget)', () => {
  const src = fs.readFileSync(HETERO, 'utf8');
  assert.match(src, /AUTOPILOT_OFFLOAD_READ_TIMEOUT_SECONDS/);
  assert.match(src, /cap=60/, 'per-read cap must default to 60 seconds');
  assert.match(src, /\[ "\$secs" -gt "\$cap" \] && secs="\$cap"/);
  assert.match(src, /read_rc=0/, 'each poll iteration must reset read_rc before reading');
});

test('--publish-branch: SSH prompts are forced through the failing askpass helper', () => {
  const src = fs.readFileSync(HETERO, 'utf8');
  assert.match(src, /SSH_ASKPASS=\/bin\/false SSH_ASKPASS_REQUIRE=force/);
});

// Three silent reads (no stdout, no stderr) must still name the failure:
// OFFLOAD_WAIT_ERROR falls back to the exit code, so the refusal explains
// that task show failed instead of carrying an empty tail.
test('offload poll: three silent task show failures still name the exit code', { timeout: 90000 }, () => {
  const dir = mk('offload-silent-fails-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', showSilentFails: true, pollInterval: 1 });
  const { env, w, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-silent-fails');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit when task show fails silently\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.match(`${parsed.error || ''}`, /exit code 124/, `silent failure must fall back to the exit code\n${combined}`);
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  const showLines = calls.split('\n').filter((l) => l.startsWith('task show 01M0FF40ADTESTTASK0000000A '));
  assert.strictEqual(showLines.length, 3, `exactly 3 wait reads before the wait stops\n${calls}`);
});

// Parse alignment: a receipt line carried in a comment's body field (not
// text) must be read by offload_parse_task_doc exactly like by the wait.
test('offload parse: a receipt line in a body-field comment is accepted', { timeout: 90000 }, () => {
  const dir = mk('offload-body-receipt-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', commentField: 'body' });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-body-receipt');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `body-field receipt must be accepted\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
});

// Parse alignment: a declined receipt line ending at end-of-line (no
// trailing sha=/log=) ends the wait, as the wait's own declined test allows.
test('offload remote failure: a declined receipt ending at end-of-line refuses immediately', { timeout: 90000 }, () => {
  const dir = mk('offload-declined-eol-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'nofetch', receiptStatus: 'declined', pollInterval: 1, terminalState: 'running', declinedAtEol: true });
  const { env, cloneRepo } = fx;
  const started = Date.now();
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-declined-eol');
  const elapsed = Date.now() - started;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit for a declined receipt at end-of-line\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.strictEqual(parsed.reason, 'offload_remote_failed', combined);
  assert.ok(elapsed < 5000, `declined receipt at end-of-line must end the wait immediately, elapsed=${elapsed}ms`);
});

// A declined receipt refuses immediately (the wait accepts it, so the task
// is never terminal-state re-read) and the refusal carries the remote's
// reason from its comment.
test('offload remote failure: a declined receipt carries the remote reason and does not re-read', { timeout: 90000 }, () => {
  const dir = mk('offload-declined-reason-');
  const fx = setupFixture(dir, {
    target: 'ns/build/courier', executor: 'nofetch', receiptStatus: 'declined',
    pollInterval: 1, terminalState: 'running', reasonComment: 'build host declined: quota exhausted on this seat',
  });
  const { env, w, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-declined-reason');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit for a declined receipt\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.strictEqual(parsed.reason, 'offload_remote_failed', combined);
  assert.match(`${parsed.error || ''}`, /quota exhausted on this seat/, `refusal must carry the remote's reason\n${combined}`);
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  const showLines = calls.split('\n').filter((l) => l.startsWith('task show 01M0FF40ADTESTTASK0000000A '));
  assert.ok(showLines.length <= 5, `declined receipt must not be re-read like a terminal state\n${calls}`);
});

// A terminal task without the receipt pair refuses with the remote's
// reason from its comment, not a bare state message.
test('offload remote failure: a terminal task carries the remote reason', { timeout: 90000 }, () => {
  const dir = mk('offload-terminal-reason-');
  const fx = setupFixture(dir, {
    target: 'ns/build/courier', executor: 'ok', terminalState: 'failed', pollInterval: 1,
    reasonComment: 'executor crashed: OOM-killed while building',
  });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-terminal-reason');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit for a terminal task without the receipt pair\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.strictEqual(parsed.reason, 'offload_remote_failed', combined);
  assert.match(`${parsed.error || ''}`, /OOM-killed while building/, `refusal must carry the remote's reason\n${combined}`);
});
// ── bundle readback (no --publish-branch): the candidate arrives via fleet bundle ──
// Without --publish-branch, a committed result carrying offload_bundle must be
// read back from the bundle — the branch never lands on origin, yet the ctl
// reports committed with the receipt sha. This is the negative control for the
// old push-to-origin requirement: restore the push and the origin assertion
// below goes red.
test('bundle readback: committed without --publish-branch reads back from the fleet bundle, no origin push', { timeout: 90000 }, () => {
  const dir = mk('offload-bundle-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'bundle' });
  const { env, cloneRepo, originDir, w } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-bundle');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.offload && parsed.offload.receipt_status, 'committed', `offload.receipt_status must be committed\n${combined}`);
  assert.strictEqual(parsed.offload && parsed.offload.receipt_sha, parsed.commit, `offload.receipt_sha must equal the reported commit\n${combined}`);
  // The branch was NEVER pushed to origin in bundle mode.
  const remoteHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-bundle'],
    { cwd: originDir, encoding: 'utf8', env });
  assert.strictEqual((remoteHead.stdout || '').trim(), '', `bundle mode must not push the branch to origin\n${combined}`);
  // The ctl read the candidate back locally from the bundle.
  const localHead = git(cloneRepo, ['rev-parse', 'refs/remotes/origin/feat/offload-bundle'], env);
  assert.strictEqual(localHead, parsed.commit, `local refs/remotes/origin head must equal the receipt sha\n${combined}`);
  // The executor shipped a bundle (log marker) and the ctl fetched it.
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  assert.match(calls, /^bundle /m, `executor must ship a fleet bundle\n${calls}`);
});

// Negative control: a corrupted bundle (fleet fetch returns garbage) must be
// refused — verify fails, committed is never reported.
test('bundle readback: a corrupted bundle download is refused, never committed', { timeout: 90000 }, () => {
  const dir = mk('offload-bundle-bad-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'bundle_bad' });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-bundle-bad');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(parsed ? parsed.status : null, 'committed', `corrupted bundle must not report committed\n${combined}`);
  assert.strictEqual(parsed ? parsed.status : null, 'refused', combined);
  const errText = `${parsed.error || ''} ${parsed.offload && parsed.offload.refused ? parsed.offload.refused : ''}`;
  assert.match(errText, /bundle verify|offload_bundle/i, combined);
});

// Negative control: a valid bundle for a DIFFERENT commit (the base) must be
// refused on the head != receipt sha check, never reported as committed.
test('bundle readback: a bundle for a different commit is refused, never committed', { timeout: 90000 }, () => {
  const dir = mk('offload-bundle-mismatch-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'bundle_mismatch' });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-bundle-mismatch');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(parsed ? parsed.status : null, 'committed', `mismatched bundle must not report committed\n${combined}`);
  assert.strictEqual(parsed ? parsed.status : null, 'refused', combined);
  const errText = `${parsed.error || ''} ${parsed.offload && parsed.offload.refused ? parsed.offload.refused : ''}`;
  assert.match(errText, /offload_bundle|head.*!=.*receipt|receipt sha/i, combined);
});

// Bundle path against a push-counting bare origin: the executor ships via fleet
// bundle only, so the origin pre-receive hook must see 0 pushes, the reported
// commit must be the executor's, and the local readback must bind to it. A
// push-then-delete would leave no ref, so only the count catches it.
test('bundle readback: bare origin pre-receive sees 0 pushes and the commit is correct', { timeout: 90000 }, () => {
  const dir = mk('offload-bundle-pushcount-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'bundle', preReceiveCount: true });
  const { env, cloneRepo, originDir, w } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-bundle-pushcount');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.offload && parsed.offload.receipt_sha, parsed.commit, combined);
  assert.strictEqual(parsed.commit, fs.readFileSync(w.head, 'utf8').trim(), `reported commit must be the executor's commit\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `bundle path must never push to origin (pre-receive count)\n${combined}`);
  const remoteHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-bundle-pushcount'],
    { cwd: originDir, encoding: 'utf8', env });
  assert.strictEqual((remoteHead.stdout || '').trim(), '', `bundle mode must not leave a branch on origin\n${combined}`);
  assert.strictEqual(git(cloneRepo, ['rev-parse', 'refs/remotes/origin/feat/offload-bundle-pushcount'], env), parsed.commit, combined);
});

// Bundle upload failure: the fleet fetch serves nothing for the bundle ref, so
// the ctl must fail, push 0 times, and never fall back to a local verification
// (no origin fetch of the branch, no local refs/remotes/origin entry).
test('bundle readback: bundle upload failure is refused with 0 pushes and 0 local verification', { timeout: 90000 }, () => {
  const dir = mk('offload-bundle-uploadfail-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'bundle_upload_fail', preReceiveCount: true });
  const { env, cloneRepo, originDir } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-bundle-uploadfail');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit on bundle upload failure\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.notStrictEqual(parsed.status, 'committed', `bundle upload failure must not report committed\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `bundle upload failure must not push to origin\n${combined}`);
  const remoteHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/offload-bundle-uploadfail'],
    { cwd: originDir, encoding: 'utf8', env });
  assert.strictEqual((remoteHead.stdout || '').trim(), '', `failed bundle must not leave a branch on origin\n${combined}`);
  const localHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/feat/offload-bundle-uploadfail'],
    { cwd: cloneRepo, encoding: 'utf8', env });
  assert.strictEqual((localHead.stdout || '').trim(), '', `failed bundle must not fetch the branch locally\n${combined}`);
});

// Hostile ambient git config: GIT_CONFIG_COUNT/KEY_n/VALUE_n forcing
// protocol.*.allow=never (plus an empty GIT_ALLOW_PROTOCOL) must not break the
// bundle verify/fetch — the ctl scrubs them for those git calls only. The
// hostile vars are set only for the dispatch call; the fixture's own git
// calls run on a clean env so the setup itself is not the thing under test.
test('bundle readback: succeeds under hostile GIT_CONFIG_* / GIT_ALLOW_PROTOCOL', { timeout: 90000 }, () => {
  const dir = mk('offload-bundle-gitenv-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'bundle', preReceiveCount: true });
  const { env, cloneRepo, w } = fx;
  const hostileEnv = { ...env };
  hostileEnv.GIT_ALLOW_PROTOCOL = '';
  hostileEnv.GIT_CONFIG_COUNT = '2';
  hostileEnv.GIT_CONFIG_KEY_0 = 'protocol.file.allow';
  hostileEnv.GIT_CONFIG_VALUE_0 = 'never';
  hostileEnv.GIT_CONFIG_KEY_1 = 'protocol.allow';
  hostileEnv.GIT_CONFIG_VALUE_1 = 'never';
  const { res, parsed } = dispatch(cloneRepo, hostileEnv, 'feat/offload-bundle-gitenv');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0 under hostile git env\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.strictEqual(parsed.offload && parsed.offload.receipt_sha, parsed.commit, combined);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `hostile-env bundle path must never push\n${combined}`);
  assert.strictEqual(git(cloneRepo, ['rev-parse', 'refs/remotes/origin/feat/offload-bundle-gitenv'], env), parsed.commit, combined);
});

// Negative control for the push-count assertion above: with the executor's
// push restored (pushControl), the pre-receive count must go red even though
// the bundle path still reports committed. Proves the count — not the
// surviving-ref list — is what catches a push.
test('bundle readback: negative control — restoring the bundle-mode push makes the push count red', { timeout: 90000 }, () => {
  const dir = mk('offload-bundle-pushctl-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'bundle', preReceiveCount: true, pushControl: true });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-bundle-pushctl');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout from push-control fixture\n${combined}`);
  assert.ok(countLines(path.join(dir, 'push-count')) >= 1, `push-control fixture must push (pre-receive count > 0)\n${combined}`);
});

// ── §1: the result readback must not pre-create the fetch destination ──────────
// The real `fleet fetch` refuses an EXISTING destination before any connection
// ("refused: exists; pass --overwrite"), and mktemp pre-creates the file — the ctl
// used to lose that race and mask every readback as offload_result_unreadable.

// The fake fleet pins the real CLI's exists-refusal (see the fetch handler in
// executorScript); the first test pins the ctl side against it. The contract
// itself is pinned against the REAL CLI by the second test.

test('offload readback: a result fetch failure surfaces the fleet reason, not a bare unreadable', { timeout: 90000 }, () => {
  const dir = mk('offload-fetch-reason-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'fetch_result_fails', pollInterval: 1 });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-fetch-reason');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit when the result artifact cannot be fetched\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.strictEqual(parsed.reason, 'offload_result_unreadable', combined);
  // The fleet stderr line must reach the refusal detail (first line, ≤300 chars).
  assert.match(`${parsed.error || ''}`, /blob_not_found/, `the fleet reason must be carried in the refusal detail\n${combined}`);
});

function fleetContractSkipped() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    try { fs.accessSync(path.join(dir, 'fleet'), fs.constants.X_OK); return false; } catch { /* next dir */ }
  }
  return 'SKIP: fleet not on PATH';
}

test('real fleet fetch: an existing destination is refused before any connection (contract pin)', { skip: fleetContractSkipped(), timeout: 120000 }, () => {
  const dir = mk('offload-real-fleet-');
  const ref = 'a'.repeat(64);
  // An empty destination file: exactly the shape the ctl's mktemp used to hand
  // to fleet fetch. Nothing is uploaded — the ref never exists.
  const existing = path.join(dir, 'exists.bin');
  fs.writeFileSync(existing, '');
  const r = cp.spawnSync('fleet', ['fetch', ref, existing], { encoding: 'utf8', timeout: 60000 });
  const err = r.stderr || '';
  if (r.status !== 0 && !/exists/.test(err) && /courier|socket|unreachable|connect/i.test(err)) {
    // This host has a fleet binary but no live hub: the exists contract cannot
    // be probed here (the fake-fleet strictness above still guards the ctl).
    console.log('SKIP: hub unreachable');
    return;
  }
  assert.notStrictEqual(r.status, 0, `fleet fetch onto an existing file must fail\n${err}${r.stdout || ''}`);
  assert.match(err, /exists/, `the refusal must name the exists reason\n${err}`);
  // A fresh path must NOT be refused as exists (normally blob_not_found; a hub
  // that is unreachable at all skips the contrast half — the first half above
  // already pinned the exists contract).
  const fresh = path.join(dir, 'fresh.bin');
  const r2 = cp.spawnSync('fleet', ['fetch', ref, fresh], { encoding: 'utf8', timeout: 60000 });
  const err2 = r2.stderr || '';
  if (!/blob_not_found/.test(err2) && r2.status !== 0 && !/exists/.test(err2)) {
    console.log('SKIP: hub unreachable');
    return;
  }
  assert.doesNotMatch(err2, /exists/, `a fresh destination must not be refused as exists\n${err2}`);
});

// ── §2: the payload carries the USER-supplied engine identity only ─────────────
// The endpoint name here is deliberately NOT on this host's local-endpoint list: a
// listed name (llmgw) implies --sandbox bwrap and dies in the bwrap preflight on
// hosts without user namespaces, BEFORE the offload decision — the sender makes no
// registry judgment of its own, that is the executor's job.
test('offload payload: an explicit --endpoint travels as a name with local_only, never a URL', { timeout: 90000 }, () => {
  const dir = mk('offload-ep-payload-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', pollInterval: 1 });
  const { env, w, cloneRepo } = fx;
  // A resolvable endpoint in the autopilot namespace (loopback URL + token): the
  // sender's readiness probe (resolve-endpoint.sh) must pass for the dispatch to
  // reach the offload decision. The name carries the xai family so the private-repo
  // CN lane accepts it without any registry entry.
  env.AUTOPILOT_ENDPOINT_TESTGW_GROK_URL = 'http://127.0.0.1:9/v1';
  env.AUTOPILOT_ENDPOINT_TESTGW_GROK_TOKEN = 'test-token-not-a-credential';
  // The fixture endpoint serves no /models route: the documented probe opt-out.
  env.AUTOPILOT_ENDPOINT_PREPROBE = 'off';
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-ep', {
    runner: 'cc-shim', model: 'glimmer-1.5', endpoint: 'testgw_grok',
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  const payload = JSON.parse(fs.readFileSync(w.payload, 'utf8'));
  assert.strictEqual(payload.endpoint, 'testgw_grok', `payload endpoint must be the NAME\n${combined}`);
  assert.strictEqual(payload.local_only, true, 'an endpoint payload sets local_only');
  assert.strictEqual(payload.runner, 'cc-shim', 'the user-supplied runner is carried');
  assert.strictEqual(payload.model, 'glimmer-1.5', 'the user-supplied model is carried');
  const text = fs.readFileSync(w.payload, 'utf8');
  assert.doesNotMatch(text, /http/, `the payload must not carry addresses, only the endpoint name\n${text}`);
});

test('offload payload: no engine flags → runner/model/endpoint null, the executor picks', { timeout: 90000 }, () => {
  const dir = mk('offload-null-engine-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', pollInterval: 1 });
  const { env, w, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-null-engine', { noEngine: true });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  const payload = JSON.parse(fs.readFileSync(w.payload, 'utf8'));
  assert.strictEqual(payload.runner, null, `runner must be null, never "${payload.runner}"\n${combined}`);
  assert.strictEqual(payload.model, null, `model must be null, never "${payload.model}"\n${combined}`);
  assert.strictEqual(payload.endpoint, null, 'endpoint must be null');
  assert.strictEqual(payload.local_only, false, 'local_only is false without an endpoint');
});

// ── §3: an unset offload target on a control host says so on stderr ────────────
test('offload unset target on a control host: stderr names the missing target and the local run', { timeout: 90000 }, () => {
  const dir = mk('offload-ctl-nohint-');
  const fx = setupFixture(dir, { target: null });
  const { env, cloneRepo } = fx;
  env.FLEET_ADDRESS = 'testns/test-ctl/lane'; // courier ends in -ctl → control host
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
'use strict';
process.exit(0);
`, { mode: 0o755 });
  const { res } = dispatch(cloneRepo, env, 'feat/offload-ctl-nohint');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.match(res.stderr || '', /沒有設定轉送目標/, `the ctl must say the target is unset\n${combined}`);
  assert.match(res.stderr || '', /留在本機跑/, `the ctl must say the run stays local\n${combined}`);
});

test('offload unset target on a non-ctl seat: no hint on stderr', { timeout: 90000 }, () => {
  const dir = mk('offload-nonsctl-');
  const fx = setupFixture(dir, { target: null });
  const { env, cloneRepo } = fx;
  env.FLEET_ADDRESS = 'testns/build/lane'; // courier is not a ctl
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.cwd(), 'deliverable.txt'), 'shipped locally\\n');
process.exit(0);
`, { mode: 0o755 });
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-nonctl');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected the local run to succeed\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.doesNotMatch(res.stderr || '', /沒有設定轉送目標/, `non-ctl seats stay quiet\n${combined}`);
});

test('offload target set: no unset hint even on a control host', { timeout: 90000 }, () => {
  const dir = mk('offload-target-set-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', pollInterval: 1 });
  const { env, cloneRepo } = fx;
  env.FLEET_ADDRESS = 'testns/test-ctl/lane';
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-target-set');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.doesNotMatch(res.stderr || '', /沒有設定轉送目標/, `a set target prints nothing\n${combined}`);
});

// ── §4: a remote failure's own reason reaches the operator ──────────────────────
test('offload precondition_failed result: the remote reason reaches stderr, unmasked', { timeout: 90000 }, () => {
  const dir = mk('offload-precond-');
  const reason = 'remote data class gate refused: private repo over a cloud endpoint';
  const fx = setupFixture(dir, {
    target: 'ns/build/courier', executor: 'refused', receiptStatus: 'precondition_failed',
    resultError: reason, pollInterval: 1,
  });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-precond');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 1, `a non-committed result exits 1\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'precondition_failed', combined);
  assert.match(res.stderr || '', /遠端結果 precondition_failed/, `the remote verdict needs a stderr line\n${combined}`);
  assert.match(res.stderr || '', /private repo over a cloud endpoint/, `the remote reason must reach stderr\n${combined}`);
});

test('offload validated failure result: stderr carries the remote reason, exit 1', { timeout: 90000 }, () => {
  const dir = mk('offload-failure-stderr-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'refused', receiptStatus: 'failure', pollInterval: 1 });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-failure-stderr');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 1, `a non-committed result exits 1\n${combined}`);
  assert.strictEqual(parsed.status, 'failure', combined);
  assert.match(res.stderr || '', /遠端結果 failure/, `the remote verdict needs a stderr line\n${combined}`);
  assert.match(res.stderr || '', /executor refused the run/, `the remote reason must reach stderr\n${combined}`);
});

// ── §4b: the remote lane_busy verdict reaches the operator unmasked ────────────
// Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: the digest lock the ctl itself holds made
// the remote rail answer lane_busy with a document that carried no run_id — the ctl
// answered bad:run_id_missing and the real reason never surfaced. The intake's
// repaired document (run_id re-bound, a one-line error naming the digest lock and
// the holder) must validate and print the remote verdict with the reason; the raw
// unrepaired shape must still be refused (negative control: removing the intake
// repair turns the first test red into exactly that refusal).
test('offload lane_busy result: verdict + lock/holder reason on stderr, no run_id_missing', { timeout: 90000 }, () => {
  const dir = mk('offload-lanebusy-');
  const fx = setupFixture(dir, {
    target: 'ns/build/courier', executor: 'lane_busy', receiptStatus: 'lane_busy', pollInterval: 1,
  });
  const { env, cloneRepo } = fx;
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
'use strict';
process.exit(0);
`, { mode: 0o755 });
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-lanebusy', { fleetTask: '01M0FF40ADTESTTASK0000000A' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 1, `a non-committed result exits 1\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'lane_busy', combined);
  assert.match(res.stderr || '', /遠端結果 lane_busy/, `the remote verdict needs a stderr line\n${combined}`);
  assert.match(res.stderr || '', /digest:01M0FF40ADTESTTASK0000000A/, `the lock name must reach stderr\n${combined}`);
  assert.match(res.stderr || '', /ns\/other-host\/build-courier/, `the lock holder must reach stderr\n${combined}`);
  assert.doesNotMatch(res.stderr || '', /run_id_missing/, `no run_id_missing may remain\n${combined}`);
});

test('offload lane_busy raw shape (negative control): the unrepaired document is refused with run_id_missing', { timeout: 90000 }, () => {
  const dir = mk('offload-lanebusy-raw-');
  const fx = setupFixture(dir, {
    target: 'ns/build/courier', executor: 'lane_busy_raw', receiptStatus: 'lane_busy', pollInterval: 1,
  });
  const { env, cloneRepo } = fx;
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
'use strict';
process.exit(0);
`, { mode: 0o755 });
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-lanebusy-raw', { fleetTask: '01M0FF40ADTESTTASK0000000A' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.strictEqual(parsed.reason, 'offload_result_invalid', combined);
  assert.match(`${parsed.error || ''}`, /run_id_missing/, `the refusal must name the missing run binding\n${combined}`);
});

test('offload result invalid: the refusal detail carries the remote reason (belt)', { timeout: 90000 }, () => {
  const dir = mk('offload-invalid-reason-');
  const fx = setupFixture(dir, {
    target: 'ns/build/courier', executor: 'precondition_raw', receiptStatus: 'precondition_failed', pollInterval: 1,
  });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-invalid-reason');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.strictEqual(parsed.reason, 'offload_result_invalid', combined);
  assert.match(`${parsed.error || ''}`, /遠端原因：remote data class gate refused the run/, `the refusal detail must append the remote reason\n${combined}`);
  assert.match(res.stderr || '', /offload refused \(offload_result_invalid\)/, `the refusal needs a stderr line\n${combined}`);
  assert.match(res.stderr || '', /remote data class gate refused the run/, `the remote reason must reach stderr\n${combined}`);
});

test('offload declined receipt: the decline reason is visible on stderr too', { timeout: 90000 }, () => {
  const dir = mk('offload-declined-stderr-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'nofetch', receiptStatus: 'declined', pollInterval: 1, terminalState: 'running' });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-declined-stderr');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', combined);
  assert.strictEqual(parsed.reason, 'offload_remote_failed', combined);
  assert.match(res.stderr || '', /offload refused \(offload_remote_failed\)/, `the refusal needs a stderr line\n${combined}`);
  assert.match(res.stderr || '', /was declined by the build host/, `the decline reason must reach stderr\n${combined}`);
});

// ── §5: the real payload, bridge-tested against the REAL executor intake ───────
// The sender (dispatch-hetero.sh above) captures the payload verbatim; the intake
// (scripts/offload-intake.js) is fed exactly those bytes with a fake dispatch bin.
// Both runner spellings an endpoint admits must pass: the user-supplied "local"
// (the rail's own daily `--runner local --endpoint <name>`) and the default
// "cc-shim". Negative control: reverting the intake's runner admission to
// cc-shim-only turns the local-spelling half red.
//
// The endpoint is deliberately NOT on this host's in-code list (llmgw would trip
// the sender's bwrap preflight): the intake side judges it through a pinned
// sandbox pool cache (one published row, loopback address, test-sandbox proof).
function intakeFixture(dir, payload) {
  const state = path.join(dir, 'intake-state');
  const bin = path.join(dir, 'intake-bin');
  const poolHome = path.join(dir, 'pool-home');
  const home = path.join(dir, 'intake-home');
  for (const d of [state, bin, poolHome, home]) fs.mkdirSync(d, { recursive: true });
  // The payload JSON is the LAST line of the task text.
  fs.writeFileSync(path.join(state, 'task-text.txt'), `hetero offload: ${payload.branch}\n\n${JSON.stringify(payload)}\n`);
  // Pinned pool cache: one published row judges testgw_grok local on THIS host.
  const cache = {
    cache_schema: 'model-pool-cache/2',
    section_sources: {
      cloud_operators: 'builtin',
      data_class_policy: 'builtin',
      cn_repo_allowlist_families: 'builtin',
      private_code_exceptions: 'builtin',
      role_pools: 'builtin',
      trio: 'builtin',
      local_engines: 'feed',
    },
    doc: {
      schema: 'fleet.model-pool/1',
      local_engines: [{
        id: 'bridge-gw',
        model: 'glimmer-1.5',
        dispatch: { endpoint: 'testgw_grok', base_url: 'http://127.0.0.1:9/v1', rank: 1, roles: ['implementer'] },
      }],
    },
  };
  fs.writeFileSync(path.join(poolHome, 'model-pool.cache.json'), JSON.stringify(cache));
  // fake fleet: only the verbs the intake calls.
  const fleetBin = path.join(bin, 'fleet');
  fs.writeFileSync(fleetBin, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const state = process.env.INTAKE_STATE;
const a = process.argv.slice(2);
const log = (l) => fs.appendFileSync(path.join(state, 'calls.log'), l + '\\n');
const fakeTask = require(${JSON.stringify(FAKE_TASK)});
if (a[0] === 'whoami') {
  process.stdout.write(JSON.stringify({ address: 'testns/build/intake--claude', member: 'intake--claude' }) + '\\n');
  process.exit(0);
}
if (a[0] === 'message' && a[1] === 'verify') {
  process.stdout.write(JSON.stringify({ message_id: a[2], content: fs.readFileSync(path.join(state, 'task-text.txt'), 'utf8'), truncated: false }) + '\\n');
  process.exit(0);
}
if (a[0] === 'task' && a[1] === 'show') {
  const text = fs.readFileSync(path.join(state, 'task-text.txt'), 'utf8');
  const nl = text.indexOf('\\n');
  process.stdout.write(JSON.stringify({
    task_id: a[2], title: text.slice(0, nl), body: text.slice(nl + 1), ...fakeTask.row(state),
  }) + '\\n');
  process.exit(0);
}
if (a[0] === 'task') {
  log('task ' + a[1] + ' ' + (a[1] === 'close' ? a[4] || '' : a[3] || ''));
  const w = fakeTask.taskWrite(state, a.slice(1));
  process.stderr.write(w.err);
  process.exit(w.rc);
}
if (a[0] === 'upload') {
  const ref = crypto.createHash('sha256').update(fs.readFileSync(a[1])).digest('hex');
  fs.mkdirSync(path.join(state, 'uploads'), { recursive: true });
  fs.copyFileSync(a[1], path.join(state, 'uploads', ref));
  process.stdout.write(ref + '\\n');
  process.exit(0);
}
process.stderr.write('usage: fleet task list\\n');
process.exit(2);
`, { mode: 0o755 });
  // fake dispatch bin: records argv, emits a committed result (synthetic sha →
  // no candidate bundle stamp; a committed result ships byte-identical).
  const railBin = path.join(bin, 'fake-rail.js');
  fs.writeFileSync(railBin, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const args = process.argv.slice(2);
fs.writeFileSync(process.env.BRIDGE_RAIL_ARGS, args.map((x) => JSON.stringify(x)).join('\\n') + '\\n');
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
process.stdout.write(JSON.stringify({
  status: 'committed', runner: 'local', model: val('--model') || null,
  branch: val('--branch') || null, base: val('--base') || null,
  commit: 'c'.repeat(39) + 'a', files_changed: 1, insertions: 1, deletions: 0,
  worktree: null, agent_log: null, error: null,
  dispatcher_called: true, model_calls: 1, mutation_attempts: 0,
  gate_attempts: 0, resources_created: 1,
}) + '\\n');
`, { mode: 0o755 });
  return { state, bin, poolHome, home, fleetBin, railBin };
}

function runIntake(fx, cwd) {
  const railArgsFile = path.join(fx.state, 'rail-args.txt');
  const env = {
    ...process.env,
    HOME: fx.home, // the loopback allowance needs a sandbox HOME (isTestSandbox)
    AUTOPILOT_HOME: fx.poolHome,
    AUTOPILOT_TEST_POOL_LOOPBACK: '1',
    AUTOPILOT_ENDPOINT_TESTGW_GROK_URL: 'http://127.0.0.1:9/v1',
    AUTOPILOT_FLEET_BIN: fx.fleetBin,
    OFFLOAD_INTAKE_DISPATCH_BIN: fx.railBin,
    INTAKE_STATE: fx.state,
    BRIDGE_RAIL_ARGS: railArgsFile,
  };
  return cp.spawnSync('node', [path.join(SCRIPTS, 'offload-intake.js'), '01M0FF40ADTESTTASK0000000A'], {
    encoding: 'utf8', cwd, env, timeout: 60000,
  });
}

test('offload payload bridge: the real payload is accepted by the real intake, runner local and cc-shim', { timeout: 120000 }, (t) => {
  // The runner-local spelling's preflight needs a worktree parent outside any repo,
  // on a real fs (no tmpfs/ramfs, no .git ancestor). Qualify a base with the SAME
  // helper the rail runs — never a re-derived guess — over the system temp and this
  // repo's parent. A host offering neither (all-writable-tmpfs or all-in-repo) keeps
  // the cc-shim spelling; the local spelling is reported skipped with the reason.
  let qualifiedParent = null;
  let probeNote = '';
  for (const base of [process.env.AUTOPILOT_LOCAL_SANDBOX_PARENT, os.tmpdir(), path.join(REPO_ROOT, '..')].filter(Boolean)) {
    const probe = cp.spawnSync(process.execPath, [path.join(SCRIPTS, 'lib', 'local-sandbox-parent.js'), base], { encoding: 'utf8' });
    if (probe.status === 0 && (probe.stdout || '').trim()) {
      qualifiedParent = probe.stdout.trim().split('\n').pop().trim();
      break;
    }
    probeNote = ((probe.stderr || '') + (probe.stdout || '')).trim().split('\n')[0] || 'no qualified base';
  }
  for (const spelling of ['local', 'cc-shim']) {
    if (spelling === 'local' && !qualifiedParent) {
      t.diagnostic(`skipping the local spelling on this host: no qualified sandbox parent (${probeNote})`);
      continue;
    }
    const dir = mk(`offload-bridge-${spelling}-`);
    const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', pollInterval: 1 });
    const { env, w, cloneRepo } = fx;
    if (spelling === 'local') env.AUTOPILOT_LOCAL_SANDBOX_PARENT = qualifiedParent;
    // The runner-local spelling implies the bwrap sandbox; the preflight runs
    // BEFORE the offload decision, so the fixture stubs the probe itself (the
    // offload path never starts a local sandbox — KR1: no worktree, no sandbox).
    fs.writeFileSync(path.join(fx.bin, 'bwrap'), '#!/usr/bin/env bash\n# test stub: the sandbox_preflight probe always succeeds here\nexit 0\n', { mode: 0o755 });
    // A resolvable endpoint in the autopilot namespace (same fixture as the
    // payload test above): the sender's readiness probe must pass.
    env.AUTOPILOT_ENDPOINT_TESTGW_GROK_URL = 'http://127.0.0.1:9/v1';
    env.AUTOPILOT_ENDPOINT_TESTGW_GROK_TOKEN = 'test-token-not-a-credential';
    env.AUTOPILOT_ENDPOINT_PREPROBE = 'off';
    const sent = dispatch(cloneRepo, env, `feat/offload-bridge-${spelling}`, {
      runner: spelling, model: 'glimmer-1.5', endpoint: 'testgw_grok',
    });
    const combined = `${sent.res.stdout || ''}\n${sent.res.stderr || ''}`;
    assert.strictEqual(sent.res.status, 0, `sender run (${spelling}) must succeed\n${combined}`);
    const payload = JSON.parse(fs.readFileSync(w.payload, 'utf8'));
    assert.strictEqual(payload.runner, spelling, `payload must carry the runner (${spelling})\n${combined}`);
    assert.strictEqual(payload.endpoint, 'testgw_grok', `payload must carry the endpoint name (${spelling})\n${combined}`);
    assert.strictEqual(payload.local_only, true, `an endpoint payload sets local_only (${spelling})\n${combined}`);

    // The REAL executor intake consumes the captured payload bytes verbatim.
    const intake = intakeFixture(dir, payload);
    const res = runIntake(intake, cloneRepo);
    const intakeOut = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(res.status, 0, `intake must accept the real payload (${spelling})\n${intakeOut}`);
    const argv = fs.readFileSync(path.join(intake.state, 'rail-args.txt'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const val = (flag) => {
      const i = argv.indexOf(flag);
      return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
    };
    assert.strictEqual(val('--runner'), spelling, `the runner travels unchanged to the dispatch program (${spelling})\n${intakeOut}`);
    assert.strictEqual(val('--endpoint'), 'testgw_grok', `the endpoint name is relayed (${spelling})\n${intakeOut}`);
    assert.strictEqual(val('--model'), 'glimmer-1.5', `the model is relayed (${spelling})\n${intakeOut}`);
    assert.strictEqual(val('--branch'), `feat/offload-bridge-${spelling}`, `the branch is relayed (${spelling})\n${intakeOut}`);
  }
});

// ── §6: remote text on stderr carries no terminal control codes ────────────────
// The remote error (and the decline comment) may carry carriage returns, clear-line
// and set-title codes that would repaint the operator's terminal and mask the real
// reason. The stderr print strips them; the machine JSON keeps the original.
test('offload remote failure: control codes in the remote error are stripped on stderr, kept in the JSON', { timeout: 90000 }, () => {
  const dir = mk('offload-err-ctrl-');
  const hostile = '遠端真的原因：磁碟滿了\r\x1b[K假訊息：已被接管\x1b]0;標題已改\x07';
  const fx = setupFixture(dir, {
    target: 'ns/build/courier', executor: 'refused', receiptStatus: 'failure',
    resultError: hostile, pollInterval: 1,
  });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-err-ctrl');
  const stderr = res.stderr || '';
  const combined = `${res.stdout || ''}\n${stderr}`;
  assert.strictEqual(res.status, 1, `a non-committed result exits 1\n${combined}`);
  const line = stderr.split('\n').find((l) => l.includes('遠端結果 failure'));
  assert.ok(line, `the remote-verdict stderr line must exist\n${combined}`);
  assert.ok(!/[\x00-\x1f\x7f]/.test(line), `stderr line must carry no control characters\n${JSON.stringify(line)}`);
  assert.ok(line.includes('遠端真的原因：磁碟滿了'), `the Chinese reason must survive intact\n${JSON.stringify(line)}`);
  assert.strictEqual(parsed.error, hostile, `the machine JSON keeps the original error verbatim\n${combined}`);
});

test('offload declined receipt: control codes in the remote comment are stripped on stderr', { timeout: 90000 }, () => {
  const dir = mk('offload-declined-ctrl-');
  const hostile = '建置主機拒收：配額用完了\r\x1b[K假訊息\x1b]0;標題已改\x07';
  const fx = setupFixture(dir, {
    target: 'ns/build/courier', executor: 'nofetch', receiptStatus: 'declined',
    pollInterval: 1, terminalState: 'running', reasonComment: hostile,
  });
  const { env, cloneRepo } = fx;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-declined-ctrl');
  const stderr = res.stderr || '';
  const combined = `${res.stdout || ''}\n${stderr}`;
  assert.notStrictEqual(res.status, 0, `expected non-zero exit\n${combined}`);
  assert.strictEqual(parsed.reason, 'offload_remote_failed', combined);
  const line = stderr.split('\n').find((l) => l.includes('offload refused (offload_remote_failed)'));
  assert.ok(line, `the refusal stderr line must exist\n${combined}`);
  assert.ok(!/[\x00-\x1f\x7f]/.test(line), `stderr line must carry no control characters\n${JSON.stringify(line)}`);
  assert.ok(line.includes('建置主機拒收：配額用完了'), `the Chinese reason must survive intact\n${JSON.stringify(line)}`);
  assert.ok(String(parsed.error || '').includes(hostile), `the machine record keeps the original comment verbatim\n${combined}`);
});

// A non-committed remote result that gave no reason (error null, or the key absent)
// must print the no-reason fallback on the stderr verdict line, never the string
// "null". The null case reaches the validated-result stderr line; an artifact that
// omits the required error field is refused by the frozen-contract validator first,
// and that refusal detail must not leak "null" or "undefined" either.
test('offload remote failure: a missing remote error prints the no-reason fallback, never null', { timeout: 90000 }, () => {
  // (a) error: null on a validated non-committed result.
  {
    const dir = mk('offload-err-null-');
    const fx = setupFixture(dir, {
      target: 'ns/build/courier', executor: 'refused', receiptStatus: 'failure',
      resultErrorNull: true, pollInterval: 1,
    });
    const { env, cloneRepo } = fx;
    const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-err-null');
    const stderr = res.stderr || '';
    const combined = `${res.stdout || ''}\n${stderr}`;
    assert.strictEqual(res.status, 1, `a non-committed result exits 1\n${combined}`);
    assert.ok(parsed, `expected JSON stdout\n${combined}`);
    const line = stderr.split('\n').find((l) => l.includes('遠端結果 failure'));
    assert.ok(line, `the remote-verdict stderr line must exist\n${combined}`);
    assert.ok(line.includes('（遠端沒有給原因）'),
      `a null remote error must use the no-reason fallback: ${JSON.stringify(line)}`);
    assert.ok(!line.includes('null'), `the stderr line must never print the string null: ${JSON.stringify(line)}`);
    assert.strictEqual(parsed.error, null, `the machine JSON keeps the error null\n${combined}`);
  }
  // (b) the artifact omits the error key entirely.
  {
    const dir = mk('offload-err-missing-');
    const fx = setupFixture(dir, {
      target: 'ns/build/courier', executor: 'refused', receiptStatus: 'failure',
      resultErrorMissing: true, pollInterval: 1,
    });
    const { env, cloneRepo } = fx;
    const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-err-missing');
    const stderr = res.stderr || '';
    const combined = `${res.stdout || ''}\n${stderr}`;
    assert.notStrictEqual(res.status, 0, `an artifact missing error must be refused\n${combined}`);
    assert.ok(parsed, `expected JSON stdout\n${combined}`);
    assert.strictEqual(parsed.status, 'refused', combined);
    assert.strictEqual(parsed.reason, 'offload_result_invalid', combined);
    const line = stderr.split('\n').find((l) => l.includes('offload refused (offload_result_invalid)'));
    assert.ok(line, `the refusal stderr line must exist\n${combined}`);
    assert.ok(line.includes('missing:error'), `the refusal names the missing field\n${combined}`);
    assert.ok(!line.includes('null'), `an absent error must never be printed as null: ${JSON.stringify(line)}`);
    assert.ok(!line.includes('undefined'), `an absent error must never be printed as undefined: ${JSON.stringify(line)}`);
  }
});

// Negative control: dropping the e==null guard from a mktemp copy of the rail
// makes both no-reason cases leak their stringified value ("null" / "undefined")
// and lose the fallback phrase — the test above goes red.
test('offload remote failure negative control: dropping the e==null guard leaks null and undefined', { timeout: 90000 }, () => {
  const negDir = mk('offload-err-null-neg-');
  const negRail = writePatchedRail(negDir, 'e==null?"":', '', true);
  const fx = setupFixture(negDir, {
    target: 'ns/build/courier', executor: 'refused', receiptStatus: 'failure',
    resultErrorNull: true, pollInterval: 1,
  });
  const { env, cloneRepo } = fx;
  const { res } = dispatch(cloneRepo, env, 'feat/offload-err-null-neg', { railPath: negRail });
  const stderr = res.stderr || '';
  const combined = `${res.stdout || ''}\n${stderr}`;
  const line = stderr.split('\n').find((l) => l.includes('遠端結果 failure'));
  assert.ok(line, `the remote-verdict stderr line must exist\n${combined}`);
  assert.ok(line.includes('null'), `without the guard the null error leaks as "null": ${JSON.stringify(line)}`);
  assert.ok(!line.includes('（遠端沒有給原因）'), `without the guard the fallback must be gone: ${JSON.stringify(line)}`);

  const negDir2 = mk('offload-err-missing-neg-');
  const fx2 = setupFixture(negDir2, {
    target: 'ns/build/courier', executor: 'refused', receiptStatus: 'failure',
    resultErrorMissing: true, pollInterval: 1,
  });
  const { res: res2 } = dispatch(fx2.cloneRepo, fx2.env, 'feat/offload-err-missing-neg', { railPath: negRail });
  const stderr2 = res2.stderr || '';
  const combined2 = `${res2.stdout || ''}\n${stderr2}`;
  const line2 = stderr2.split('\n').find((l) => l.includes('offload refused (offload_result_invalid)'));
  assert.ok(line2, `the missing-field refusal stderr line must exist\n${combined2}`);
  assert.ok(line2.includes('undefined'), `without the guard the absent error leaks as "undefined": ${JSON.stringify(line2)}`);
  assert.ok(!line2.includes('null'), `the refusal line must never print the string null: ${JSON.stringify(line2)}`);
});
// ── publish public guard (fleet 01MA8BP95HTRAZFBRT3WK4MJRN) ──
// A repo the data-class policy classifies `internal` (this table's label for PUBLIC) —
// or an unregistered repo whose push destination host is github.com — never gains remote
// activity via --publish-branch: the candidate comes back as a bundle instead. The
// classification is the ONE existing policy (data-class-policy laneFromRepo + laneEntry);
// the fixture pins the clone's origin to the default origin pin's URL shape and overrides
// the lanes registry through AUTOPILOT_DATA_CLASS_LANES_PATH. Fake URLs carry no
// credentials; the refusals may name the remote NAME only, never a URL.

const PINNED_ORIGIN_URL = 'https://github.com/cookys/autopilot'; // DEFAULT_ORIGIN_PINS[0], https form

// Point the clone's origin at the pinned URL and make git reach it OFFLINE through an
// insteadOf rewrite. The rewrite must live in the GLOBAL config the rail's git calls
// read — GIT_CONFIG_GLOBAL is repointed at it (test-git-env pins the process-wide one,
// and "a test that exercises a global config sets its own GIT_CONFIG_GLOBAL after
// loading this") — while laneFromRepo reads LOCAL config only, so the pinned URL still
// drives classification and fetch/push transport stays on the local bare.
function pinOriginOffline(cloneRepo, env, dir, originDir) {
  git(cloneRepo, ['remote', 'set-url', 'origin', PINNED_ORIGIN_URL], env);
  const globalCfg = path.join(dir, 'home', '.gitconfig');
  fs.writeFileSync(globalCfg,
    '[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = false\n'
    + `[url "${originDir}"]\n\tinsteadOf = ${PINNED_ORIGIN_URL}\n`);
  env.GIT_CONFIG_GLOBAL = globalCfg;
}

// Fixture lanes registry: the lane the pin infers (`autopilot`) gets the given data_class.
function writeLanesRegistry(dir, dataClass) {
  const file = path.join(dir, 'lanes.json');
  fs.writeFileSync(file, JSON.stringify({ lanes: { autopilot: { data_class: dataClass, origin: 'test fixture' } } }));
  return file;
}

test('publish public guard: an internal (public) repo is refused on the control rail before any task', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-ctl-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo, w } = fx;
  // Offline transport for the default-base fetch that runs before the offload decision.
  pinOriginOffline(cloneRepo, env, dir, fx.originDir);
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeLanesRegistry(dir, 'internal');
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-ctl', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `a public repo must be refused\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.match(parsed.error || '', /internal \(public\)/, `the refusal must say the repo is public\n${combined}`);
  assert.match(parsed.error || '', /origin/, `the refusal must name the remote\n${combined}`);
  // No URL in the record: the refusal carries the remote NAME only.
  assert.ok(!combined.includes(PINNED_ORIGIN_URL), `the refusal must not print the URL\n${combined}`);
  // Refused BEFORE any task: no dispatch, no push.
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  assert.ok(!/^dispatch /m.test(calls), `no fleet dispatch for a public repo\n${calls}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `a public repo must never be pushed\n${combined}`);
});

test('publish kill switch: AUTOPILOT_DISABLE_PUBLISH_BRANCH refuses on the control rail before any task', { timeout: 90000 }, () => {
  const dir = mk('pubks-ctl-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo, w } = fx;
  pinOriginOffline(cloneRepo, env, dir, fx.originDir);
  // Private registry: only the kill switch can refuse this publication.
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeLanesRegistry(dir, 'private');
  env.AUTOPILOT_DISABLE_PUBLISH_BRANCH = '1';
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubks-ctl', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `kill switch must refuse\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_branch_disabled', combined);
  assert.match(parsed.error || '', /AUTOPILOT_DISABLE_PUBLISH_BRANCH/, `refusal must name the switch\n${combined}`);
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  assert.ok(!/^dispatch /m.test(calls), `no fleet dispatch with kill switch set\n${calls}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `kill switch must never push\n${combined}`);
});

test('publish public guard: an internal (public) repo is refused on the local rail before the worktree', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-local-');
  const fx = setupFixture(dir, { target: null, executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  // A local grok stub (style: the unset-target test) — the run must never reach it.
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
process.exit(0);
`, { mode: 0o755 });
  pinOriginOffline(cloneRepo, env, dir, fx.originDir);
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeLanesRegistry(dir, 'internal');
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-local', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'precondition_failed', `the local rail must refuse at the precondition gate\n${combined}`);
  assert.match(parsed.error || '', /publish_public_refused/, `the same reason code must appear in the refusal\n${combined}`);
  assert.match(parsed.error || '', /origin/, `the refusal must name the remote\n${combined}`);
  assert.strictEqual(parsed.worktree, null, `no worktree may exist for a refused run\n${combined}`);
  assert.strictEqual(res.status, 2, `precondition failure exits 2\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `a public repo must never be pushed\n${combined}`);
});

test('publish public guard: an internal (public) repo without --publish-branch still reads back via bundle', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-bundle-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'bundle', preReceiveCount: true });
  const { env, cloneRepo, originDir, w } = fx;
  // Offline transport for the default-base fetch that runs before the offload decision.
  pinOriginOffline(cloneRepo, env, dir, fx.originDir);
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeLanesRegistry(dir, 'internal');
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-bundle');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', `bundle readback must work unchanged for a public repo\n${combined}`);
  assert.strictEqual(parsed.offload && parsed.offload.receipt_sha, parsed.commit, `the ctl read back the same sha\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `the bundle path must never push\n${combined}`);
  const remoteHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/pubrefuse-bundle'],
    { cwd: originDir, encoding: 'utf8', env });
  assert.strictEqual((remoteHead.stdout || '').trim(), '', `bundle mode must not leave a branch on origin\n${combined}`);
  const localHead = git(cloneRepo, ['rev-parse', 'refs/remotes/origin/feat/pubrefuse-bundle'], env);
  assert.strictEqual(localHead, parsed.commit, `the bundle readback landed the receipt sha\n${combined}`);
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  assert.match(calls, /^bundle /m, `the executor must ship a fleet bundle\n${calls}`);
});

test('publish public guard: a swapped table calling the pinned public repo private cannot publish it (the built-in table refuses)', { timeout: 90000 }, () => {
  const dir = mk('puballow-private-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  pinOriginOffline(cloneRepo, env, dir, fx.originDir);
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeLanesRegistry(dir, 'private');
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/puballow-private', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `the built-in table pins this repo internal: a swapped private row must not publish\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.match(parsed.error || '', /internal \(public\)/, `the refusal must say the repo is public\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `a public repo must never be pushed\n${combined}`);
});

test('publish public guard: an unregistered repo with a github.com destination is refused in all three URL spellings', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-github-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo, w } = fx;
  // The ssh:// and scp spellings now resolve through `ssh -G`: the fake keeps the
  // fixture hermetic (identity mapping — github.com stays github.com).
  writeFakeSsh(dir, {});
  // No registry override: the default fixture origin is a local path, so the repo is
  // unregistered and the guard judges the push destination host. URL-setting only —
  // nothing here connects.
  const spellings = [
    ['puba', 'https://github.com/someone/else.git'],
    // `user at host` fake URLs are assembled by concatenation: a literal
    // text-at-domain shape in this file reads as an email to the privacy scan.
    ['pubb', 'ssh://git' + '@' + 'github.com/someone/else.git'],
    ['pubc', 'git' + '@' + 'github.com:someone/else.git'],
  ];
  for (const [name, url] of spellings) {
    git(cloneRepo, ['remote', 'add', name, url], env);
    const { res, parsed } = dispatch(cloneRepo, env, `feat/pubrefuse-${name}`, { publishBranch: name });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.ok(parsed, `expected JSON stdout for ${name}\n${combined}`);
    assert.strictEqual(parsed.status, 'refused', `${name}: an unregistered repo with a github.com destination must be refused\n${combined}`);
    assert.strictEqual(parsed.reason, 'publish_public_refused', `${name}: wrong reason\n${combined}`);
    assert.match(parsed.error || '', /not registered.*github\.com/, `${name}: the refusal must say unregistered + github.com\n${combined}`);
    assert.ok(!combined.includes(url), `${name}: the refusal must not print the URL\n${combined}`);
  }
  const calls = fs.existsSync(w.calls) ? fs.readFileSync(w.calls, 'utf8') : '';
  assert.ok(!/^dispatch /m.test(calls), `no fleet dispatch for any spelling\n${calls}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `nothing may be pushed\n`);
});

test('publish public guard: an unregistered repo with a local-path destination publishes as before', { timeout: 90000 }, () => {
  const dir = mk('puballow-local-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo, originDir } = fx;
  // Default fixture: origin is a local path (unregistered, destination host is not github.com).
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/puballow-local', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', `an unregistered local-path destination must keep the old behaviour\n${combined}`);
  const remoteHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/puballow-local'],
    { cwd: originDir, encoding: 'utf8', env });
  assert.strictEqual((remoteHead.stdout || '').trim(), parsed.commit, `the branch must publish and read back\n${combined}`);
});

// Negative control (evidence-discipline §58): the SAME scenarios with publish_public_guard
// stubbed to `return 0` in a mktemp copy of the script must go RED — the internal-class
// refusals disappear (case 1 commits, case 2 builds a worktree and pushes, case 5 falls
// through to the origin-compat gate with a different reason).
test('publish public guard negative control: stubbing the guard turns the refusal cases red', { timeout: 120000 }, () => {
  const stubBase = mk('pubrefuse-neg-script-');
  const src = fs.readFileSync(HETERO, 'utf8');
  assert.match(src, /publish_public_guard\(\) \{/, 'the guard must exist in the script');
  const negScripts = path.join(stubBase, 'scripts');
  fs.mkdirSync(negScripts, { recursive: true });
  const negScript = path.join(negScripts, 'dispatch-hetero-neg.sh');
  fs.writeFileSync(negScript, src.replace('publish_public_guard() {', 'publish_public_guard() { return 0;'), 'utf8');
  // The rail resolves $SELF_DIR siblings (lib/, *.js) AND $SELF_DIR/../{src,hooks,
  // references,docs} — mirror the scripts dir one level under the repo-root shape.
  for (const entry of fs.readdirSync(SCRIPTS, { withFileTypes: true })) {
    if (entry.name === 'dispatch-hetero-offload.test.js') continue;
    fs.symlinkSync(path.join(SCRIPTS, entry.name), path.join(negScripts, entry.name), entry.isDirectory() ? 'dir' : 'file');
  }
  for (const rootDir of ['src', 'hooks', 'references', 'docs']) {
    fs.symlinkSync(path.join(REPO_ROOT, rootDir), path.join(stubBase, rootDir), 'dir');
  }

  // Case 1 red: the control rail no longer refuses — the run completes (bundle-less 'ok'
  // executor, offline transport via insteadOf) and reports committed.
  {
    const dir = mk('pubrefuse-neg1-');
    const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
    const { env, cloneRepo } = fx;
    pinOriginOffline(cloneRepo, env, dir, fx.originDir);
    env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeLanesRegistry(dir, 'internal');
    const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-neg1', { publishBranch: 'origin', railPath: negScript });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(parsed && parsed.status, 'committed', `case 1 negative control: without the guard the run must NOT be refused\n${combined}`);
  }

  // Case 2 red: the local rail gets past the precondition gate, builds a worktree and
  // publishes — the exact outcome case 2 refuses.
  {
    const dir = mk('pubrefuse-neg2-');
    const fx = setupFixture(dir, { target: null, executor: 'ok', preReceiveCount: true });
    const { env, cloneRepo } = fx;
    fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
fs.writeFileSync(path.join(process.cwd(), 'deliverable.txt'), 'shipped locally\\n');
process.exit(0);
`, { mode: 0o755 });
    pinOriginOffline(cloneRepo, env, dir, fx.originDir);
    env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeLanesRegistry(dir, 'internal');
    const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-neg2', { publishBranch: 'origin', railPath: negScript });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(parsed && parsed.status, 'committed', `case 2 negative control: without the guard the local run must proceed past the guard\n${combined}`);
    assert.notStrictEqual(countLines(path.join(dir, 'push-count')), 0, `case 2 negative control: without the guard the branch is pushed\n${combined}`);
  }

  // Case 5 red: the github.com spelling is no longer refused by THIS guard — it falls
  // through to the origin-compat gate, whose reason code is a different one.
  {
    const dir = mk('pubrefuse-neg5-');
    const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
    const { env, cloneRepo } = fx;
    git(cloneRepo, ['remote', 'add', 'pubneg', 'https://github.com/someone/else.git'], env);
    const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-neg5', { publishBranch: 'pubneg', railPath: negScript });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(parsed && parsed.reason, 'offload_publish_remote_mismatch', `case 5 negative control: without the guard the refusal reason must not be publish_public_refused\n${combined}`);
    assert.notStrictEqual(parsed && parsed.reason, 'publish_public_refused', combined);
  }
});

// ── publish public guard, take 2: ssh-alias host resolution and the destination-name
// registry lookup (fleet 01MA8BP95HTRAZFBRT3WK4MJRN) ──
// Two holes in take 1: an ssh alias whose configured Host is github.com was judged by
// its alias name (the guard never resolved it), and a destination repo registered
// private/infra was refused anyway because the lane inference returns '' for anything
// but the two pinned public repos. The guard now resolves ssh-shaped hosts through
// `ssh -G` (config only, never connects) and looks the destination owner/name up in
// BOTH the env-overridden and the built-in lanes tables, stricter verdict winning.
// Fake `user at host` URLs are assembled by concatenation: a literal text-at-domain
// shape in this file reads as an email to the privacy scan.

// A fake `ssh` on the rail's PATH answers only `-G` (what publish_public_guard runs):
// it prints `hostname <value>`, mapping the argument through `map` first (an ssh
// alias fixture). ANY other invocation is a connection attempt: it writes the
// sentinel file and fails — every test asserts the sentinel stays absent.
function writeFakeSsh(dir, map, opts = {}) {
  const mapFile = path.join(dir, 'ssh-host-map');
  const entries = Object.entries(map || {});
  fs.writeFileSync(mapFile, entries.map(([a, h]) => `${a} ${h}\n`).join(''), 'utf8');
  const sentinel = path.join(dir, 'ssh-connection-sentinel');
  const body = `#!/usr/bin/env bash
if [ "\$1" = "-G" ] && [ \$# -eq 2 ]; then
  host="\$2"
${opts.failOnG ? '  exit 1\n' : ''}  while read -r alias real; do
    [ "\$alias" = "\$host" ] && host="\$real"
  done < '${mapFile}'
  printf 'hostname %s\\n' "\$host"
  exit 0
fi
touch '${sentinel}'
echo "fake ssh: connection attempts are forbidden" >&2
exit 255
`;
  fs.writeFileSync(path.join(dir, 'bin', 'ssh'), body, { mode: 0o755 });
  return sentinel;
}

function assertNoSshConnection(sentinel, msg) {
  assert.ok(!fs.existsSync(sentinel), `${msg}: the fake ssh must never be used for a connection\nsentinel: ${sentinel}`);
}

// Fixture lanes registry with arbitrary name -> data_class entries (the existing
// writeLanesRegistry above pins exactly one name, `autopilot`).
function writeNamedLanesRegistry(dir, entries) {
  const file = path.join(dir, 'lanes-named.json');
  const lanes = {};
  for (const [name, dataClass] of Object.entries(entries)) {
    lanes[name] = { data_class: dataClass, origin: 'test fixture' };
  }
  fs.writeFileSync(file, JSON.stringify({ lanes }));
  return file;
}

// A mktemp copy of the rail with one string replacement (style: the negative control
// above), plus the sibling symlink scaffolding the rail resolves at runtime.
function writePatchedRail(dir, replaceFrom, replaceTo, all = false) {
  const src = fs.readFileSync(HETERO, 'utf8');
  assert.ok(src.includes(replaceFrom), `patch anchor must exist in the rail: ${replaceFrom}`);
  const scriptsDir = path.join(dir, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  const rail = path.join(scriptsDir, 'dispatch-hetero-neg.sh');
  const patched = all ? src.split(replaceFrom).join(replaceTo) : src.replace(replaceFrom, replaceTo);
  fs.writeFileSync(rail, patched, 'utf8');
  for (const entry of fs.readdirSync(SCRIPTS, { withFileTypes: true })) {
    if (entry.name === 'dispatch-hetero-offload.test.js') continue;
    fs.symlinkSync(path.join(SCRIPTS, entry.name), path.join(scriptsDir, entry.name), entry.isDirectory() ? 'dir' : 'file');
  }
  for (const rootDir of ['src', 'hooks', 'references', 'docs']) {
    fs.symlinkSync(path.join(REPO_ROOT, rootDir), path.join(dir, rootDir), 'dir');
  }
  return rail;
}

// 1. An ssh alias resolving to github.com, destination repo unregistered: refused, and
//    the fake origin receives zero pushes.
test('publish public guard: an ssh alias whose real host is github.com is refused for an unregistered repo', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-alias-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  const sentinel = writeFakeSsh(dir, { ghalias: 'github.com' });
  // Publish destination is an ssh-alias URL; transport never happens (refused first).
  const aliasUrl = 'ghalias:cookys/elsewhere.git';
  git(cloneRepo, ['remote', 'add', 'pubalias', aliasUrl], env);
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-alias', { publishBranch: 'pubalias' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `an ssh alias to github.com must be refused\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.match(parsed.error || '', /not registered.*github\.com/, `the refusal must say unregistered + github.com\n${combined}`);
  assert.ok(!combined.includes(aliasUrl), `the refusal must not print the URL\n${combined}`);
  const calls = fs.existsSync(fx.w.calls) ? fs.readFileSync(fx.w.calls, 'utf8') : '';
  assert.ok(!/^dispatch /m.test(calls), `no fleet dispatch for an aliased github destination\n${calls}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `the fake origin must receive zero pushes\n${combined}`);
  assertNoSshConnection(sentinel, 'alias resolution');
});

// 2. The destination repo name registered `internal` in the swapped table: refused by
//    the registry lookup, whatever the host resolves to.
test('publish public guard: a destination repo name registered internal is refused', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-name-internal-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  const sentinel = writeFakeSsh(dir, { ghalias: 'github.com' });
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeNamedLanesRegistry(dir, { elsewhere: 'internal' });
  git(cloneRepo, ['remote', 'add', 'pubalias', 'ghalias:cookys/elsewhere.git'], env);
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-name', { publishBranch: 'pubalias' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `an internal-registered destination repo must be refused\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.match(parsed.error || '', /internal \(public\)/, `the refusal must say the destination is public\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `nothing may be pushed\n${combined}`);
  assertNoSshConnection(sentinel, 'name lookup');
});

// 3. THE public repo clone with extensions.worktreeConfig (lane inference returns '')
//    and an alias remote: refused — the builtin table drives the lookup and the host
//    judgment resolves the alias. No swapped table here on purpose.
test('publish public guard: a worktreeConfig clone of the public repo with an alias remote is refused', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-wtconfig-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  const sentinel = writeFakeSsh(dir, { ghalias: 'github.com' });
  pinOriginOffline(cloneRepo, env, dir, fx.originDir);
  git(cloneRepo, ['config', 'extensions.worktreeConfig', 'true'], env);
  git(cloneRepo, ['remote', 'add', 'pubalias', 'ghalias:cookys/autopilot-fork.git'], env);
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-wt', { publishBranch: 'pubalias' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `a public clone with worktreeConfig and an alias remote must be refused\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.match(parsed.error || '', /github\.com/, `the refusal must name the resolved host\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `nothing may be pushed\n${combined}`);
  assertNoSshConnection(sentinel, 'worktreeConfig alias');
});

// 4. The destination repo name registered `infra`, host github.com: ALLOWED — the
//    registration is what saves a public host. Transport stays on the fixture via the
//    GIT_SSH_COMMAND stub (style: the SCP-origin test above).
test('publish public guard: a destination repo registered infra on a github host publishes', { timeout: 90000 }, () => {
  const dir = mk('puballow-infra-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo, originDir } = fx;
  const sentinel = writeFakeSsh(dir, {});
  env.GIT_SSH_COMMAND = writeGitSshOriginStub(dir, originDir);
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeNamedLanesRegistry(dir, { privrepo: 'infra' });
  const scpUrl = 'git' + '@' + 'github.com:cookys/privrepo.git';
  git(cloneRepo, ['remote', 'set-url', 'origin', scpUrl], env);
  git(cloneRepo, ['remote', 'set-url', '--push', 'origin', scpUrl], env);
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/puballow-infra', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', `an infra-registered destination must publish\n${combined}`);
  assert.strictEqual(parsed.offload && parsed.offload.receipt_sha, parsed.commit, combined);
  const remoteHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/puballow-infra'],
    { cwd: originDir, encoding: 'utf8', env });
  assert.strictEqual((remoteHead.stdout || '').trim(), parsed.commit, `the branch must be pushed to the fake origin and read back\n${combined}`);
  assertNoSshConnection(sentinel, 'infra allow');
});

// 5. Host spellings around github.com: www., a trailing dot, a port, and a bracketed
//    host all refuse; notgithub.com, git.example.com and a local path publish as before.
test('publish public guard: github.com host spellings refuse, non-github hosts and local paths publish', { timeout: 120000 }, () => {
  const dir = mk('pubrefuse-spellings-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo, originDir } = fx;
  const sentinel = writeFakeSsh(dir, {});
  env.GIT_SSH_COMMAND = writeGitSshOriginStub(dir, originDir);
  const refusals = [
    ['pubwww', 'https://git' + '@' + 'www.github.com/someone/else.git'],
    ['pubdot', 'https://git' + '@' + 'github.com./someone/else.git'],
    ['pubport', 'ssh://git' + '@' + 'ssh.github.com:4422/someone/else.git'],
    ['pubbracket', 'git' + '@' + '[github.com]:someone/else.git'],
  ];
  for (const [name, url] of refusals) {
    git(cloneRepo, ['remote', 'add', name, url], env);
    const { res, parsed } = dispatch(cloneRepo, env, `feat/pubspell-${name}`, { publishBranch: name });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.ok(parsed, `expected JSON stdout for ${name}\n${combined}`);
    assert.strictEqual(parsed.status, 'refused', `${name}: a github.com spelling must be refused\n${combined}`);
    assert.strictEqual(parsed.reason, 'publish_public_refused', `${name}: wrong reason\n${combined}`);
    assert.match(parsed.error || '', /not registered.*github\.com/, `${name}: the refusal must say unregistered + github.com\n${combined}`);
    assert.ok(!combined.includes(url), `${name}: the refusal must not print the URL\n${combined}`);
  }
  // Allow cases each get their OWN fixture: the executor stub materialises exactly one
  // executor-clone per fixture, so one fixture carries one committed run.
  const allows = [
    // git'@'notgithub.com and git'@'git.example.com — assembled, never a literal
    ['pubnotgh', 'git' + '@' + 'notgithub.com:someone/else.git'],
    ['pubex', 'git' + '@' + 'git.example.com:org/nested/repo.git'],
  ];
  for (const [name, url] of allows) {
    const allowDir = mk(`pubspell-${name}-`);
    const allowFx = setupFixture(allowDir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
    const allowSentinel = writeFakeSsh(allowDir, {});
    allowFx.env.GIT_SSH_COMMAND = writeGitSshOriginStub(allowDir, allowFx.originDir);
    git(allowFx.cloneRepo, ['remote', 'set-url', 'origin', url], allowFx.env);
    git(allowFx.cloneRepo, ['remote', 'set-url', '--push', 'origin', url], allowFx.env);
    const branch = `feat/pubspell-${name}`;
    const { res, parsed } = dispatch(allowFx.cloneRepo, allowFx.env, branch, { publishBranch: 'origin' });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(res.status, 0, `${name}: expected exit 0\n${combined}`);
    assert.strictEqual(parsed && parsed.status, 'committed', `${name}: a non-github host must publish as before\n${combined}`);
    const remoteHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
      { cwd: allowFx.originDir, encoding: 'utf8', env: allowFx.env });
    assert.strictEqual((remoteHead.stdout || '').trim(), parsed.commit, `${name}: the branch must publish and read back\n${combined}`);
    assertNoSshConnection(allowSentinel, name);
  }
  // A local-path destination (the fixture origin): publishes as before.
  {
    const allowDir = mk('pubspell-localpath-');
    const allowFx = setupFixture(allowDir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
    const { res, parsed } = dispatch(allowFx.cloneRepo, allowFx.env, 'feat/pubspell-localpath', { publishBranch: 'origin' });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(res.status, 0, `local path: expected exit 0\n${combined}`);
    assert.strictEqual(parsed && parsed.status, 'committed', `a local-path destination must publish as before\n${combined}`);
  }
  assertNoSshConnection(sentinel, 'host refusals');
});

// 6. A failing `ssh -G` lookup: refused fail-closed, with a reason that says the host
//    could not be determined.
test('publish public guard: a failed ssh -G lookup is refused with an undetermined-host reason', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-sshfail-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  const sentinel = writeFakeSsh(dir, { ghalias: 'github.com' }, { failOnG: true });
  git(cloneRepo, ['remote', 'add', 'pubalias', 'ghalias:cookys/elsewhere.git'], env);
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-sshfail', { publishBranch: 'pubalias' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `an unresolvable host must be refused\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.match(parsed.error || '', /host could not be determined/, `the refusal must say the host lookup failed\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `nothing may be pushed\n${combined}`);
  assertNoSshConnection(sentinel, 'failed lookup');
});

// 7. The swapped table writes the PUBLIC repo as private: still refused — the builtin
//    registry is consulted too and the stricter verdict wins. The destination is a
//    local bare whose path extracts to owner cookys, repo autopilot.
test('publish public guard: a swapped table calling the public repo private is still refused', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-swapprivate-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo, originDir } = fx;
  // A path-shaped alias of the fixture origin: <dir>/cookys/autopilot.git
  fs.mkdirSync(path.join(dir, 'cookys'));
  fs.symlinkSync(originDir, path.join(dir, 'cookys', 'autopilot.git'));
  git(cloneRepo, ['remote', 'set-url', 'origin', path.join(dir, 'cookys', 'autopilot.git')], env);
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeNamedLanesRegistry(dir, { autopilot: 'private' });
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-swap', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `the builtin registry must overrule the swapped table\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.match(parsed.error || '', /internal \(public\)/, `the refusal must say the destination is public\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `nothing may be pushed\n${combined}`);
});

// 8. A registered-but-unrecognized data_class value is NOT an allow: the guard falls
//    through to the host judgment, and github.com refuses.
test('publish public guard: an unrecognized data_class value falls through to the host judgment', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-mystery-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeNamedLanesRegistry(dir, { privrepo: 'secret' });
  git(cloneRepo, ['remote', 'add', 'pub8', 'https://github.com/cookys/privrepo.git'], env);
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-mystery', { publishBranch: 'pub8' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `an unrecognized class must not allow the publication\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.match(parsed.error || '', /not registered.*github\.com/, `the fallthrough must judge the host\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `nothing may be pushed\n${combined}`);
});

// 9. A broken lanes registry read: the guard's probe fails, the guard refuses
//    fail-closed. The BUILT-IN table is the one broken — a mktemp COPY of the whole
//    scripts tree carries the corrupt routing-table.json, so no environment variable
//    is involved (AUTOPILOT_ROUTING_TABLE_PATH does not reach the built-in table, the
//    copy's fixed-path file does); the guard's fixed-path built-in read fails here and
//    must refuse the publication.
test('publish public guard: a broken built-in lanes registry refuses with an undetermined-class reason', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-badreg-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  const copyScripts = path.join(dir, 'scripts');
  fs.cpSync(SCRIPTS, copyScripts, { recursive: true });
  fs.writeFileSync(path.join(copyScripts, 'lib', 'routing-table.json'), '{ "lanes": "not-a-map" }', 'utf8');
  for (const rootDir of ['src', 'hooks', 'references', 'docs']) {
    fs.symlinkSync(path.join(REPO_ROOT, rootDir), path.join(dir, rootDir), 'dir');
  }
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeNamedLanesRegistry(dir, { elsewhere: 'private' });
  git(cloneRepo, ['remote', 'add', 'pubalias', 'ghalias:cookys/elsewhere.git'], env);
  const sentinel = writeFakeSsh(dir, { ghalias: 'github.com' });
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-badreg', { publishBranch: 'pubalias', railPath: path.join(copyScripts, 'dispatch-hetero.sh') });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `a broken registry must refuse\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.match(parsed.error || '', /data-class could not be determined/, `the refusal must say the classification is unknown\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `nothing may be pushed\n${combined}`);
  assertNoSshConnection(sentinel, 'broken registry');
});

// The routing-table module's own env override must not reach the built-in table: a FULL
// copy of the built-in table with the public repo written private, planted only at
// AUTOPILOT_ROUTING_TABLE_PATH (no lanes override), cannot make the pinned public repo
// publishable — the guard reads the built-in table from the module's fixed path.
test('publish public guard: AUTOPILOT_ROUTING_TABLE_PATH alone cannot swap the built-in table', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-rtpath-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  pinOriginOffline(cloneRepo, env, dir, fx.originDir);
  const realTable = JSON.parse(fs.readFileSync(path.join(SCRIPTS, 'lib', 'routing-table.json'), 'utf8'));
  realTable.lanes.autopilot = { data_class: 'private', origin: 'test fixture' };
  const swappedTable = path.join(dir, 'routing-table-swapped.json');
  fs.writeFileSync(swappedTable, JSON.stringify(realTable), 'utf8');
  env.AUTOPILOT_ROUTING_TABLE_PATH = swappedTable;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-rtpath', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `the built-in table at its fixed path still classifies the repo internal\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.match(parsed.error || '', /internal \(public\)/, `the refusal must say the repo is public\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `a public repo must never be pushed\n${combined}`);
});

// A swapped table registering the pinned repo under an unrecognized class value is not
// an allow either: the lane-classified repo is refused (the built-in table pins it
// internal here, and either table refusing is enough).
test('publish public guard: a swapped table with an unrecognized class for the pinned repo refuses', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-lanemystery-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  pinOriginOffline(cloneRepo, env, dir, fx.originDir);
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeNamedLanesRegistry(dir, { autopilot: 'secret' });
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-lanemystery', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `an unrecognized class must not allow the publication\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `a public repo must never be pushed\n${combined}`);
});

// Multiple pushurls are judged ONE BY ONE: a destination registered private/infra
// exempts only ITS OWN URL; a second, unregistered github.com pushurl refuses the whole
// publication (the pre-fix behaviour let the registered name carry the whole group).
test('publish public guard: a registered pushurl does not carry an unregistered github.com pushurl', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-multi-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  const sentinel = writeFakeSsh(dir, {});
  env.GIT_SSH_COMMAND = writeGitSshOriginStub(dir, fx.originDir);
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeNamedLanesRegistry(dir, { privrepo: 'infra' });
  const scpUrl = 'git' + '@' + 'github.com:cookys/privrepo.git';
  git(cloneRepo, ['remote', 'set-url', 'origin', scpUrl], env);
  git(cloneRepo, ['remote', 'set-url', '--push', 'origin', scpUrl], env);
  git(cloneRepo, ['remote', 'set-url', '--add', '--push', 'origin', 'https://github.com/cookys/other.git'], env);
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubrefuse-multi', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'refused', `the unregistered github.com pushurl must refuse the whole publication\n${combined}`);
  assert.strictEqual(parsed.reason, 'publish_public_refused', combined);
  assert.match(parsed.error || '', /not registered.*github\.com/, `the refusal must judge the second pushurl\n${combined}`);
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `nothing may be pushed\n${combined}`);
  assertNoSshConnection(sentinel, 'multi-pushurl refusal');
});

// Positive: TWO pushurls, both the SAME registered repo (two spellings that the
// origin-compat gate also accepts: with and without the .git suffix) — each URL
// exempt on its own, the publication proceeds and pushes to the fake origin.
test('publish public guard: two registered pushurls publish as before', { timeout: 90000 }, () => {
  const dir = mk('puballow-multi-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo, originDir } = fx;
  const sentinel = writeFakeSsh(dir, {});
  env.GIT_SSH_COMMAND = writeGitSshOriginStub(dir, originDir);
  env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeNamedLanesRegistry(dir, { privrepo: 'infra' });
  const scpUrl = 'git' + '@' + 'github.com:cookys/privrepo.git';
  git(cloneRepo, ['remote', 'set-url', 'origin', scpUrl], env);
  git(cloneRepo, ['remote', 'set-url', '--push', 'origin', scpUrl], env);
  git(cloneRepo, ['remote', 'set-url', '--add', '--push', 'origin', 'git' + '@' + 'github.com:cookys/privrepo'], env);
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/puballow-multi', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', `two registered pushurls must publish\n${combined}`);
  const remoteHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/puballow-multi'],
    { cwd: originDir, encoding: 'utf8', env });
  assert.strictEqual((remoteHead.stdout || '').trim(), parsed.commit, `the branch must be pushed to the fake origin and read back\n${combined}`);
  assertNoSshConnection(sentinel, 'multi-pushurl allow');
});

// Protocol spellings: git+ssh:// and ssh+git:// are ssh-shaped and resolve through the
// ssh CONFIG ONLY (`ssh -G`; the sentinel proves no connection is made), so an alias
// whose real host is github.com refuses; an https:// URL keeps its textual host.
test('publish public guard: git+ssh:// and ssh+git:// spellings resolve through ssh -G, https:// keeps its textual host', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-schemes-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  const sentinel = writeFakeSsh(dir, { ghalias: 'github.com' });
  const refusals = [
    ['pubgs', 'git+ssh://git' + '@' + 'ghalias/cookys/elsewhere.git'],
    ['pubsg', 'ssh+git://git' + '@' + 'ghalias/cookys/elsewhere.git'],
    ['pubhttp', 'https://github.com/cookys/elsewhere.git'],
  ];
  for (const [name, url] of refusals) {
    git(cloneRepo, ['remote', 'add', name, url], env);
    const { res, parsed } = dispatch(cloneRepo, env, `feat/pubrefuse-${name}`, { publishBranch: name });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.ok(parsed, `expected JSON stdout for ${name}\n${combined}`);
    assert.strictEqual(parsed.status, 'refused', `${name}: a github.com destination must be refused\n${combined}`);
    assert.strictEqual(parsed.reason, 'publish_public_refused', `${name}: wrong reason\n${combined}`);
    assert.match(parsed.error || '', /not registered.*github\.com/, `${name}: the refusal must judge the resolved host\n${combined}`);
    assert.ok(!combined.includes(url), `${name}: the refusal must not print the URL\n${combined}`);
  }
  assertNoSshConnection(sentinel, 'scheme refusals');
  assert.strictEqual(countLines(path.join(dir, 'push-count')), 0, `nothing may be pushed\n`);
});

// An ftp:// destination is NOT ssh-shaped: the guard takes its textual host (no ssh is
// asked at all) and a non-github host keeps the old behaviour. Transport lands on the
// fixture origin through an insteadOf rewrite (style: pinOriginOffline).
test('publish public guard: an ftp:// destination with a non-github textual host publishes', { timeout: 90000 }, () => {
  const dir = mk('puballow-ftp-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo, originDir } = fx;
  const ftpUrl = 'ftp://git.example.com/x/y.git';
  git(cloneRepo, ['remote', 'set-url', 'origin', ftpUrl], env);
  const globalCfg = path.join(dir, 'home', '.gitconfig');
  fs.writeFileSync(globalCfg,
    '[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = false\n'
    + `[url "${originDir}"]\n\tinsteadOf = ${ftpUrl}\n`);
  env.GIT_CONFIG_GLOBAL = globalCfg;
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/puballow-ftp', { publishBranch: 'origin' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', `an ftp:// destination with a non-github host must publish\n${combined}`);
  const remoteHead = cp.spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/puballow-ftp'],
    { cwd: originDir, encoding: 'utf8', env });
  assert.strictEqual((remoteHead.stdout || '').trim(), parsed.commit, `the branch must publish and read back\n${combined}`);
});

// 10. Every refusal message above is checked to carry no URL at its call site; this
//     test pins the disclosure rule on the shared alias scenario end to end.
test('publish public guard: refusal records carry no URL anywhere in the result', { timeout: 90000 }, () => {
  const dir = mk('pubrefuse-nourl-');
  const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
  const { env, cloneRepo } = fx;
  writeFakeSsh(dir, { ghalias: 'github.com' });
  const urls = ['ghalias:cookys/elsewhere.git', 'https://github.com/cookys/privrepo.git'];
  git(cloneRepo, ['remote', 'add', 'pubalias', urls[0]], env);
  git(cloneRepo, ['remote', 'add', 'pubhttp', urls[1]], env);
  for (const [remote, branch] of [['pubalias', 'feat/pubnourl-a'], ['pubhttp', 'feat/pubnourl-b']]) {
    const { res, parsed } = dispatch(cloneRepo, env, branch, { publishBranch: remote });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(parsed && parsed.reason, 'publish_public_refused', `${remote}: expected the guard refusal\n${combined}`);
    for (const u of urls) {
      assert.ok(!combined.includes(u), `${remote}: the output must not print ${u}\n${combined}`);
    }
  }
});

// 11. Negative controls (evidence-discipline §58), on patched rail copies:
//     (a) the ssh -G resolution returning the raw string turns scenarios 1 and 3 red;
//     (b) dropping the built-in table from the name lookup turns scenario 7 red.
test('publish public guard negative control: alias resolution, stricter-of-two, per-URL verdicts and scheme handling are load-bearing', { timeout: 180000 }, () => {
  // (a) publish_public_ssh_hostname returns its input verbatim — no resolution at all.
  const negA = writePatchedRail(mk('pubrefuse-negA-'),
    'publish_public_ssh_hostname() {', 'publish_public_ssh_hostname() { printf %s "$1"; return 0;');
  // (b) the destination-name lookup consults only the swapped table.
  const negB = writePatchedRail(mk('pubrefuse-negB-'),
    'tables.push(builtinLanes());', ';');

  // (a) scenario 1 red: the alias is no longer resolved, the host judgment sees
  //     `ghalias`, and the run proceeds to the origin-compat gate instead.
  {
    const dir = mk('pubrefuse-negA1-');
    const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
    const { env, cloneRepo } = fx;
    writeFakeSsh(dir, { ghalias: 'github.com' });
    git(cloneRepo, ['remote', 'add', 'pubalias', 'ghalias:cookys/elsewhere.git'], env);
    const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubnegA1', { publishBranch: 'pubalias', railPath: negA });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(parsed && parsed.reason, 'offload_publish_remote_mismatch', `negA scenario 1: without host resolution the guard must NOT refuse\n${combined}`);
    assert.notStrictEqual(parsed && parsed.reason, 'publish_public_refused', combined);
  }
  // (a) scenario 3 red: same for the worktreeConfig clone of the public repo.
  {
    const dir = mk('pubrefuse-negA3-');
    const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
    const { env, cloneRepo } = fx;
    writeFakeSsh(dir, { ghalias: 'github.com' });
    pinOriginOffline(cloneRepo, env, dir, fx.originDir);
    git(cloneRepo, ['config', 'extensions.worktreeConfig', 'true'], env);
    git(cloneRepo, ['remote', 'add', 'pubalias', 'ghalias:cookys/autopilot-fork.git'], env);
    const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubnegA3', { publishBranch: 'pubalias', railPath: negA });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(parsed && parsed.reason, 'offload_publish_remote_mismatch', `negA scenario 3: without host resolution the guard must NOT refuse\n${combined}`);
    assert.notStrictEqual(parsed && parsed.reason, 'publish_public_refused', combined);
  }
  // (b) scenario 7 red: with only the swapped table, the public repo registered
  //     private there is allowed all the way to a committed publication.
  {
    const dir = mk('pubrefuse-negB7-');
    const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
    const { env, cloneRepo, originDir } = fx;
    fs.mkdirSync(path.join(dir, 'cookys'));
    fs.symlinkSync(originDir, path.join(dir, 'cookys', 'autopilot.git'));
    git(cloneRepo, ['remote', 'set-url', 'origin', path.join(dir, 'cookys', 'autopilot.git')], env);
    env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeNamedLanesRegistry(dir, { autopilot: 'private' });
    const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubnegB7', { publishBranch: 'origin', railPath: negB });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(parsed && parsed.status, 'committed', `negB scenario 7: without the builtin table the swapped private class must allow\n${combined}`);
  }
  // (c) the lane-classified repo consulting ONLY the swapped table (fix 1 removed):
  //     the pinned public repo with a swapped private row publishes (test 1 red).
  const negC = writePatchedRail(mk('pubrefuse-negC-'),
    'const vs = tables.map((t) => verdictFor(lane, t));',
    'const vs = [verdictFor(lane, tables[0])];');
  {
    const dir = mk('pubrefuse-negC1-');
    const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
    const { env, cloneRepo } = fx;
    pinOriginOffline(cloneRepo, env, dir, fx.originDir);
    env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeLanesRegistry(dir, 'private');
    const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubnegC1', { publishBranch: 'origin', railPath: negC });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(parsed && parsed.status, 'committed', `negC: without the built-in table in the lane branch the swapped private class must allow\n${combined}`);
  }
  // (d) the per-URL verdict collapsed back to whole-group allow (fix 2 removed): one
  //     registered pushurl carries the unregistered github.com pushurl past the guard
  //     (the multi-pushurl refusal test red).
  const negD = writePatchedRail(mk('pubrefuse-negD-'),
    'if [ "${vs[i]}" = "allow" ]; then exempt+=("1"); else exempt+=("0"); fi',
    'if [[ " ${vs[*]} " == *" allow "* ]]; then exempt+=("1"); else exempt+=("0"); fi');
  {
    const dir = mk('pubrefuse-negD4-');
    const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
    const { env, cloneRepo } = fx;
    writeFakeSsh(dir, {});
    env.GIT_SSH_COMMAND = writeGitSshOriginStub(dir, fx.originDir);
    env.AUTOPILOT_DATA_CLASS_LANES_PATH = writeNamedLanesRegistry(dir, { privrepo: 'infra' });
    const scpUrl = 'git' + '@' + 'github.com:cookys/privrepo.git';
    git(cloneRepo, ['remote', 'set-url', 'origin', scpUrl], env);
    git(cloneRepo, ['remote', 'set-url', '--push', 'origin', scpUrl], env);
    git(cloneRepo, ['remote', 'set-url', '--add', '--push', 'origin', 'https://github.com/cookys/other.git'], env);
    const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubnegD4', { publishBranch: 'origin', railPath: negD });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(parsed && parsed.reason, 'offload_publish_remote_mismatch', `negD: with whole-group allow the registered pushurl must carry the unregistered one\n${combined}`);
    assert.notStrictEqual(parsed && parsed.reason, 'publish_public_refused', combined);
  }
  // (e) git+ssh:// and ssh+git:// falling back to the old scp-style misread (no ssh -G,
  //     the scheme text taken as the host): the alias spelling is no longer judged as
  //     github.com and slips past the guard (the scheme-refusal test red).
  const negE = writePatchedRail(mk('pubrefuse-negE-'),
    'ssh://*|git+ssh://*|ssh+git://*)', 'ssh://*)');
  {
    const dir = mk('pubrefuse-negE5-');
    const fx = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok', preReceiveCount: true });
    const { env, cloneRepo } = fx;
    writeFakeSsh(dir, { ghalias: 'github.com' });
    git(cloneRepo, ['remote', 'add', 'pubgs', 'git+ssh://git' + '@' + 'ghalias/cookys/elsewhere.git'], env);
    const { res, parsed } = dispatch(cloneRepo, env, 'feat/pubnegE5', { publishBranch: 'pubgs', railPath: negE });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(parsed && parsed.reason, 'offload_publish_remote_mismatch', `negE: without the ssh scheme handling git+ssh:// must NOT be judged as github.com\n${combined}`);
    assert.notStrictEqual(parsed && parsed.reason, 'publish_public_refused', combined);
  }
});

// ── §8: one offload walked end to end (Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R) ─────────────

// A host whose llmgw endpoint is (or is not) usable, plus an agy that must never run.
function localSeatFixture(prefix, opts = {}) {
  const dir = mk(prefix);
  const fx = setupFixture(dir, { pollInterval: 1, ...opts });
  for (const k of Object.keys(fx.env)) if (/^AUTOPILOT_ENDPOINT_/.test(k)) delete fx.env[k];
  if (opts.endpointReady !== false) {
    fx.env.AUTOPILOT_ENDPOINT_LLMGW_URL = 'http://127.0.0.1:9/v1';
    fx.env.AUTOPILOT_ENDPOINT_LLMGW_TOKEN = 'fixture-value';
  }
  fx.env.AUTOPILOT_ENDPOINT_PREPROBE = 'off';
  // The rail's own helper qualifies the worktree parent (same probe as the bridge test above).
  for (const base of [process.env.AUTOPILOT_LOCAL_SANDBOX_PARENT, os.tmpdir(), path.join(REPO_ROOT, '..')].filter(Boolean)) {
    const probe = cp.spawnSync(process.execPath, [path.join(SCRIPTS, 'lib', 'local-sandbox-parent.js'), base], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim()) { fx.env.AUTOPILOT_LOCAL_SANDBOX_PARENT = probe.stdout.trim().split('\n').pop(); break; }
  }
  fs.writeFileSync(path.join(fx.bin, 'bwrap'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  const agyRan = path.join(dir, 'agy-ran');
  fs.writeFileSync(path.join(fx.bin, 'agy'), `#!/usr/bin/env bash\n: > '${agyRan}'\nexit 1\n`, { mode: 0o755 });
  return { ...fx, dir, agyRan };
}

test('local model with no runner: the ctl sends local + llmgw, agy never runs', { timeout: 90000 }, () => {
  for (const model of ['glimmer-1.5', 'Muse-Glimmer-1.5']) {
    const fx = localSeatFixture('offload-localroute-', { target: 'ns/build/courier', executor: 'ok' });
    const { res } = dispatch(fx.cloneRepo, fx.env, 'feat/offload-localroute', { modelOnly: model });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(res.status, 0, combined);
    const payload = JSON.parse(fs.readFileSync(fx.w.payload, 'utf8'));
    assert.deepStrictEqual([payload.runner, payload.endpoint, payload.model, payload.local_only], ['local', 'llmgw', model, true], combined);
    assert.match(res.stderr, /依路由表選 --runner local --endpoint llmgw/, combined);
    assert.ok(!fs.existsSync(fx.agyRan), 'agy must not run');
  }
});

test('local model with no runner, endpoint unusable: refused with the flags to add, nothing sent, no agy', { timeout: 90000 }, () => {
  const fx = localSeatFixture('offload-localroute-down-', { target: 'ns/build/courier', endpointReady: false });
  const { res, parsed } = dispatch(fx.cloneRepo, fx.env, 'feat/offload-localroute-down', { modelOnly: 'glimmer-1.5' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.notStrictEqual(res.status, 0, combined);
  assert.strictEqual(parsed && parsed.status, 'precondition_failed', combined);
  assert.match(parsed.error, /--runner local --endpoint llmgw/, combined);
  assert.ok(!fs.existsSync(fx.w.payload), 'nothing may be dispatched');
  assert.ok(!fs.existsSync(fx.agyRan), 'agy must not run');
});

test('bare model name, no answer from the routing table: refused, nothing sent, no agy', { timeout: 120000 }, () => {
  const table = JSON.parse(fs.readFileSync(path.join(SCRIPTS, 'lib', 'routing-table.json'), 'utf8'));
  const row = Object.values(table.implementer_engines).find((e) => e.local === true && e.endpoint === 'llmgw');
  row.aliases = [...(row.aliases || []), 'glimmer-1.5'];
  row.endpoint = '';
  for (const [name, body] of [['no-endpoint', JSON.stringify(table)], ['broken', '{ not json']]) {
    const fx = localSeatFixture(`offload-localroute-${name}-`, { target: 'ns/build/courier', executor: 'ok' });
    fx.env.AUTOPILOT_ROUTING_TABLE_PATH = path.join(fx.dir, 'routing-table.json');
    fs.writeFileSync(fx.env.AUTOPILOT_ROUTING_TABLE_PATH, body);
    const { res, parsed } = dispatch(fx.cloneRepo, fx.env, `feat/offload-localroute-${name}`, { modelOnly: 'glimmer-1.5' });
    const combined = `${name}\n${res.stdout || ''}\n${res.stderr || ''}`;
    assert.strictEqual(parsed && parsed.status, 'precondition_failed', combined);
    assert.match(parsed.error, /查不出模型 'glimmer-1\.5'.*routing-table: /, combined);
    assert.ok(!fs.existsSync(fx.w.payload), `nothing may be dispatched: ${combined}`);
    assert.ok(!fs.existsSync(fx.agyRan), `agy must not run: ${combined}`);
  }
});

test('build host: a payload with runner null takes the same local seat, never agy', { timeout: 120000 }, () => {
  // The payload an older ctl sends: only the model. Real intake, real rail; the endpoint is
  // unusable here, so the rail must refuse on the local seat instead of falling through to agy.
  const fx = localSeatFixture('offload-localroute-build-', { endpointReady: false });
  const intake = intakeFixture(fx.dir, {
    schema: 1, kind: 'hetero_dispatch', task: null, run_id: 'hetero-old-ctl-1', branch: 'feat/old-ctl', base: 'develop',
    base_sha: fx.baseSha, runner: null, model: 'glimmer-1.5', effort: 'low', size: null, endpoint: null, local_only: false,
    timeouts: { wall: '15s', idle: '15s', hard: null }, wall_seconds: 15, brief: 'Make a small clean update.\n', brief_ref: null, publish_branch: null,
  });
  const res = cp.spawnSync('node', [path.join(SCRIPTS, 'offload-intake.js'), '01M0FF40ADTESTTASK0000000A'], {
    encoding: 'utf8', cwd: fx.cloneRepo, timeout: 100000,
    env: { ...fx.env, AUTOPILOT_FLEET_BIN: intake.fleetBin, FLEET_BIN: intake.fleetBin, INTAKE_STATE: intake.state, OFFLOAD_INTAKE_DISPATCH_BIN: HETERO },
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const doc = uploadedResult(intake);
  assert.strictEqual(doc.status, 'precondition_failed', combined);
  assert.match(doc.error, /--runner local --endpoint llmgw/, combined);
  assert.ok(!fs.existsSync(fx.agyRan), `agy must not run\n${combined}`);
});

// The result document the intake uploaded (one JSON among its uploads).
function uploadedResult(intake) {
  const dir = path.join(intake.state, 'uploads');
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { /* a bundle */ }
  }
  return {};
}

test('cloud model with no runner: the payload is what it was (runner and endpoint null)', { timeout: 90000 }, () => {
  const fx = localSeatFixture('offload-cloudroute-', { target: 'ns/build/courier', executor: 'ok' });
  const { res } = dispatch(fx.cloneRepo, fx.env, 'feat/offload-cloudroute', { modelOnly: 'grok-4.5' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, combined);
  const payload = JSON.parse(fs.readFileSync(fx.w.payload, 'utf8'));
  assert.deepStrictEqual([payload.runner, payload.endpoint, payload.model], [null, null, 'grok-4.5'], combined);
  assert.doesNotMatch(res.stderr, /依路由表選/, combined);
});

test('offload closeout: no Bad file descriptor, both locks freed, no temp file left', { timeout: 90000 }, () => {
  const ticket = '01M0FF40ADTESTTASK0000000C';
  const fx = localSeatFixture('offload-closeout-', { target: 'ns/build/courier', executor: 'bundle', digestLock: true });
  // Named here, never searched for: the runner of this suite may export its own directory.
  const lockDir = path.join(fx.dir, 'ticket-locks');
  fx.env.AUTOPILOT_TICKET_LOCK_DIR = lockDir;
  const { res } = dispatch(fx.cloneRepo, fx.env, 'feat/offload-closeout', { fleetTask: ticket });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, combined);
  assert.doesNotMatch(res.stderr, /Bad file descriptor/, combined);
  const calls = fs.readFileSync(fx.w.calls, 'utf8');
  assert.match(calls, new RegExp(`lock acquire digest:${ticket}`), calls);
  assert.match(calls, new RegExp(`lock release digest:${ticket}`), calls);
  assert.ok(!fs.existsSync(fx.w.lockRow), 'the digest lock must be freed');
  // The ticket lock: free (flock -n admits a contender) and its holder record emptied.
  const lock = path.join(lockDir, `autopilot-ticket-${ticket}.lock`);
  assert.ok(fs.existsSync(lock), `the run must have taken ${lock}`);
  assert.strictEqual(fs.readFileSync(lock, 'utf8'), '', `${lock} still names a holder`);
  assert.strictEqual(cp.spawnSync('flock', ['-n', lock, 'true']).status, 0, `${lock} is still held`);
  const left = fs.readdirSync(path.join(fx.dir, 'tmp')).filter((f) => f.startsWith('dispatch-hetero-offload-'));
  assert.deepStrictEqual(left, [], 'payload/result temps must be gone');
});

test('ticket lock helper: a closed fd reads as closed even when bash would reuse its number', () => {
  const src = fs.readFileSync(HETERO, 'utf8');
  const fn = src.slice(src.indexOf('\n_ticket_lock_release() {') + 1);
  const file = path.join(mk('tlr-'), 'lock');
  const run = cp.spawnSync('bash', ['-c', `set -uo pipefail
${fn.slice(0, fn.indexOf('\n}\n') + 3)}
exec {_ticket_lock_fd}>"$1"
exec {_ticket_meta_fd}>"$1.meta"
exec {_ticket_meta_fd}>&-
AUTOPILOT_TICKET_LOCK_PATH="$1"
_ticket_lock_release
echo still-audible >&2`, 'x', file], { encoding: 'utf8' });
  assert.strictEqual(run.stderr, 'still-audible\n');
});

test('ticket lock: the metadata fd name is cleared with every close', () => {
  // A stale number is worse than noise: a later "{ exec {fd}>&-; } 2>/dev/null" on it leaves that
  // shell's stderr on /dev/null for good.
  const lines = fs.readFileSync(HETERO, 'utf8').split('\n');
  const at = lines.map((l, i) => (/^\s*exec \{_ticket_meta_fd\}>&-$/.test(l) ? i : -1)).filter((i) => i >= 0);
  assert.strictEqual(at.length, 3);
  for (const i of at) assert.ok(lines.slice(i + 1, i + 4).some((l) => l.trim() === '_ticket_meta_fd=""'), `line ${i + 1}`);
});

test('offload wait bound: covers the remote tip verification, not only the engine wall', () => {
  const src = fs.readFileSync(HETERO, 'utf8');
  const fn = src.slice(src.indexOf('\noffload_wait_seconds_bound() {') + 1);
  const def = (/^VERIFY_TIMEOUT_DEFAULT=\d+$/m.exec(src) || [''])[0];
  // --verify-timeout 100 on the ctl never reaches the build host, which keeps its 1800s default.
  const run = cp.spawnSync('bash', ['-c', `normalize_timeout_seconds() { echo 60; }
${def}
VERIFY_TIMEOUT=100
${fn.slice(0, fn.indexOf('\n}\n') + 3)}
offload_wait_seconds_bound`], { encoding: 'utf8' });
  assert.strictEqual(run.stdout, String(60 + 300 + 2 * 1800));
});

const KEPT_SHA = 'd'.repeat(40);
const KEPT_ERR = `tip verification failed at ${KEPT_SHA}; commit kept for inspection; worktree kept`;

test('failed verification: the ctl learns the commit and where it stays, and fetches nothing', { timeout: 90000 }, () => {
  const fx = localSeatFixture('offload-kept-', {
    target: 'ns/build/courier', executor: 'refused', receiptStatus: 'verify_failed',
    keptDoc: { status: 'verify_failed', commit: KEPT_SHA, branch: 'feat/offload-kept', worktree: '/srv/wt/kept-1', error: KEPT_ERR },
  });
  const { res, parsed } = dispatch(fx.cloneRepo, fx.env, 'feat/offload-kept', { repoRoot: fx.mainRepo });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 1, combined);
  assert.strictEqual(parsed.status, 'verify_failed', combined);
  assert.deepStrictEqual([parsed.commit, parsed.branch, parsed.repo_root_branch], [null, null, null], combined);
  assert.deepStrictEqual(parsed.kept_result, {
    commit: KEPT_SHA, branch: 'feat/offload-kept', host: os.hostname(), worktree: '/srv/wt/kept-1', repo: '/srv/clone-of-repo',
  });
  assert.match(res.stderr, new RegExp(`${KEPT_SHA}.*${os.hostname()}.*/srv/wt/kept-1`), combined);
  for (const repo of [fx.cloneRepo, fx.mainRepo]) {
    assert.strictEqual(git(repo, ['for-each-ref', '--format=%(refname)'], fx.env).includes('offload-kept'), false, 'no ref may be created');
  }
});

test('failed verification from an older build host (no kept_result): read as before', { timeout: 90000 }, () => {
  const fx = localSeatFixture('offload-kept-old-', { target: 'ns/build/courier', executor: 'refused', receiptStatus: 'verify_failed', resultError: KEPT_ERR });
  const { res, parsed } = dispatch(fx.cloneRepo, fx.env, 'feat/offload-kept-old');
  assert.strictEqual(res.status, 1, res.stderr);
  assert.strictEqual(parsed.status, 'verify_failed');
  assert.ok(!('kept_result' in parsed));
  assert.doesNotMatch(res.stderr, /成果沒有帶回/);
});

test('intake: the offload child is reported back after the receipt pair', { timeout: 60000 }, () => {
  const fx = localSeatFixture('offload-reportback-');
  const intake = intakeFixture(fx.dir, {
    schema: 1, kind: 'hetero_dispatch', task: null, run_id: 'r-1', branch: 'feat/x', base: 'develop', base_sha: fx.baseSha,
    runner: 'grok', model: 'grok-4.5', endpoint: null, timeouts: {}, brief: 'x\n',
  });
  const log = path.join(intake.state, 'calls.log');
  // The second run finds the task already handed in: its close is refused (already_reported).
  for (const closed of [false, true]) {
    fs.rmSync(log, { force: true });
    fs.rmSync(path.join(intake.state, 'comments.jsonl'), { force: true });
    const res = runIntake(intake, fx.cloneRepo);
    assert.strictEqual(res.status, 0, `a refused close never changes the relay\n${res.stderr}`);
    assert.strictEqual(/task close failed/.test(res.stderr), closed, res.stderr);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').slice(-3);
    assert.deepStrictEqual(calls.map((c) => c.split(' ').slice(0, 3).join(' ')), ['task comment [dispatch:offload-intake]', 'task comment [offload:json]', 'task close offload-intake:'], calls.join('\n'));
    // What the ctl reads after the close: both lines, although the progress was replaced.
    const { row } = require(FAKE_TASK);
    const { state, progress, comments } = row(intake.state);
    assert.deepStrictEqual([state, progress.includes('[dispatch:'), comments.length], ['result_reported', false, 2]);
  }
});

test('intake: the rail runs under the sender ticket even when the brief does not name it', { timeout: 60000 }, () => {
  const ticket = '01M0FF40ADTESTTASK0000000C';
  const fx = localSeatFixture('offload-ticket-');
  const intake = intakeFixture(fx.dir, {
    schema: 1, kind: 'hetero_dispatch', task: ticket, run_id: 'r-1', branch: 'feat/x', base: 'develop', base_sha: fx.baseSha,
    runner: 'grok', model: 'grok-4.5', endpoint: null, timeouts: {}, brief: 'x\n',
  });
  const seen = path.join(intake.state, 'ticket.txt');
  fs.writeFileSync(intake.railBin, fs.readFileSync(intake.railBin, 'utf8').replace("const args =", `fs.writeFileSync(${JSON.stringify(seen)}, String(process.env.AUTOPILOT_FLEET_TASK));\nconst args =`));
  const res = runIntake(intake, fx.cloneRepo);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(fs.readFileSync(seen, 'utf8'), ticket);
});

// ── §9: both real programs, one hub (Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R) ───────────────
// The control host's dispatch-hetero.sh and the build host's offload-intake.js talk through a
// fake hub that behaves like the real one (hooks/tests/lib/fake-fleet-task.js). `dispatch` opens
// a task and starts the real intake detached, in the build host's own clone.
function walkFixture(prefix, opts = {}) {
  const dir = mk(prefix);
  const { mainRepo, cloneRepo, originDir, env: base } = setupFixture(dir, { pollInterval: 1 });
  const hub = path.join(dir, 'hub');
  const build = path.join(dir, 'build-clone');
  for (const d of [hub, path.join(dir, 'ctl-locks'), path.join(dir, 'build-locks'), path.join(dir, 'build-runs')]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  git(dir, ['clone', '-q', originDir, build], base);
  const ctl = {
    ...base, WALK_SIDE: 'test-ctl', FLEET_ADDRESS: '', AUTOPILOT_FLEET_ADDRESS: '',
    AUTOPILOT_TICKET_LOCK_DIR: path.join(dir, 'ctl-locks'),
  };
  const buildEnv = {
    ...ctl, WALK_SIDE: 'test-build',
    AUTOPILOT_TICKET_LOCK_DIR: path.join(dir, 'build-locks'), AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'build-runs'),
  };
  fs.writeFileSync(path.join(dir, 'bin', 'grok'), `#!/usr/bin/env bash
case "$1" in --version|models) echo 'grok 1.0'; exit 0 ;; esac
echo walked > walked.txt; git add walked.txt
git -c user.name=t -c user.email=t@t commit -q -m 'docs: walked'
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'bin', 'fleet'), `#!/usr/bin/env node
'use strict';
const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto');
const { row, taskWrite } = require(${JSON.stringify(FAKE_TASK)});
const hub = ${JSON.stringify(hub)}, side = process.env.WALK_SIDE, a = process.argv.slice(2);
const at = (...p) => path.join(hub, ...p);
fs.appendFileSync(at('calls.log'), side + ' ' + a.slice(0, 3).join(' ') + ' ' + JSON.stringify(a.slice(3).join(' ').slice(0, 300)) + '\\n');
const die = (m) => { process.stderr.write(m + '\\n'); process.exit(1); };
if (a[0] === 'whoami') { console.log(JSON.stringify({ address: 'ns/' + side + '/walk--claude', courier: side, member: 'walk--claude' })); process.exit(0); }
if (a[0] === 'dispatch') {
  if (!a.includes('--size')) die('refused: size_missing');
  const n = fs.readdirSync(hub).filter((f) => /K000000[0-9]{2}$/.test(f)).length;
  const id = '01M0FF40ADTESTTASK000000' + (n + 10);
  fs.mkdirSync(at(id));
  fs.writeFileSync(at(id, 'text'), a[a.length - 1] + '\\nFleet-Task: ' + id + ' (put this line as a git trailer on commits for this task)');
  fs.writeFileSync(at(id, 'requester'), 'ns/' + side + '/walk--claude');
  const log = fs.openSync(at(id, 'intake.log'), 'a');
  cp.spawn('node', [${JSON.stringify(path.join(SCRIPTS, 'offload-intake.js'))}, id], { cwd: ${JSON.stringify(build)}, detached: true, stdio: ['ignore', log, log], env: JSON.parse(fs.readFileSync(at('build-env.json'), 'utf8')) }).unref();
  console.log(JSON.stringify({ ok: true, message_id: id }));
  process.exit(0);
}
if (a[0] === 'message' && a[1] === 'verify') {
  console.log(JSON.stringify({ message_id: a[2], content: fs.readFileSync(at(a[2], 'text'), 'utf8'), truncated: false }));
  process.exit(0);
}
if (a[0] === 'task') {
  if (!fs.existsSync(at(a[2] || '-'))) die('error: unknown task');
  if (a[1] === 'show') {
    const t = fs.readFileSync(at(a[2], 'text'), 'utf8'), i = t.indexOf('\\n');
    console.log(JSON.stringify({ task_id: a[2], title: t.slice(0, i), body: t.slice(i + 1), requester: fs.readFileSync(at(a[2], 'requester'), 'utf8'), ...row(at(a[2])) }));
    process.exit(0);
  }
  if (a[1] === 'accept' && side !== 'test-ctl') die('refused: requester_not_local');
  if (['update', 'close'].includes(a[1]) && side !== 'test-build') die('refused: not_assignee');
  const w = taskWrite(at(a[2]), a.slice(1));
  process.stderr.write(w.err);
  process.exit(w.rc);
}
if (a[0] === 'upload') {
  const b = fs.readFileSync(a[1]), h = crypto.createHash('sha256').update(b).digest('hex');
  fs.writeFileSync(at('blob-' + h), b); console.log(h); process.exit(0);
}
if (a[0] === 'fetch') {
  if (fs.existsSync(a[2])) die('refused: exists');
  fs.copyFileSync(at('blob-' + a[1]), a[2]); process.exit(0);
}
if (a[0] === 'lock') {
  const f = at('lock.json'), r = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  if (a[1] === 'list') console.log(JSON.stringify(r ? [{ ...r, mine: r.holder === side }] : []));
  if (a[1] === 'acquire') {
    if (r && r.holder !== side) die('held by ' + r.holder);
    fs.writeFileSync(f, JSON.stringify({ name: a[2], holder: side, member: 'ns/' + side + '/walk--claude', state: 'ACTIVE' })); console.log('acquired: ' + a[2]);
  }
  if (a[1] === 'release') { fs.rmSync(f, { force: true }); console.log('released: ' + a[2]); }
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });
  fs.mkdirSync(path.join(hub, WALK_TICKET));
  fs.writeFileSync(path.join(hub, WALK_TICKET, 'text'), 'the ticket\n');
  fs.writeFileSync(path.join(hub, WALK_TICKET, 'requester'), 'ns/test-ctl/walk--claude');
  fs.writeFileSync(path.join(hub, 'build-env.json'), JSON.stringify(buildEnv));
  const children = () => fs.readdirSync(hub).filter((f) => /K000000[0-9]{2}$/.test(f)).sort().map((id) => ({ id, ...require(FAKE_TASK).row(path.join(hub, id)), text: fs.readFileSync(path.join(hub, id, 'text'), 'utf8') }));
  const send = (branch, args, extra = {}) => {
    const prompt = path.join(dir, 'walk-brief.md');
    fs.writeFileSync(prompt, opts.brief || 'Add walked.txt.\n\n## Acceptance\n```bash\ngrep -qx walked walked.txt\n```\n');
    const res = cp.spawnSync('bash', [HETERO, '--runner', 'grok', '--model', 'grok-4.5', '--pin-reason', 'test fixture', '--prompt-file', prompt,
      '--branch', branch, '--base', 'origin/develop', '--effort', 'low', '--size', 'XS', '--timeout', '30s', '--context-window', 'off', '--scaffold-tier', 'off', '--skill-mode', 'off',
      '--fleet-task', WALK_TICKET, ...args], { encoding: 'utf8', cwd: cloneRepo, timeout: 100000, env: { ...ctl, ...extra } });
    let doc = null;
    try { doc = JSON.parse(res.stdout.trim().split('\n').pop()); } catch { /* shown by the caller */ }
    const logs = children().map((c) => `--- ${c.id} ${c.state}\n${fs.readFileSync(path.join(hub, c.id, 'intake.log'), 'utf8')}`).join('\n');
    return { res, doc, all: `rc=${res.status}\n${res.stdout}\n${res.stderr}\n${logs}\n${fs.readFileSync(path.join(hub, 'calls.log'), 'utf8')}` };
  };
  return { dir, hub, build, mainRepo, cloneRepo, env: ctl, send, children };
}
const WALK_TICKET = '01M0FF40ADTESTTASK0000000C';
const TO_BUILD = { FLEET_TRAIN_BUILD_HOST: 'ns/test-build/walk--claude' };

test('walk: dispatch, intake, commit, bundle, readback, gate child, both children closed, lock freed', { timeout: 200000 }, () => {
  const fx = walkFixture('offload-walk-');
  // 1. the offloaded dispatch
  const one = fx.send('feat/walk-one', ['--repo-root', fx.mainRepo], TO_BUILD);
  assert.strictEqual(one.res.status, 0, one.all);
  assert.deepStrictEqual([one.doc.status, one.doc.tip_verify.status, one.doc.repo_root_branch], ['committed', 'pass', 'feat/walk-one'], one.all);
  assert.strictEqual(git(fx.cloneRepo, ['show', `${one.doc.commit}:walked.txt`], fx.env, { allowFail: true }) || git(fx.mainRepo, ['show', 'feat/walk-one:walked.txt'], fx.env), 'walked');
  // 2. a dispatch the control host runs itself: its checks go to the build host as a second child
  const two = fx.send('feat/walk-two', ['--gate-host', 'ns/test-build/walk--claude']);
  assert.strictEqual(two.res.status, 0, two.all);
  assert.deepStrictEqual([two.doc.status, two.doc.tip_verify.status], ['committed', 'pass'], two.all);
  // 3. nothing left behind
  const kids = fx.children();
  assert.deepStrictEqual(kids.map((c) => c.state), ['done', 'done'], two.all);
  assert.match(kids[1].text, /"kind":"hetero_ctl_gate"/);
  assert.ok(!fs.existsSync(path.join(fx.hub, 'lock.json')), `the digest lock must be freed\n${two.all}`);
});

test('walk: an outcome that is not a commit still reaches the ctl with its reason, and the child is closed', { timeout: 600000 }, () => {
  const lab = (name, opts = {}) => walkFixture(`offload-walk-${name}-`, opts);
  const failing = 'Add walked.txt.\n\n## Acceptance\n```bash\ngrep -qx nothing-like-it walked.txt\n```\n';
  const reported = (r) => [r.res.status, r.doc && r.doc.status, r.doc && r.doc.reason];
  {
    const fx = lab('verifyfail', { brief: failing });
    const r = fx.send('feat/w', [], TO_BUILD);
    assert.deepStrictEqual(reported(r), [1, 'verify_failed', undefined], r.all);
    assert.match(r.doc.kept_result.commit, /^[0-9a-f]{40}$/, r.all);
    assert.deepStrictEqual(fx.children().map((c) => c.state), ['done'], r.all);
  }
  {
    // busy: another dispatch of the same ticket is running on the build host
    const fx = lab('busy');
    const lock = path.join(fx.dir, 'build-locks', `autopilot-ticket-${WALK_TICKET}.lock`);
    const hold = cp.spawn('flock', [lock, 'sleep', '90'], { stdio: 'ignore', detached: true });
    try {
      cp.spawnSync('bash', ['-c', `until ! flock -n '${lock}' true; do sleep 0.05; done`], { timeout: 10000 });
      const r = fx.send('feat/w', [], TO_BUILD);
      assert.deepStrictEqual(reported(r), [1, 'lane_busy', undefined], r.all);
      assert.deepStrictEqual(fx.children().map((c) => c.state), ['done'], r.all);
    } finally { try { process.kill(-hold.pid); } catch { /* gone */ } }
  }
  {
    // declined: the build host is not a clone of the sender's repo
    const fx = lab('declined');
    fs.writeFileSync(path.join(fx.cloneRepo, 'only-here.txt'), 'x\n');
    git(fx.cloneRepo, ['add', '.'], fx.env);
    git(fx.cloneRepo, ['commit', '-q', '-m', 'only here'], fx.env);
    // The sender's base is pushed, but to a repo the build host is not a clone of.
    const elsewhere = path.join(fx.dir, 'other', 'elsewhere.git');
    fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
    git(fx.dir, ['init', '-q', '--bare', '-b', 'develop', elsewhere], fx.env);
    git(fx.cloneRepo, ['remote', 'set-url', 'origin', elsewhere], fx.env);
    git(fx.cloneRepo, ['push', '-q', 'origin', 'HEAD:refs/heads/develop'], fx.env);
    const r = fx.send('feat/w', [], TO_BUILD);
    assert.deepStrictEqual(reported(r), [3, 'refused', 'offload_remote_failed'], r.all);
    assert.match(r.doc.error, /was declined by the build host: offload-intake declined: .*not a known clone/, r.all);
  }
  {
    // the result could not be uploaded: the run is over, the answer is not on the task
    const fx = lab('noupload');
    const bin = path.join(fx.dir, 'bin', 'fleet');
    fs.writeFileSync(bin, fs.readFileSync(bin, 'utf8').replace("if (a[0] === 'upload') {", "if (a[0] === 'upload' && a[1].endsWith('result.json')) die('hub unreachable');\nif (a[0] === 'upload') {"));
    const started = Date.now();
    const r = fx.send('feat/w', [], TO_BUILD);
    assert.deepStrictEqual(reported(r), [3, 'refused', 'offload_remote_failed'], r.all);
    assert.match(r.doc.error, /offload-intake error: fleet upload of the result JSON failed/, r.all);
    assert.ok(Date.now() - started < 60000, 'the ctl must not wait out its bound');
  }
  {
    // the ctl's own run, checks sent away: the failing verdict comes back and the child is closed
    const fx = lab('gatefail', { brief: failing });
    const r = fx.send('feat/w', ['--gate-host', 'ns/test-build/walk--claude']);
    assert.strictEqual(r.doc.status, 'verify_failed', r.all);
    assert.strictEqual(r.doc.tip_verify.commands[0].tail, 'gate host reported failure', r.all);
    assert.deepStrictEqual(fx.children().map((c) => c.state), ['done'], r.all);
  }
  {
    // the checks could not start (the checkout fails): no verdict, and the ctl is told why
    const fx = lab('gateerror');
    const real = cp.spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8', env: fx.env }).stdout.trim();
    const shim = path.join(fx.dir, 'build-bin');
    fs.mkdirSync(shim);
    fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\ncase "$*" in *gate-wt*) echo 'fatal: no room' >&2; exit 128 ;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    const envFile = path.join(fx.hub, 'build-env.json');
    const buildEnv = JSON.parse(fs.readFileSync(envFile, 'utf8'));
    fs.writeFileSync(envFile, JSON.stringify({ ...buildEnv, PATH: `${shim}:${buildEnv.PATH}` }));
    const r = fx.send('feat/w', ['--gate-host', 'ns/test-build/walk--claude']);
    assert.strictEqual(r.doc.status, 'verify_failed', r.all);
    assert.match(r.doc.tip_verify.commands[0].tail, /without a \[ctl-gate\] verdict: offload-intake error: could not check out .*no room/, r.all);
    // r2 (Fleet-Task 01MB00HT0CS4ETQY28QCA86QNG): a terminal gate child without a verdict is
    // CLOSED by the ctl (accept after the intake's own close) and its no_verdict record is
    // attempted on the ORIGINAL ticket — no longer left result_reported for the hub to chase.
    assert.deepStrictEqual(fx.children().map((c) => c.state), ['done'], r.all);
    assert.match(r.all, new RegExp(`test-ctl task progress ${WALK_TICKET}`),
      `the no_verdict record must be attempted on the original ticket\n${r.all}`);
  }
});

// MUST-FIX premature-accept-timeout: the gate verdict is on the task a moment before the
// build host closes the child — its terminal comment, worktree cleanup and close still run
// after the verdict — so `task accept` is refused not_result_reported until that close
// lands. A fixed short retry count gives up while the intake is still closing, and the
// finished child then stays result_reported with nobody having accepted it: the ctl must
// wait the close out within a bounded deadline instead (the outcome never changes — a
// child that is never closed is still only a warning, as the older-build-host test pins).
test('walk: the child is closed seconds after its verdict — the ctl waits it out and still ends it done', { timeout: 200000 }, () => {
  const fx = walkFixture('offload-walk-lateclose-');
  const bin = path.join(fx.dir, 'bin', 'fleet');
  // The build host's close lands 12 s late: the verdict is already visible when the ctl
  // goes to accept, exactly the window the five quick accepts lost against a slow tail.
  const src = fs.readFileSync(bin, 'utf8');
  const patched = src.replace(
    "if (a[1] === 'accept' && side !== 'test-ctl') die('refused: requester_not_local');",
    "if (a[1] === 'close' && side === 'test-build') cp.spawnSync('sleep', ['12'], { stdio: 'ignore' });\n  if (a[1] === 'accept' && side !== 'test-ctl') die('refused: requester_not_local');"
  );
  assert.notStrictEqual(patched, src, 'the late-close patch must apply to the fake fleet');
  fs.writeFileSync(bin, patched);
  const r = fx.send('feat/w', ['--gate-host', 'ns/test-build/walk--claude']);
  assert.strictEqual(r.res.status, 0, r.all);
  assert.ok(!/沒有收掉/.test(r.res.stderr), `the bounded accept wait must outlast the slow close:\n${r.all}`);
  assert.deepStrictEqual(fx.children().map((c) => c.state), ['done'], r.all);
});

test('offload readback from an older build host: the receipt in the progress field, child left open', { timeout: 90000 }, () => {
  // The older intake never closes the child: the bounded accept wait (default 300 s) can
  // only expire, so this fixture shortens it — the warning still fires, the child still
  // stays open, and the test stays fast.
  const fx = setupFixture(mk('offload-oldintake-'), { target: 'ns/build/courier', executor: 'bundle', legacyIntake: true, pollInterval: 1, acceptWait: 3 });
  const { res, parsed } = dispatch(fx.cloneRepo, fx.env, 'feat/offload-oldintake');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(parsed.status, 'committed');
  assert.match(res.stderr, /沒有收掉.*not_result_reported/);
});

test('intake: run on a task that is not an offload, it refuses and leaves that task open', { timeout: 60000 }, () => {
  const fx = localSeatFixture('offload-wrongtask-');
  const intake = intakeFixture(fx.dir, { schema: 1, kind: 'something_else', branch: 'x' });
  const res = runIntake(intake, fx.cloneRepo);
  assert.strictEqual(res.status, 2, res.stderr);
  const { state, comments } = require(FAKE_TASK).row(intake.state);
  assert.strictEqual(state, 'running');
  assert.match(comments.map((c) => c.text).join('\n'), /^offload-intake declined: .*\n\[dispatch:offload-intake\] - declined sha=- log=-$/);
});

// Verification that never ran is not collected; every other outcome is, as before
// (Fleet-Task 01MAZ2KH0M8PA7RWEECFH80R8E). `oldintake` cases send no verify_verdict.
const HELD_TICKET = '01M0FF40ADTESTTASK0000000R';
for (const c of [
  { name: 'not-run', status: 'verify_env_error', held: true,
    verdict: { kind: 'not_verified', cause: 'not_run', text: '沒驗到：bwrap: refused' }, error: '沒驗到：bwrap: refused; kept',
    want: /沒驗到：bwrap: refused，要人補跑/ },
  { name: 'oldintake-env', status: 'verify_env_error', held: true, error: 'env problem: bwrap refused; kept',
    want: /沒驗到：env problem: bwrap refused，要人補跑/ },
  { name: 'failed', status: 'verify_failed', held: false, error: 'tip verification failed' },
  { name: 'inconclusive', status: 'verify_inconclusive', held: false, error: 'base red',
    verdict: { kind: 'not_verified', cause: 'inconclusive', text: '沒驗到：base red' } },
  { name: 'syntax-only', status: 'committed', held: false,
    verdict: { kind: 'syntax_only', cause: null, text: '只查了語法' }, want: /reason=只查了語法/ },
]) {
  test(`offload verify verdict ${c.name}: ${c.held ? 'child left for a person' : 'child collected'}`, { timeout: 90000 }, () => {
    const dir = mk(`offload-vv-${c.name}-`);
    const fx = setupFixture(dir, {
      target: 'ns/build/courier', pollInterval: 1, receiptStatus: c.status, verdict: c.verdict || null,
      executor: c.status === 'committed' ? 'ok' : 'refused', resultError: c.error || null,
    });
    fx.env.AUTOPILOT_TICKET_LOCK_DIR = path.join(dir, 'ticket-locks');
    const { res, parsed } = dispatch(fx.cloneRepo, fx.env, `feat/offload-vv-${c.name}`, { fleetTask: HELD_TICKET });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    assert.ok(parsed && parsed.status === c.status, combined);
    assert.strictEqual(res.status, c.status === 'committed' ? 0 : 1, combined);
    const calls = fs.readFileSync(fx.w.calls, 'utf8');
    assert.strictEqual(/^task accept /m.test(calls), !c.held, calls);
    assert.strictEqual(calls.includes('要人補跑（子單'), c.held, calls);
    if (c.want) assert.match(calls, c.want, calls);
  });
}

// 01MB9CMXFMBB71MQAFJHM5CZWF: the forwarded path exits long before the local rail, so the
// auto-review handoff must already be defined when offload_run reaches it.
test('offload committed: auto-review is really started for the fetched commit', { timeout: 90000 }, async () => {
  const dir = mk('offload-review-');
  const { env, cloneRepo } = setupFixture(dir, { target: 'ns/build/courier', executor: 'ok' });
  const fake = path.join(dir, 'fake-auto-review.js');
  const calls = path.join(dir, 'auto-review-calls');
  fs.writeFileSync(fake, `require('fs').writeFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join('\\n') + '\\n');\n`);
  delete env.AUTOPILOT_AUTO_REVIEW;
  delete env.AUTOPILOT_ENTRY_AUTO_PUBLISH;
  delete env.AUTOPILOT_REVIEW_BY_CALLER;
  env.TICKET_RUN_AUTO_REVIEW = fake;
  env.AUTOPILOT_AUTO_REVIEW_STATE_DIR = path.join(dir, 'ar-state');
  const { res, parsed } = dispatch(cloneRepo, env, 'feat/offload-review', { fleetTask: '01MAZ2KH0M8PA7RWEECFH80R8E' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, combined);
  assert.doesNotMatch(res.stderr, /command not found/, combined);
  assert.strictEqual(parsed.reviewed, false, combined);
  assert.strictEqual(parsed.mergeable, false, combined);
  assert.match(res.stderr, /沒審過、不可併：轉派回來的提交 [0-9a-f]{40} 還沒有審查收據/, combined);
  assert.match(res.stderr, /這次在 ns\/build\/courier 跑，不在本機：這台設了轉送目標（環境變數 FLEET_TRAIN_BUILD_HOST）/, combined);
  for (let i = 0; i < 100 && !fs.existsSync(calls); i++) await new Promise(r => setTimeout(r, 100));
  assert.ok(fs.existsSync(calls), `auto-review was not called\n${combined}`);
  const argv = fs.readFileSync(calls, 'utf8');
  assert.ok(argv.includes(`--head\n${parsed.commit}\n`), argv);
  assert.ok(argv.includes('--branch\nfeat/offload-review\n'), argv);
});
