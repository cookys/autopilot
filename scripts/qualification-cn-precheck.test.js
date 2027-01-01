#!/usr/bin/env node
'use strict';
require('./lib/test-tmp').isolateTmp('qcp-');
require('./lib/test-git-env');
// Implementer exam path vs the Chinese-cloud gate (PM ruling 01M8Z5F6PJD31GXF81ZDK7S99Z): before this change the live
// rail sent each synthetic case raw from a git exam repo, so a restricted operator (MiniMax) was refused
// (restricted_operator_not_public_source / private_workdir / shingle_source_missing) and no implementer exam could run.
// Now engine-qualify wraps the case, runs the real gate in an empty non-git dir (exam flag, tier T0, placeholder source),
// and dispatch-hetero --exam re-runs the same gate from an empty dir. Nothing is loosened; the negative controls below
// show the refusals that must remain.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const gate = require('./lib/cn-model-dispatch-gate');
const pc = require('./lib/qualification-cn-precheck');
const { wrapCleanSandbox } = require('./lib/cn-clean-sandbox-brief');
const implGenerator = require('../evals/impl-eval-generator');

let passed = 0;
const throws = (f) => { try { f(); return false; } catch (_) { return true; } };
const check = (c, m) => { assert.ok(c, m); passed += 1; };

const MM = { runner: 'cc-shim', model: 'MiniMax-M4', endpoint: 'https://api.minimax.io/anthropic' };
// writableTmp: some dispatch sandboxes mount /tmp read-only; try TMPDIR, then /dev/shm (this
// test's rt already lives there), then a worktree-sibling scratch dir. Test-infra only.
const writableTmp = (prefix) => {
  // Order matters: the dispatch rail's --exam parent helper rejects tmpfs (/dev/shm) and .git
  // ancestors (.scratch inside this worktree), so the seat's evidence dir — real fs, outside
  // every git tree, present only under a dispatch sandbox — comes before those fallbacks.
  for (const base of [process.env.TMPDIR, os.tmpdir(), process.env.AUTOPILOT_EVIDENCE_NOTES && path.dirname(process.env.AUTOPILOT_EVIDENCE_NOTES), '/dev/shm', path.join(__dirname, '..', '.scratch')]) {
    try { fs.mkdirSync(base, { recursive: true }); return fs.realpathSync(fs.mkdtempSync(path.join(base, prefix))); } catch (_) { /* next base */ }
  }
  throw new Error('no writable scratch base');
};
// The acceptance command deliberately unsets the caller's TMPDIR; this test defines its own
// writable one — precheckImplBrief materializes its gate dir under os.tmpdir() in-process.
process.env.TMPDIR = writableTmp('qcn-child-');
const rt = fs.mkdtempSync('/dev/shm/qcn-test-rt-');
const root = writableTmp('qcn-test-');
const saved = { ...process.env };
try {
  Object.assign(process.env, { XDG_RUNTIME_DIR: rt });
  delete process.env.AUTOPILOT_TEST_CN_GATE_OFF; delete process.env.AUTOPILOT_CN_WORK_TIER;
  const admin = implGenerator.generateAdministration({ adminSeed: 'qcn-seed', oracleKey: 'qcn-oracle' });
  const cases = admin.trials.flatMap((t) => t.cases);
  const placeholder = pc.makePlaceholderSource(root);
  const pre = (promptText, extra = {}) => pc.precheckImplBrief({ ...MM, promptText, sourceRepo: placeholder, ...extra });

  // (1) every synthetic implementer case passes the pre-check with the exam / T0 inputs.
  const refused = cases.filter((c) => !pre(c.prompt_text).allowed).map((c) => c.template_id);
  check(cases.length >= 20 && refused.length === 0, `all ${cases.length} implementer case briefs pass the pre-check (refused: ${refused.join(',')})`);
  check(pre(cases[0].prompt_text).brief.startsWith('Brief-Class: clean-sandbox\n') && pre(cases[0].prompt_text).brief.includes('SCOPE: You may create or modify ONLY these paths'), 'the wrapped brief carries the case body verbatim');
  check(cases.some((c) => c.prompt_text.includes(' / ')) && pre(cases.find((c) => c.prompt_text.includes(' / ')).prompt_text).brief.includes('(count divided by seconds)'), 'a lone slash (division) is rewritten in the outgoing brief only');
  check(pc.precheckImplBrief({ runner: 'codex', model: 'gpt-6', endpoint: '', promptText: 'x', sourceRepo: '' }).brief === 'x', 'a non-CN engine gets the case unchanged and is not pre-checked');

  // dispatch-hetero's data-class lane gate reads the brief head: with the exam lane the engine passes, without any lane it is refused.
  const lanePolicy = (file) => spawnSync('node', [path.join(__dirname, 'lib', 'data-class-policy.js'), 'check-lane', '--prompt-file', file, '--engine', MM.model, '--endpoint', 'minimax'], { encoding: 'utf8' });
  const laneFile = path.join(root, 'lane.md'); fs.writeFileSync(laneFile, pre(cases[0].prompt_text).brief);
  check(lanePolicy(laneFile).status === 0, 'the wrapped brief passes the data-class lane gate (lane header in the head 20 lines)');
  fs.writeFileSync(laneFile, wrapCleanSandbox(cases[0].prompt_text, 'implementer'));
  check(lanePolicy(laneFile).status !== 0, 'negative control: a brief with no lane is private and refused for a Chinese cloud engine');

  check(pc.needsCnBrief(MM.runner, MM.model, MM.endpoint, { XDG_RUNTIME_DIR: rt }) === true, 'a restricted cloud operator needs the pre-checked brief');
  check(pc.needsCnBrief('cc-shim', 'MiniMax-M4', 'qwen_local', { XDG_RUNTIME_DIR: rt, AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL: 'https://127.0.0.1:8443/v1' }) === false, 'a local name on a loopback host is allowed and keeps the raw case');
  check(pc.needsCnBrief('cc-shim', 'MiniMax-M4', 'https://127.0.0.1:8443/v1', { XDG_RUNTIME_DIR: rt }) === true, 'negative control: a raw loopback URL for a cloud CN family is not treated as local');
  check(pc.needsCnBrief('codex', 'gpt-6', '', { XDG_RUNTIME_DIR: rt }) === false, 'a non-CN engine keeps its raw case');

  // (2) negative control: the same wrapped brief WITHOUT the exam flag / tier is still refused by the real gate.
  const briefDir = fs.mkdtempSync(path.join(root, 'brief-')); const briefFile = path.join(briefDir, 'brief.md');
  fs.writeFileSync(briefFile, wrapCleanSandbox(cases[0].prompt_text, 'implementer'));
  const g = (o) => gate.check({ ...MM, cwd: briefDir, files: [briefFile], sourceRepo: placeholder, env: { XDG_RUNTIME_DIR: rt }, ...o });
  check(g({ tier: 'T0', exam: true }).allowed === true, 'baseline: exam + T0 passes');
  check(g({ tier: 'T0' }).cls === 'restricted_operator_placeholder_source', 'no exam flag: placeholder source refused');
  check(g({ exam: true }).cls === 'restricted_operator_not_public_source', 'no tier: refused as not public source');
  check(g({ tier: 'T1', exam: true }).cls === 'restricted_operator_not_public_source', 'MiniMax takes T0 only, T1 refused');
  check(g({ tier: 'T0', exam: true, sourceRepo: undefined }).cls === 'restricted_operator_shingle_source_missing', 'no source repo: refused');
  const gitCwd = fs.mkdtempSync(path.join(root, 'gitcwd-')); execFileSync('git', ['init', '-q', gitCwd]); fs.copyFileSync(briefFile, path.join(gitCwd, 'brief.md'));
  check(g({ tier: 'T0', exam: true, cwd: gitCwd, files: [path.join(gitCwd, 'brief.md')] }).cls === 'restricted_operator_private_workdir', 'a git working directory is still refused by the gate itself');

  // pre-fix call shape: the raw case text (no wrapper) from the exam git repo, no tier, no exam flag.
  const rawDir = fs.mkdtempSync(path.join(root, 'raw-')); const rawFile = path.join(rawDir, 'raw.txt'); fs.writeFileSync(rawFile, cases[0].prompt_text);
  check(g({ files: [rawFile], cwd: rawDir }).allowed === false && g({ files: [rawFile], cwd: rawDir, tier: 'T0', exam: true }).cls === 'restricted_operator_brief_template', 'negative control: the raw, unwrapped case is refused');

  // (3) a private marker or a non-synthetic source still fails.
  const priv = pre(cases[0].prompt_text + '\nsee /home/' + 'someone/projects/x and host <host>.internal');
  check(!priv.allowed && /restricted_operator_brief_(scan|template)/.test(priv.line), `private content in the brief is refused (${priv.line})`);
  const realSrc = fs.mkdtempSync(path.join(root, 'real-src-')); execFileSync('git', ['init', '-q', realSrc]);
  fs.writeFileSync(path.join(realSrc, 'core.md'), 'unrelated notes about something else entirely\n'); execFileSync('git', ['-C', realSrc, 'add', 'core.md']);
  check(g({ tier: 'T0', exam: true, requirePlaceholder: true, sourceRepo: realSrc }).cls === 'restricted_operator_exam_real_source', 'requirePlaceholder refuses a real source repo');
  check(g({ tier: 'T0', exam: true, requirePlaceholder: true }).allowed === true, 'requirePlaceholder takes the placeholder source');
  const cli = (args) => spawnSync('node', [path.join(__dirname, 'lib', 'cn-model-dispatch-gate.js'), 'check', '--runner', MM.runner, '--model', MM.model, '--endpoint', MM.endpoint, '--cwd', briefDir, '--prompt-file', briefFile, ...args], { env: { ...process.env, AUTOPILOT_CN_WORK_TIER: 'T0' }, encoding: 'utf8' });
  check(cli(['--source-repo', placeholder, '--exam', '--require-placeholder']).status === 0, 'CLI: exam + placeholder passes (what dispatch-hetero --exam runs)');
  check(cli(['--source-repo', realSrc, '--exam', '--require-placeholder']).status === 2, 'CLI: exam with a real source repo is refused');
  check(cli(['--source-repo', placeholder]).status === 2, 'CLI: no exam flag is refused');

  // dispatch-hetero itself: the two refusals that must stay (these stop before any worker launches). The accepting run starts
  // a worker, so it is covered by engine-qualify-impl-cn.test.js (argv) and the live probe, not here.
  const examRepo = path.join(root, 'exam-repo'); implGenerator.materializeExamRepo(cases[0], examRepo);
  const briefPath = path.join(root, 'dh-brief.md'); fs.writeFileSync(briefPath, pre(cases[0].prompt_text).brief);
  // AUTOPILOT_LOCAL_SANDBOX_PARENT: sandboxed hosts with a read-only /tmp (the XDG_RUNTIME_DIR
  // above sits under /dev/shm, which the parent helper masks) need a writable exam gate parent
  // named explicitly; env-only accommodation, every assertion below unchanged.
  const sandboxParent = writableTmp('qcn-sbx-parent-');
  const dh = (src, ...flags) => {
    const r = spawnSync('bash', [path.join(__dirname, 'dispatch-hetero.sh'), '--branch', cases[0].branch, '--prompt-file', briefPath, '--runner', 'cc-shim', '--model', MM.model, '--endpoint', 'minimax', '--base', 'HEAD', '--timeout', '5', '--scaffold-tier', 'off', '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output', '--source-repo', src, ...flags],
      { cwd: examRepo, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, XDG_RUNTIME_DIR: rt, AUTOPILOT_LOCAL_SANDBOX_PARENT: sandboxParent, AUTOPILOT_CN_WORK_TIER: 'T0', AUTOPILOT_ACCOUNTS_DIR: path.join(root, 'accounts'), AUTOPILOT_DISPATCH_ROLE: 'engine-qualify', DISPATCH_QUIET: '1', FLEET_ADDRESS: 'testns/build/lane--claude', AUTOPILOT_ENDPOINT_MINIMAX_URL: MM.endpoint, AUTOPILOT_ENDPOINT_MINIMAX_TOKEN: 'synthetic-test-token' } });
    return String(r.stdout) + String(r.stderr);
  };
  // reviewer finding: --exam from a real checkout (git repo without the exam marker) must not pass, even with a placeholder source.
  check(/restricted_operator_exam_real_workdir/.test(dh(placeholder, '--exam')), 'negative control: --exam from an unmarked git repo is refused');
  // MUST-FIX 1 (codex review): the marker is a digest of the freshly built synthetic corpus, not a bare file.
  const gitdirOf = (d) => execFileSync('git', ['-C', d, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(gitdirOf(examRepo), 'cn-gate-exam-repo'), 'synthetic exam repo\n');
  check(/restricted_operator_exam_real_workdir/.test(dh(placeholder, '--exam')), 'negative control: a hand-made marker (old text, no digest) is refused');
  fs.writeFileSync(path.join(gitdirOf(examRepo), 'cn-gate-exam-repo'), '');
  check(/restricted_operator_exam_real_workdir/.test(dh(placeholder, '--exam')), 'negative control: an empty marker is refused');
  const privRepo = path.join(root, 'priv-repo'); fs.mkdirSync(privRepo); execFileSync('git', ['init', '-q', privRepo]);
  for (const n of ['one', 'two']) { fs.writeFileSync(path.join(privRepo, `${n}.txt`), `${n}\n`); execFileSync('git', ['-C', privRepo, 'add', '-A']); execFileSync('git', ['-C', privRepo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', n]); }
  check(throws(() => pc.markExamRepo(privRepo)), 'negative control: markExamRepo refuses a multi-commit private checkout');
  fs.writeFileSync(path.join(gitdirOf(privRepo), 'cn-gate-exam-repo'), fs.readFileSync(path.join(gitdirOf(examRepo), 'cn-gate-exam-repo')));
  check(pc.verifyExamRepo(privRepo).ok === false, 'negative control: a marker copied onto a private checkout does not verify');
  pc.markExamRepo(examRepo);
  check(pc.verifyExamRepo(examRepo).ok === true, 'a freshly marked synthetic repo verifies');
  fs.writeFileSync(path.join(examRepo, 'secret.txt'), 'private file added after marking\n');
  check(pc.verifyExamRepo(examRepo).ok === false, 'negative control: an untracked file added after marking invalidates it');
  fs.unlinkSync(path.join(examRepo, 'secret.txt'));
  check(pc.verifyExamRepo(examRepo).ok === true, 'removing the extra file restores it');
  check(!/exam_real_workdir/.test(dh(realSrc, '--exam')), 'a marked exam repo passes the workdir binding (source check still decides)');
  check(/雲端停派|restricted_operator_private_workdir/.test(dh(placeholder)), 'negative control: dispatch-hetero without --exam is still refused from the git exam repo (cloud-stop fires first for the stopped MiniMax seat)');
  check(/雲端停派|restricted_operator_exam_real_source/.test(dh(realSrc, '--exam')), 'negative control: dispatch-hetero --exam with a real source repo is refused (cloud-stop fires first for the stopped MiniMax seat)');

  // (4) SWE34 private originals stay closed. A de-identified pack is T1 and opens only after a clean leak-scan.
  const sw = pc.bankEligibility('swe34', MM.runner, MM.model, MM.endpoint);
  check(sw.eligible === false && sw.status === 'not_eligible_cn' && sw.tier === 'T1', 'SWE34 private original for MiniMax is not_eligible_cn');
  check(pc.bankEligibility('synthetic', MM.runner, MM.model, MM.endpoint).eligible === true, 'the synthetic bank (T0) is eligible for MiniMax');
  check(pc.bankEligibility('swe34', 'cc-shim', 'kimi-k3', 'https://api.moonshot.cn/v1').status === 'not_eligible_cn', 'SWE34 private original is not_eligible_cn for a T1 restricted operator');
  check(pc.bankEligibility('swe34', 'codex', 'gpt-6', '').eligible === true, 'SWE34 stays eligible for a non-CN engine');
  check(pc.bankEligibility('swe34', 'codex', 'gpt-6', '').status === 'eligible', 'a non-CN engine is eligible');

  const kimi = ['cc-shim', 'kimi-k3', 'https://api.moonshot.cn/v1'];
  const pack = path.join(root, 'swe34-pack');
  fs.mkdirSync(pack);
  fs.writeFileSync(path.join(pack, 'clean-item.md'), 'increment the counter and return the new total\n');
  const homeLeak = ['', 'home', 'someone', 'notes'].join('/');
  fs.writeFileSync(path.join(pack, 'leaky-item.md'), `read the note at ${homeLeak}\n`);
  const before = pc.leakAudits.length;
  const clean = pc.bankEligibility('swe34', ...kimi, { deidentified: true, packPath: pack, item: 'clean-item.md' });
  check(clean.eligible === true && clean.status === 'eligible' && clean.tier === 'T1', 'de-identified SWE34 item with a clean leak-scan is eligible for a T1 operator');
  const dirty = pc.bankEligibility('swe34', ...kimi, { deidentified: true, packPath: pack, item: 'leaky-item.md' });
  check(dirty.eligible === false && dirty.status === 'not_eligible_cn' && /home_path/.test(dirty.reason), 'a leak-scan hit keeps that SWE34 item not_eligible_cn');
  check(pc.leakAudits.length === before + 1 && pc.leakAudits[pc.leakAudits.length - 1].item === 'leaky-item.md' && pc.leakAudits[pc.leakAudits.length - 1].categories.includes('home_path'), 'a leak-scan hit writes one audit record naming the category');
  const mmClean = pc.bankEligibility('swe34', MM.runner, MM.model, MM.endpoint, { deidentified: true, packPath: pack, item: 'clean-item.md' });
  check(mmClean.eligible === false && mmClean.status === 'not_eligible_cn' && /T0 only/.test(mmClean.reason), 'MiniMax still refuses a clean T1 SWE34 pack');
  const emptyPack = path.join(root, 'swe34-empty');
  fs.mkdirSync(emptyPack);
  const empty = pc.bankEligibility('swe34', ...kimi, { deidentified: true, packPath: emptyPack });
  check(empty.eligible === false && empty.status === 'not_eligible_cn' && /empty/.test(empty.reason), 'an empty de-identified pack scans nothing and stays not_eligible_cn');
  const nestedPack = path.join(root, 'swe34-nested');
  fs.mkdirSync(path.join(nestedPack, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(nestedPack, 'sub', 'a.md'), `see ${homeLeak}\n`);
  const nested = pc.bankEligibility('swe34', ...kimi, { deidentified: true, packPath: nestedPack });
  check(nested.eligible === false && /home_path/.test(nested.reason), 'a leak inside a nested pack directory is found, not skipped');
  const untouched = pc.bankEligibility('swe34', 'codex', 'gpt-6', '', { deidentified: true, packPath: pack, item: 'leaky-item.md' });
  check(untouched.eligible === true && untouched.status === 'eligible' && pc.leakAudits.length === before + 2, 'a non-restricted operator is eligible and writes no audit');
} finally {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(rt, { recursive: true, force: true });
}
console.log(`PASS [qualification-cn-precheck] ${passed} assertions`);
