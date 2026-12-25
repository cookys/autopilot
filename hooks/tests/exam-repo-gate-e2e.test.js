'use strict';
require('../../scripts/lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test hooks/tests/exam-repo-gate-e2e.test.js
//
// End-to-end over the REAL dispatch-hetero.sh rail (Fleet-Task 01MAH82PRW68M4845QN8QNNDS3): an
// exam-generated repo (evals/impl-eval-generator materialization + the wrapped brief a restricted
// operator's rail produces) plus the placeholder source repo, dispatched with --exam
// --source-repo to a cloud Chinese model name (deepseek family) through a stub runner.
//
// Red-before-green: without AUTOPILOT_EXAM_ADMIN_SEED the same call dies with the data-class-lane
// refusal (the develop behaviour — a remote-less repo is private); with the seed the gate
// recomputes the expected repo and the run reaches the runner. The runner stub records its env:
// the seed must be gone before any runner child starts. Two anti-swap runs mutate the repo and
// the prompt right after the gate's exam-base binding (via a PATH node shim that acts when it
// sees exam-base) and must die with "exam repo changed" / "exam prompt changed".
//
// Negative-control note: the red run below IS the run-level negative control for the whole
// feature (recognition absent -> the old refusal); the per-line mutants live in
// hooks/tests/data-class-gate.test.js. Every run materializes its OWN exam repo: a completed
// dispatch leaves worktree bookkeeping inside .git, which the recognition rightly refuses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HETERO = path.join(ROOT, 'scripts', 'dispatch-hetero.sh');
const TASK = '01MAH82PRW68M4845QN8QNNDS3';
const SEED = '7'.repeat(64);

const generator = require('../../evals/impl-eval-generator');
const recompute = require('../../scripts/lib/exam-repo-recompute');
const precheck = require('../../scripts/lib/qualification-cn-precheck');
const { wrapCleanSandbox } = require('../../scripts/lib/cn-clean-sandbox-brief');

const dirs = [];
function mk(prefix) {
  // The host /tmp can be read-only (dispatch sandboxes); fall back to a writable scratch chain.
  const candidates = [process.env.TMPDIR, os.tmpdir(), '/dev/shm', path.join(ROOT, '.scratch')];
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

// The exam gate's private parent must be real-fs, 0700, uid-owned and outside every git tree —
// the helper enforces all four, so probe the usual writable bases and keep the first that
// qualifies (the /dev/shm fallback of mk() above is masked for this one).
const sandboxParentHelper = require('../../scripts/lib/local-sandbox-parent');
function examSandboxParent() {
  const bases = [
    process.env.TMPDIR,
    os.tmpdir(),
    process.env.AUTOPILOT_EVIDENCE_NOTES && path.dirname(process.env.AUTOPILOT_EVIDENCE_NOTES),
  ];
  for (const base of bases) {
    if (!base) continue;
    try {
      fs.mkdirSync(base, { recursive: true });
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, 'exam-e2e-sbx-')));
      fs.chmodSync(dir, 0o700);
      if (sandboxParentHelper.evaluateCandidate(dir, { uid: process.getuid() }).ok) {
        dirs.push(dir);
        return dir;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* next base */ }
  }
  return undefined;
}

const world = (() => {
  const root = mk('exam-e2e-');
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const bin = path.join(root, 'bin');
  const runs = path.join(root, 'runs');
  const locks = path.join(root, 'locks');
  const capStore = path.join(root, 'cap-store');
  const livedir = path.join(root, 'livedir');
  for (const d of [home, tmp, bin, runs, locks, capStore, livedir]) fs.mkdirSync(d, { recursive: true });
  fs.chmodSync(locks, 0o700);
  const worktrees = path.join(root, 'worktrees');
  fs.mkdirSync(worktrees, { recursive: true });

  // The exam fixture: one case materialized from the test seed, brief copy in form B (the wrapped
  // clean-sandbox brief a restricted operator's rail produces — the CN gate refuses the raw case
  // text), marked for the CN gate's --exam workdir binding.
  // The runner stub may only leave a change inside the brief's SCOPE list, so aim it at the
  // solution path the brief names (a new file the wrapper commit accepts).
  const admin = generator.generateAdministration({ adminSeed: SEED, oracleKey: recompute.GATE_ORACLE_KEY });
  const caseSpec = admin.trials[0].cases[0];
  const briefText = wrapCleanSandbox(precheck.briefBody(caseSpec.prompt_text), 'implementer');
  const scopedFile = /SCOPE: You may create or modify ONLY these paths: (\S+)\./.exec(briefText)[1];
  const placeholder = precheck.makePlaceholderSource(root);

  // Runner stub: writes the sentinel and its env record, records the prompt bytes it was
  // handed via --prompt-file, reads stdin, exits. Never a real model.
  const sentinel = path.join(root, 'runner-started.sentinel');
  const envRecord = path.join(root, 'runner-env.json');
  const promptRecord = path.join(root, 'runner-prompt.txt');
  const stub = path.join(bin, 'exam-runner-stub.js');
  fs.writeFileSync(stub, `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(sentinel)}, 'started');
const seed = Object.prototype.hasOwnProperty.call(process.env, 'AUTOPILOT_EXAM_ADMIN_SEED');
fs.writeFileSync(${JSON.stringify(envRecord)}, JSON.stringify({ seedInEnv: seed, cwd: process.cwd() }));
try {
  const pf = process.argv[process.argv.indexOf('--prompt-file') + 1];
  fs.writeFileSync(${JSON.stringify(promptRecord)}, pf && fs.existsSync(pf) ? fs.readFileSync(pf) : '(no --prompt-file argv)');
} catch (err) {
  fs.writeFileSync(${JSON.stringify(promptRecord)}, '(prompt record failed: ' + err.message + ')');
}
const path = require('path');
fs.mkdirSync(path.join(process.cwd(), path.dirname(${JSON.stringify(scopedFile)})), { recursive: true });
fs.writeFileSync(${JSON.stringify(scopedFile)}, 'runner reached the worktree\\n');
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
setTimeout(() => process.exit(0), 2000);
`);
  fs.chmodSync(stub, 0o755);

  // fleet stub: task show / tasks --all / whoami / lock acquire (same shape as the lane fixture).
  fs.writeFileSync(path.join(bin, 'fleet'), [
    `#!${process.execPath}`,
    "'use strict';",
    'const a = process.argv.slice(2);',
    "if (a[0] === 'task' && a[1] === 'show') { process.stdout.write(JSON.stringify({ id: a[2], status: 'open', title: 'fixture ticket' }) + '\\n'); process.exit(0); }",
    "if (a[0] === 'tasks' && a.includes('--all') && a.includes('--json')) { process.stdout.write('[]\\n'); process.exit(0); }",
    "if (a[0] === 'whoami') { process.stdout.write(JSON.stringify({ address: 'testns/build/lane--claude', courier: 'build' }) + '\\n'); process.exit(0); }",
    "if (a[0] === 'lock' && a[1] === 'acquire') { process.stdout.write('acquired: holder=exam-e2e\\n'); process.exit(0); }",
    'process.exit(0);',
    '',
  ].join('\n'), { mode: 0o755 });

  const sandboxParent = examSandboxParent();
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH || '/usr/bin:/bin'}`,
    HOME: home,
    LANG: 'C.UTF-8',
    TMPDIR: tmp,
    TERM: 'dumb',
    AUTOPILOT_NONCLAUDE_HOME_DENY: '0',
    AUTOPILOT_DISPATCH_RUNS_DIR: runs,
    AUTOPILOT_TICKET_LOCK_DIR: locks,
    AUTOPILOT_FAST_ROOT: 'off',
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
    AUTOPILOT_DISK_GUARD_FAKE_STATFS: (() => {
      const f = path.join(root, 'disk-guard-fake-statfs.json');
      fs.writeFileSync(f, '{"free_pct":50}\n');
      return f;
    })(),
    GIT_CONFIG_NOSYSTEM: '1',
    // CN gate shingle cache + exam gate parent: writable, outside every git tree. On hosts whose
    // /tmp is read-only the explicit parent keeps the exam gate directory creatable.
    XDG_RUNTIME_DIR: mk('exam-e2e-rt-'),
    ...(sandboxParent ? { AUTOPILOT_LOCAL_SANDBOX_PARENT: sandboxParent } : {}),
  };

  // A fresh exam repo per run: worktree bookkeeping a completed dispatch leaves inside .git is
  // part of what the recognition refuses, so no run ever reuses another's repo.
  const buildExamRepo = (name) => {
    const repoDir = path.join(root, `${name}-repo`);
    fs.mkdirSync(repoDir);
    generator.materializeExamRepo(caseSpec, repoDir);
    fs.mkdirSync(path.join(repoDir, '.impl-exam'), { recursive: true });
    const promptPath = path.join(repoDir, '.impl-exam', `prompt-${caseSpec.case_id}.txt`);
    fs.writeFileSync(promptPath, wrapCleanSandbox(precheck.briefBody(caseSpec.prompt_text), 'implementer'));
    precheck.markExamRepo(repoDir);
    return { repoDir, promptPath };
  };

  return { root, tmp, env, buildExamRepo, caseSpec, placeholder, stub, sentinel, envRecord, promptRecord, scopedFile, worktrees };
})();

function runDispatch(exam, extraEnv, opts = {}) {
  const sourceRepo = opts.sourceRepo || world.placeholder;
  const cwd = opts.cwd || exam.repoDir;
  const argv = [
    HETERO,
    '--no-verify-tip',
    '--no-verify-reason', 'exam scores its own output',
    '--no-campaign',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
    '--timeout', '20s',
    '--branch', world.caseSpec.branch,
    '--prompt-file', exam.promptPath,
    '--runner', 'grok',
    '--model', opts.model || 'deepseek-v4.1-flash',
    '--grok-bin', world.stub,
    '--effort', 'low',
    '--pin-reason', 'test fixture',
    '--fleet-task', TASK,
    '--worktree-parent', world.worktrees,
    '--base', 'HEAD',
  ];
  // opts.exam: false runs the rail WITHOUT --exam — the hole the binding fix closes (a seed
  // alone, with --source-repo naming the exam repo while the worktree opens on another repo).
  if (opts.exam === undefined || opts.exam) argv.push('--exam');
  argv.push('--source-repo', sourceRepo);
  for (const a of opts.extraArgs || []) argv.push(a);
  const res = cp.spawnSync('bash', argv, {
    cwd,
    env: { ...world.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 180000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { rc: res.status, out: `${res.stdout || ''}\n${res.stderr || ''}` };
}

test('red control: the same exam dispatch without the seed dies with the data-class-lane refusal', () => {
  const exam = world.buildExamRepo('red');
  const r = runDispatch(exam, {});
  assert.notStrictEqual(r.rc, 0, `expected refusal, got rc ${r.rc}: ${r.out}`);
  assert.match(r.out, /data-class-lane/, 'the develop-era refusal must name data-class-lane');
  assert.strictEqual(fs.existsSync(world.sentinel), false, 'no runner start without the seed');
});

test('green: with the seed the exam repo is recognized, the runner starts, and the seed never reaches the runner env', () => {
  const exam = world.buildExamRepo('green');
  const r = runDispatch(exam, { AUTOPILOT_EXAM_ADMIN_SEED: SEED });
  const agentLog = (r.out.match(/"agent_log": "([^"]*)"/) || [])[1];
  const logBody = agentLog && fs.existsSync(agentLog) ? fs.readFileSync(agentLog, 'utf8') : '(no agent log)';
  assert.strictEqual(r.rc, 0, `expected success, got rc ${r.rc}: ${r.out}\nAGENT LOG:\n${logBody}`);
  assert.equal(fs.existsSync(world.sentinel), true, `the runner stub started (the dispatch reached the worker): ${r.out.slice(-400)}`);
  const rec = JSON.parse(fs.readFileSync(world.envRecord, 'utf8'));
  assert.equal(rec.seedInEnv, false, 'the runner env must not carry AUTOPILOT_EXAM_ADMIN_SEED');
});

function swapRun(name, hookScript, match = 'exam-base') {
  const exam = world.buildExamRepo(name);
  fs.rmSync(world.sentinel, { force: true });
  fs.rmSync(world.promptRecord, { force: true });
  const hook = path.join(world.root, `${name}-hook.sh`);
  // The hook body addresses the repo/prompt via baked-in variables: the shim's env is the
  // allowlist-filtered worker env, which carries nothing extra.
  fs.writeFileSync(hook, `#!/bin/bash
EXAM_SWAP_REPO=${JSON.stringify(exam.repoDir)}
EXAM_SWAP_PROMPT=${JSON.stringify(exam.promptPath)}
${hookScript.replace('#!/bin/bash\n', '')}`);
  fs.chmodSync(hook, 0o755);
  const log = path.join(world.root, `${name}.log`);
  // PATH node shim: transparent exec for every call; when the call matches `match` (a fragment
  // of the gate invocation to act on) it runs the mutation hook right AFTER that call — the
  // window the anti-swap and binding lines defend. Paths are baked in: the worker env is
  // allowlist-filtered, so nothing may be passed through the environment.
  const shim = path.join(world.root, `${name}-node-shim`);
  fs.writeFileSync(shim, `#!/usr/bin/env bash
real=${JSON.stringify(process.execPath)}
case "$*" in *${match}*)
  out="$("$real" "$@")"; rc=$?
  printf '%s' "$out"
  ${JSON.stringify(hook)} >>${JSON.stringify(log)} 2>&1
  exit $rc
esac
exec "$real" "$@"
`);
  fs.chmodSync(shim, 0o755);
  const binDir = path.join(world.root, `${name}-bin`);
  fs.mkdirSync(binDir, { recursive: true });
  fs.symlinkSync(shim, path.join(binDir, 'node'));
  const env = {
    PATH: `${binDir}${path.delimiter}${world.env.PATH}`,
    AUTOPILOT_EXAM_ADMIN_SEED: SEED,
  };
  const r = runDispatch(exam, env);
  return { ...r, log, exam };
}

test('repo swapped after the judgment: the rail refuses with "exam repo changed"', () => {
  const r = swapRun('repo-swap', `#!/bin/bash
printf 'private\\n' >> "$EXAM_SWAP_REPO/private-after-binding.txt"
git -C "$EXAM_SWAP_REPO" add -A
git -C "$EXAM_SWAP_REPO" -c user.name=swap -c user.email=swap@invalid commit -qm swapped-after-binding
`);
  assert.notStrictEqual(r.rc, 0, `expected refusal, got rc ${r.rc}: ${r.out}`);
  assert.match(r.out, /exam repo changed after the data-class check/);
  assert.strictEqual(fs.existsSync(world.sentinel), false, 'no runner start after a repo swap');
});

test('prompt changed after the judgment: the rail refuses with "exam prompt changed"', () => {
  const r = swapRun('prompt-swap', `#!/bin/bash
printf 'X' >> "$EXAM_SWAP_PROMPT"
`);
  assert.notStrictEqual(r.rc, 0, `expected refusal, got rc ${r.rc}: ${r.out}`);
  assert.match(r.out, /exam prompt changed after the data-class check/);
  assert.strictEqual(fs.existsSync(world.sentinel), false, 'no runner start after a prompt swap');
});

// Negative control for all three tests below: each asserts behaviour the pre-fix rail lacked.
// With the seed present the recognition judged the EXAM repo while the worktree, the binding or
// the engine input came from somewhere else; every run here must refuse — or, for the snapshot
// test, must hand the engine the bytes the gate judged.

test('seed, no --exam, --source-repo = the exam repo, cwd = a private repo: refused, no runner', () => {
  // Fix-1 hole: the gate recognized the exam repo named by --source-repo while the worktree was
  // about to open on the private cwd repo — its files would ride into the outgoing tree.
  fs.rmSync(world.sentinel, { force: true });
  const exam = world.buildExamRepo('noexam');
  const privateRepo = path.join(world.root, 'private-cwd-repo');
  fs.mkdirSync(privateRepo, { recursive: true });
  const g = (args) => cp.spawnSync('git', args, { cwd: privateRepo, env: world.env, encoding: 'utf8' });
  assert.strictEqual(g(['init', '-q']).status, 0, 'private fixture repo initialised');
  fs.writeFileSync(path.join(privateRepo, 'private-note.txt'), 'private cwd file\n');
  g(['add', '-A']);
  assert.strictEqual(g(['-c', 'user.name=e2e', '-c', 'user.email=e2e@invalid', 'commit', '-qm', 'private base']).status, 0,
    'private fixture repo committed');
  const r = runDispatch(exam, { AUTOPILOT_EXAM_ADMIN_SEED: SEED }, { exam: false, sourceRepo: exam.repoDir, cwd: privateRepo });
  assert.notStrictEqual(r.rc, 0, `expected refusal, got rc ${r.rc}: ${r.out}`);
  assert.match(r.out, /data-class-lane/, 'the refusal must come from the re-judgment without the seed');
  assert.strictEqual(fs.existsSync(world.sentinel), false, 'no runner start for the smuggled private workdir');
});

test('a commit lands between the check-lane judgment and the binding: exam-base fails, the rail refuses', () => {
  // Fix-1 hole: the mutation after check-lane made exam-base fail; the pre-fix rail left the
  // expected commit empty and ran on. The fix drops the seed and re-judges — private, refused.
  const r = swapRun('binding-swap', `#!/bin/bash
printf 'private\\n' >> "$EXAM_SWAP_REPO/private-after-check.txt"
git -C "$EXAM_SWAP_REPO" add -A
git -C "$EXAM_SWAP_REPO" -c user.name=swap -c user.email=swap@invalid commit -qm swapped-after-check-lane
`, 'check-lane');
  assert.notStrictEqual(r.rc, 0, `expected refusal, got rc ${r.rc}: ${r.out}`);
  assert.match(r.out, /data-class-lane/, 'the fallback re-judgment (seed dropped) must refuse');
  assert.strictEqual(fs.existsSync(world.sentinel), false, 'no runner start when the binding missed');
});

test('prompt mutated after the comparison: the engine still receives the compared bytes', () => {
  // Fix-2 hole: past the sha comparison the rail kept reading the caller's original prompt file,
  // so a same-account writer could swap content between the check and the engine argv.
  const marker = 'PROMPT-MUTATION-AFTER-CHECK';
  const r = swapRun('prompt-late', `#!/bin/bash
printf '${marker}\\n' >> "$EXAM_SWAP_PROMPT"
`, 'outbound-secret-scan');
  assert.strictEqual(r.rc, 0, `expected success, got rc ${r.rc}: ${r.out}`);
  assert.equal(fs.existsSync(world.sentinel), true, 'the runner started');
  assert.match(fs.readFileSync(r.exam.promptPath, 'utf8'), new RegExp(marker),
    'the mutation did land in the caller-side file after the comparison');
  const received = fs.readFileSync(world.promptRecord, 'utf8');
  assert.ok(!received.includes(marker), 'the engine must receive the compared snapshot, not the mutated original');
  assert.ok(received.includes(world.scopedFile), `the engine received the judged brief: got ${received.slice(0, 200)}`);
});

// ---------------------------------------------------------------------------
// Dual-repo data class (Fleet-Task 01MAHBT9BEX8VMXC7EX6PFTRMF). Pre-fix, the data-class gate
// judged --source-repo only, while the worktree opens on the CWD repo — a public --source-repo
// whitewashed a private cwd repo and its files rode out to a restricted engine. Now BOTH repos
// are judged, any refusal refuses (the line names the repo judged private), the same clone
// through a symlinked path is judged once, and an unrestricted engine dispatches as before.
const PUBLIC_ORIGIN = 'https://github.com/cookys/autopilot.git';
function mkFixedRepo(name, originUrl) {
  const dir = path.join(world.root, name);
  fs.mkdirSync(dir, { recursive: true });
  const g = (args) => cp.spawnSync('git', args, { cwd: dir, env: world.env, encoding: 'utf8' });
  assert.strictEqual(g(['init', '-q']).status, 0, `${name}: git init`);
  if (originUrl) assert.strictEqual(g(['remote', 'add', 'origin', originUrl]).status, 0, `${name}: remote add`);
  fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
  assert.strictEqual(g(['add', '-A']).status, 0, `${name}: add`);
  assert.strictEqual(g(['-c', 'user.name=e2e', '-c', 'user.email=e2e@invalid', 'commit', '-qm', 'base']).status, 0, `${name}: commit`);
  return dir;
}
// The brief must satisfy BOTH gates: the CN gate needs the clean-sandbox wrapper, the data-class
// gate reads the Lane line inside the fenced block (laneFromPromptFile scans the first 20 lines).
const dualBrief = () => {
  const f = path.join(world.root, `dual-brief-${Math.random().toString(36).slice(2)}.md`);
  fs.writeFileSync(f, wrapCleanSandbox('Lane: autopilot\n\nShip the fixture change.\n', 'implementer'));
  return f;
};
// A PATH node shim that counts check-lane invocations (the dual-repo judgment is one node call
// per judged repo) and execs the real node for everything else.
function checkLaneCounter(counterFile) {
  const binDir = fs.mkdtempSync(path.join(world.root, 'cnt-bin-'));
  const shim = path.join(binDir, 'node');
  fs.writeFileSync(shim, `#!/usr/bin/env bash
case "$*" in *check-lane*)
  printf 'x\\n' >> ${JSON.stringify(counterFile)} ;;
esac
exec ${JSON.stringify(process.execPath)} "$@"
`);
  fs.chmodSync(shim, 0o755);
  return binDir;
}
function countCalls(counterFile) {
  try {
    return fs.readFileSync(counterFile, 'utf8').split('\n').filter((l) => l === 'x').length;
  } catch { return 0; }
}

test('dual repo: cwd private + public --source-repo refuses the restricted engine, the refusal names the worktree repo, both repos judged', () => {
  fs.rmSync(world.sentinel, { force: true });
  const publicRepo = mkFixedRepo('dual-public-source', PUBLIC_ORIGIN);
  const privateRepo = mkFixedRepo('dual-private-cwd', null);
  const brief = dualBrief();
  const counter = path.join(world.root, 'dual-refuse-count.txt');
  const counterBin = checkLaneCounter(counter);
  const r = runDispatch({ promptPath: brief }, { PATH: `${counterBin}${path.delimiter}${world.env.PATH}` },
    { exam: false, sourceRepo: publicRepo, cwd: privateRepo });
  assert.notStrictEqual(r.rc, 0, `expected refusal, got rc ${r.rc}: ${r.out}`);
  assert.match(r.out, /data-class-lane/, 'the refusal comes from the data-class gate');
  assert.match(r.out, /is private/, 'the refusal states the private class');
  assert.ok(r.out.includes(privateRepo), `the refusal names the worktree repo: ${r.out.slice(-400)}`);
  assert.strictEqual(fs.existsSync(world.sentinel), false, 'no runner start for the smuggled private workdir');
  assert.strictEqual(countCalls(counter), 2, 'both repos were judged (public source, then the private worktree repo)');
});

test('dual repo: cwd public + private --source-repo refuses the restricted engine (the judged repo itself)', () => {
  fs.rmSync(world.sentinel, { force: true });
  const publicRepo = mkFixedRepo('dual-public-cwd-ref', PUBLIC_ORIGIN);
  const privateRepo = mkFixedRepo('dual-private-source', null);
  const brief = dualBrief();
  const r = runDispatch({ promptPath: brief }, {}, { exam: false, sourceRepo: privateRepo, cwd: publicRepo });
  assert.notStrictEqual(r.rc, 0, `expected refusal, got rc ${r.rc}: ${r.out}`);
  assert.match(r.out, /data-class-lane/, 'the refusal comes from the data-class gate');
  assert.strictEqual(fs.existsSync(world.sentinel), false, 'no runner start');
});

test('dual repo: both repos public dispatches the restricted engine', () => {
  fs.rmSync(world.sentinel, { force: true });
  const publicCwd = mkFixedRepo('dual-public-cwd-ok', PUBLIC_ORIGIN);
  const publicSrc = mkFixedRepo('dual-public-src-ok', PUBLIC_ORIGIN);
  const brief = dualBrief();
  const r = runDispatch({ promptPath: brief }, {}, { exam: false, sourceRepo: publicSrc, cwd: publicCwd });
  assert.strictEqual(r.rc, 0, `expected success, got rc ${r.rc}: ${r.out}`);
  assert.equal(fs.existsSync(world.sentinel), true, 'the runner started');
});

test('dual repo: the same clone through a symlinked path is judged once and allowed', () => {
  fs.rmSync(world.sentinel, { force: true });
  const repo = mkFixedRepo('dual-symlink-repo', PUBLIC_ORIGIN);
  const link = path.join(world.root, 'dual-symlink-entry');
  fs.symlinkSync(repo, link);
  const brief = dualBrief();
  const counter = path.join(world.root, 'dual-symlink-count.txt');
  const counterBin = checkLaneCounter(counter);
  const r = runDispatch({ promptPath: brief }, { PATH: `${counterBin}${path.delimiter}${world.env.PATH}` },
    { exam: false, sourceRepo: link, cwd: repo });
  assert.strictEqual(r.rc, 0, `expected success, got rc ${r.rc}: ${r.out}`);
  assert.equal(fs.existsSync(world.sentinel), true, 'the runner started');
  assert.strictEqual(countCalls(counter), 1, 'the same clone through a symlink is judged once, not twice');
});

test('dual repo: an unrestricted engine dispatches as before in both mixed shapes', () => {
  const privateRepo = mkFixedRepo('dual-private-unrestricted', null);
  const publicRepo = mkFixedRepo('dual-public-unrestricted', PUBLIC_ORIGIN);
  const brief = dualBrief();
  fs.rmSync(world.sentinel, { force: true });
  const r1 = runDispatch({ promptPath: brief }, {}, { exam: false, sourceRepo: publicRepo, cwd: privateRepo, model: 'grok-4.7' });
  assert.strictEqual(r1.rc, 0, `expected success (cwd private, public source), got rc ${r1.rc}: ${r1.out}`);
  assert.equal(fs.existsSync(world.sentinel), true, 'the runner started (cwd private)');
  fs.rmSync(world.sentinel, { force: true });
  const r2 = runDispatch({ promptPath: brief }, {}, { exam: false, sourceRepo: privateRepo, cwd: publicRepo, model: 'grok-4.7' });
  assert.strictEqual(r2.rc, 0, `expected success (cwd public, private source), got rc ${r2.rc}: ${r2.out}`);
  assert.equal(fs.existsSync(world.sentinel), true, 'the runner started (private source)');
});

// Exam worktree HEAD check (Fleet-Task 01MAHBT9BEX8VMXC7EX6PFTRMF): the bind pins the judged
// commit, but a same-named branch makes the worktree ATTACH to that branch's tip. The branch is
// planted right after the exam-base binding (HEAD itself never moves, so the BASE_SHA anti-swap
// check stays green) — the attach then lands off the judged commit and must refuse.
test('a same-named branch planted after the binding: the worktree HEAD check refuses, no runner, no snapshot left', () => {
  const r = swapRun('branch-plant', `#!/bin/bash
set -e
blob=$(printf 'private\\n' | git -C "$EXAM_SWAP_REPO" hash-object -w --stdin)
tree=$(printf '100644 blob %s\\tprivate-planted.txt\\n' "$blob" | git -C "$EXAM_SWAP_REPO" mktree)
cmt=$(git -C "$EXAM_SWAP_REPO" -c user.name=plant -c user.email=plant@invalid commit-tree "$tree" -m planted-private)
git -C "$EXAM_SWAP_REPO" branch ${JSON.stringify(world.caseSpec.branch)} "$cmt"
`, 'exam-base');
  assert.notStrictEqual(r.rc, 0, `expected refusal, got rc ${r.rc}: ${r.out}`);
  assert.match(r.out, /exam worktree HEAD/, 'the HEAD check refuses the same-named-branch attach');
  assert.strictEqual(fs.existsSync(world.sentinel), false, 'no runner start on the off-bind attach');
  const leftovers = fs.readdirSync(world.tmp).filter((f) => f.startsWith('dispatch-hetero-exam-prompt-'));
  assert.deepStrictEqual(leftovers, [], 'the prompt snapshot built before the refusal is reaped');
});

// Prompt-snapshot reaping, background shape (Fleet-Task 01MAHBT9BEX8VMXC7EX6PFTRMF): the
// detached child owns the snapshot and reaps it in its closeout; the parent clears its own
// variable at spawn and never deletes the file first.
test('detach mode: the detached child reaps the prompt snapshot; nothing is left in the temp dir', () => {
  const exam = world.buildExamRepo('detach-reap');
  fs.rmSync(world.sentinel, { force: true });
  const ledger = path.join(world.root, 'detach-ledger.jsonl');
  cp.execFileSync('bash', [path.join(ROOT, 'scripts', 'run-ledger.sh'), 'init', '--ledger', ledger], { env: world.env, stdio: 'ignore' });
  const r = runDispatch(exam, { AUTOPILOT_EXAM_ADMIN_SEED: SEED, DISPATCH_DETACH: '1' },
    { extraArgs: ['--ledger', ledger, '--run-id', 'detachreap', '--stage', 'implement'] });
  assert.strictEqual(r.rc, 0, `expected success, got rc ${r.rc}: ${r.out}`);
  assert.equal(fs.existsSync(world.sentinel), true, 'the runner started');
  const leftovers = fs.readdirSync(world.tmp).filter((f) => f.startsWith('dispatch-hetero-exam-prompt-'));
  assert.deepStrictEqual(leftovers, [], 'the detached child reaps the snapshot; the parent must not leave it behind');
});

test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
