#!/usr/bin/env node
// isolation-exempt: 資格考的考試沙箱會起 bwrap，隔離裡開不了第二層
'use strict';
require('./lib/test-git-env');
// engine-qualify implementer live rail vs the CN gate (PM ruling 01M8Z5F6PJD31GXF81ZDK7S99Z): for a restricted operator the rail
// must pre-check the wrapped synthetic brief, send that brief, and pass --exam / --source-repo / tier T0 to dispatch-hetero.
// A non-CN engine is untouched. A refused pre-check ends the administration with no verdict and never dispatches.
// Only the dispatcher is faked (records argv, the prompt file, the tier env, then exits as no_op).
// The bwrap probe is faked too (testBwrapPath, same seam as engine-qualify-impl-lanebusy /
// engine-qualify-glimmer-exam): implSandboxMode() is always 'bwrap', so verifyImplSandbox
// probes the real /usr/bin/bwrap, which fails on hosts whose kernel denies unprivileged
// user namespaces. The product fail-closed probe is correct; this test guards CN-gate
// argv/wrapping, not sandbox isolation, so it must not depend on host namespace policy.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runImplQualification } = require('./engine-qualify');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'impl-cn-test-'));
const fakeBwrap = path.join(tmp, 'fake-bwrap');
fs.writeFileSync(fakeBwrap, '#!/bin/sh\nexit 0\n');
fs.chmodSync(fakeBwrap, 0o755);
let passed = 0;
const check = (c, m) => { assert.ok(c, m); passed += 1; };
const rt = fs.mkdtempSync('/dev/shm/impl-cn-rt-');
const log = path.join(tmp, 'seen.jsonl');
const fake = path.join(tmp, 'disp.sh');
fs.writeFileSync(path.join(tmp, 'rec.js'), `
const fs = require('fs');
const a = process.argv.slice(2);
const pf = a[a.indexOf('--prompt-file') + 1];
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: a, prompt: fs.readFileSync(pf, 'utf8'), tier: process.env.AUTOPILOT_CN_WORK_TIER || null, cwdIsGit: fs.existsSync('.git'), marked: fs.existsSync('.git/cn-gate-exam-repo') }) + '\\n');
const branch = a[a.indexOf('--branch') + 1];
process.stdout.write(JSON.stringify({ status: 'no_op', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: null, files_changed: 0, worktree: null, error: null }) + '\\n');
`);
fs.writeFileSync(fake, `#!/usr/bin/env bash\nexec ${process.execPath} ${path.join(tmp, 'rec.js')} "$@"\n`);
fs.chmodSync(fake, 0o755);
const d = (c) => c.repeat(64);
const opts = (store, over) => ({
  role: 'implementer', trials: 2, expiresDays: 90, emitRow: false, store,
  taskClasses: ['bounded_implementation'], domains: ['repository'], languages: ['en'], tools: ['git_commit'],
  engine: 'e', model: 'MiniMax-M4', modelVersion: '2026-08-22', versionSource: 'operator-asserted',
  runner: 'cc-shim', runnerVersion: '1', family: 'minimax', harnessVersion: 'h', effort: 'high',
  promptConfigHash: d('a'), semanticFingerprint: d('b'), containmentFingerprint: d('c'),
  dispatchBin: fake, testBwrapPath: fakeBwrap, panelReadOnlyBinds: [], panelEnvironment: [], providerEnvironment: [], testTruncateAfterCases: 3,
  ...over,
});
const saved = { ...process.env };
const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
try {
  Object.assign(process.env, { XDG_RUNTIME_DIR: rt, AUTOPILOT_ENDPOINT_MINIMAX_URL: 'https://api.minimax.io/anthropic', AUTOPILOT_ENDPOINT_MINIMAX_TOKEN: 'synthetic-test-token' });
  delete process.env.AUTOPILOT_CN_WORK_TIER; delete process.env.AUTOPILOT_TEST_CN_GATE_OFF;

  // restricted operator: wrapped brief, --exam, placeholder --source-repo, tier T0 in the child env, brief gate-clean.
  const cnRun = runImplQualification(opts(fs.mkdtempSync(path.join(tmp, 's1-')), { endpoint: 'minimax' }));
  const seen = lines();
  // MUST-FIX 2: the report carries the bank eligibility; SWE34 is not_eligible_cn for the restricted operator, synthetic is eligible.
  check(cnRun.bank_eligibility && cnRun.bank_eligibility.swe34.status === 'not_eligible_cn', 'run report: SWE34 is not_eligible_cn for MiniMax');
  check(cnRun.bank_eligibility.synthetic.status === 'eligible', 'run report: the synthetic bank is eligible for MiniMax');
  check(seen.length === 3, `three cases dispatched (got ${seen.length})`);
  check(seen.every((x) => x.argv.includes('--exam') && x.argv.includes('--source-repo')), 'dispatch gets --exam and --source-repo');
  check(seen.every((x) => x.prompt.startsWith('Brief-Class: clean-sandbox\n') && x.prompt.includes('# Implementation task')), 'the engine receives the wrapped brief with the case verbatim');
  check(seen.every((x) => x.tier === 'T0'), 'tier T0 reaches the dispatch env although the env is an allowlist');
  check(seen.every((x) => x.cwdIsGit && x.marked), 'the worker cwd stays the git exam repo (graded by git), marked synthetic');
  fs.unlinkSync(log);

  // negative control 1: a non-CN engine is untouched (no wrapper, no --exam, no tier).
  process.env.AUTOPILOT_ENDPOINT_EXAMLAN_URL = 'http://10.0.' + '0.7:8001'; process.env.AUTOPILOT_ENDPOINT_EXAMLAN_TOKEN = 'synthetic-test-token'; process.env.AUTOPILOT_ENDPOINT_EXAMLAN_TRANSPORT = 'plaintext-private';
  const plainRun = runImplQualification(opts(fs.mkdtempSync(path.join(tmp, 's2-')), { endpoint: 'examlan', model: 'fake-model', family: 'f' }));
  check(plainRun.bank_eligibility.swe34.status === 'eligible', 'run report: SWE34 stays eligible for a non-CN engine');
  const plain = lines();
  check(plain.length === 3 && plain.every((x) => !x.argv.includes('--exam') && !x.prompt.startsWith('Brief-Class:') && x.tier === null), 'non-CN engine: raw prompt, no exam flag, no tier');
  fs.unlinkSync(log);

  // negative control 2: when the real gate refuses (shingle cache unavailable without XDG_RUNTIME_DIR) nothing is dispatched and there is no verdict.
  delete process.env.XDG_RUNTIME_DIR;
  const refused = runImplQualification(opts(fs.mkdtempSync(path.join(tmp, 's3-')), { endpoint: 'minimax' }));
  check(lines().length === 0, 'a refused pre-check dispatches nothing');
  check(refused.qualified !== true, 'a refused pre-check never qualifies');
} finally {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved);
  fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(rt, { recursive: true, force: true });
}
console.log(`PASS [engine-qualify-impl-cn] ${passed} assertions`);
