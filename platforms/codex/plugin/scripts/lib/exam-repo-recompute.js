'use strict';
// exam-repo-recompute.js — the data-class gate's own recomputation of a synthetic qualification
// exam repo (Fleet-Task 01MAH82PRW68M4845QN8QNNDS3).
//
// The qualification rail materializes each implementer case as a temporary git repo with no
// remote (evals/impl-eval-generator.js materializeExamRepo: ONE root commit "exam base", fixed
// author/dates) plus one untracked brief under .impl-exam/, and a restricted operator also gets
// a placeholder source repo (scripts/lib/qualification-cn-precheck.js makePlaceholderSource:
// two tracked files, added but never committed, no refs). A repo with no remote is otherwise
// private, so the gate must recognize these two shapes WITHOUT trusting any marker, signature
// or trust record inside the repo: everything candidate-visible is a pure function of the
// administration seed (the generator's pair invariant), so the gate regenerates the expected
// bytes from the seed alone and compares byte for byte. Both sides — the exam workdir AND the
// placeholder source — must match; either alone proves nothing (anyone can build a placeholder).
//
// Pure functions only: no trust records written, no switches, no environment flags. The seed is
// an argument; callers read it from AUTOPILOT_EXAM_ADMIN_SEED and never log, argv or echo it.
// Every failure returns a reason CODE (no repo contents, no seed, no paths in the reason).
//
// The exam generator is required lazily: it lives outside scripts/lib and stays out of the
// check-lane bundle (build-check-lane-bundle.js keeps out-of-lib requires lazy); a host without
// the evals tree fails recognition closed, which is exactly the pre-arrival verdict.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const EXAM_LANE = 'qualification-exam';
// Fixed literal oracle key: candidate-visible bytes depend on the admin seed only (the generator
// hashes the oracle key into held-out vectors and the commitment, never into the repo bytes), so
// the gate never needs the real held-out key.
const GATE_ORACLE_KEY = 'data-class-gate-recompute-key';
// The one untracked file the exam rail may leave in the workdir, and the brief forms the gate
// accepts (form A: the plain lane-headed case text; form B: the clean-sandbox brief a restricted
// operator's pre-check wraps around the same text).
const PROMPT_DIR = '.impl-exam';

// Git calls follow data-class-policy.js laneFromRepo: strip every GIT_* variable, ignore system
// and global git config, 5 s timeout — neither the environment nor ~/.gitconfig can reshape what
// the gate reads.
function gateGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  return env;
}

function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args], {
    env: gateGitEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return { ok: r.status === 0, out: String(r.stdout || ''), status: r.status };
}

// A private scratch parent the gate creates and removes itself (only its own dirs are deleted).
function withPrivateTemp(fn) {
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-gate-check-'));
    return fn(dir);
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

function loadAdministration(adminSeed) {
  // Lazy: outside scripts/lib, so the check-lane bundle stays generator-free (fail-closed there).
  // eslint-disable-next-line global-require
  const generator = require('../../evals/impl-eval-generator.js');
  return generator.generateAdministration({ adminSeed, oracleKey: GATE_ORACLE_KEY });
}

function materializeExpected(caseSpec, parent) {
  // eslint-disable-next-line global-require
  const generator = require('../../evals/impl-eval-generator.js');
  const dir = path.join(parent, 'expected');
  const commit = generator.materializeExamRepo(caseSpec, dir);
  return { dir, commit };
}

function expectedPromptForms(promptText) {
  // eslint-disable-next-line global-require
  const precheck = require('./qualification-cn-precheck');
  // eslint-disable-next-line global-require
  const { wrapCleanSandbox } = require('./cn-clean-sandbox-brief');
  return [
    `Lane: ${EXAM_LANE}\n\n${promptText}`,
    wrapCleanSandbox(precheck.briefBody(promptText), 'implementer'),
  ];
}

// The one case whose prompt renders to exactly the brief bytes; 0 or >1 matches refuse.
function findCase(administration, promptBytes) {
  let hit = null;
  let count = 0;
  for (const trial of administration.trials) {
    for (const c of trial.cases) {
      if (expectedPromptForms(c.prompt_text).some((form) => Buffer.compare(Buffer.from(form, 'utf8'), promptBytes) === 0)) {
        hit = c;
        count += 1;
      }
    }
  }
  return { case: hit, count };
}

function gitDirOf(repoDir) {
  const r = git(repoDir, ['rev-parse', '--absolute-git-dir']);
  if (!r.ok) return null;
  const dir = r.out.trim();
  return /[\n\0]/.test(dir) ? null : dir;
}

// Sorted refname list only: the object shas are already pinned by the root-commit and index
// comparisons; the ref SET is what for-each-ref must pin (no extra refs, no replace refs).
function refNames(dir) {
  const r = git(dir, ['for-each-ref', '--format=%(refname)']);
  if (!r.ok) return null;
  return r.out.split('\n').filter((line) => line !== '').sort();
}

function configKeys(dir) {
  const r = git(dir, ['config', '--local', '--null', '--list']);
  if (!r.ok) return null;
  return r.out.split('\0').filter((e) => e !== '').map((e) => {
    const i = e.indexOf('\n');
    return (i < 0 ? e : e.slice(0, i)).toLowerCase();
  });
}

const FORBIDDEN_KEY_PREFIXES = ['include.', 'includeif.', 'remote.'];
function forbiddenConfigKey(key) {
  if (FORBIDDEN_KEY_PREFIXES.some((p) => key.startsWith(p))) return true;
  return /^url\..*\.(insteadof|pushinsteadof)$/.test(key);
}

// Byte comparison of every tracked entry (mode + blob) plus the working-tree bytes behind it.
function indexAndFilesMatch(actualDir, expectedDir) {
  const a = git(actualDir, ['ls-files', '-s']);
  const e = git(expectedDir, ['ls-files', '-s']);
  if (!a.ok || !e.ok || a.out !== e.out) return 'index_mismatch';
  for (const line of a.out.split('\n').filter((l) => l !== '')) {
    const rel = line.replace(/^\S+\s+\S+\s+\S+\t/, '');
    if (!rel) return 'index_mismatch';
    const absA = path.join(actualDir, rel);
    const absE = path.join(expectedDir, rel);
    let stA;
    try { stA = fs.lstatSync(absA); } catch { return 'tracked_file'; }
    if (!stA.isFile() || stA.isSymbolicLink()) return 'tracked_file';
    let stE;
    try { stE = fs.lstatSync(absE); } catch { return 'tracked_file'; }
    if (!stE.isFile()) return 'tracked_file';
    if (!fs.readFileSync(absA).equals(fs.readFileSync(absE))) return 'tracked_file';
  }
  return null;
}

// The .git shape: nothing that could redirect the object or ref store, no linked worktrees, no
// grafts, and a hooks directory holding only the .sample examples git init ships.
function gitDirShapeOk(gitDir) {
  for (const rel of ['objects/info/alternates', 'shallow', 'info/grafts']) {
    try { fs.statSync(path.join(gitDir, rel)); return false; } catch (_) { /* absent: good */ }
  }
  try { fs.statSync(path.join(gitDir, 'worktrees')); return false; } catch (_) { /* absent: good */ }
  let hooks;
  try { hooks = fs.readdirSync(path.join(gitDir, 'hooks')); } catch { return false; }
  return hooks.every((name) => name.endsWith('.sample'));
}

function configMatches(actualDir, expectedDir, gitDir) {
  const a = configKeys(actualDir);
  const e = configKeys(expectedDir);
  if (!a || !e || a.join('\u0000') !== e.join('\u0000')) return false;
  if (a.some(forbiddenConfigKey)) return false;
  // The --list output follows includes, so a no-op include could hide there; the raw file scan
  // does not.
  let raw = '';
  try { raw = fs.readFileSync(path.join(gitDir, 'config'), 'utf8'); } catch { return false; }
  return !/(^|\n)\s*\[include/i.test(raw) && !/(^|\n)\s*\[url\s/i.test(raw);
}

// The placeholder source: the gate rebuilds makePlaceholderSource's fixed two-file, no-commit,
// no-ref repo and compares index blobs, working-tree bytes, config and .git shape. No commit sha
// is compared — a placeholder has none (HEAD unborn), so the index blobs are the anchor.
function recognizePlaceholder(dir) {
  return withPrivateTemp((parent) => {
    // eslint-disable-next-line global-require
    const precheck = require('./qualification-cn-precheck');
    let expected;
    try {
      expected = precheck.makePlaceholderSource(parent);
    } catch {
      return { ok: false, reason: 'placeholder_materialize' };
    }
    try {
      if (!fs.statSync(dir).isDirectory()) return { ok: false, reason: 'placeholder_not_directory' };
    } catch {
      return { ok: false, reason: 'placeholder_not_directory' };
    }
    const a = git(dir, ['ls-files', '-s']);
    const e = git(expected, ['ls-files', '-s']);
    if (!a.ok || !e.ok) return { ok: false, reason: 'placeholder_index' };
    if (a.out !== e.out || a.out.trim() === '') return { ok: false, reason: 'placeholder_index' };
    if (git(dir, ['rev-parse', '--verify', 'HEAD']).ok) return { ok: false, reason: 'placeholder_has_commit' };
    if (git(expected, ['rev-parse', '--verify', 'HEAD']).ok) return { ok: false, reason: 'placeholder_materialize' };
    const refs = refNames(dir);
    if (refs === null || refs.length !== 0) return { ok: false, reason: 'placeholder_refs' };
    const others = git(dir, ['ls-files', '--others', '-z']);
    if (!others.ok || others.out.split('\0').filter((x) => x !== '').length !== 0) {
      return { ok: false, reason: 'placeholder_untracked' };
    }
    for (const line of a.out.split('\n').filter((l) => l !== '')) {
      const rel = line.replace(/^\S+\s+\S+\s+\S+\t/, '');
      let st;
      try { st = fs.lstatSync(path.join(dir, rel)); } catch { return { ok: false, reason: 'placeholder_file' }; }
      if (!st.isFile()) return { ok: false, reason: 'placeholder_file' };
      if (!fs.readFileSync(path.join(dir, rel)).equals(fs.readFileSync(path.join(expected, rel)))) {
        return { ok: false, reason: 'placeholder_file' };
      }
    }
    const gitDir = gitDirOf(dir);
    if (!gitDir || gitDir !== path.join(fs.realpathSync(dir), '.git')) return { ok: false, reason: 'placeholder_gitdir' };
    if (!configMatches(dir, expected, gitDir)) return { ok: false, reason: 'placeholder_config' };
    if (!gitDirShapeOk(gitDir)) return { ok: false, reason: 'placeholder_gitdir_shape' };
    return { ok: true, reason: '' };
  });
}

// Recognize one exam workdir. opts: { repoDir, promptFile, adminSeed }; placeholderDir is judged
// by the caller (check-lane) or alongside (exam-base) — see recognizeExamWorkdirWithPlaceholder.
// Returns { ok, caseId, commit, promptSha256, reason }.
function recognizeExamWorkdir({ repoDir, promptFile, adminSeed }) {
  try {
    if (!repoDir || !promptFile || !adminSeed) return { ok: false, caseId: '', commit: '', promptSha256: '', reason: 'exam_missing_input' };
    let promptBytes;
    try {
      promptBytes = fs.readFileSync(promptFile);
    } catch {
      return { ok: false, caseId: '', commit: '', promptSha256: '', reason: 'prompt_unreadable' };
    }
    const promptSha256 = crypto.createHash('sha256').update(promptBytes).digest('hex');
    const administration = loadAdministration(adminSeed);
    const found = findCase(administration, promptBytes);
    if (found.count === 0 || !found.case) return { ok: false, caseId: '', commit: '', promptSha256, reason: 'no_case_match' };
    if (found.count > 1) return { ok: false, caseId: '', commit: '', promptSha256, reason: 'ambiguous_case' };
    const caseSpec = found.case;
    const promptRel = `${PROMPT_DIR}/prompt-${caseSpec.case_id}.txt`;

    return withPrivateTemp((parent) => {
      const expected = materializeExpected(caseSpec, parent);
      const fail = (reason) => ({ ok: false, caseId: caseSpec.case_id, commit: '', promptSha256, reason });

      // The workdir must be a plain repository, not a gitfile or a linked worktree of another one.
      let real;
      try { real = fs.realpathSync(repoDir); } catch { return fail('toplevel'); }
      let gitStat;
      try { gitStat = fs.lstatSync(path.join(repoDir, '.git')); } catch { return fail('gitdir'); }
      if (!gitStat.isDirectory() || gitStat.isSymbolicLink()) return fail('gitdir');
      const top = git(repoDir, ['rev-parse', '--show-toplevel']);
      if (!top.ok) return fail('toplevel');
      const topPath = top.out.trim();
      let topReal = '';
      try { topReal = fs.realpathSync(topPath); } catch { return fail('toplevel'); }
      if (topPath.includes('\n') || topReal !== real) return fail('toplevel');
      const gitDir = gitDirOf(repoDir);
      if (!gitDir || gitDir !== path.join(real, '.git')) return fail('gitdir');

      // The commit set: exactly the bank's root commit, no more, no refs beyond the branch.
      const head = git(repoDir, ['rev-parse', 'HEAD']);
      const actualCommit = head.ok ? head.out.trim() : '';
      // NEGATIVE-CONTROL-TARGET (root commit): hooks/tests pins this line — removing the
      // comparison below must let a drifted-commit exam repo through (see the gate test).
      if (actualCommit !== expected.commit) return fail('root_commit_mismatch');
      const count = git(repoDir, ['rev-list', '--all', '--count']);
      if (!count.ok || count.out.trim() !== '1') return fail('commit_count');
      const refs = refNames(repoDir);
      const expectedRefs = refNames(expected.dir);
      if (refs === null || expectedRefs === null || refs.join('\n') !== expectedRefs.join('\n')) return fail('refs_mismatch');
      if (refs.some((name) => name.startsWith('refs/replace/'))) return fail('refs_mismatch');
      let packed = '';
      try { packed = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8'); } catch { packed = ''; }
      if (packed.trim() !== '') return fail('packed_refs');

      // Index and working tree: byte-exact against the regenerated repo.
      const files = indexAndFilesMatch(repoDir, expected.dir);
      if (files) return fail(files);

      // Untracked and ignored: exactly the brief copy, byte-identical to the judged prompt file.
      // NEGATIVE-CONTROL-TARGET (untracked allow-list): hooks/tests pins this line — removing the
      // comparison must let a private untracked file through (see the gate test).
      const others = git(repoDir, ['ls-files', '--others', '-z']);
      const untracked = others.ok ? others.out.split('\0').filter((x) => x !== '').sort() : null;
      if (untracked === null) return fail('untracked_files');
      if (untracked.length !== 1 || untracked[0] !== promptRel) return fail('untracked_files');
      let briefBytes;
      try { briefBytes = fs.readFileSync(path.join(repoDir, promptRel)); } catch { return fail('untracked_files'); }
      if (!briefBytes.equals(promptBytes)) return fail('prompt_copy_bytes');

      // Config and .git shape: nothing beyond what materialization writes.
      if (!configMatches(repoDir, expected.dir, gitDir)) return fail('config_mismatch');
      if (!gitDirShapeOk(gitDir)) return fail('gitdir_shape');

      return { ok: true, caseId: caseSpec.case_id, commit: actualCommit, promptSha256, reason: '' };
    });
  } catch {
    return { ok: false, caseId: '', commit: '', promptSha256: '', reason: 'exam_recognition_error' };
  }
}

// The gate entry: both halves must pass when a placeholder dir is supplied. Returns the same
// shape plus a `reason` that prefixes the failing half (placeholder_* / exam_*).
function recognizeExamSource({ repoDir, promptFile, adminSeed, placeholderDir }) {
  const result = recognizeExamWorkdir({ repoDir, promptFile, adminSeed });
  if (!result.ok) return result;
  if (placeholderDir) {
    const ph = recognizePlaceholder(placeholderDir);
    if (!ph.ok) return { ...result, ok: false, reason: ph.reason || 'placeholder_refused' };
  }
  return result;
}

module.exports = { recognizeExamWorkdir, recognizePlaceholder, recognizeExamSource, EXAM_LANE, GATE_ORACLE_KEY, PROMPT_DIR };
