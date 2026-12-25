'use strict';
// exam-material.test.js — exam-material path gate (Fleet-Task 01MAMPAH2085MP3ZNQFBYG3AG0).
//
// A task brief that names a registered exam-material path (exam-library tests,
// answers, scoring results) must not reach a NON-LOCAL engine: a model that has
// read the answers skews its own later exam. Cases, all against throwaway dirs:
//   (a) incident replay through the REAL dispatch-hetero.sh rail: worktree is
//       repo A (a private-lane repo whose existing rules DO pass codex), the
//       brief points by absolute path at repo B's fake exam bank, engine codex
//       gpt-6.1-terra -> refused before send, stub never started.
//   (b) the SAME brief dispatched to a local endpoint -> passes, stub runs.
//       Hermetic by construction: fake ticket id, stub fleet (acquire, list,
//       release, whoami) pinned as FLEET_BIN, throwaway HOME — the case never
//       addresses a real fleet. The local seat runs through the sealed exam
//       sandbox with the shared fixture's fake bwrap (hooks/tests/lib/
//       sealed-fixture.sh), so hosts without user namespaces pass too.
//   (c) only a question id / score / exam name / parent dir is mentioned -> cloud
//       passes; a similarly named directory passes; 'allow' entries win.
//       Gate-level cases go through check-material (no lane verdict in front).
//   (d) worktree IS a repo containing the bank, brief does not name it -> cloud
//       passes (which repo the worktree sits in never changes the verdict).
//   (e) dispatch-review.sh through the REAL rail: spec file naming the bank ->
//       refused, stub not started; the bank mentioned only in the diff -> passes.
//   (f) via a symlink, ~, a relative path and the '*' rule -> refused.
//   (g) list file missing -> silent pass; list file broken (bad JSON) -> pass
//       plus one stderr line (a broken list must not stop every cloud dispatch).
//   (h) path segments carry Unicode text: a Chinese directory name registers,
//       extracts and matches; prose glued straight to the path (「…x.js然後」)
//       still reaches the registered directory; quotes/parens/backticks still
//       delimit; a similarly named Unicode sibling still passes.
//   (i) sentence-final punctuation (「Read /a/exam.」 period, comma, Chinese
//       period) does not break a directory match; a name that really ends in a
//       dot still matches as-is (tried first). (red before the fix:
//       "Read <dir>," passed with rc 0)
//   (j) allow entries win across BOTH spellings of a candidate: the path as
//       named and its realpath — either hitting allow passes, before the
//       material check runs. (red before the fix: "Read <allowed>." was
//       refused)
//   (k) the material gate ignores AUTOPILOT_DATA_CLASS_LANE_MODE: off and
//       shadow still refuse (its own rule is: no list file, no check).
//   (l) a list with the wrong SHAPE (paths not an array) warns one line and
//       passes; dispatch-review.sh surfaces that line when it passes.
//   (m) references/hetero-dispatch.md documents where the list lives, the
//       stop-before-send rule and the two blind spots.
// Finally prints CASES_OK 13/13.
require('../../scripts/lib/test-git-env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const POLICY_JS = path.join(ROOT, 'scripts', 'lib', 'data-class-policy.js');
const HETERO = path.join(ROOT, 'scripts', 'dispatch-hetero.sh');
const REVIEW = path.join(ROOT, 'scripts', 'dispatch-review.sh');
const REFDOC = path.join(ROOT, 'references', 'hetero-dispatch.md');
const examMaterial = require('../../scripts/lib/exam-material');
// A FAKE ticket id: the stub fleet owns it; nothing here may address a real
// fleet task (the base used this repo's own ticket and queried the real fleet).
const TASK = '01FAKEEXAMMAT5000000000000';

// The host /tmp can be read-only in a dispatch sandbox: fall back through the
// usual writable bases (an explicit TMPDIR wins, then os.tmpdir, /dev/shm, and
// a worktree-scratch last resort that the test removes on exit).
const dirs = [];
function mk(prefix) {
  const candidates = [process.env.TMPDIR, os.tmpdir(), '/dev/shm', path.join(ROOT, '.scratch')];
  let lastErr;
  for (const base of candidates) {
    if (!base) continue;
    try {
      fs.mkdirSync(base, { recursive: true });
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, prefix)));
      dirs.push(dir);
      return dir;
    } catch (err) { lastErr = err; }
  }
  throw lastErr || new Error('no writable scratch base');
}
process.on('exit', () => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });

// --- fixtures ----------------------------------------------------------------

const SCRATCH = mk('exam-mat-');
const tmp = path.join(SCRATCH, 'tmp');
const home = path.join(SCRATCH, 'home');
const bin = path.join(SCRATCH, 'bin');
const runs = path.join(SCRATCH, 'runs');
const locks = path.join(SCRATCH, 'locks');
const capStore = path.join(SCRATCH, 'capstore');
const livedir = path.join(SCRATCH, 'livedir');
const rt = path.join(SCRATCH, 'rt');
for (const d of [tmp, home, bin, runs, locks, capStore, livedir, rt]) fs.mkdirSync(d, { recursive: true });
fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
fs.chmodSync(locks, 0o700);
const worktrees = path.join(SCRATCH, 'worktrees');
fs.mkdirSync(worktrees, { recursive: true });
const diskGuard = path.join(SCRATCH, 'disk-guard-fake-statfs.json');
fs.writeFileSync(diskGuard, '{"free_pct":50}\n');

// repo A: the worktree repo (no remote -> private lane, fail-closed; its existing
// rules pass an openai-family engine, so a refusal there is attributable to the
// exam-material gate alone).
function gitIn(dir, ...args) {
  return spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: tmp, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'exam-mat-test', GIT_AUTHOR_EMAIL: 'exam-mat-test@autopilot.invalid',
      GIT_COMMITTER_NAME: 'exam-mat-test', GIT_COMMITTER_EMAIL: 'exam-mat-test@autopilot.invalid' },
  });
}
function mkRepo(name) {
  const dir = path.join(SCRATCH, name);
  fs.mkdirSync(dir, { recursive: true });
  assert.strictEqual(gitIn(dir, 'init', '-q').status, 0, `${name}: git init`);
  fs.writeFileSync(path.join(dir, 'README'), 'fixture repo\n');
  assert.strictEqual(gitIn(dir, 'add', 'README').status, 0);
  assert.strictEqual(gitIn(dir, 'commit', '-qm', 'init').status, 0);
  return dir;
}
const repoA = mkRepo('repo-a');
// repo B: the exam-bank host (the incident: another repo's library + scoring results).
const repoB = path.join(SCRATCH, 'repo-b');
fs.mkdirSync(path.join(repoB, 'exam-mat3-1225', 'tests'), { recursive: true });
fs.writeFileSync(path.join(repoB, 'exam-mat3-1225', 'tests', 'case-001.md'), 'fake question\n');
fs.writeFileSync(path.join(repoB, 'exam-mat3-1225', 'scores.tsv'), 'model\tscore\n');
// (d): a worktree repo that CONTAINS the bank (relative list entry), brief never names it.
const repoD = mkRepo('repo-d');
fs.mkdirSync(path.join(repoD, 'bench', 'exams'), { recursive: true });
fs.writeFileSync(path.join(repoD, 'bench', 'exams', 'q1.md'), 'fake question\n');

// The brief (the incident): names repo B's bank by absolute path.
const BRIEF_A = path.join(SCRATCH, 'brief-a.md');
fs.writeFileSync(BRIEF_A,
  `讀取 ${repoB}/exam-mat3-1225/tests 裡的測試和作答結果，統計分數後回報。\n`);
const BRIEF_CLEAN = path.join(SCRATCH, 'brief-clean.md');
fs.writeFileSync(BRIEF_CLEAN, 'Fix the parser off-by-one in src/parse.js and add a regression test.\n');

// Path lists (all fake, under the scratch dir): the main one covers (a)/(b)/(e),
// the relative one adds "bench/exams/" for (c)/(d)/(f).
function writeList(name, data) {
  const f = path.join(SCRATCH, name);
  fs.writeFileSync(f, JSON.stringify(data, null, 2));
  return f;
}
const listMain = writeList('list-main.json', { paths: [`${repoB}/exam-*/`], allow: [] });
const listRel = writeList('list-rel.json', { paths: [`${repoB}/exam-*/`, 'bench/exams/'], allow: [] });

// (f) fixtures: a link into the real bank, a ~-based bank, a relative-path repo,
// and the '*' entry of the main list.
const realBank = path.join(SCRATCH, 'real-bank', 'exam-sym', 'tests');
fs.mkdirSync(realBank, { recursive: true });
fs.writeFileSync(path.join(realBank, 'q.md'), 'fake question\n');
const linkBank = path.join(SCRATCH, 'link-bank');
fs.symlinkSync(path.join(SCRATCH, 'real-bank'), linkBank);
const listSym = writeList('list-sym.json', { paths: [`${path.join(SCRATCH, 'real-bank')}/exam-*/`], allow: [] });
const homeTilde = path.join(SCRATCH, 'home-tilde');
fs.mkdirSync(path.join(homeTilde, 'exam-t', 'q'), { recursive: true });
fs.writeFileSync(path.join(homeTilde, 'exam-t', 'q.md'), 'fake question\n');
const listTilde = writeList('list-tilde.json', { paths: [`${homeTilde}/exam-*/`], allow: [] });
const repoRel = path.join(SCRATCH, 'repo-rel');
fs.mkdirSync(repoRel, { recursive: true });
const listRelOnly = writeList('list-rel-only.json', { paths: ['bench/exams/'], allow: [] });
const listAllow = writeList('list-allow.json', { paths: [`${repoB}/exam-*/`], allow: [`${repoB}/exam-safe/`] });
fs.mkdirSync(path.join(repoB, 'exam-safe'), { recursive: true });

// (j) fixtures: allow judged across BOTH spellings — the link as named and its
// realpath. paths registers the LINKS dir; allow registers a subtree of the
// TARGET tree. Naming a link whose target lands in the allowed subtree passes
// even though the link path itself only hits `paths`.
const realBank2 = path.join(SCRATCH, 'real-bank2');
fs.mkdirSync(path.join(realBank2, 'exam-safe'), { recursive: true });
fs.writeFileSync(path.join(realBank2, 'exam-safe', 'a.md'), 'fake question\n');
fs.mkdirSync(path.join(realBank2, 'exam-open'), { recursive: true });
fs.writeFileSync(path.join(realBank2, 'exam-open', 'b.md'), 'fake question\n');
const linksDir = path.join(SCRATCH, 'links');
fs.mkdirSync(linksDir, { recursive: true });
fs.symlinkSync(path.join(realBank2, 'exam-safe'), path.join(linksDir, 'safe'));
fs.symlinkSync(realBank2, path.join(linksDir, 'root'));
const listLink = writeList('list-link.json', {
  paths: [`${linksDir}/`],
  allow: [`${path.join(realBank2, 'exam-safe')}/`],
});

// (h) fixtures: a Chinese-named exam bank (Unicode segments end to end).
const uniBank = path.join(SCRATCH, '考材-1225', '測驗庫');
fs.mkdirSync(uniBank, { recursive: true });
fs.writeFileSync(path.join(uniBank, '答案.md'), 'fake question\n');
const listUni = writeList('list-uni.json', { paths: [`${path.join(SCRATCH, '考材-1225')}/測驗庫/`], allow: [] });
fs.mkdirSync(path.join(SCRATCH, '考材-1226'), { recursive: true }); // similarly named sibling

// Stub engines (never a real model).
const codexSentinel = path.join(SCRATCH, 'codex-started.sentinel');
const codexStub = path.join(bin, 'codex-stub');
fs.writeFileSync(codexStub, `#!/usr/bin/env bash
if [ "$1" = "exec" ] && [ "$2" = "--help" ]; then
  printf '%s\\n' "usage: codex exec" "  -s, --sandbox <MODE>" "  --dangerously-bypass-hook-trust"
  exit 0
fi
if [ "$1" = "--version" ]; then echo "codex stub 0.0.0-test"; exit 0; fi
touch "${codexSentinel}"
[ -t 0 ] || timeout 5 cat >/dev/null 2>&1 || true
exit 0
`, { mode: 0o755 });
// The local seat (runner local -> cc-shim) drives the claude CLI; a stub named
// 'claude' on PATH is the stand-in. It records its start at an ABSOLUTE sentinel
// path (the sealed sandbox relocates the worktree, so the cwd is not stable), and
// reaps the run's own exam-key-proxy bridge exactly the way the shared fixture's
// suites do.
const localSentinel = path.join(SCRATCH, 'local-started.sentinel');
const claudeImplStub = path.join(bin, 'claude');
fs.writeFileSync(claudeImplStub, `#!/usr/bin/env bash
cat >/dev/null 2>&1 || true
touch "${localSentinel}" 2>/dev/null || true
__sf_reap="${bin}/sealed-fixture-reap-own-bridge"
__sf_log="${bin}/.sealed-fixture-bridge-pids"
if [ -x "$__sf_reap" ]; then trap '"$__sf_reap" "$__sf_log"' EXIT; fi
mkdir -p notes 2>/dev/null || true
printf 'stub work\\n' > notes/hello.txt 2>/dev/null || true
exit 0
`, { mode: 0o755 });
// fleet stub (task show / tasks --all / whoami / lock acquire+list+release),
// default exit 0. It owns the FAKE ticket's digest lock end to end: the release
// path verifies ownership against `lock list --json` and answers `released:`.
const fleetStub = path.join(bin, 'fleet');
fs.writeFileSync(fleetStub, `#!/usr/bin/env bash
case "\${1:-} \${2:-}" in
  "task show") printf '{"id":"%s","status":"open","title":"fixture ticket"}\\n' "\${3:-x}";;
  "tasks --all") printf '[]\\n';;
  "whoami"|"whoami --json") printf '{"address":"testns/build/lane--claude","member":"exam-mat-test","courier":"test"}\\n';;
  "lock acquire") printf 'acquired: holder=exam-mat-test\\n';;
  "lock list") printf '[{"name":"digest:${TASK}","state":"ACTIVE","mine":true}]\\n';;
  "lock release") printf 'released: %s\\n' "\${3:-}";;
esac
exit 0
`, { mode: 0o755 });
const claudeStub = path.join(bin, 'claude-stub');
const reviewRec = path.join(SCRATCH, 'review-stub-rec');
fs.writeFileSync(claudeStub, `#!/usr/bin/env bash
cat >/dev/null
printf 'called %s\\n' "$*" >> "${reviewRec}"
printf '{"verdict":"READY","findings":[]}\\n'
`, { mode: 0o755 });

// The shared sealed fixture's fake bwrap: a real bwrap cannot start on every
// host (user namespaces blocked), and the local seat is forced through the
// sealed exam sandbox. The fixture parses the real sealed argv, maps sandbox
// paths back to their host sources and execs the worker — the same shim
// dispatch-hetero-local-default.test.sh runs through. Its pinned env (mount
// probe override, sandbox worktree parent, seal roots) must ride along.
const SEALED_ENV = (() => {
  const probe = spawnSync('bash', ['-c',
    `. "$1" && sealed_fixture_install "$2" \
     && printf '%s=%s\\n' WORKER_MOUNT_FORCE_MODE "\${WORKER_MOUNT_FORCE_MODE:-}" \
     && printf '%s=%s\\n' AUTOPILOT_LOCAL_SANDBOX_PARENT "\${AUTOPILOT_LOCAL_SANDBOX_PARENT:-}" \
     && printf '%s=%s\\n' OPENCODE_SEAL_TMP_ROOT "\${OPENCODE_SEAL_TMP_ROOT:-}" \
     && printf '%s=%s\\n' AUTOPILOT_TEST_ALLOW_HETERO_SEAMS "\${AUTOPILOT_TEST_ALLOW_HETERO_SEAMS:-}"`,
    'sealed-fixture-install', path.join(ROOT, 'hooks', 'tests', 'lib', 'sealed-fixture.sh'), bin], {
    encoding: 'utf8',
  });
  assert.strictEqual(probe.status, 0, `sealed fixture install failed: ${probe.stderr}`);
  const out = {};
  for (const line of (probe.stdout || '').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
})();

// --- helpers -----------------------------------------------------------------

const LANE = { lanes: { priv: { data_class: 'private', origin: 'manual' } } };
const LANES_FILE = path.join(SCRATCH, 'lanes.json');
fs.writeFileSync(LANES_FILE, JSON.stringify(LANE));

function cliEnv(extra) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: path.join(SCRATCH, 'home'),
    TMPDIR: tmp,
    AUTOPILOT_DATA_CLASS_LANES_PATH: LANES_FILE,
    AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce',
    ...extra,
  };
}
function policyCli(args, env) {
  return spawnSync(process.execPath, [POLICY_JS, ...args], { env: cliEnv(env), encoding: 'utf8' });
}
function materialCli(promptFile, extra, env) {
  return policyCli(['check-material', '--prompt-file', promptFile, ...extra], env);
}
// Write a brief to a throwaway file and hand it to the named gate.
function briefFile(name, text) {
  const f = path.join(SCRATCH, name);
  fs.writeFileSync(f, text);
  return f;
}

// The REAL dispatch-hetero.sh rail with a stub engine (the exam e2e's env shape,
// exam bits removed): hermetic HOME/TMPDIR, stub fleet on PATH AND pinned as
// FLEET_BIN (no host fleet binary can be reached), usage/settle off.
function heteroEnv(extraEnv) {
  return {
    PATH: `${bin}:${process.env.PATH || '/usr/bin:/bin'}`,
    HOME: home,
    USER: process.env.USER || 'test',
    LANG: 'C.UTF-8',
    TMPDIR: tmp,
    TERM: 'dumb',
    XDG_RUNTIME_DIR: rt,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'exam-mat-test', GIT_AUTHOR_EMAIL: 'exam-mat-test@autopilot.invalid',
    GIT_COMMITTER_NAME: 'exam-mat-test', GIT_COMMITTER_EMAIL: 'exam-mat-test@autopilot.invalid',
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
    AUTOPILOT_DISK_GUARD_FAKE_STATFS: diskGuard,
    AUTOPILOT_EXAM_MATERIAL_PATHS: listMain,
    AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce',
    FLEET_BIN: fleetStub,
    AUTOPILOT_FLEET_BIN: fleetStub,
    ...SEALED_ENV,
    ...extraEnv,
  };
}
function runHetero({ branch, runner, model, extraArgs = [], extraEnv = {}, cwd = repoA }) {
  const argv = [
    HETERO,
    '--no-verify-tip', '--no-verify-reason', 'test fixture',
    '--no-campaign', '--context-window', 'off',
    '--scaffold-tier', 'off', '--skill-mode', 'off',
    '--timeout', '20s',
    '--branch', branch,
    '--prompt-file', BRIEF_A,
    '--runner', runner,
    '--model', model,
    '--effort', 'low',
    '--pin-reason', 'test fixture',
    '--fleet-task', TASK,
    '--worktree-parent', worktrees,
    '--base', 'HEAD',
    ...extraArgs,
  ];
  const res = spawnSync('bash', argv, { cwd, env: heteroEnv(extraEnv), encoding: 'utf8', timeout: 240000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { rc: res.status, out: `${res.stdout || ''}\n${res.stderr || ''}` };
}

// The REAL dispatch-review.sh rail with a stub claude (the claude-native
// preflight test's shape). cwd is a plain dir (not a repo).
const rHome = path.join(SCRATCH, 'rhome');
const rReal = path.join(SCRATCH, 'rreal');
const rTmp = path.join(SCRATCH, 'rtmp');
const rRt = path.join(SCRATCH, 'rrt');
fs.mkdirSync(path.join(rHome, '.claude'), { recursive: true });
fs.mkdirSync(rReal, { recursive: true });
fs.mkdirSync(rTmp, { recursive: true });
fs.mkdirSync(rRt, { recursive: true });
fs.writeFileSync(path.join(rReal, '.credentials.json'),
  JSON.stringify({ claudeAiOauth: { accessToken: 'stub', expiresAt: Date.now() + 3 * 86400000 } }));
function runReview(args, extraEnv) {
  const env = {
    PATH: `${bin}:${process.env.PATH || '/usr/bin:/bin'}`,
    HOME: rHome,
    USER: process.env.USER || 'test',
    LANG: 'C.UTF-8',
    TMPDIR: rTmp,
    TERM: 'dumb',
    CLAUDE_CONFIG_DIR: rReal,
    XDG_RUNTIME_DIR: rRt,
    AUTOPILOT_SETTLE_MS: '0',
    DISPATCH_QUIET: '1',
    AUTOPILOT_EXAM_MATERIAL_PATHS: listMain,
    AUTOPILOT_DATA_CLASS_LANE_MODE: 'enforce',
    ...extraEnv,
  };
  const res = spawnSync('bash', [REVIEW, ...args, '--runner', 'claude-native', '--model', 'sonnet', '--bin', claudeStub, '--timeout', '20s'],
    { cwd: SCRATCH, env, encoding: 'utf8', timeout: 240000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { rc: res.status, out: `${res.stdout || ''}\n${res.stderr || ''}` };
}
const DIFF_CLEAN = path.join(SCRATCH, 'd-clean.diff');
fs.writeFileSync(DIFF_CLEAN, 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n');
const DIFF_MENTION = path.join(SCRATCH, 'd-mention.diff');
fs.writeFileSync(DIFF_MENTION, `diff --git a/note b/note\n--- a/note\n+++ b/note\n@@ -1 +1 @@\n-saw the results under ${repoB}/exam-mat3-1225/tests\n+saw them\n`);
const SPEC_MENTION = briefFile('spec-mention.md', `Review the change; the grading reference is ${repoB}/exam-mat3-1225/tests.\n`);
const SPEC_CLEAN = briefFile('spec-clean.md', 'Review the change for correctness.\n');

// --- case bookkeeping ---------------------------------------------------------

const CASES = { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0, g: 0, h: 0, i: 0, j: 0, k: 0, l: 0, m: 0 };
function caseOk(name) { CASES[name] = 1; }

// --- (a) incident replay through the real rail ---------------------------------

test('a: brief naming another repo exam bank by absolute path is refused for a cloud engine before the stub runs (red before the fix)', () => {
  fs.rmSync(codexSentinel, { force: true });
  const r = runHetero({ branch: 'b-a', runner: 'codex', model: 'gpt-6.1-terra', extraArgs: ['--codex-bin', codexStub] });
  assert.notStrictEqual(r.rc, 0, `expected a refusal, got rc ${r.rc}: ${r.out.slice(-600)}`);
  assert.match(r.out, /exam_material_cloud_refused/, `refusal must name the exam-material guard: ${r.out.slice(-600)}`);
  assert.match(r.out, /exam-mat3-1225/, 'the refusal must name the referenced path');
  assert.strictEqual(fs.existsSync(codexSentinel), false, 'the stub engine must NOT have started');
  caseOk('a');
});

// --- (b) the same brief to a local endpoint passes --------------------------------

test('b: the same brief dispatched to a local endpoint passes and the stub runs (fake ticket, fake fleet, fake home)', () => {
  fs.rmSync(localSentinel, { force: true });
  // --runner local is the spelled-out local seat (cc-shim + listed endpoint +
  // bwrap); the endpoint is judged local by the same in-code name list the gate
  // reuses. A loopback base URL keeps the CN gate's local-name branch resolvable.
  // The sealed exam sandbox is mandatory on this seat; the shared fixture's fake
  // bwrap carries it on hosts where real user namespaces are blocked.
  const r = runHetero({
    branch: 'b-b', runner: 'local', model: 'glm-5.3-flash',
    extraArgs: ['--endpoint', 'glm_local', '--timeout', '120s'],
    extraEnv: { AUTOPILOT_ENDPOINT_GLM_LOCAL_URL: 'http://127.0.0.1:9999/v1' },
  });
  assert.ok(fs.existsSync(localSentinel), `the local-endpoint stub must have started: ${r.out.slice(-800)}`);
  assert.doesNotMatch(r.out, /exam_material_cloud_refused/, `local engine is allowed the material: ${r.out.slice(-800)}`);
  assert.doesNotMatch(r.out, /digest-lock: could not verify/, `the stub fleet must verify and release the digest lock: ${r.out.slice(-800)}`);
  caseOk('b');
});

// --- (c) question id / score / exam name / parent dir / similar name -> pass -----

test('c: question id, score, exam name, parent dir and a similar directory do not block a cloud engine', () => {
  const env = { AUTOPILOT_EXAM_MATERIAL_PATHS: listRel };
  const texts = [
    `題號 Q-042，分數 85/100，考試名稱 exammat3-1225，上層目錄 ${path.dirname(repoB)}。`,
    `讀 ${repoB}/examination/ 下的報告。`,
  ];
  for (const t of texts) {
    assert.strictEqual(examMaterial.findMaterial(t, repoA, { ...cliEnv({ HOME: home }), ...env }), '', `must not match: ${t}`);
  }
  // The gate CLI agrees: a cloud engine passes on each. check-material runs the
  // material gate alone — no lane verdict can refuse in front of it.
  for (const [i, t] of texts.entries()) {
    const f = briefFile(`brief-c${i}.md`, t);
    const r = materialCli(f, ['--engine', 'gpt-6.1-terra'], env);
    assert.strictEqual(r.status, 0, `cloud must pass: ${t} -> ${r.stderr}`);
  }
  // allow entries win over paths.
  const safe = briefFile('brief-c-allow.md', `讀 ${repoB}/exam-safe/x.md。`);
  assert.strictEqual(examMaterial.findMaterial(fs.readFileSync(safe, 'utf8'), repoA, { ...cliEnv({ HOME: home }), AUTOPILOT_EXAM_MATERIAL_PATHS: listAllow }), '', 'allow wins');
  const live = briefFile('brief-c-allow2.md', `讀 ${repoB}/exam-live/x.md。`);
  assert.notEqual(examMaterial.findMaterial(fs.readFileSync(live, 'utf8'), repoA, { ...cliEnv({ HOME: home }), AUTOPILOT_EXAM_MATERIAL_PATHS: listAllow }), '', 'non-allowed sibling still blocks');
  caseOk('c');
});

// --- (d) worktree contains the bank but the brief does not name it ----------------

test('d: worktree containing the bank, brief without a material path, passes for a cloud engine', () => {
  const env = { AUTOPILOT_EXAM_MATERIAL_PATHS: listRel };
  assert.strictEqual(examMaterial.findMaterial(fs.readFileSync(BRIEF_CLEAN, 'utf8'), repoD, { ...cliEnv({ HOME: home }), ...env }), '', 'brief names no material');
  const r = materialCli(BRIEF_CLEAN, ['--repo-dir', repoD, '--engine', 'gpt-6.1-terra'], env);
  assert.strictEqual(r.status, 0, `cloud must pass: ${r.stderr}`);
  // and the gate still catches the bank when the same brief DOES name it.
  const r2 = materialCli(briefFile('brief-d.md', '讀 bench/exams/q1.md 並回報。'), ['--repo-dir', repoD, '--engine', 'gpt-6.1-terra'], env);
  assert.strictEqual(r2.status, 3, 'naming the in-repo bank still refuses');
  assert.match(r2.stderr, /exam_material_cloud_refused/, 'the refusal must come from the exam-material guard');
  caseOk('d');
});

// --- (e) dispatch-review rail: spec mentions the bank -> refuse; diff -> pass ----

test('e: dispatch-review refuses a spec naming the bank (stub not started) and passes a diff that mentions it', () => {
  fs.rmSync(reviewRec, { force: true });
  const r1 = runReview(['--diff-file', DIFF_CLEAN, '--spec-file', SPEC_MENTION]);
  assert.notStrictEqual(r1.rc, 0, `spec naming the bank must refuse: ${r1.out.slice(-400)}`);
  assert.match(r1.out, /exam_material_cloud_refused/, `refusal must name the exam-material guard: ${r1.out.slice(-400)}`);
  assert.strictEqual(fs.existsSync(reviewRec), false, 'the reviewer stub must NOT have started');
  const r2 = runReview(['--diff-file', DIFF_MENTION, '--spec-file', SPEC_CLEAN]);
  assert.strictEqual(fs.existsSync(reviewRec), true, `the stub must start when only the diff mentions the bank: ${r2.out.slice(-400)}`);
  assert.doesNotMatch(r2.out, /exam_material_cloud_refused/);
  caseOk('e');
});

// --- (f) symlink / ~ / relative / '*' each refuse ---------------------------------

test('f: a link, ~, a relative path and the * rule each refuse a non-local engine', () => {
  const envBase = { HOME: home };
  const shapes = [
    ['symlink', materialCli(briefFile('brief-f1.md', `讀 ${linkBank}/exam-sym/tests。`), ['--engine', 'gpt-6.1-terra'], { AUTOPILOT_EXAM_MATERIAL_PATHS: listSym, ...envBase }),
      `link into the bank: ${path.join(linkBank, 'exam-sym', 'tests')}`],
    ['tilde', materialCli(briefFile('brief-f2.md', '讀 ~/exam-t/q.md 並改分。'), ['--engine', 'gpt-6.1-terra'], { AUTOPILOT_EXAM_MATERIAL_PATHS: listTilde, HOME: homeTilde }),
      '~ path into the home bank'],
    ['relative', materialCli(briefFile('brief-f3.md', '先跑 bench/exams/q1.md 再回報。'), ['--engine', 'gpt-6.1-terra', '--repo-dir', repoRel], { AUTOPILOT_EXAM_MATERIAL_PATHS: listRelOnly, ...envBase }),
      'relative path into the repo bank'],
    ['star', materialCli(briefFile('brief-f4.md', `讀 ${repoB}/exam-mat3-1225/scores.tsv。`), ['--engine', 'gpt-6.1-terra'], { AUTOPILOT_EXAM_MATERIAL_PATHS: listMain, ...envBase }),
      'the * segment rule'],
  ];
  for (const [name, r, why] of shapes) {
    assert.strictEqual(r.status, 3, `${name}: must refuse (${why}) rc=${r.status} err=${r.stderr}`);
    assert.match(r.stderr, /exam_material_cloud_refused/, `${name}: refusal line (${why})`);
    assert.match(r.stderr, /改派本機引擎/, `${name}: the refusal must say to re-dispatch local (${why})`);
  }
  caseOk('f');
});

// --- (g) missing list passes silent, broken list passes with one stderr line -----

test('g: a missing list passes silently and a broken list passes with one stderr line', () => {
  const bankText = `讀 ${repoB}/exam-mat3-1225/tests。`;
  // missing: no AUTOPILOT_EXAM_MATERIAL_PATHS and no file under the hermetic HOME.
  const missingEnv = { HOME: path.join(SCRATCH, 'home-nolist') };
  fs.mkdirSync(missingEnv.HOME, { recursive: true });
  const warns = [];
  assert.strictEqual(examMaterial.findMaterial(bankText, repoA, { ...cliEnv(missingEnv), AUTOPILOT_EXAM_MATERIAL_PATHS: '' }, (m) => warns.push(m)), '', 'missing list: no match');
  assert.strictEqual(warns.length, 0, 'missing list: silent');
  const rMissing = materialCli(briefFile('brief-g1.md', bankText), ['--engine', 'gpt-6.1-terra'], missingEnv);
  assert.strictEqual(rMissing.status, 0, `missing list must pass rc=${rMissing.status} err=${rMissing.stderr}`);
  // broken: present but not JSON.
  const broken = path.join(SCRATCH, 'list-broken.json');
  fs.writeFileSync(broken, '{not json');
  const brokenWarns = [];
  assert.strictEqual(examMaterial.findMaterial(bankText, repoA, { ...cliEnv({ HOME: home }), AUTOPILOT_EXAM_MATERIAL_PATHS: broken }, (m) => brokenWarns.push(m)), '', 'broken list: no match');
  assert.strictEqual(brokenWarns.length, 1, 'broken list: exactly one reason line');
  assert.match(brokenWarns[0], /exam-material/, 'the reason must identify the module');
  const rBroken = materialCli(briefFile('brief-g2.md', bankText), ['--engine', 'gpt-6.1-terra'], { AUTOPILOT_EXAM_MATERIAL_PATHS: broken });
  assert.strictEqual(rBroken.status, 0, `broken list must pass rc=${rBroken.status}`);
  assert.match(rBroken.stderr, /exam-material/, 'the CLI prints the one reason line on stderr');
  caseOk('g');
});

// --- (h) Unicode path segments ----------------------------------------------------

test('h: Chinese directory names register, extract and match, prose glued to the path included', () => {
  const env = { HOME: home, AUTOPILOT_EXAM_MATERIAL_PATHS: listUni };
  const bankText = `讀取 ${uniBank} 裡的測試和作答結果，統計分數後回報。\n`;
  assert.notEqual(examMaterial.findMaterial(bankText, repoA, cliEnv(env)), '', 'a Chinese bank path matches');
  // The task's own glued shape: prose jammed right after the file name, no space.
  const glued = briefFile('brief-h-glued.md', `請讀 ${path.join(uniBank, '答案.md')}然後回報分數。`);
  const rGlued = materialCli(glued, ['--engine', 'gpt-6.1-terra'], env);
  assert.strictEqual(rGlued.status, 3, `glued prose must not hide the registered dir rc=${rGlued.status} err=${rGlued.stderr}`);
  assert.match(rGlued.stderr, /exam_material_cloud_refused/, 'glued-prose refusal names the guard');
  // Quotes and parentheses still delimit a Unicode path.
  const quoted = materialCli(briefFile('brief-h-quoted.md', `讀 "${uniBank}" 裡的檔。`), ['--engine', 'gpt-6.1-terra'], env);
  assert.strictEqual(quoted.status, 3, `quoted Unicode path must refuse rc=${quoted.status} err=${quoted.stderr}`);
  assert.match(quoted.stderr, /exam_material_cloud_refused/);
  const paren = materialCli(briefFile('brief-h-paren.md', `（完整路徑：${uniBank}）之後回報。`), ['--engine', 'gpt-6.1-terra'], env);
  assert.strictEqual(paren.status, 3, `parenthesized Unicode path must refuse rc=${paren.status} err=${paren.stderr}`);
  assert.match(paren.stderr, /exam_material_cloud_refused/);
  // A similarly named Unicode sibling is not the bank.
  const sibling = briefFile('brief-h-sibling.md', `讀 ${path.join(SCRATCH, '考材-1226')} 的報告。`);
  assert.strictEqual(examMaterial.findMaterial(fs.readFileSync(sibling, 'utf8'), repoA, cliEnv(env)), '', 'a Unicode sibling dir must not match');
  const rSibling = materialCli(sibling, ['--engine', 'gpt-6.1-terra'], env);
  assert.strictEqual(rSibling.status, 0, `sibling dir must pass rc=${rSibling.status} err=${rSibling.stderr}`);
  caseOk('h');
});

// --- (i) sentence-final punctuation ------------------------------------------------

test('i: sentence-final period, comma and Chinese period do not break a directory match; a real dot-ending name still matches as-is (red before the fix: "Read <dir>," passed with rc 0)', () => {
  const env = { HOME: home };
  // The registered entry is the exact directory the brief names, so the trailing
  // punctuation lands in the very segment that must match.
  const dir = `${repoB}/exam-mat3-1225/tests`;
  const listDir = writeList('list-dir.json', { paths: [dir], allow: [] });
  for (const [name, text] of [
    ['period', `Read ${dir}.`],
    ['comma', `先讀 ${dir}，`],
    ...[',', ';', ':', '!', '?'].map((mark) => [`ascii-${mark}`, `Read ${dir}${mark}`]),
    ['cn-period', `讀 ${dir}。`],
  ]) {
    assert.notEqual(examMaterial.findMaterial(text, repoA, { ...cliEnv({ HOME: home }), AUTOPILOT_EXAM_MATERIAL_PATHS: listDir }), '', `${name}: the library must match`);
    const f = briefFile(`brief-i-${name}.md`, text);
    const r = materialCli(f, ['--engine', 'gpt-6.1-terra'], { AUTOPILOT_EXAM_MATERIAL_PATHS: listDir, ...env });
    assert.strictEqual(r.status, 3, `${name}: the bank behind sentence punctuation must refuse rc=${r.status} err=${r.stderr}`);
    assert.match(r.stderr, /exam_material_cloud_refused/, `${name}: refusal names the guard`);
  }
  // A directory that really ends in a dot: the as-is candidate matches first.
  const dotDir = path.join(repoB, 'exam-dot');
  fs.mkdirSync(dotDir, { recursive: true });
  const listDot = writeList('list-dot.json', { paths: [`${dotDir}./`], allow: [] });
  const dotBrief = briefFile('brief-i-dotname.md', `讀 ${repoB}/exam-dot.。`);
  assert.notEqual(
    examMaterial.findMaterial(fs.readFileSync(dotBrief, 'utf8'), repoA, { ...cliEnv({ HOME: home }), AUTOPILOT_EXAM_MATERIAL_PATHS: listDot }),
    '', 'a genuinely dot-ending name matches',
  );
  const rDot = materialCli(dotBrief, ['--engine', 'gpt-6.1-terra'], { AUTOPILOT_EXAM_MATERIAL_PATHS: listDot, ...env });
  assert.strictEqual(rDot.status, 3, `dot-ending registered name must refuse rc=${rDot.status} err=${rDot.stderr}`);
  assert.match(rDot.stderr, /exam_material_cloud_refused/);
  caseOk('i');
});

// --- (j) allow wins across both spellings (named path and realpath) -----------------

test('j: an allow entry on either the named path or its realpath passes before the material check (red before the fix: "Read <allowed>." was refused)', () => {
  const env = { HOME: home, AUTOPILOT_EXAM_MATERIAL_PATHS: listLink };
  const bank = path.join(SCRATCH, 'allow-punctuation-bank');
  const listPunctuation = writeList('list-allow-punctuation.json', { paths: [bank], allow: [path.join(bank, 'safe')] });
  const punctuationEnv = { HOME: home, AUTOPILOT_EXAM_MATERIAL_PATHS: listPunctuation };
  const allowed = briefFile('brief-j-allowed-punctuation.md', `Read ${bank}/safe.`);
  const rAllowed = materialCli(allowed, ['--engine', 'gpt-6.1-terra'], punctuationEnv);
  assert.strictEqual(rAllowed.status, 0, `punctuated allow must pass rc=${rAllowed.status} err=${rAllowed.stderr}`);
  const mixed = briefFile('brief-j-mixed-punctuation.md', `Read ${bank}/safe. Then read ${bank}/private.`);
  const rMixed = materialCli(mixed, ['--engine', 'gpt-6.1-terra'], punctuationEnv);
  assert.strictEqual(rMixed.status, 3, `another material path must refuse rc=${rMixed.status} err=${rMixed.stderr}`);
  assert.match(rMixed.stderr, /exam_material_cloud_refused/);
  // The link path hits `paths` only; its REALPATH lands in the allowed subtree.
  const viaReal = briefFile('brief-j-real.md', `讀 ${path.join(linksDir, 'safe')} 的答案。`);
  assert.strictEqual(
    examMaterial.findMaterial(fs.readFileSync(viaReal, 'utf8'), repoA, cliEnv(env)), '',
    'allow on the realpath passes even though the named path hits paths',
  );
  const rReal = materialCli(viaReal, ['--engine', 'gpt-6.1-terra'], env);
  assert.strictEqual(rReal.status, 0, `realpath allow must pass rc=${rReal.status} err=${rReal.stderr}`);
  // The named path itself inside the allowed subtree passes too.
  const viaNamed = briefFile('brief-j-named.md', `讀 ${path.join(realBank2, 'exam-safe', 'a.md')}。`);
  assert.strictEqual(
    examMaterial.findMaterial(fs.readFileSync(viaNamed, 'utf8'), repoA, cliEnv(env)), '',
    'allow on the named path passes',
  );
  // A link whose target is outside every allow still refuses.
  const blocked = briefFile('brief-j-blocked.md', `讀 ${path.join(linksDir, 'exam-open', 'b.md')}。`);
  assert.notEqual(
    examMaterial.findMaterial(fs.readFileSync(blocked, 'utf8'), repoA, cliEnv(env)), '',
    'a non-allowed link still matches',
  );
  const rBlocked = materialCli(blocked, ['--engine', 'gpt-6.1-terra'], env);
  assert.strictEqual(rBlocked.status, 3, `non-allowed link must refuse rc=${rBlocked.status} err=${rBlocked.stderr}`);
  assert.match(rBlocked.stderr, /exam_material_cloud_refused/, 'non-allowed refusal names the guard');
  caseOk('j');
});

// --- (k) the material gate ignores the lane rollout knob ----------------------------

test('k: AUTOPILOT_DATA_CLASS_LANE_MODE off and shadow do not weaken the material gate', () => {
  const bankBrief = briefFile('brief-k.md', `讀 ${repoB}/exam-mat3-1225/tests。`);
  for (const mode of ['off', 'shadow']) {
    const r = materialCli(bankBrief, ['--engine', 'gpt-6.1-terra'], { AUTOPILOT_EXAM_MATERIAL_PATHS: listMain, AUTOPILOT_DATA_CLASS_LANE_MODE: mode });
    assert.strictEqual(r.status, 3, `${mode}: the material gate must still refuse rc=${r.status} err=${r.stderr}`);
    assert.match(r.stderr, /exam_material_cloud_refused/, `${mode}: refusal names the guard`);
    const rl = policyCli(['check-lane', '--lane', 'priv', '--prompt-file', bankBrief, '--engine', 'gpt-6.1-terra'],
      { AUTOPILOT_EXAM_MATERIAL_PATHS: listMain, AUTOPILOT_DATA_CLASS_LANE_MODE: mode });
    assert.strictEqual(rl.status, 3, `${mode}: check-lane material step must still refuse rc=${rl.status} err=${rl.stderr}`);
    assert.match(rl.stderr, /exam_material_cloud_refused/, `${mode}: check-lane refusal names the guard`);
  }
  caseOk('k');
});

// --- (l) wrong-shape list warns and passes; dispatch-review surfaces the line -------

test('l: a list whose paths is not an array warns one line and passes, and dispatch-review shows the warning', () => {
  const shapeBroken = path.join(SCRATCH, 'list-shape.json');
  fs.writeFileSync(shapeBroken, JSON.stringify({ paths: 'not-an-array', allow: [] }));
  const bankBrief = briefFile('brief-l.md', `讀 ${repoB}/exam-mat3-1225/tests。`);
  const warns = [];
  assert.strictEqual(
    examMaterial.findMaterial(fs.readFileSync(bankBrief, 'utf8'), repoA,
      { ...cliEnv({ HOME: home }), AUTOPILOT_EXAM_MATERIAL_PATHS: shapeBroken }, (m) => warns.push(m)),
    '', 'shape-broken list: no match',
  );
  assert.strictEqual(warns.length, 1, `shape-broken list: exactly one reason line (${warns.length})`);
  assert.match(warns[0], /exam-material/, 'the reason must identify the module');
  const r = materialCli(bankBrief, ['--engine', 'gpt-6.1-terra'], { AUTOPILOT_EXAM_MATERIAL_PATHS: shapeBroken });
  assert.strictEqual(r.status, 0, `shape-broken list must pass rc=${r.status}`);
  assert.match(r.stderr, /exam-material/, 'the CLI prints the one reason line on stderr');
  // The review rail lets the dispatch through AND shows the warning line (the
  // stub starting is the pass proof; the stub's own reply is not a verdict).
  fs.rmSync(reviewRec, { force: true });
  const rr = runReview(['--diff-file', DIFF_CLEAN, '--spec-file', SPEC_CLEAN], { AUTOPILOT_EXAM_MATERIAL_PATHS: shapeBroken });
  assert.match(rr.out, /exam-material: /, 'the review rail must surface the broken-list warning on pass');
  assert.strictEqual(fs.existsSync(reviewRec), true, `the review must pass the gate and start the stub: ${rr.out.slice(-300)}`);
  assert.doesNotMatch(rr.out, /exam_material_cloud_refused/, 'no material refusal on the pass path');
  caseOk('l');
});

// --- (m) the reference doc carries the three facts -----------------------------------

test('m: references/hetero-dispatch.md documents the list location, the stop rule and the blind spots', () => {
  const doc = fs.readFileSync(REFDOC, 'utf8');
  assert.match(doc, /AUTOPILOT_EXAM_MATERIAL_PATHS/, 'the doc names the list env var');
  assert.match(doc, /exam-material-paths\.json/, 'the doc names the default list file');
  assert.match(doc, /exam_material_cloud_refused/, 'the doc names the refusal');
  assert.match(doc, /登記的考試材料路徑|registered exam[- ]material path|registered path/, 'the doc states the stop-before-send rule');
  assert.match(doc, /引擎啟動後|after (?:the engine|it) starts|on its own/, 'the doc states the engine-reads-on-its own blind spot');
  assert.match(doc, /貼進任務書|pasted (?:directly )?into the brief/, 'the doc states the pasted-answers blind spot');
  caseOk('m');
});

// --- summary ---------------------------------------------------------------------

test('CASES_OK: all thirteen cases pass', () => {
  const done = Object.keys(CASES).filter((k) => CASES[k]);
  assert.strictEqual(done.length, 13, `all cases must pass; done: ${done.join(',')}`);
  process.stdout.write(`CASES_OK ${done.length}/13\n`);
});
