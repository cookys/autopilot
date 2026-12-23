'use strict';
// CN pre-check for qualification exam briefs (implementer path of engine-qualify.js).
// A restricted cloud operator (MiniMax and kin) takes an exam case only as a clean-sandbox brief checked from an empty
// directory outside every git tree. The reviewer provider does that per case (qualification-review-provider.js
// cnGateRefusal); the implementer rail cannot, because its worker sits in a git exam repo. So the implementer path runs the
// SAME gate here, on the same wrapped brief, in an empty non-git temp dir, with the exam flag, tier T0 (synthetic cases,
// PM ruling 01M8Z5F6PJD31GXF81ZDK7S99Z) and a placeholder source repo. Nothing is loosened: a brief the gate refuses stays refused.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const gate = require('./cn-model-dispatch-gate');
const { wrapCleanSandbox } = require('./cn-clean-sandbox-brief');
const { findAll } = require('./personal-data-patterns');

const PLACEHOLDER_MARKER = '.cn-gate-placeholder-source';
// Banks and the work tier the whitelist (docs/dev/cn-public-source-whitelist.md) gives them.
// dispatch-hetero's data-class lane gate (data-class-policy.js) reads `Lane: <name>` from the brief head; no lane is private and
// refuses every cloud Chinese engine. The synthetic exam declares its own registered internal lane, qualification-exam (every engine, not only restricted ones).
const EXAM_LANE = 'qualification-exam';
const EXAM_REPO_MARKER = 'cn-gate-exam-repo';
const BANK_TIER = Object.freeze({ synthetic: 'T0', swe34: 'T1' });

function isRestricted(runner, model, endpoint) {
  return gate.BARRED_FAMILIES.includes(gate.familyOf(runner, model, endpoint));
}

// True when the gate would refuse a bare request to this engine, i.e. the case must go out as a pre-checked brief. A non-CN
// engine, a local endpoint and an unrestricted operator are allowed outright and keep their raw case text (and exam identity).
function needsCnBrief(runner, model, endpoint, env = process.env) {
  if (!isRestricted(runner, model, endpoint)) return false;
  return !gate.check({ runner, model, endpoint, cwd: os.tmpdir(), files: [], env }).allowed;
}

// Placeholder source repo: a git dir tracking the marker plus a synthetic text file. Never sent to the engine.
function makePlaceholderSource(parent) {
  const dir = fs.mkdtempSync(path.join(parent || os.tmpdir(), 'qcn-placeholder-src-'));
  fs.writeFileSync(path.join(dir, PLACEHOLDER_MARKER), 'synthetic exam placeholder\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'synthetic placeholder source holding a few unrelated words only for the exam gate\n');
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' };
  for (const args of [['init', '-q'], ['add', '-A']]) {
    const r = spawnSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`placeholder source git ${args[0]} failed: ${r.stderr}`);
  }
  return dir;
}

// The gate reads a lone "/" as a path token. Generated case text may use it as division ("(count / seconds)"), and the
// generator is byte-pinned by official qualification records, so the case text is left alone and only this outgoing
// brief says "divided by". Applies to restricted operators only, which have no earlier records to stay comparable with.
function briefBody(promptText) {
  return `Lane: ${EXAM_LANE}\n\n${String(promptText).replace(/(\S) \/ (\S)/g, '$1 divided by $2')}`;
}

const EXAM_MARKER_VERSION = 'exam-repo-v1';
function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout || Buffer.alloc(0) };
}

// Digest of a freshly materialized synthetic exam repo, or { error }. A synthetic exam repo is exactly what
// evals/impl-eval-generator.js materializeExamRepo builds: ONE root commit "exam base", no remote, and every file of the
// working tree (tracked, untracked and ignored alike, nothing but .git skipped) hashed, so a file added after marking changes it.
function examRepoDigest(dir) {
  const count = git(dir, ['rev-list', '--count', 'HEAD']);
  if (!count.ok || String(count.out).trim() !== '1') return { error: 'exam repo must hold exactly one commit' };
  if (String(git(dir, ['log', '-1', '--format=%s']).out).trim() !== 'exam base') return { error: 'exam repo commit is not "exam base"' };
  if (String(git(dir, ['remote']).out).trim() !== '') return { error: 'exam repo has a remote' };
  const tree = git(dir, ['rev-parse', 'HEAD^{tree}']);
  if (!tree.ok) return { error: 'exam repo has no HEAD tree' };
  const files = git(dir, ['ls-files', '-z', '--cached', '--others']);
  if (!files.ok) return { error: 'exam repo file listing failed' };
  const h = crypto.createHash('sha256');
  h.update(`${EXAM_MARKER_VERSION}\0${String(tree.out).trim()}\0`);
  for (const rel of [...new Set(String(files.out).split('\0').filter(Boolean))].sort()) {
    const abs = path.join(dir, rel);
    let st;
    try { st = fs.lstatSync(abs); } catch (_) { continue; }
    if (!st.isFile()) return { error: `exam repo holds a non-regular entry: ${rel}` };
    h.update(`${rel}\0${crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')}\0`);
  }
  return { digest: h.digest('hex') };
}

function examMarkerPath(repoDir) {
  const r = spawnSync('git', ['-C', repoDir, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('exam repo has no git dir');
  return path.join(String(r.stdout).trim(), EXAM_REPO_MARKER);
}

// Mark a materialized exam repo as synthetic, inside its git dir (invisible to status, worktrees and grading). The marker
// is the digest of the corpus as built; call it LAST, after every file the exam adds (the brief copy) is in place.
// Refuses a repo that is not the single-commit corpus shape, so a real checkout cannot be marked.
function markExamRepo(repoDir) {
  const d = examRepoDigest(repoDir);
  if (d.error) throw new Error(`markExamRepo refused: ${d.error}`);
  fs.writeFileSync(examMarkerPath(repoDir), `${EXAM_MARKER_VERSION} ${d.digest}\n`);
}

// dispatch-hetero --exam runs this (CLI below). Recomputes the digest; an absent, empty, old-format or mismatching marker fails.
function verifyExamRepo(repoDir) {
  let marker;
  try { marker = fs.readFileSync(examMarkerPath(repoDir), 'utf8').trim(); } catch (_) { return { ok: false, reason: 'no exam marker' }; }
  const d = examRepoDigest(repoDir);
  if (d.error) return { ok: false, reason: d.error };
  return marker === `${EXAM_MARKER_VERSION} ${d.digest}` ? { ok: true } : { ok: false, reason: 'exam marker does not match the repo contents' };
}

// Wrap and gate one implementer case brief. Returns { allowed, line, brief }.
// opts: runner, model, endpoint, promptText, sourceRepo, env, tier/exam (defaults T0/true: only the synthetic bank calls this).
function precheckImplBrief(opts) {
  const { runner, model, endpoint, promptText, sourceRepo, env = process.env, tier = 'T0', exam = true } = opts;
  if (!needsCnBrief(runner, model, endpoint, env)) return { allowed: true, line: '', brief: promptText };
  const brief = wrapCleanSandbox(briefBody(promptText), 'implementer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcn-precheck-'));
  try {
    const file = path.join(dir, 'brief.md');
    fs.writeFileSync(file, brief);
    const c = gate.check({ runner, model, endpoint, cwd: dir, files: [file], tier, sourceRepo, exam, env });
    return { allowed: c.allowed, line: c.allowed ? '' : c.line, brief };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A bank that is not allowed for the engine's operator is not eligible, which is not a failure of the engine.
// CN_CLOSED_BANKS are private originals (SWE34's frozen private-repo tasks). The whitelist
// (docs/dev/cn-public-source-whitelist.md) lets a restricted operator take the de-identified pack at the
// bank's tier, and only after leak-scan of that pack is clean. No pack means the private original: still closed.
const CN_CLOSED_BANKS = Object.freeze(['swe34']);
const PACK_LEAK_CATEGORIES = Object.freeze(['host', 'home_path', 'tmp_claude_path', 'run_user_path']);
const leakAudits = [];

function packFiles(packPath) {
  const st = fs.statSync(packPath);
  if (st.isFile()) return [packPath];
  const out = [];
  for (const name of fs.readdirSync(packPath).sort()) {
    const abs = path.join(packPath, name);
    if (fs.statSync(abs).isDirectory()) out.push(...packFiles(abs));
    else out.push(abs);
  }
  return out;
}

function scanPackItems(packPath) {
  return packFiles(packPath).map((abs) => {
    const hits = findAll(fs.readFileSync(abs, 'utf8'), PACK_LEAK_CATEGORIES);
    return { id: path.basename(abs), categories: [...new Set(hits.map((h) => h.category))] };
  });
}

// opts (optional): { deidentified, packPath, item }. packPath is the de-identified question pack (file or directory
// of one file per item). `item` selects one file name; otherwise every file in the pack is judged together.
function bankEligibility(bank, runner, model, endpoint, opts) {
  const tier = BANK_TIER[bank];
  if (!tier) throw new Error(`unknown qualification bank: ${bank}`);
  if (!isRestricted(runner, model, endpoint)) return { eligible: true, status: 'eligible', tier };
  const family = gate.familyOf(runner, model, endpoint);
  const extra = opts && typeof opts === 'object' ? opts : {};
  if (CN_CLOSED_BANKS.includes(bank)) {
    const deidentified = extra.deidentified === true || typeof extra.packPath === 'string';
    if (!deidentified) {
      return { eligible: false, status: 'not_eligible_cn', tier, family, reason: `bank ${bank} private original is closed to restricted CN cloud operators (${family})` };
    }
    if (typeof extra.packPath !== 'string' || extra.packPath === '') {
      return { eligible: false, status: 'not_eligible_cn', tier, family, reason: `bank ${bank} de-identified pack has no path to leak-scan` };
    }
    const items = scanPackItems(extra.packPath);
    const chosen = typeof extra.item === 'string' ? items.filter((it) => it.id === extra.item) : items;
    if (typeof extra.item === 'string' && chosen.length === 0) {
      return { eligible: false, status: 'not_eligible_cn', tier, family, reason: `bank ${bank} item ${extra.item} is not in the de-identified pack` };
    }
    if (chosen.length === 0) {
      return { eligible: false, status: 'not_eligible_cn', tier, family, reason: `bank ${bank} de-identified pack is empty, nothing was leak-scanned` };
    }
    const dirty = chosen.filter((it) => it.categories.length > 0);
    if (dirty.length > 0) {
      const audits = dirty.map((it) => {
        const rec = { bank, family, item: it.id, categories: it.categories, packPath: extra.packPath };
        leakAudits.push(rec);
        return rec;
      });
      const categories = [...new Set(dirty.flatMap((it) => it.categories))];
      return {
        eligible: false,
        status: 'not_eligible_cn',
        tier,
        family,
        reason: `leak-scan hit: ${categories.join(',')}`,
        audit: audits.length === 1 ? audits[0] : audits,
      };
    }
  }
  if (gate.tierAllowed(family, tier)) return { eligible: true, status: 'eligible', tier };
  return { eligible: false, status: 'not_eligible_cn', tier, family, reason: `bank ${bank} is ${tier}; ${family} takes T0 only` };
}

module.exports = { markExamRepo, verifyExamRepo, examRepoDigest, EXAM_REPO_MARKER, isRestricted, needsCnBrief, makePlaceholderSource, precheckImplBrief, briefBody, bankEligibility, BANK_TIER, PLACEHOLDER_MARKER, EXAM_LANE, CN_CLOSED_BANKS, PACK_LEAK_CATEGORIES, leakAudits };

if (require.main === module) {
  const [cmd, dir] = process.argv.slice(2);
  if (cmd !== 'verify-exam' || !dir) { process.stderr.write('usage: qualification-cn-precheck.js verify-exam <repo-dir>\n'); process.exit(64); }
  const v = verifyExamRepo(dir);
  if (!v.ok) { process.stderr.write(`${v.reason}\n`); process.exit(2); }
}
