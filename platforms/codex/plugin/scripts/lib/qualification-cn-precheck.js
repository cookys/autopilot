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
const { spawnSync } = require('child_process');
const gate = require('./cn-model-dispatch-gate');
const { wrapCleanSandbox } = require('./cn-clean-sandbox-brief');

const PLACEHOLDER_MARKER = '.cn-gate-placeholder-source';
// Banks and the work tier the whitelist (docs/dev/cn-public-source-whitelist.md) gives them.
// dispatch-hetero's data-class lane gate (data-class-policy.js) reads `Lane: <name>` from the brief head; no lane is private and
// refuses every cloud Chinese engine. The synthetic exam belongs to the registered internal (public) program lane.
const EXAM_LANE = 'autopilot';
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

// Mark a materialized exam repo as synthetic, inside its git dir (invisible to status, worktrees and grading).
// dispatch-hetero --exam refuses any cwd without this marker.
function markExamRepo(repoDir) {
  const r = spawnSync('git', ['-C', repoDir, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('exam repo has no git dir');
  fs.writeFileSync(path.join(String(r.stdout).trim(), EXAM_REPO_MARKER), 'synthetic exam repo\n');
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
function bankEligibility(bank, runner, model, endpoint) {
  const tier = BANK_TIER[bank];
  if (!tier) throw new Error(`unknown qualification bank: ${bank}`);
  if (!isRestricted(runner, model, endpoint)) return { eligible: true, status: 'eligible', tier };
  const family = gate.familyOf(runner, model, endpoint);
  if (gate.tierAllowed(family, tier)) return { eligible: true, status: 'eligible', tier };
  return { eligible: false, status: 'not_eligible_cn', tier, family, reason: `bank ${bank} is ${tier}; ${family} takes T0 only` };
}

module.exports = { markExamRepo, EXAM_REPO_MARKER, isRestricted, needsCnBrief, makePlaceholderSource, precheckImplBrief, bankEligibility, BANK_TIER, PLACEHOLDER_MARKER, EXAM_LANE };
