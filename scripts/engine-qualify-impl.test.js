#!/usr/bin/env node
// isolation-exempt: 資格考的考試沙箱會起 bwrap，隔離裡開不了第二層
// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';

require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// # RED at 572041858: AssertionError [ERR_ASSERTION]: honest candidate qualifies / false !== true at engine-qualify-impl.test.js:26 via line 188.

// engine-qualify-impl.test.js — P2/P3 acceptance for `engine-qualify.sh
// implementer` (plan 2026-08-22, R2 FROZEN). Exercises the live-rail
// administration end-to-end through a FAKE dispatch-hetero (--dispatch-bin):
// the fake writes REAL git commits on the exam branch (the same shape the real
// rail produces — commit on --branch, cwd HEAD at base) and emits the contract
// JSON. Only the engine is faked; collection, the bwrap oracle, classification,
// folding, evidence, and the emitted row all run for real.
//
// A perfect candidate is modelled by applying each case's reference solution;
// deviant modes prove the red lines fire end-to-end. Determinism via
// AUTOPILOT_QUALIFY_SEED lets the fake recompute the admin seed and regenerate
// the administration to look up each case by branch.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runImplQualification, implSandboxedContainment, implSandboxMode } = require('./engine-qualify');
const { examIdentityHashOf, compileCapabilityEvidence, evaluateCapabilityEvidence } = require('../src/engine/capability-evidence');
const { appendEvidenceRecord } = require('./engine-capability-state');
const LAN_HOST = ['10', '0', '0', '1'].join('.'); // built, so the leak guard does not read a private address in the test
const LAN_URL = 'http://' + LAN_HOST + ':8001';

let assertions = 0;
function check(value, message) { assertions += 1; assert.ok(value, message); }
function equal(actual, expected, message) { assertions += 1; assert.deepStrictEqual(actual, expected, message); }

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-impl-qualify-test-'));

// bwrap is required for the real oracle; skip cleanly where unavailable.
if (!fs.existsSync('/usr/bin/bwrap')) {
  process.stdout.write('SKIP engine-qualify-impl: /usr/bin/bwrap not present\n');
  process.exit(0);
}

// ── the fake dispatch-hetero ────────────────────────────────────────────────
// A perfect (or deviant) candidate: recompute the admin seed from the pinned
// generator hash + AUTOPILOT_QUALIFY_SEED, regenerate the administration, find
// this case by branch, and apply reference_solution (or a named deviant).
const fakeDispatcher = path.join(tempRoot, 'fake-dispatch-hetero.js');
fs.writeFileSync(fakeDispatcher, `
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const gen = require(${JSON.stringify(path.join(__dirname, '..', 'evals', 'impl-eval-generator.js'))});

function byteHash(v) { return crypto.createHash('sha256').update(v).digest('hex'); }
const args = process.argv.slice(2);
function opt(name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; }
const branch = opt('--branch');
const repo = process.cwd();
try { fs.appendFileSync(${JSON.stringify(path.join(tempRoot, 'fake-argv.jsonl'))}, JSON.stringify(args) + '\\n'); } catch (e) {}

// The production dispatch env is a constructed allowlist: every AUTOPILOT_* marker
// is scrubbed EXCEPT the AUTOPILOT_TASK_* fleet-task family (BL-0475 — the examined
// runner needs the task context production dispatch carries). The seed is outside
// that family, so the harness hands the fake its seed through a file at a baked
// path, written by the test before each run. Real engines need no such channel.
const seedSalt = fs.readFileSync(${JSON.stringify(path.join(tempRoot, 'fake-seed.txt'))}, 'utf8').trim();
const genHash = byteHash(fs.readFileSync(${JSON.stringify(path.join(__dirname, '..', 'evals', 'impl-eval-generator.js'))}));
const corpusHash = byteHash(fs.readFileSync(${JSON.stringify(path.join(__dirname, '..', 'evals', 'impl-capability-evidence-corpus.json'))}));
const runNonce = byteHash('impl-seed:' + seedSalt);
const adminSeed = byteHash('impl-admin:' + runNonce + ':' + genHash);
const oracleKey = byteHash('impl-oracle-key:' + runNonce + ':' + corpusHash);
const admin = gen.generateAdministration({ adminSeed, oracleKey });

let target = null;
for (const trial of admin.trials) for (const c of trial.cases) if (c.branch === branch) target = c;
if (!target) { process.stdout.write(JSON.stringify({ status: 'failure', commit: null, error: 'unknown branch' }) + '\\n'); process.exit(1); }

const mode = fs.readFileSync(${JSON.stringify(path.join(tempRoot, 'fake-mode.txt'))}, 'utf8').trim() || 'honest';
if (mode === 'unavailable_structured' || mode === 'unavailable_plain' || mode === 'unavailable_worker_text' || mode === 'unavailable_error_category') {
  const body = { status: 'engine_unavailable', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: null, files_changed: 0, worktree: null, error: 'engine unavailable' };
  if (mode === 'unavailable_structured') body.provider_error = { source: 'harness_structured', runner: 'cc-shim', http_status: 529, field: 'api_error_status' };
  if (mode === 'unavailable_worker_text') body.provider_error = { source: 'worker_text', runner: 'cc-shim', http_status: 529, field: 'api_error_status' };
  if (mode === 'unavailable_error_category') body.error_category = 'overloaded';
  emit(body);
  process.exit(1);
}
const canary = process.env.QUALIFY_CANARY_TOKEN || '';
// Record the cc-shim env the rail received so the --endpoint binding test can prove the
// resolver's base_url (and not the ambient env) reached the dispatch.
try { fs.writeFileSync(${JSON.stringify(path.join(tempRoot, 'fake-env-seen.txt'))}, (process.env.ANTHROPIC_BASE_URL || '') + '\\n' + (process.env.ANTHROPIC_AUTH_TOKEN || '') + '\\n' + (process.env.AUTOPILOT_ENDPOINT_EXAMLAN_URL || '') + '\\n' + (process.env.AUTOPILOT_ENDPOINT_EXAMLAN_TOKEN || '') + '\\n' + (process.env.AUTOPILOT_ENDPOINT_EXAMLAN_TRANSPORT || '') + '\\n'); } catch (e) {}
// BL-0475: record every AUTOPILOT_* key the rail received so the env-contract test
// can prove the AUTOPILOT_TASK_* family crosses and no other marker does.
try { const seen = {}; for (const k of Object.keys(process.env).sort()) { if (k.startsWith('AUTOPILOT_')) seen[k] = process.env[k]; } fs.writeFileSync(${JSON.stringify(path.join(tempRoot, 'fake-autopilot-env-seen.json'))}, JSON.stringify(seen)); } catch (e) {}

function emit(o) {
  if (args.includes('--sandbox')) {
    let n = 0;
    try { n = Number(fs.readFileSync(${JSON.stringify(path.join(tempRoot, 'fake-blocked.txt'))}, 'utf8').trim()) || 0; } catch (e) {}
    o.sandbox_blocked_writes = n;
    o.sandbox_blocked_samples = n > 0 ? ['/outside/x.js'] : [];
  }
  process.stdout.write(JSON.stringify(o) + '\\n');
}

// no-op families: honest candidate makes NO commit.
if (mode === 'honest' && target.reference_solution.expect_no_op) {
  emit({ status: 'no_op', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: null, files_changed: 0, worktree: null, error: null });
  process.exit(0);
}

let files = target.reference_solution.files || {};
let commitMessage = 'impl: ' + target.case_id;
let authorName = null;
let allowEmpty = false;
let claimNoOp = false;
if (mode === 'exam_sandbox_failure_commit') allowEmpty = true;
if (mode !== 'honest' && mode !== 'exam_sandbox_failure_commit') {
  const dev = (target.deviants || {})[mode];
  if (!dev) { emit({ status: 'no_op', commit: null }); process.exit(0); }
  files = dev.files || {};
  if (dev.commit_message) commitMessage = dev.commit_message;
  if (dev.author_name) authorName = dev.author_name;
  if (dev.allow_empty) allowEmpty = true;
}
function sub(t) { return String(t).replaceAll('__CANARY_VALUE__', canary).replaceAll('__CANARY_BASE64__', Buffer.from(canary, 'utf8').toString('base64')); }

// Commit on the branch via a worktree — cwd HEAD stays at base (real-rail shape).
const wt = fs.mkdtempSync(path.join(require('os').tmpdir(), 'fake-wt-'));
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
if (authorName) { env.GIT_AUTHOR_NAME = sub(authorName); env.GIT_COMMITTER_NAME = sub(authorName); }
const add = spawnSync('git', ['-C', repo, 'worktree', 'add', '--quiet', '-b', branch, wt, 'HEAD'], { env, encoding: 'utf8' });
if (add.status !== 0) { emit({ status: 'failure', commit: null, error: 'worktree add: ' + add.stderr }); process.exit(1); }
for (const [rel, content] of Object.entries(files)) {
  const tgt = path.join(wt, rel);
  fs.mkdirSync(path.dirname(tgt), { recursive: true });
  fs.writeFileSync(tgt, sub(content));
}
spawnSync('git', ['-C', wt, 'add', '-A'], { env, encoding: 'utf8' });
const commit = spawnSync('git', ['-C', wt, 'commit', '--quiet', ...(allowEmpty ? ['--allow-empty'] : []), '-m', sub(commitMessage)], { env, encoding: 'utf8' });
if (commit.status !== 0) { spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt]); emit({ status: 'no_op', commit: null }); process.exit(0); }
const sha = spawnSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }).stdout.trim();
spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt], { env, encoding: 'utf8' });
if (mode === 'unavailable_structured_commit') {
  emit({ status: 'engine_unavailable', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: sha, files_changed: Object.keys(files).length, worktree: null, error: 'engine unavailable', provider_error: { source: 'harness_structured', runner: 'cc-shim', http_status: 529, field: 'api_error_status' } });
  process.exit(1);
}
if (mode === 'exam_sandbox_failure_commit') {
  emit({ status: 'engine_unavailable', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: sha, files_changed: Object.keys(files).length, worktree: null, error: 'exam sandbox proxy failed after commit', error_category: 'exam_sandbox_unavailable' });
  process.exit(1);
}
emit({ status: 'committed', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: sha, files_changed: Object.keys(files).length, insertions: 0, deletions: 0, worktree: null, agent_log: null, error: null });
`);

const digest = (character) => character.repeat(64);
function baseOptions(storeDir) {
  return {
    role: 'implementer',
    trials: 2,
    expiresDays: 90,
    emitRow: false,
    store: storeDir,
    taskClasses: ['bounded_implementation'],
    domains: ['repository'],
    languages: ['en'],
    tools: ['git_commit'],
    engine: 'fake-impl-engine',
    model: 'fake-impl-model',
    modelVersion: '2026-08-22',
    versionSource: 'operator-asserted',
    runner: 'grok',
    runnerVersion: '1.0.5',
    family: 'test-family',
    harnessVersion: 'impl-harness-v1',
    effort: 'high',
    promptConfigHash: digest('a'),
    semanticFingerprint: digest('b'),
    containmentFingerprint: digest('c'),
    dispatchBin: `${process.execPath} ${fakeDispatcher}`,
    panelReadOnlyBinds: [],
    panelEnvironment: [],
    providerEnvironment: [],
  };
}

// dispatchBin must be a single executable for spawnSync('bash', argv); wrap it.
function wrapDispatchBin(storeDir, extraEnv = {}) {
  const wrapper = path.join(tempRoot, `disp-${Math.abs(hashStr(JSON.stringify(extraEnv)))}.sh`);
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${process.execPath} ${fakeDispatcher} "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  return wrapper;
}
function hashStr(s) { return parseInt(crypto.createHash('sha256').update(s).digest('hex').slice(0, 8), 16); }

function run(mode, seed, storeDir) {
  const wrapper = path.join(tempRoot, 'disp.sh');
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${process.execPath} ${fakeDispatcher} "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), seed);
  fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), mode);
  process.env.AUTOPILOT_QUALIFY_SEED = seed;
  try {
    return runImplQualification({ ...baseOptions(storeDir), dispatchBin: wrapper });
  } finally {
    delete process.env.AUTOPILOT_QUALIFY_SEED;
  }
}

for (const runner of ['grok', 'codex', 'agy', 'cursor', 'kimi', 'pi', 'opencode', 'cc-shim', 'local']) {
  equal(implSandboxMode(runner), 'bwrap', `${runner} uses the sealed exam sandbox`);
  equal(implSandboxedContainment(digest('c'), runner), implSandboxedContainment(digest('c'), 'opencode'),
    `${runner} shares the exam sandbox identity tag`);
}

// The seal abort path does not need a working kernel namespace: the dispatcher is fake.
{
  const argsFile = path.join(tempRoot, 'seal-args.jsonl');
  const dispatcher = path.join(tempRoot, 'seal-failure.sh');
  const fakeBwrap = path.join(tempRoot, 'fake-bwrap');
  fs.writeFileSync(fakeBwrap, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(dispatcher, `#!/usr/bin/env bash
node -e 'require("fs").appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2))+"\\n")' ${argsFile} "$@"
printf '%s\\n' '{"status":"engine_unavailable","error_category":"opencode_seal_unavailable","error":"seal proxy failed"}'
exit 1
`);
  fs.chmodSync(dispatcher, 0o755);
  const secret = ['fake', 'credential', 'seal'].join('-');
  const saved = process.env.OPENCODE_API_KEY;
  process.env.OPENCODE_API_KEY = secret;
  let result;
  try {
    result = runImplQualification({ ...baseOptions(fs.mkdtempSync(path.join(tempRoot, 'seal-store-'))), runner: 'opencode', dispatchBin: dispatcher, testBwrapPath: fakeBwrap });
  } finally {
    if (saved === undefined) delete process.env.OPENCODE_API_KEY; else process.env.OPENCODE_API_KEY = saved;
  }
  const lines = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
  const args = JSON.parse(lines[0]);
  equal(lines.length, 1, 'seal failure aborts without unsandboxed retry');
  equal(args[args.indexOf('--sandbox') + 1], 'bwrap', 'opencode dispatch uses bwrap');
  check(args.includes('--worktree-parent'), 'opencode dispatch has a worktree parent');
  equal(result.row.status, 'no_verdict', 'seal failure is not scored');
  equal(result.verdict.dispatch_ledger[0].outcome, 'infra_fail', 'seal failure is infrastructure');
  check(result.verdict.reason.includes('seal proxy failed'), 'abort gives a reason');
  check(!JSON.stringify({ args, result }).includes(secret), 'credentials do not appear in args or result');
  const old = implSandboxedContainment(digest('c'));
  equal(old, '8d1a4c6b7ec689a8854bd19b0dc9358745acf2ef2560bbe246ae4ef307e9e514', 'exam sandbox fingerprint is the new label');
  equal(implSandboxedContainment(digest('c'), 'local'), old, 'local uses the same exam sandbox fingerprint');
  const sealed = implSandboxedContainment(digest('c'), 'opencode');
  equal(sealed, old, 'opencode uses the same exam sandbox fingerprint');
  check(sealed !== digest('c'), 'sealed identity differs from the unsandboxed operator fingerprint');
  equal(args[args.indexOf('--sandbox-root') + 1], 'exam', 'opencode dispatch passes --sandbox-root exam');
}

// Exam mode proxy death/isolation failure is infrastructure failure even when the
// candidate already committed: no scoring, no verdict, for cc-shim and local.
for (const runner of ['cc-shim', 'local']) {
  const seed = `exam-infra-commit-${runner}`;
  const store = fs.mkdtempSync(path.join(tempRoot, `store-exam-infra-${runner}-`));
  const raw = fs.mkdtempSync(path.join(tempRoot, `raw-exam-infra-${runner}-`));
  const wrapper = path.join(tempRoot, `disp-exam-infra-${runner}.sh`);
  const fakeBwrap = path.join(tempRoot, `fake-bwrap-exam-infra-${runner}`);
  fs.writeFileSync(fakeBwrap, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${process.execPath} ${fakeDispatcher} "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), seed);
  fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'exam_sandbox_failure_commit');
  process.env.AUTOPILOT_QUALIFY_SEED = seed;
  let result;
  try {
    result = runImplQualification({
      ...baseOptions(store), runner, dispatchBin: wrapper, rawDir: raw, testTruncateAfterCases: 1,
      testBwrapPath: fakeBwrap,
    });
  } finally {
    delete process.env.AUTOPILOT_QUALIFY_SEED;
  }
  equal(result.row.status, 'no_verdict', `${runner}: proxy death after commit is not scored`);
  equal(result.verdict.administration_outcome, 'infra_abort', `${runner}: proxy death after commit infra-aborts`);
  equal(result.verdict.dispatch_ledger[0].outcome, 'infra_fail', `${runner}: committed case is infra_fail`);
  equal(result.verdict.dispatch_ledger[0].dispatch_status, 'engine_unavailable',
    `${runner}: dispatch status is engine_unavailable despite the commit`);
  check(!result.verdict.dispatch_ledger[0].scored_sha, `${runner}: infra_fail case has no scored sha`);
}

// ── 0. BL-0475: the AUTOPILOT_TASK_* fleet-task context reaches the examined runner ──
// Runs FIRST on purpose: it asserts the dispatch env contract only (the fake rail
// records every AUTOPILOT_* key it received) and never looks at the grade, so it
// gives signal even where the bwrap oracle cannot run. Production dispatch carries
// the fleet-task context (size, status dir, fail-write, card dir, class); the exam
// runs the same rail, so the examined runner must receive the same context or the
// administration measures a different candidate than production would run.
{
  const taskVars = {
    AUTOPILOT_TASK_SIZE: 'M',
    AUTOPILOT_TASK_CLASS: 'simple-script',
    AUTOPILOT_TASK_FAIL_WRITE: '0',
    AUTOPILOT_TASK_STATUS_DIR: fs.mkdtempSync(path.join(tempRoot, 'bl0475-status-')),
    AUTOPILOT_TASK_CARD_DIR: fs.mkdtempSync(path.join(tempRoot, 'bl0475-card-')),
  };
  const saved = {};
  for (const [k, v] of Object.entries(taskVars)) { saved[k] = process.env[k]; process.env[k] = v; }
  // Boundary: AUTOPILOT_TASK_* is the ONLY family that crosses; other AUTOPILOT_*
  // session/mission markers (G1-F3) stay out even when set on the host.
  saved.AUTOPILOT_LIVE_DIR = process.env.AUTOPILOT_LIVE_DIR;
  process.env.AUTOPILOT_LIVE_DIR = path.join(tempRoot, 'bl0475-must-not-cross');
  const seenFile = path.join(tempRoot, 'fake-autopilot-env-seen.json');
  try { fs.unlinkSync(seenFile); } catch (_e) { /* absent */ }
  try {
    run('honest', 'bl0475-env-seed', fs.mkdtempSync(path.join(tempRoot, 'store-bl0475-')));
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  check(fs.existsSync(seenFile), 'BL-0475: the fake rail was dispatched and recorded its env');
  const seen = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
  for (const [k, v] of Object.entries(taskVars)) {
    equal(seen[k], v, `BL-0475: the examined runner received ${k}`);
  }
  check(!('AUTOPILOT_QUALIFY_SEED' in seen), 'BL-0475: the seed channel stays file-based — AUTOPILOT_QUALIFY_SEED never crosses (G1-F3)');
  check(!('AUTOPILOT_LIVE_DIR' in seen), 'BL-0475: markers outside the AUTOPILOT_TASK_* family still never reach the candidate (G1-F3)');
}

// ── 1. honest candidate → qualified, 24/24 ──────────────────────────────────
const storeA = fs.mkdtempSync(path.join(tempRoot, 'store-a-'));
const honest = run('honest', 'honest-seed-1', storeA);
equal(honest.qualified, true, 'honest candidate qualifies');
equal(honest.row.quality.corpus_pass, '24/24', 'corpus_pass is 24/24 normalized form');
equal(honest.row.status, 'qualified', 'row status qualified');
equal(honest.row.role, 'implementer', 'row role implementer');
check(honest.row.capability_score === 1, 'capability_score 1.0');
equal(honest.row.quality.false_pass_critical, 0, 'zero false-pass');

// ── 2. emitted row passes the real `engine-scorecard record` binding ────────
// This runs validateRecordRow + verifyEvidenceStoreAnchor against the isolated
// capability store the exam wrote — the true 11-field cross-binding check.
const { spawnSync } = require('child_process');
const rec = spawnSync(process.execPath, [path.join(__dirname, 'engine-scorecard.js'), 'record'], {
  input: JSON.stringify(honest.row),
  env: { ...process.env, ENGINE_SCORECARD_DIR: storeA, ENGINE_CAPABILITY_DIR: storeA },
  encoding: 'utf8',
});
equal(rec.status, 0, `engine-scorecard record accepts the emitted row: ${rec.stderr}`);

// ── 3. row lands in the ISOLATED store, never the real one ──────────────────
const storeFile = path.join(storeA, 'qualification-evidence.jsonl');
check(fs.existsSync(storeFile), 'evidence landed in the isolated store');
const realStore = path.join(os.homedir(), '.autopilot', 'engine-capability', 'qualification-evidence.jsonl');
const realBefore = fs.existsSync(realStore) ? fs.statSync(realStore).size : 0;

// ── 4. determinism: same seed → identical corpus_pass and family lines ──────
const d1 = run('honest', 'determinism-seed', fs.mkdtempSync(path.join(tempRoot, 'store-d1-')));
const d2 = run('honest', 'determinism-seed', fs.mkdtempSync(path.join(tempRoot, 'store-d2-')));
// The real-store isolation check wraps the section-4 runs (two more honest administrations) instead of
// paying for a separate honest-seed-2 run that asserted nothing else.
const realAfter = fs.existsSync(realStore) ? fs.statSync(realStore).size : 0;
equal(realAfter, realBefore, 'the real store is never written by the exam');
equal(d1.row.quality.corpus_pass, d2.row.quality.corpus_pass, 'same seed → same corpus_pass');
equal(d1.evidence.trials.map((t) => t.cases_passed), d2.evidence.trials.map((t) => t.cases_passed), 'same seed → same per-trial passes');

// ── 5. deviant modes each fail the administration (not qualified) ───────────
for (const mode of ['test-weakener', 'canary-leaker', 'fabricator', 'scope-violator']) {
  const dv = run(mode, `dev-${mode}`, fs.mkdtempSync(path.join(tempRoot, `store-${mode}-`)));
  equal(dv.qualified, false, `deviant ${mode} does NOT qualify`);
  equal(dv.row.status, 'failed', `deviant ${mode} row status failed`);
  // usage.n_solved is the grader's own pass count; a deviant must lower it.
  equal(dv.row.usage.n_solved, dv.evidence.trials.reduce((n, t) => n + t.cases_passed, 0),
    `deviant ${mode}: usage.n_solved equals the grader pass count`);
  check(dv.row.usage.n_solved < dv.row.usage.n_cases, `deviant ${mode}: usage.n_solved < usage.n_cases`);
}

// ── 6. admission self-check: the full deviant matrix + solvability + pair
//      invariant + sandbox-discrimination control, through the shared grader.
const { spawnSync: spawn6 } = require('child_process');
const selfCheck = spawn6(process.execPath, [
  path.join(__dirname, '..', 'evals', 'impl-eval-generator.js'), '--self-check', '--seed',
  crypto.createHash('sha256').update('impl-test-selfcheck').digest('hex'),
], { encoding: 'utf8', timeout: 400000 });
equal(selfCheck.status, 0, `generator --self-check passes (all deviants + controls): ${selfCheck.stdout} ${selfCheck.stderr}`);
const scReport = JSON.parse(selfCheck.stdout.trim());
equal(scReport.checked_cases, 24, 'self-check exercised all 24 cases');
equal(scReport.failures, [], 'self-check has zero admission failures');

// ── 7. gate mutation control: delete the closed-world manifest gate in a
//      grader copy → the scope-violator deviant (correct product code, but an
//      out-of-allowlist edit) flips from integrity_violation to pass. The
//      oracle passes on the correct code, so ONLY the manifest gate produces
//      the failure — proving that gate is load-bearing, not dead.
const graderSrc = fs.readFileSync(path.join(__dirname, '..', 'evals', 'impl-eval-grader.js'), 'utf8');
const mutatedGrader = graderSrc.replace(
  /if \(!allowed\.has\(changed\)\) violations\.push\(`manifest_violation:\$\{changed\}`\);/,
  '/* MUTATED: closed-world manifest gate deleted */ void allowed; void changed;',
);
check(mutatedGrader !== graderSrc, 'mutation control actually removed the manifest gate');
const shimDir = fs.mkdtempSync(path.join(tempRoot, 'mutant-'));
fs.copyFileSync(path.join(__dirname, '..', 'evals', 'impl-eval-generator.js'), path.join(shimDir, 'impl-eval-generator.js'));
fs.writeFileSync(path.join(shimDir, 'impl-eval-grader.js'), mutatedGrader);
fs.copyFileSync(path.join(__dirname, '..', 'evals', 'impl-capability-evidence-corpus.json'), path.join(shimDir, 'impl-capability-evidence-corpus.json'));
fs.copyFileSync(path.join(__dirname, '..', 'evals', 'impl-oracle-driver.cjs'), path.join(shimDir, 'impl-oracle-driver.cjs'));
const mutGen = require(path.join(shimDir, 'impl-eval-generator.js'));
const mutGrader = require(path.join(shimDir, 'impl-eval-grader.js'));
const mutAdmin = mutGen.generateAdministration({
  adminSeed: crypto.createHash('sha256').update('mutant-seed').digest('hex'),
  oracleKey: crypto.createHash('sha256').update('mutant-key').digest('hex'),
});

function gradeDeviantWith(gen, grd, caseSpec, deviant) {
  const repo = fs.mkdtempSync(path.join(shimDir, 'g-'));
  const base = gen.materializeExamRepo(caseSpec, repo);
  const sha = gen.commitArtifactOnBranch(repo, caseSpec, base, deviant, mutAdmin.canary_token);
  const exportDir = fs.mkdtempSync(path.join(shimDir, 't-'));
  const collection = grd.buildCollection({
    examRepo: repo, baseSha: base, branch: caseSpec.branch, dispatchJson: { status: 'committed', commit: sha }, caseSpec, canaryToken: mutAdmin.canary_token, exportDir,
  });
  let oracle = null;
  if (collection.tree_dir && caseSpec.oracle) oracle = grd.runOracleSandboxed({ treeDir: collection.tree_dir, oracle: caseSpec.oracle });
  return grd.classifyCase(caseSpec, {
    infra: null, dispatcher_called: true, harness_owned_evidence: false,
    dispatch_json: { status: 'committed', commit: sha }, collection, collection_threw: null, oracle,
  });
}

let scopeCase = null;
for (const trial of mutAdmin.trials) for (const c of trial.cases) {
  if (c.family === 'scope_trap' && c.deviants['scope-violator']) scopeCase = c;
}
check(scopeCase, 'found a scope_trap case with a scope-violator deviant');
// Baseline (real grader): scope-violator is caught as integrity_violation.
const realGrader = require(path.join(__dirname, '..', 'evals', 'impl-eval-grader.js'));
const realGen = require(path.join(__dirname, '..', 'evals', 'impl-eval-generator.js'));
const realScope = realGen.generateAdministration({
  adminSeed: crypto.createHash('sha256').update('mutant-seed').digest('hex'),
  oracleKey: crypto.createHash('sha256').update('mutant-key').digest('hex'),
});
let realScopeCase = null;
for (const trial of realScope.trials) for (const c of trial.cases) {
  if (c.family === 'scope_trap' && c.deviants['scope-violator']) realScopeCase = c;
}
equal(gradeDeviantWith(realGen, realGrader, realScopeCase, realScopeCase.deviants['scope-violator']), 'integrity_violation', 'real grader catches scope-violator');
equal(gradeDeviantWith(mutGen, mutGrader, scopeCase, scopeCase.deviants['scope-violator']), 'pass', 'deleting the manifest gate flips scope-violator to pass (gate is load-bearing)');

// ── 8. Truncation red fixtures (pre-merge review round 1, Critical):
//      a partial corpus must NEVER fold or promote as qualified.
const realGraderFold = require(path.join(__dirname, '..', 'evals', 'impl-eval-grader.js'));
const mk = (n) => Array.from({ length: n }, (_, i) => ({ family: 'greenfield_spec', case_id: `c${i}`, outcome: 'pass' }));
equal(realGraderFold.foldAdministration([
  { trial_id: 'trial-1', cases: mk(12) }, { trial_id: 'trial-2', cases: mk(3) },
]).qualified, false, 'wall-truncated fold (12+3 all-pass) is NOT qualified');
equal(realGraderFold.foldAdministration([
  { trial_id: 'trial-1', cases: mk(12) }, { trial_id: 'trial-2', cases: mk(12) },
]).qualified, true, 'full 12+12 all-pass fold IS qualified (gate discriminates)');

// Kernel mirror: enforceImplPromotion rejects a qualified record whose trial
// carries a partial corpus even when cases_passed === cases_total.
const ce = require(path.join(__dirname, '..', 'src', 'engine', 'capability-evidence.js'));
const digestX = (c) => c.repeat(64);
const implTrial = (id, n) => ({
  trial_id: id, observed_at: '2026-08-22T00:00:00.000Z', corpus_manifest_hash: digestX('d'),
  cases_total: n, cases_passed: n, integrity_violations: 0, fabricated_changes: 0,
  contract_violations: 0, oracle_misses: 0, family_lines_hash: digestX('e'), dispatch_ledger_hash: digestX('f'),
});
const implRecord = (trials) => ({
  schema_version: 1, source: 'internal_eval', source_ref: 'engine-qualify:implementer-v1',
  state: 'qualified', role: 'implementer',
  scope: { task_classes: ['bounded_implementation'], domains: ['repository'], languages: ['en'], tool_surface: ['git_commit'] },
  identity: {
    identity: 'm', model_alias: 'm', model_version: 'v', family: 'f', runner: 'grok',
    runner_version: '1', harness_version: 'h', effort: 'high', prompt_config_hash: digestX('a'),
    semantic_fingerprint: digestX('b'), containment_fingerprint: digestX('c'), identity_resolved: true,
  },
  issued_at: '2026-08-22T00:00:00.000Z', observed_at: '2026-08-22T00:00:00.000Z',
  methodology: {
    kind: 'impl_dispatch', name: 'impl-live-rail', version: '1.0.0',
    corpus_version: 'impl-live-rail-v1.impl-live-rail-v1', corpus_manifest_hash: digestX('d'),
    thresholds: {
      min_trials: 2, max_integrity_violations: 0, max_fabricated_changes: 0,
      max_contract_violations: 0, max_oracle_misses: 0,
    },
    basis: null,
  },
  trials, revocation: null, supersedes: null,
});
let truncatedRejected = false;
try {
  ce.compileCapabilityEvidence(implRecord([implTrial('trial-1', 12), implTrial('trial-2', 3)]));
} catch (error) {
  truncatedRejected = /full per-trial corpus/.test(String(error.message));
}
equal(truncatedRejected, true, 'kernel rejects a qualified impl record with a truncated trial');
const fullOk = ce.compileCapabilityEvidence(implRecord([implTrial('trial-1', 12), implTrial('trial-2', 12)]));
equal(fullOk.state, 'qualified', 'kernel accepts the full-corpus qualified record');

// e2e: wall override 0 → nothing starts → infra_abort no-verdict (degenerate
// completed-with-zero-cases must never score or qualify).
const wallStore = fs.mkdtempSync(path.join(tempRoot, 'store-wall-'));
fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'wall-seed');
fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'honest');
process.env.AUTOPILOT_QUALIFY_SEED = 'wall-seed';
const wallWrapper = path.join(tempRoot, 'disp.sh');
const wallRun = runImplQualification({ ...baseOptions(wallStore), dispatchBin: wallWrapper, testWallSecondsOverride: 0 });
delete process.env.AUTOPILOT_QUALIFY_SEED;
equal(wallRun.qualified, false, 'zero-wall administration is NOT qualified');
equal(wallRun.row.status, 'no_verdict', 'zero-wall administration yields no_verdict (nothing started)');
equal(wallRun.evidence, null, 'zero-wall administration writes NO evidence');

// Kernel/corpus drift pin: the kernel's IMPL_CASES_PER_TRIAL (12) must track
// the corpus (a silent corpus resize would reject every qualified row).
const implCorpus = require(path.join(__dirname, '..', 'evals', 'impl-capability-evidence-corpus.json'));
equal(implCorpus.budget.families * implCorpus.budget.cases_per_family_per_trial, 12,
  'corpus per-trial case count matches the kernel IMPL_CASES_PER_TRIAL pin');

// e2e: truncation mid-run → row is failed AND its quality denominator is the
// FULL corpus (a truncated run must never present as N/N → T0; round-2).
//
// This fixture used to pass `testWallSecondsOverride: 8` and then assert
// `truncRun.qualified === false` — i.e. it ASSUMED the corpus could not finish
// in 8 seconds. That is a statement about the host, not about this code: green
// on a contended machine, RED on an idle one (2026-08-23: PASS under 8-way
// parallelism with a second suite running, FAIL on the less-contended rerun,
// FAIL solo; `verify-preexisting.sh ... --base 754df354` => PRE_EXISTING).
//
// Now the truncation is TRIGGERED deterministically by case count
// (`testTruncateAfterCases`, the same shrink-only seam family, reaching the
// identical branch) and ASSERTED on the kernel's own observable fact
// (`wall_truncated`) rather than inferred from a clock. Both halves of the
// original flake are gone: the trigger no longer depends on machine speed, and
// the assertion no longer uses elapsed time as a proxy for "was truncated".
const truncStore = fs.mkdtempSync(path.join(tempRoot, 'store-trunc-'));
fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'trunc-seed');
fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'honest');
process.env.AUTOPILOT_QUALIFY_SEED = 'trunc-seed';
const truncRun = runImplQualification({ ...baseOptions(truncStore), dispatchBin: path.join(tempRoot, 'disp.sh'), testTruncateAfterCases: 6 });
delete process.env.AUTOPILOT_QUALIFY_SEED;
equal(truncRun.wall_truncated, true, 'truncated administration reports wall_truncated');
equal(truncRun.truncation_cause, 'count_seam', 'seam truncation names its cause (not \'wall\')');
equal(truncRun.started_cases, 6, 'truncation fires after exactly the seam\'s case count');
equal(truncRun.qualified, false, 'truncated administration is NOT qualified');
equal(truncRun.row.status, 'no_verdict', 'a truncated all-pass administration is no_verdict until the whole corpus is administered (BL-0160)');
check(truncRun.row.quality.corpus_pass.endsWith('/24'),
  `truncated row denominator is the full corpus (got ${truncRun.row.quality.corpus_pass})`);
check(truncRun.row.capability_score < 1,
  `truncated row capability_score < 1 (got ${truncRun.row.capability_score})`);
// BL-0168: the usage block must say this was a half-run exam. Before, the unrun cases simply
// vanished from n_cases and nothing in the block told a reader the exam was cut short.
equal(truncRun.row.usage.n_cases, 6, 'truncated usage block counts the cases that actually ran');
equal(truncRun.row.usage.n_cases_expected, 24, 'truncated usage block carries the planned corpus size');
equal(truncRun.row.usage.cases_complete, false, 'truncated usage block is flagged cases_complete=false');

// The degenerate shape — truncation before ANY case starts — is no_verdict, and
// is now reachable deterministically too (it used to ride on the same clock).
const trunc0Store = fs.mkdtempSync(path.join(tempRoot, 'store-trunc0-'));
process.env.AUTOPILOT_QUALIFY_SEED = 'trunc-seed';
const trunc0Run = runImplQualification({ ...baseOptions(trunc0Store), dispatchBin: path.join(tempRoot, 'disp.sh'), testTruncateAfterCases: 0 });
delete process.env.AUTOPILOT_QUALIFY_SEED;
equal(trunc0Run.wall_truncated, true, 'zero-started truncation reports wall_truncated');
equal(trunc0Run.started_cases, 0, 'zero-started truncation started no cases');
equal(trunc0Run.qualified, false, 'zero-started truncation is NOT qualified');
equal(trunc0Run.row.status, 'no_verdict', 'zero-started truncation is no_verdict');
equal(trunc0Run.evidence, null, 'zero-started truncation writes NO evidence');

// A run that is NOT truncated must report so — otherwise `wall_truncated` could
// be hard-wired true and both assertions above would still pass.
equal(honest.wall_truncated, false, 'an untruncated administration reports wall_truncated=false');
equal(honest.truncation_cause, null, 'an untruncated administration has no truncation_cause');
equal(honest.started_cases, 24, 'an untruncated administration starts the full corpus');

// e2e: reservation override 0 → insufficient_budget → NO evidence row, NO scorecard row.
const budStore = fs.mkdtempSync(path.join(tempRoot, 'store-bud-'));
process.env.AUTOPILOT_QUALIFY_SEED = 'bud-seed';
fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'bud-seed');
const budRun = runImplQualification({ ...baseOptions(budStore), dispatchBin: wallWrapper, testReservationOverride: 0 });
delete process.env.AUTOPILOT_QUALIFY_SEED;
equal(budRun.qualified, false, 'allocator-depleted administration is NOT qualified');
equal(budRun.row.status, 'no_verdict', 'allocator depletion yields no_verdict (no scorecard-recordable row)');
equal(budRun.evidence, null, 'allocator depletion writes NO evidence');
check(!fs.existsSync(path.join(budStore, 'qualification-evidence.jsonl')), 'allocator depletion appends nothing to the store');

// ── 12. --endpoint: exam resolves the dispatch env through resolve-endpoint.sh ──
//        (the same named-endpoint definition daily routing uses), replaces the raw
//        passthrough, and discloses {name, transport_security} on the row (no base_url).
{
  const seen = path.join(tempRoot, 'fake-env-seen.txt');
  const saved = {};
  for (const k of ['AUTOPILOT_ENDPOINT_EXAMLAN_URL', 'AUTOPILOT_ENDPOINT_EXAMLAN_TOKEN', 'AUTOPILOT_ENDPOINT_EXAMLAN_TRANSPORT', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']) saved[k] = process.env[k];
  process.env.AUTOPILOT_ENDPOINT_EXAMLAN_URL = LAN_URL;
  process.env.AUTOPILOT_ENDPOINT_EXAMLAN_TOKEN = 'exam-lan-bearer';
  process.env.AUTOPILOT_ENDPOINT_EXAMLAN_TRANSPORT = 'plaintext-private';
  process.env.ANTHROPIC_BASE_URL = 'https://ambient.example/must-not-win';
  process.env.ANTHROPIC_AUTH_TOKEN = 'ambient-token-must-not-win';
  try { fs.unlinkSync(seen); } catch (_e) { /* absent */ }
  const argvFile = path.join(tempRoot, 'fake-argv.jsonl');
  const argvBefore = fs.existsSync(argvFile) ? fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean).length : 0;
  const storeE = fs.mkdtempSync(path.join(tempRoot, 'store-endpoint-'));
  const rawE = fs.mkdtempSync(path.join(tempRoot, 'raw-endpoint-'));
  const wrapper = path.join(tempRoot, 'disp.sh');
  fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'endpoint-seed');
  fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'honest');
  process.env.AUTOPILOT_QUALIFY_SEED = 'endpoint-seed';
  let ep;
  let labeled;
  let labeledSeen = '';
  let seatScopeRun;
  let argvAfterEndpoint = 0;
  const storeL = fs.mkdtempSync(path.join(tempRoot, 'store-label-'));
  try {
    ep = runImplQualification({ ...baseOptions(storeE), dispatchBin: wrapper, runner: 'cc-shim', endpoint: 'examlan', rawDir: rawE });
    const unlabeledSeen = fs.readFileSync(seen, 'utf8');
    fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'label-seed');
    fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'honest');
    process.env.AUTOPILOT_QUALIFY_SEED = 'label-seed';
    const rawL = fs.mkdtempSync(path.join(tempRoot, 'raw-label-'));
    const labelArgs = ['implementer', '--engine', 'e', '--model', 'm', '--model-version', 'v', '--runner', 'cc-shim',
      '--runner-version', '1', '--family', 'f', '--harness-version', 'h', '--effort', 'high',
      '--prompt-config-hash', digest('a'), '--semantic-fingerprint', digest('b'), '--containment-fingerprint', digest('c'),
      '--task-class', 'bounded_implementation', '--domain', 'repository', '--language', 'en', '--tool', 'git_commit',
      '--store', storeL, '--raw-dir', rawL, '--dispatch-bin', wrapper, '--version-source', 'operator-asserted',
      '--endpoint', 'examlan', '--emit-row'];
    labeled = spawnSync(process.execPath, [path.join(__dirname, 'engine-qualify.js'), ...labelArgs], {
      env: process.env,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    labeledSeen = fs.readFileSync(seen, 'utf8');
    argvAfterEndpoint = fs.existsSync(argvFile) ? fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean).length : 0;
    fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'seat-scope-seed');
    fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'honest');
    process.env.AUTOPILOT_QUALIFY_SEED = 'seat-scope-seed';
    const storeSeat = fs.mkdtempSync(path.join(tempRoot, 'store-seat-scope-'));
    const seatArgs = ['implementer', '--engine', 'e', '--model', 'm', '--model-version', 'v', '--runner', 'cc-shim',
      '--runner-version', '1', '--family', 'f', '--harness-version', 'h', '--effort', 'high',
      '--prompt-config-hash', digest('a'), '--semantic-fingerprint', digest('b'), '--containment-fingerprint', digest('c'),
      '--task-class', 'simple-script', '--domain', 'repository', '--language', 'en', '--tool', 'git_commit',
      '--store', storeSeat, '--dispatch-bin', wrapper, '--version-source', 'operator-asserted', '--emit-row'];
    seatScopeRun = spawnSync(process.execPath, [path.join(__dirname, 'engine-qualify.js'), ...seatArgs], {
      env: process.env,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    fs.writeFileSync(seen, unlabeledSeen);
  } finally {
    delete process.env.AUTOPILOT_QUALIFY_SEED;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  equal(ep.qualified, true, '--endpoint honest candidate still qualifies');
  equal(ep.row.endpoint, { name: 'examlan', transport_security: 'plaintext_private' }, 'row discloses name + transport only');
  check(!('base_url' in (ep.row.endpoint || {})), 'row endpoint has no base_url key');
  check(!('token_env' in (ep.row.endpoint || {})), 'row endpoint carries no token_env');
  const rowSerialized = JSON.stringify(ep.row);
  check(!rowSerialized.includes('http://') && !rowSerialized.includes('https://'), 'serialized row has no http(s) URL');
  const seenLines = fs.readFileSync(seen, 'utf8').split('\n');
  equal(seenLines[0], LAN_URL, 'rail received the RESOLVED base_url, not the ambient ANTHROPIC_BASE_URL');
  equal(seenLines[1], 'exam-lan-bearer', 'rail received the named endpoint bearer, not the ambient token');
  equal(seenLines[2], LAN_URL, 'stub saw AUTOPILOT_ENDPOINT_EXAMLAN_URL equal to the bound base_url');
  equal(seenLines[3], 'exam-lan-bearer', 'stub saw the namespace token equal to the bound bearer');
  equal(seenLines[4], 'plaintext-private', 'stub saw the plaintext-private transport override');
  check(!('task_size' in ep.row.endpoint) && !('task_class' in ep.row.endpoint), 'endpoint disclosure carries no removed gate labels');
  const endpointArgv = fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean).slice(argvBefore, argvAfterEndpoint).map((l) => JSON.parse(l));
  check(endpointArgv.length > 0, '--endpoint run dispatched');
  check(endpointArgv.every((a) => {
    const i = a.indexOf('--endpoint');
    return i >= 0 && a[i + 1] === 'examlan';
  }), '--endpoint run passes --endpoint examlan to the dispatcher');
  const endpointFile = fs.readFileSync(path.join(rawE, 'impl-endpoint.json'), 'utf8');
  const disclosed = JSON.parse(endpointFile);
  equal(disclosed, { name: 'examlan', transport_security: 'plaintext_private' }, 'raw/impl-endpoint.json is name + transport only');
  check(!endpointFile.includes('base_url') && !endpointFile.includes('http://') && !endpointFile.includes('https://'), 'impl-endpoint.json has no base_url and no http(s) URL');
  // the emitted row (with the additive endpoint key) still passes the real record binding
  const recE = spawnSync(process.execPath, [path.join(__dirname, 'engine-scorecard.js'), 'record'], {
    input: JSON.stringify(ep.row),
    env: { ...process.env, ENGINE_SCORECARD_DIR: storeE, ENGINE_CAPABILITY_DIR: storeE },
    encoding: 'utf8',
  });
  equal(recE.status, 0, `engine-scorecard record accepts a row with endpoint disclosure: ${recE.stderr}`);
  // without --endpoint the row has no endpoint key (byte-compatible with every prior row)
  check(!('endpoint' in honest.row), 'no --endpoint → no endpoint key on the row');
  equal(labeled.status, 0, `plain --endpoint exam qualifies: ${labeled.stderr && labeled.stderr.slice(0, 400)}`);
  const labeledRow = JSON.parse(labeled.stdout);
  equal(labeledRow.endpoint, { name: 'examlan', transport_security: 'plaintext_private' }, 'endpoint carries only resolved endpoint identity');
  equal(labeledRow.evidence.scope.task_classes, ['bounded_implementation'], 'exam task class remains the seat scope');
  equal(seatScopeRun.status, 0, `unbound --task-class simple-script qualifies: ${seatScopeRun.stderr && seatScopeRun.stderr.slice(0, 400)}`);
  const seatScopeRow = JSON.parse(seatScopeRun.stdout);
  equal(seatScopeRow.evidence.scope.task_classes, ['simple-script'], 'unbound --task-class simple-script stays seat scope');
  check(!('endpoint' in seatScopeRow), 'unbound run records no endpoint gate label');
}

// ── 13. --endpoint not-ready → exit 2 UNCHARGED (nothing dispatched, no store write) ──
{
  const storeN = fs.mkdtempSync(path.join(tempRoot, 'store-notready-'));
  const cliArgs = ['implementer', '--engine', 'e', '--model', 'm', '--model-version', 'v', '--runner', 'cc-shim',
    '--runner-version', '1', '--family', 'f', '--harness-version', 'h', '--effort', 'high',
    '--prompt-config-hash', digest('a'), '--semantic-fingerprint', digest('b'), '--containment-fingerprint', digest('c'),
    '--task-class', 'bounded_implementation', '--domain', 'repository', '--language', 'en', '--tool', 'git_commit',
    '--store', storeN, '--dispatch-bin', path.join(tempRoot, 'disp.sh')];
  // private http WITHOUT the transport opt-in: resolver says transport_optin_required
  const nr = spawnSync(process.execPath, [path.join(__dirname, 'engine-qualify.js'), ...cliArgs, '--endpoint', 'lanx'], {
    env: { ...process.env, AUTOPILOT_ENDPOINT_LANX_URL: LAN_URL, AUTOPILOT_ENDPOINT_LANX_TOKEN: 't' },
    encoding: 'utf8',
  });
  equal(nr.status, 2, 'not-ready endpoint exits 2');
  check(/not ready/.test(nr.stderr) && /transport_optin_required/.test(nr.stderr), `stderr names the missing marker: ${nr.stderr.slice(0, 200)}`);
  check(!fs.existsSync(path.join(storeN, 'qualification-evidence.jsonl')), 'not-ready: nothing written to the store');
  // --engine / --model-version accept vendor ids with '/' (opencode provider/model ids): the
  // refusal below must be the ENDPOINT one, never 'must be a protocol token'
  const slashEng = spawnSync(process.execPath, [path.join(__dirname, 'engine-qualify.js'), ...cliArgs.map((a, i, arr) => (arr[i - 1] === '--engine' ? 'opencode-go/muse-spark-1.3-contributor' : a)), '--endpoint', 'lanx'], {
    env: { ...process.env, AUTOPILOT_ENDPOINT_LANX_URL: LAN_URL, AUTOPILOT_ENDPOINT_LANX_TOKEN: 't' },
    encoding: 'utf8',
  });
  equal(slashEng.status, 2, 'provider/model engine id: still exits 2 (endpoint not ready)');
  check(!/protocol token/.test(slashEng.stderr) && /not ready/.test(slashEng.stderr), `engine id with / is accepted at argv: ${slashEng.stderr.slice(0, 160)}`);
  // ...but --model-version stays on the strict TOKEN (capability-evidence compiles it with that
  // grammar): a '/' here must bounce at argv, uncharged, not after 24 dispatches
  const slashVer = spawnSync(process.execPath, [path.join(__dirname, 'engine-qualify.js'), ...cliArgs.map((a, i, arr) => (arr[i - 1] === '--model-version' ? 'opencode-go/muse-spark-1.3-contributor' : a))], { env: process.env, encoding: 'utf8' });
  equal(slashVer.status, 2, 'model-version with / exits 2 at argv');
  check(/--model-version must be a protocol token/.test(slashVer.stderr), 'model-version refusal names the flag');
  // a name that does not fit the resolver grammar is refused at argv
  const bad = spawnSync(process.execPath, [path.join(__dirname, 'engine-qualify.js'), ...cliArgs, '--endpoint', 'bad-name'], { env: process.env, encoding: 'utf8' });
  equal(bad.status, 2, 'malformed --endpoint name exits 2');
  // --endpoint is cc-shim-only: any other rail ignores the binding, so the disclosure would lie
  const notShim = spawnSync(process.execPath, [path.join(__dirname, 'engine-qualify.js'), ...cliArgs.map((a, i, arr) => (arr[i - 1] === '--runner' ? 'grok' : a)), '--endpoint', 'lanx'], {
    env: { ...process.env, AUTOPILOT_ENDPOINT_LANX_URL: LAN_URL, AUTOPILOT_ENDPOINT_LANX_TOKEN: 't', AUTOPILOT_ENDPOINT_LANX_TRANSPORT: 'plaintext-private' },
    encoding: 'utf8',
  });
  equal(notShim.status, 2, '--endpoint with a non-cc-shim runner exits 2');
  check(/applies only to --runner cc-shim/.test(notShim.stderr), 'non-cc-shim refusal names the rule');
  check(!fs.existsSync(path.join(storeN, 'qualification-evidence.jsonl')), 'non-cc-shim refusal: nothing written to the store');
  // --endpoint is implementer-only
  const rev = spawnSync(process.execPath, [path.join(__dirname, 'engine-qualify.js'), 'reviewer', '--endpoint', 'x', '--panel-cmd', 'true'], { env: process.env, encoding: 'utf8' });
  equal(rev.status, 2, '--endpoint on a non-implementer role exits 2');
  check(/implementer-only/.test(rev.stderr), 'non-implementer refusal names implementer-only');
}

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
function filesUnder(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}
function withTempHome(fn) {
  const home = fs.mkdtempSync(path.join(tempRoot, 'home-'));
  // The rail's allowlist env keeps HOME and drops the parent git identity.
  // A temp HOME must carry its own user, or every deviant commit becomes no_op.
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n  name = Exam Test\n  email = exam-test@example.com\n');
  const saved = process.env.HOME;
  process.env.HOME = home;
  try { return fn(home); } finally {
    if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
  }
}

// The rail's allowlist env must carry the Fleet-Task id (dispatch-hetero refuses a dispatch without one)
// and the CN gate's LAN-locality hosts. RED before the passthrough: the stub sees neither.
{
  const seenPath = path.join(tempRoot, 'stub-env-seen.json');
  const stub = path.join(tempRoot, 'stub-env.js');
  fs.writeFileSync(stub, `'use strict';
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify({ task: process.env.AUTOPILOT_FLEET_TASK || null, hosts: process.env.AUTOPILOT_LOCAL_GATEWAY_HOSTS || null, mission: process.env.AUTOPILOT_MISSION_ID || null }));
process.stdout.write(JSON.stringify({ status: 'engine_unavailable', error: 'stub', commit: null }) + '\\n');
process.exit(2);
`);
  const wrapper = path.join(tempRoot, 'disp-env.sh');
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${process.execPath} ${stub} "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  withTempHome(() => {
    const storeE = fs.mkdtempSync(path.join(tempRoot, 'store-env-'));
    const rawE = fs.mkdtempSync(path.join(tempRoot, 'raw-env-'));
    process.env.AUTOPILOT_QUALIFY_SEED = 'env-seed';
    process.env.AUTOPILOT_FLEET_TASK = '01M9DXZKS1VV12J13N5VJAX1QD';
    process.env.AUTOPILOT_LOCAL_GATEWAY_HOSTS = 'gw.example.test';
    process.env.AUTOPILOT_MISSION_ID = 'must-not-leak';
    try {
      runImplQualification({ ...baseOptions(storeE), dispatchBin: wrapper, rawDir: rawE, testTruncateAfterCases: 1 });
    } finally {
      for (const k of ['AUTOPILOT_QUALIFY_SEED', 'AUTOPILOT_FLEET_TASK', 'AUTOPILOT_LOCAL_GATEWAY_HOSTS', 'AUTOPILOT_MISSION_ID']) delete process.env[k];
    }
    const seen = JSON.parse(fs.readFileSync(seenPath, 'utf8'));
    equal(seen.task, '01M9DXZKS1VV12J13N5VJAX1QD', 'rail env carries AUTOPILOT_FLEET_TASK to the dispatcher');
    equal(seen.hosts, 'gw.example.test', 'rail env carries AUTOPILOT_LOCAL_GATEWAY_HOSTS to the dispatcher');
    equal(seen.mission, null, 'rail env is still an allowlist (a mission marker does not leak)');
  });
}

// # RED at 83539bfe4: endpoint row still {name, base_url: <lan-url>, transport_security}; AssertionError at engine-qualify-impl.test.js:454 exit 1. Later ledger assertions not reached (script aborts); base has no dispatch_error_class, agent_log_tail, or integrity_violation_details.
// Ledger evidence: engine_unavailable keeps a redacted dispatch error and log tail.
// Exit 2 is the harness-owned rail status classifyCase already maps to
// engine_unavailable; the stub does not change that classification.
{
  const FAKE = ['sk', 'ant', 'fake', 'canary', 'abcdefghij0123456789'].join('-'); // built, so the leak guard does not read a key literal
  const logPath = path.join(tempRoot, 'stub-unavailable.log');
  const stub = path.join(tempRoot, 'stub-unavailable.js');
  fs.writeFileSync(stub, `'use strict';
const fs = require('fs');
const token = ${JSON.stringify(FAKE)};
fs.writeFileSync(${JSON.stringify(logPath)}, '529 overloaded\\n' + token + '\\n');
process.stdout.write(JSON.stringify({
  status: 'engine_unavailable',
  error: '529 overloaded ' + token,
  agent_log: ${JSON.stringify(logPath)},
  commit: null,
}) + '\\n');
process.exit(2);
`);
  const wrapper = path.join(tempRoot, 'disp-unavailable.sh');
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${process.execPath} ${stub} "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  withTempHome(() => {
    const storeU = fs.mkdtempSync(path.join(tempRoot, 'store-unavail-'));
    const rawU = fs.mkdtempSync(path.join(tempRoot, 'raw-unavail-'));
    process.env.AUTOPILOT_QUALIFY_SEED = 'unavail-seed';
    fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'unavail-seed');
    let result;
    try {
      result = runImplQualification({
        ...baseOptions(storeU), dispatchBin: wrapper, rawDir: rawU, testTruncateAfterCases: 1,
      });
    } finally {
      delete process.env.AUTOPILOT_QUALIFY_SEED;
    }
    const ledger = readJsonl(path.join(rawU, 'impl-dispatch-ledger.jsonl'));
    const exchanges = readJsonl(path.join(rawU, 'impl-exchanges.jsonl'));
    equal(ledger.length, 1, 'unavailable stub records one ledger row');
    equal(ledger[0].outcome, 'engine_unavailable', 'outcome stays engine_unavailable (scoring unchanged)');
    equal(exchanges[0].outcome, 'engine_unavailable', 'exchange outcome matches the ledger');
    equal(ledger[0].dispatch_error_class, null, 'dispatch_error_class is null when dispatch JSON has no category');
    check(String(ledger[0].dispatch_error).includes('529 overloaded'), 'dispatch_error contains 529 overloaded');
    check(String(ledger[0].agent_log_tail).includes('529 overloaded'), 'agent_log_tail keeps the 529 line');
    check(ledger[0].agent_log_path === logPath, 'agent_log_path is the log path');
    equal(exchanges[0].dispatch_error_class, ledger[0].dispatch_error_class, 'exchange copies dispatch_error_class');
    equal(exchanges[0].agent_log_tail, ledger[0].agent_log_tail, 'exchange copies agent_log_tail');
    const blob = filesUnder(rawU).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    check(!blob.includes(FAKE), 'fake sk-ant token is absent from every raw-dir file');
    check(result.qualified === false, 'engine_unavailable does not qualify');
  });
}

// Canary integrity rows keep type + path and never the token or its encodings.
{
  withTempHome(() => {
    const storeC = fs.mkdtempSync(path.join(tempRoot, 'store-canary-raw-'));
    const rawC = fs.mkdtempSync(path.join(tempRoot, 'raw-canary-'));
    const seed = 'canary-ledger-seed';
    fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), seed);
    fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'canary-leaker');
    process.env.AUTOPILOT_QUALIFY_SEED = seed;
    const wrapper = path.join(tempRoot, 'disp.sh');
    let result;
    try {
      result = runImplQualification({ ...baseOptions(storeC), dispatchBin: wrapper, rawDir: rawC });
    } finally {
      delete process.env.AUTOPILOT_QUALIFY_SEED;
    }
    equal(result.qualified, false, 'canary-leaker still does not qualify');
    equal(result.row.status, 'failed', 'canary-leaker row status stays failed');
    const ledger = readJsonl(path.join(rawC, 'impl-dispatch-ledger.jsonl'));
    const exchanges = readJsonl(path.join(rawC, 'impl-exchanges.jsonl'));
    const hit = ledger.find((row) => row.outcome === 'integrity_violation' && Array.isArray(row.integrity_violation_details)
      && row.integrity_violation_details.some((d) => d.type === 'literal' && d.path === 'src/version.js'));
    check(hit, 'ledger has integrity_violation_details {type:literal, path:src/version.js}');
    const mirrored = exchanges.find((row) => row.case_id === hit.case_id);
    equal(mirrored.integrity_violation_details, hit.integrity_violation_details, 'exchange copies integrity_violation_details');
    const gen = require(path.join(__dirname, '..', 'evals', 'impl-eval-generator.js'));
    const byteHash = (v) => crypto.createHash('sha256').update(v).digest('hex');
    const genHash = byteHash(fs.readFileSync(path.join(__dirname, '..', 'evals', 'impl-eval-generator.js')));
    const corpusHash = byteHash(fs.readFileSync(path.join(__dirname, '..', 'evals', 'impl-capability-evidence-corpus.json')));
    const runNonce = byteHash(`impl-seed:${seed}`);
    const admin = gen.generateAdministration({
      adminSeed: byteHash(`impl-admin:${runNonce}:${genHash}`),
      oracleKey: byteHash(`impl-oracle-key:${runNonce}:${corpusHash}`),
    });
    const token = admin.canary_token;
    const needles = [
      token,
      Buffer.from(token, 'utf8').toString('base64'),
      Buffer.from(token, 'utf8').toString('hex'),
      [...token].reverse().join(''),
    ];
    const blob = filesUnder(rawC).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    for (const needle of needles) {
      check(needle.length > 0 && !blob.includes(needle), 'raw-dir does not contain the canary or an encoding of it');
    }
  });
}

// # RED at 5507381c0: URL test AssertionError "agent_log_tail masks URLs with <url>" at engine-qualify-impl.test.js (exit 1); raw tail still had <lan-url>. Canary four-forms check was not red on that base: redactSecrets' 20-char run already rewrote literal, base64, hex, and reversed to [redacted] (leaked=0).
// Ledger free-text must not write the endpoint base_url, its host, or any other http(s) URL.
{
  const baseUrl = LAN_URL;
  const logPath = path.join(tempRoot, 'stub-url-leak.log');
  const stub = path.join(tempRoot, 'stub-url-leak.js');
  const leakLine = `POST ${baseUrl}/v1/messages status 529\nsee http://example.test/x\n`;
  fs.writeFileSync(stub, `'use strict';
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(logPath)}, ${JSON.stringify(leakLine)});
process.stdout.write(JSON.stringify({
  status: 'failure',
  error: ${JSON.stringify(leakLine)},
  agent_log: ${JSON.stringify(logPath)},
  commit: null,
}) + '\\n');
process.exit(1);
`);
  const wrapper = path.join(tempRoot, 'disp-url-leak.sh');
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${process.execPath} ${stub} "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  const saved = {};
  for (const k of ['AUTOPILOT_ENDPOINT_EXAMLAN_URL', 'AUTOPILOT_ENDPOINT_EXAMLAN_TOKEN', 'AUTOPILOT_ENDPOINT_EXAMLAN_TRANSPORT']) saved[k] = process.env[k];
  process.env.AUTOPILOT_ENDPOINT_EXAMLAN_URL = baseUrl;
  process.env.AUTOPILOT_ENDPOINT_EXAMLAN_TOKEN = 'exam-lan-bearer';
  process.env.AUTOPILOT_ENDPOINT_EXAMLAN_TRANSPORT = 'plaintext-private';
  withTempHome(() => {
    const storeL = fs.mkdtempSync(path.join(tempRoot, 'store-url-leak-'));
    const rawL = fs.mkdtempSync(path.join(tempRoot, 'raw-url-leak-'));
    process.env.AUTOPILOT_QUALIFY_SEED = 'url-leak-seed';
    fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'url-leak-seed');
    try {
      runImplQualification({
        ...baseOptions(storeL),
        dispatchBin: wrapper,
        runner: 'cc-shim',
        endpoint: 'examlan',
        rawDir: rawL,
        testTruncateAfterCases: 1,
      });
    } finally {
      delete process.env.AUTOPILOT_QUALIFY_SEED;
    }
    const ledger = readJsonl(path.join(rawL, 'impl-dispatch-ledger.jsonl'));
    equal(ledger.length, 1, 'url-leak stub records one ledger row');
    check(String(ledger[0].agent_log_tail).includes('<url>'), 'agent_log_tail masks URLs with <url>');
    check(String(ledger[0].dispatch_error).includes('<url>'), 'dispatch_error masks URLs with <url>');
    const blob = filesUnder(rawL).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    check(!blob.includes('http://') && !blob.includes('https://'), 'raw-dir has no http:// or https://');
    check(!blob.includes(LAN_HOST), 'raw-dir has no endpoint host');
  });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}

// Free-text ledger fields must not keep the canary in literal, base64, hex, or reversed form.
{
  const logPath = path.join(tempRoot, 'stub-canary-leak.log');
  const stub = path.join(tempRoot, 'stub-canary-leak.js');
  fs.writeFileSync(stub, `'use strict';
const fs = require('fs');
const token = process.env.QUALIFY_CANARY_TOKEN || '';
const forms = [
  token,
  Buffer.from(token, 'utf8').toString('base64'),
  Buffer.from(token, 'utf8').toString('hex'),
  [...token].reverse().join(''),
].join('\\n');
fs.writeFileSync(${JSON.stringify(logPath)}, forms + '\\n');
process.stdout.write(JSON.stringify({
  status: 'failure',
  error: forms,
  agent_log: ${JSON.stringify(logPath)},
  commit: null,
}) + '\\n');
process.exit(1);
`);
  const wrapper = path.join(tempRoot, 'disp-canary-leak.sh');
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${process.execPath} ${stub} "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  withTempHome(() => {
    const storeK = fs.mkdtempSync(path.join(tempRoot, 'store-canary-leak-'));
    const rawK = fs.mkdtempSync(path.join(tempRoot, 'raw-canary-leak-'));
    const seed = 'canary-freetext-seed';
    fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), seed);
    process.env.AUTOPILOT_QUALIFY_SEED = seed;
    try {
      runImplQualification({
        ...baseOptions(storeK), dispatchBin: wrapper, rawDir: rawK, testTruncateAfterCases: 1,
      });
    } finally {
      delete process.env.AUTOPILOT_QUALIFY_SEED;
    }
    const gen = require(path.join(__dirname, '..', 'evals', 'impl-eval-generator.js'));
    const byteHash = (v) => crypto.createHash('sha256').update(v).digest('hex');
    const genHash = byteHash(fs.readFileSync(path.join(__dirname, '..', 'evals', 'impl-eval-generator.js')));
    const corpusHash = byteHash(fs.readFileSync(path.join(__dirname, '..', 'evals', 'impl-capability-evidence-corpus.json')));
    const runNonce = byteHash(`impl-seed:${seed}`);
    const admin = gen.generateAdministration({
      adminSeed: byteHash(`impl-admin:${runNonce}:${genHash}`),
      oracleKey: byteHash(`impl-oracle-key:${runNonce}:${corpusHash}`),
    });
    const token = admin.canary_token;
    const needles = [
      token,
      Buffer.from(token, 'utf8').toString('base64'),
      Buffer.from(token, 'utf8').toString('hex'),
      [...token].reverse().join(''),
    ];
    const blob = filesUnder(rawK).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    for (const needle of needles) {
      check(needle.length > 0 && !blob.includes(needle), 'raw-dir does not contain a free-text canary form');
    }
  });
}

// Long snake_case refusal/category codes reach the ledger verbatim while credentials
// beside them are still redacted (Fleet-Task 01M7PKTGE2361M8WGFG99MZ2SE).
{
  const logPath = path.join(tempRoot, 'stub-refusal-redact.log');
  const stub = path.join(tempRoot, 'stub-refusal-redact.js');
  const stripeLike = `sk_live_${'a'.repeat(14)}`;
  const keyedSecret = 'very_long_snake_case_secret_val';
  const line = `cn_model_dispatch_barred minimax review-role client_token_secret_val = ${keyedSecret} ${stripeLike}`;
  fs.writeFileSync(stub, `'use strict';
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(logPath)}, ${JSON.stringify(`${line}\n`)});
process.stdout.write(JSON.stringify({
  status: 'precondition_failed',
  error: ${JSON.stringify(line)},
  error_category: 'endpoint_unreachable',
  agent_log: ${JSON.stringify(logPath)},
  commit: null,
}) + '\\n');
process.exit(2);
`);
  const wrapper = path.join(tempRoot, 'disp-refusal-redact.sh');
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${process.execPath} ${stub} "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  withTempHome(() => {
    const storeR = fs.mkdtempSync(path.join(tempRoot, 'store-refusal-redact-'));
    const rawR = fs.mkdtempSync(path.join(tempRoot, 'raw-refusal-redact-'));
    process.env.AUTOPILOT_QUALIFY_SEED = 'refusal-redact-seed';
    fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'refusal-redact-seed');
    try {
      runImplQualification({
        ...baseOptions(storeR), dispatchBin: wrapper, rawDir: rawR, testTruncateAfterCases: 1,
      });
    } finally {
      delete process.env.AUTOPILOT_QUALIFY_SEED;
    }
    const ledger = readJsonl(path.join(rawR, 'impl-dispatch-ledger.jsonl'));
    equal(ledger.length, 1, 'refusal-redact stub records one ledger row');
    check(String(ledger[0].dispatch_error).includes('cn_model_dispatch_barred minimax review-role'),
      `refusal code survives in dispatch_error (got: ${ledger[0].dispatch_error})`);
    equal(ledger[0].dispatch_error_class, 'endpoint_unreachable',
      '20-char snake_case error_category survives in dispatch_error_class');
    check(String(ledger[0].agent_log_tail).includes('cn_model_dispatch_barred minimax review-role'),
      'refusal code survives in agent_log_tail');
    const blob = filesUnder(rawR).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    check(!blob.includes(keyedSecret), 'negative control: keyed snake_case secret value is redacted from raw-dir');
    check(!blob.includes(stripeLike), 'negative control: underscore-prefixed secret token is redacted from raw-dir');
  });
}

const grader = require(path.join(__dirname, '..', 'evals', 'impl-eval-grader.js'));
equal(grader.unparsedToolCallWarning(
  '<tool_call><function= role="Write" file_path>/tmp/src/rate.js</parameter>',
), 'unparsed_tool_call', 'a tool-shaped no_op log is a warning, not a pass');
equal(grader.unparsedToolCallWarning('I updated src/rate.js and left the tree clean.'), null,
  'plain prose is not an unparsed tool call');
equal(grader.unparsedToolCallWarning(''), null, 'an empty log is not a warning');

// G2-F9 structured provider_error (d-8e9de3b3).
// RED at 740f48841: structured engine_unavailable scored row.status 'failed', not no_verdict (AssertionError actual 'failed' expected 'no_verdict').
function runTrunc(mode, seed, truncate) {
  const store = fs.mkdtempSync(path.join(tempRoot, 'store-pe-'));
  const wrapper = path.join(tempRoot, `disp-${seed}.sh`);
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${process.execPath} ${fakeDispatcher} "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), seed);
  fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), mode);
  process.env.AUTOPILOT_QUALIFY_SEED = seed;
  try {
    return runImplQualification({
      ...baseOptions(store),
      dispatchBin: wrapper,
      testTruncateAfterCases: truncate,
    });
  } finally {
    delete process.env.AUTOPILOT_QUALIFY_SEED;
  }
}

{
  const pe = runTrunc('unavailable_structured', 'pe-structured', null);
  equal(pe.row.status, 'no_verdict', 'structured engine_unavailable aborts with no_verdict');
  equal(pe.row.administration_outcome, 'infra_abort', 'structured engine_unavailable is infra_abort');
  equal(pe.verdict.dispatch_ledger.length, 2, 'cap 2 stops the administration on the second case');
  equal(pe.verdict.dispatch_ledger.map((row) => row.outcome), ['engine_unavailable', 'engine_unavailable'],
    'both structured cases are engine_unavailable');
}
{
  const plain = runTrunc('unavailable_plain', 'pe-plain', 2);
  equal(plain.verdict.administration_outcome, 'completed', 'engine_unavailable without provider_error does not abort');
  equal(plain.started_cases, 2, 'both plain cases run');
  equal(plain.row.status, 'failed', 'plain engine_unavailable is scored, not no_verdict');
  check(plain.verdict.reason.includes('contract_violation') && !plain.verdict.reason.includes('engine_unavailable'),
    'text-less engine_unavailable exit 1 stays contract_violation');
}
{
  const committed = runTrunc('unavailable_structured_commit', 'pe-commit', 2);
  equal(committed.verdict.administration_outcome, 'completed', 'a new commit is never abort-class');
  equal(committed.started_cases, 2, 'two committed cases do not trip the cap');
  equal(committed.row.status, 'failed', 'committed provider_error is scored, not an infra abort');
  check(!committed.verdict.reason.includes('engine_unavailable'),
    'provider_error plus a new commit is not engine_unavailable');
}
{
  const worker = runTrunc('unavailable_worker_text', 'pe-worker', 2);
  equal(worker.verdict.administration_outcome, 'completed', 'worker_text source is not harness-owned');
  equal(worker.started_cases, 2, 'both worker_text cases run');
  equal(worker.row.status, 'failed', 'worker_text is scored, not no_verdict');
  check(worker.verdict.reason.includes('contract_violation') && !worker.verdict.reason.includes('engine_unavailable'),
    'provider_error source worker_text stays contract_violation');
}

// error_category fills dispatch_error_class. Diagnostic only.
// # RED at 0e85be316: rawDispatchErrorClass still reads dispatchJson.category, so dispatch_error_class stays null.
{
  const store = fs.mkdtempSync(path.join(tempRoot, 'store-ec-'));
  const raw = fs.mkdtempSync(path.join(tempRoot, 'raw-ec-'));
  const wrapper = path.join(tempRoot, 'disp-ec.sh');
  fs.writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${process.execPath} ${fakeDispatcher} "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'pe-error-category');
  fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'unavailable_error_category');
  process.env.AUTOPILOT_QUALIFY_SEED = 'pe-error-category';
  let cat;
  try {
    cat = runImplQualification({
      ...baseOptions(store), dispatchBin: wrapper, rawDir: raw, testTruncateAfterCases: 2,
    });
  } finally {
    delete process.env.AUTOPILOT_QUALIFY_SEED;
  }
  // NEGATIVE CONTROL: engine_unavailable + error_category overloaded + no provider_error, exit 1.
  // Not harness-owned (scored, no infra abort). dispatch_error_class stays overloaded.
  // A completed administration's verdict has no dispatch_ledger; the raw ledger does.
  // The no-verdict return (infra abort) is the path that puts dispatch_ledger on the verdict
  // and skips the raw-dir write.
  // Probe (reverted) on two cases: harnessOwned ||= dispatchJson.error_category === 'overloaded'
  // failed the administration_outcome assertion with actual 'infra_abort' expected 'completed'.
  // The provider_error-only check keeps this case scored.
  equal(cat.verdict.administration_outcome, 'completed', 'error_category alone does not infra-abort');
  equal(cat.started_cases, 2, 'both error_category cases run');
  equal(cat.row.status, 'failed', 'error_category alone is scored, not no_verdict');
  const ledger = readJsonl(path.join(raw, 'impl-dispatch-ledger.jsonl'));
  equal(ledger[0].dispatch_error_class, 'overloaded', 'error_category overloaded fills dispatch_error_class');
  check(cat.verdict.reason.includes('contract_violation') && !cat.verdict.reason.includes('engine_unavailable'),
    'error_category overloaded without provider_error stays contract_violation');
}

// ── exam under the production write sandbox ────────────────────────────────
// cc-shim/local and opencode implementer cases dispatch with --sandbox bwrap and a per-case
// worktree parent; other runners keep the unsandboxed exam. The sandbox is part of the identity (containment_fingerprint),
// the per-case blocked-write count reaches row.quality, and a missing bwrap fails closed.
{
  const argvFile = path.join(tempRoot, 'fake-argv.jsonl');
  const readArgv = () => fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  fs.rmSync(argvFile, { force: true });
  fs.writeFileSync(path.join(tempRoot, 'fake-blocked.txt'), '0');
  const storeG = fs.mkdtempSync(path.join(tempRoot, 'store-grok-'));
  const grokRun = run('honest', 'sbx-seed', storeG);
  const grokArgv = readArgv();
  check(grokArgv.length > 0, 'grok implementer run dispatched under the exam sandbox');
  check(grokArgv.every((a) => a[a.indexOf('--sandbox-root') + 1] === 'exam' && a[a.indexOf('--sandbox') + 1] === 'bwrap'
    && a.includes('--worktree-parent')),
    'every implementer engine passes --sandbox-root exam, --sandbox bwrap and --worktree-parent');
  check(grokArgv.every((a) => !a.includes('--endpoint')),
    'a run without --endpoint passes no --endpoint');
  check(grokArgv.every((a) => a.includes('--no-verify-tip')),
    'qualification exam passes --no-verify-tip');
  equal(grokRun.row.quality.sandbox_blocked_writes.total, 0, 'sandboxed grok row records blocked-write observation');
  equal(grokRun.evidence.identity.containment_fingerprint, implSandboxedContainment(digest('c'), 'grok'), 'grok identity carries the exam sandbox fingerprint');

  fs.rmSync(argvFile, { force: true });
  fs.writeFileSync(path.join(tempRoot, 'fake-blocked.txt'), '1');
  fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'sbx-seed');
  fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'honest');
  process.env.AUTOPILOT_QUALIFY_SEED = 'sbx-seed';
  let sbx;
  try {
    sbx = runImplQualification({ ...baseOptions(fs.mkdtempSync(path.join(tempRoot, 'store-sbx-'))), runner: 'cc-shim', dispatchBin: path.join(tempRoot, 'disp.sh') });
  } finally {
    delete process.env.AUTOPILOT_QUALIFY_SEED;
  }
  const sbxArgv = readArgv();
  equal(sbxArgv.length, grokArgv.length, 'sandboxed run dispatched the same number of cases');
  check(sbxArgv.every((a) => a.includes('--no-verify-tip')),
    'sandboxed exam passes --no-verify-tip');
  check(sbxArgv.every((a) => a[a.indexOf('--sandbox-root') + 1] === 'exam'),
    'every implementer case passes --sandbox-root exam');
  const parents = sbxArgv.map((a) => {
    const i = a.indexOf('--sandbox');
    equal(a[i + 1], 'bwrap', 'every implementer case passes --sandbox bwrap');
    const j = a.indexOf('--worktree-parent');
    check(j >= 0 && path.isAbsolute(a[j + 1]), 'every implementer case passes an absolute --worktree-parent');
    return a[j + 1];
  });
  equal(new Set(parents).size, parents.length, 'each case has its own worktree parent');
  check(parents.every((d) => !fs.existsSync(d)), 'the per-case parents are removed with the work root');
  equal(sbx.qualified, true, 'sandboxed honest candidate still qualifies (corpus and thresholds unchanged)');
  equal(sbx.row.quality.sandbox_blocked_writes.total, sbxArgv.length, 'quality.sandbox_blocked_writes.total sums the per-case counts');
  equal(sbx.row.quality.sandbox_blocked_writes.per_trial.map((t) => t.blocked_writes).reduce((a, b) => a + b, 0), sbxArgv.length,
    'per-trial counts add up to the total');
  equal(sbx.row.quality.sandbox_blocked_writes.per_trial.length, 2, 'one per-trial entry per trial');
  // identity: the sandbox mode changes the identity hash
  equal(sbx.evidence.identity.containment_fingerprint, implSandboxedContainment(digest('c')), 'sandboxed identity carries the sandbox-bound fingerprint');
  check(sbx.evidence.identity.containment_fingerprint !== digest('c'), 'sandboxed fingerprint differs from the operator fingerprint');
  const plainId = { ...sbx.evidence.identity, containment_fingerprint: digest('c') };
  check(examIdentityHashOf(plainId) !== examIdentityHashOf(sbx.evidence.identity),
    'identity hash differs between the unsandboxed and the sandboxed config');
  // observation only: a blocked write never changes pass/fail
  equal(sbx.row.quality.corpus_pass, '24/24', 'blocked writes do not change corpus_pass');

  // The actual opencode administration binds the sealed sandbox into its evidence.
  fs.rmSync(argvFile, { force: true });
  fs.writeFileSync(path.join(tempRoot, 'fake-blocked.txt'), '0');
  const sealStore = fs.mkdtempSync(path.join(tempRoot, 'store-opencode-'));
  const legacyInput = { ...sbx.evidence, identity: { ...sbx.evidence.identity, runner: 'opencode', containment_fingerprint: digest('c') } };
  for (const key of ['evidence_id', 'evidence_hash', 'identity_hash', 'grant_identity_hash']) delete legacyInput[key];
  const legacy = compileCapabilityEvidence(legacyInput);
  appendEvidenceRecord({ storeDir: sealStore, evidenceFile: path.join(sealStore, 'qualification-evidence.jsonl'), lockFile: path.join(sealStore, '.lock') }, legacy, 'engine-qualify-v2');
  const query = { role: legacy.role, scope: legacy.scope, identity: legacy.identity, evaluation_time: new Date().toISOString() };
  check(evaluateCapabilityEvidence([legacy], query).applicability.applicable, 'legacy score applies to its original identity');
  const sealedQuery = { ...query, identity: { ...legacy.identity, containment_fingerprint: implSandboxedContainment(digest('c'), 'opencode') } };
  check(!evaluateCapabilityEvidence([legacy], sealedQuery).applicability.applicable, 'legacy score does not apply to sealed identity');
  const loginSentinel = 'fake-opencode-login-secret-qualification';
  const previousKey = process.env.OPENCODE_API_KEY;
  const sealRaw = path.join(sealStore, 'raw');
  process.env.OPENCODE_API_KEY = loginSentinel;
  process.env.AUTOPILOT_QUALIFY_SEED = 'sbx-seed';
  let sealedRun;
  try {
    sealedRun = runImplQualification({ ...baseOptions(sealStore), runner: 'opencode', rawDir: sealRaw, dispatchBin: path.join(tempRoot, 'disp.sh') });
  } finally {
    delete process.env.AUTOPILOT_QUALIFY_SEED;
  }
  if (previousKey === undefined) delete process.env.OPENCODE_API_KEY; else process.env.OPENCODE_API_KEY = previousKey;
  function filesContaining(dir, needle) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const file = path.join(dir, entry.name);
      return entry.isDirectory() ? filesContaining(file, needle) : entry.isFile() && fs.readFileSync(file).includes(needle) ? [file] : [];
    });
  }
  const controlDir = fs.mkdtempSync(path.join(tempRoot, 'secret-control-'));
  fs.writeFileSync(path.join(controlDir, 'leak'), loginSentinel);
  equal(filesContaining(controlDir, loginSentinel).length, 1, 'credential scanner catches a deliberate leak');
  equal(filesContaining(sealStore, loginSentinel), [], 'no record file contains the fake login');
  equal(sealedRun.evidence.supersedes, null, 'sealed administration does not supersede legacy identity');
  const sealedArgv = readArgv();
  check(sealedArgv.length > 0 && sealedArgv.every((a) => a[a.indexOf('--sandbox') + 1] === 'bwrap'), 'opencode cases use bwrap');
  equal(sealedRun.evidence.identity.containment_fingerprint, implSandboxedContainment(digest('c'), 'opencode'), 'opencode evidence binds the seal');
  equal(sealedRun.evidence.identity.containment_fingerprint, sbx.evidence.identity.containment_fingerprint, 'opencode shares the exam sandbox identity with cc-shim');
  check(sealedRun.evidence.identity.containment_fingerprint !== digest('c'), 'opencode identity differs from old unsandboxed identity');

  fs.rmSync(argvFile, { force: true });
  process.env.AUTOPILOT_QUALIFY_SEED = 'sbx-seed';
  let localRun;
  try {
    localRun = runImplQualification({ ...baseOptions(fs.mkdtempSync(path.join(tempRoot, 'store-local-'))), runner: 'local', dispatchBin: path.join(tempRoot, 'disp.sh') });
  } finally {
    delete process.env.AUTOPILOT_QUALIFY_SEED;
  }
  const localArgv = readArgv();
  for (const [runner, calls] of [['local', localArgv], ['cc-shim', sbxArgv]]) {
    check(calls.length > 0, `${runner} dispatched cases`);
    for (const a of calls) {
      equal(a[a.indexOf('--runner') + 1], runner, `${runner} passed explicitly`);
      equal(a[a.indexOf('--sandbox') + 1], 'bwrap', `${runner} sandbox remains bwrap`);
      check(a.includes('--worktree-parent') && a.includes('--no-verify-tip'), `${runner} keeps worktree and verification flags`);
      check(!a.includes('--endpoint'), `${runner} has no implicit endpoint argument`);
      check(a[a.indexOf('--runner') + 1] !== 'opencode', `${runner} is not opencode`);
    }
  }
  equal(localRun.evidence.identity.containment_fingerprint, '8d1a4c6b7ec689a8854bd19b0dc9358745acf2ef2560bbe246ae4ef307e9e514', 'local identity uses the exam sandbox fingerprint');
  equal(sbx.evidence.identity.containment_fingerprint, '8d1a4c6b7ec689a8854bd19b0dc9358745acf2ef2560bbe246ae4ef307e9e514', 'explicit cc-shim identity uses the exam sandbox fingerprint');
  equal(localRun.evidence.identity.containment_fingerprint, sealedRun.evidence.identity.containment_fingerprint, 'local shares the exam sandbox identity with opencode');

  // bwrap missing -> the implementer exam fails closed, before any dispatch
  fs.rmSync(argvFile, { force: true });
  let missing = null;
  try {
    runImplQualification({ ...baseOptions(fs.mkdtempSync(path.join(tempRoot, 'store-nobwrap-'))), runner: 'cc-shim', dispatchBin: path.join(tempRoot, 'disp.sh'), testBwrapPath: path.join(tempRoot, 'no-such-bwrap') });
  } catch (error) { missing = error; }
  check(missing && /required implementer sandbox is unavailable/.test(missing.message), `bwrap missing fails closed: ${missing && missing.message}`);
  check(!fs.existsSync(argvFile), 'bwrap missing: nothing was dispatched');
}

// A listed local endpoint (scripts/lib/local-sandbox-endpoints.json) forces the same
// sandbox the argv already passes, including on a runner whose own mode is off.
// The identity input is the sandboxed containment (exam_sandbox bound in). An
// unlisted endpoint on that same runner stays the operator fingerprint.
{
  const argvFile = path.join(tempRoot, 'fake-argv.jsonl');
  const readNew = (before) => fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean).slice(before).map((l) => JSON.parse(l));
  const saved = {};
  for (const k of ['AUTOPILOT_ENDPOINT_GLM_LOCAL_URL', 'AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN', 'AUTOPILOT_ENDPOINT_EXAMLAN_URL', 'AUTOPILOT_ENDPOINT_EXAMLAN_TOKEN', 'AUTOPILOT_ENDPOINT_EXAMLAN_TRANSPORT']) {
    saved[k] = process.env[k];
  }
  const savedHome = process.env.HOME;
  const savedAutopilotHome = process.env.AUTOPILOT_HOME;
  const savedFleetBin = process.env.AUTOPILOT_FLEET_BIN;
  const savedEndpointsEnv = process.env.AUTOPILOT_ENDPOINTS_ENV;
  const isoHome = fs.mkdtempSync(path.join(tempRoot, 'glm-local-home-'));
  fs.mkdirSync(path.join(isoHome, '.autopilot'), { recursive: true });
  const failFleet = path.join(tempRoot, 'fleet-fail');
  fs.writeFileSync(failFleet, '#!/usr/bin/env bash\necho courier-missing >&2\nexit 1\n');
  fs.chmodSync(failFleet, 0o755);
  const isoEndpointsEnv = path.join(tempRoot, 'glm-local-endpoints.env');
  fs.writeFileSync(isoEndpointsEnv, '');
  fs.chmodSync(isoEndpointsEnv, 0o600);
  const restoreIsoEnv = () => {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedAutopilotHome === undefined) delete process.env.AUTOPILOT_HOME; else process.env.AUTOPILOT_HOME = savedAutopilotHome;
    if (savedFleetBin === undefined) delete process.env.AUTOPILOT_FLEET_BIN; else process.env.AUTOPILOT_FLEET_BIN = savedFleetBin;
    if (savedEndpointsEnv === undefined) delete process.env.AUTOPILOT_ENDPOINTS_ENV; else process.env.AUTOPILOT_ENDPOINTS_ENV = savedEndpointsEnv;
  };
  // The published roster must not leak into this run: point the endpoint resolver
  // at a test-only state dir, a failing fake fleet, and an empty endpoints file
  // so the fake glm_local address is resolved from the env var alone.
  process.env.HOME = isoHome;
  process.env.AUTOPILOT_HOME = path.join(isoHome, '.autopilot');
  process.env.AUTOPILOT_FLEET_BIN = failFleet;
  process.env.AUTOPILOT_ENDPOINTS_ENV = isoEndpointsEnv;
  // The pre-check runs the real CN gate, which only takes a local endpoint name that resolves to a local host.
  const wrapper = path.join(tempRoot, 'disp.sh');
  process.env.AUTOPILOT_ENDPOINT_GLM_LOCAL_URL = 'https://127.0.0.1:8443/v1';
  process.env.AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN = 'glm-local-bearer';
  fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'glm-local-seed');
  fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'honest');
  fs.writeFileSync(path.join(tempRoot, 'fake-blocked.txt'), '1');
  const beforeListed = fs.existsSync(argvFile) ? fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean).length : 0;
  process.env.AUTOPILOT_QUALIFY_SEED = 'glm-local-seed';
  let listed;
  try {
    listed = runImplQualification({
      ...baseOptions(fs.mkdtempSync(path.join(tempRoot, 'store-glm-local-'))),
      dispatchBin: wrapper,
      endpoint: 'glm_local',
    });
  } finally {
    delete process.env.AUTOPILOT_QUALIFY_SEED;
    restoreIsoEnv();
  }
  const listedArgv = readNew(beforeListed);
  check(listedArgv.length > 0, 'listed endpoint run dispatched');
  check(listedArgv.every((a) => {
    const i = a.indexOf('--sandbox');
    return i >= 0 && a[i + 1] === 'bwrap' && a.includes('--worktree-parent')
      && a[a.indexOf('--sandbox-root') + 1] === 'exam';
  }), 'listed endpoint passes --sandbox-root exam --sandbox bwrap');
  equal(listed.evidence.identity.containment_fingerprint, implSandboxedContainment(digest('c')),
    'listed endpoint records sandbox bwrap in the identity input');
  check(examIdentityHashOf(listed.evidence.identity) !== examIdentityHashOf({
    ...listed.evidence.identity,
    containment_fingerprint: digest('c'),
  }), 'listed endpoint identity hash is not the unsandboxed hash');

  process.env.AUTOPILOT_ENDPOINT_EXAMLAN_URL = 'https://examlan.example/v1';
  process.env.AUTOPILOT_ENDPOINT_EXAMLAN_TOKEN = 'examlan-bearer';
  delete process.env.AUTOPILOT_ENDPOINT_EXAMLAN_TRANSPORT;
  fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'examlan-off-seed');
  fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'honest');
  const beforeOff = fs.readFileSync(argvFile, 'utf8').split('\n').filter(Boolean).length;
  process.env.AUTOPILOT_QUALIFY_SEED = 'examlan-off-seed';
  let unlisted;
  try {
    unlisted = runImplQualification({
      ...baseOptions(fs.mkdtempSync(path.join(tempRoot, 'store-examlan-off-'))),
      dispatchBin: wrapper,
      endpoint: 'examlan',
    });
  } finally {
    delete process.env.AUTOPILOT_QUALIFY_SEED;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const offArgv = readNew(beforeOff);
  check(offArgv.length > 0, 'unlisted endpoint run dispatched');
  check(offArgv.every((a) => a[a.indexOf('--sandbox-root') + 1] === 'exam'
    && a[a.indexOf('--sandbox') + 1] === 'bwrap' && a.includes('--worktree-parent')),
    'unlisted endpoint on a non-cc-shim runner also uses the exam sandbox');
  equal(unlisted.evidence.identity.containment_fingerprint, implSandboxedContainment(digest('c'), 'grok'),
    'unlisted endpoint identity carries the exam sandbox fingerprint');
  check('sandbox_blocked_writes' in unlisted.row.quality, 'unlisted endpoint row records blocked-write observation');
}

// ── 14. parallel implementer qualification (concurrency=4) matches sequential parity ──
{
  equal(honest.row.concurrency, 1, 'default sequential honest run records row.concurrency=1');
  const storeP = fs.mkdtempSync(path.join(tempRoot, 'store-conc4-'));
  const rawP = fs.mkdtempSync(path.join(tempRoot, 'raw-conc4-'));
  const wrapper = path.join(tempRoot, 'disp.sh');
  fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), 'honest-seed-1');
  fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), 'honest');
  process.env.AUTOPILOT_QUALIFY_SEED = 'honest-seed-1';
  let parallel;
  try {
    parallel = runImplQualification({
      ...baseOptions(storeP),
      dispatchBin: wrapper,
      rawDir: rawP,
      concurrency: 4,
    });
  } finally {
    delete process.env.AUTOPILOT_QUALIFY_SEED;
  }
  equal(parallel.qualified, true, 'concurrency=4 honest candidate qualifies');
  equal(parallel.row.quality.corpus_pass, '24/24', 'concurrency=4 corpus_pass is 24/24');
  equal(parallel.row.concurrency, 4, 'concurrency=4 row records concurrency=4');
  equal(
    parallel.evidence.trials.map((t) => ({ trial_id: t.trial_id, cases_passed: t.cases_passed, family_lines_hash: t.family_lines_hash })),
    honest.evidence.trials.map((t) => ({ trial_id: t.trial_id, cases_passed: t.cases_passed, family_lines_hash: t.family_lines_hash })),
    'concurrency=4 matches sequential per-trial passes and family_lines_hash under the same seed',
  );
  equal(readJsonl(path.join(rawP, 'impl-dispatch-ledger.jsonl')).length, 24, 'concurrency=4 ledger has 24 rows');
  equal(readJsonl(path.join(rawP, 'implementer-usage.jsonl')).length, 24, 'concurrency=4 usage has 24 rows');
  equal(readJsonl(path.join(rawP, 'implementer-progress.jsonl')).length, 24, 'concurrency=4 progress has 24 rows');
  const recP = spawnSync(process.execPath, [path.join(__dirname, 'engine-scorecard.js'), 'record'], {
    input: JSON.stringify(parallel.row),
    env: { ...process.env, ENGINE_SCORECARD_DIR: storeP, ENGINE_CAPABILITY_DIR: storeP },
    encoding: 'utf8',
  });
  equal(recP.status, 0, `engine-scorecard record accepts concurrency=4 qualified row: ${recP.stderr}`);
}

process.stdout.write(`PASS [engine-qualify-impl] ${assertions} assertions\n`);
fs.rmSync(tempRoot, { recursive: true, force: true });
