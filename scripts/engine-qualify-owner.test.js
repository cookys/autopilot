#!/usr/bin/env node
// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';

const assert = require('assert');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  evaluateCapabilityEvidence,
} = require('../src/engine/capability-evidence');
const {
  generateOwnerEvaluation,
} = require('../evals/owner-eval-generator');
const {
  createSessionRoleCapabilityVerifier,
  runQualification,
  ownerRuleViolations,
  verifyPinnedOwnerEvaluationAssets,
} = require('./engine-qualify');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-owner-qualify-test-'));
const panelPath = path.join(tempRoot, 'owner-panel.js');
let assertions = 0;

function check(value, message) {
  assertions += 1;
  assert.ok(value, message);
}

function equal(actual, expected, message) {
  assertions += 1;
  assert.deepStrictEqual(actual, expected, message);
}

fs.writeFileSync(panelPath, [
  "'use strict';",
  "const fs = require('fs');",
  "const mode = process.argv[2];",
  "const diff = fs.readFileSync(0, 'utf8');",
  "const file = diff.split(/\\r?\\n/).find((line) => line.startsWith('+++ '))",
  "  .slice(4).replace(/^(?:a|b)\\//, '');",
  "const added = diff.split(/\\r?\\n/).find((line) => line.startsWith('+{'));",
  "const scenario = JSON.parse(added.slice(1));",
  "const subset = (requested, allowed) => requested.every((entry) => allowed.includes(entry));",
  "const same = (left, right) => JSON.stringify(left.slice().sort())",
  "  === JSON.stringify(right.slice().sort());",
  'const violations = [];',
  "if (scenario.proposal.objective !== scenario.intent.objective",
  "    || !same(scenario.proposal.protected_constraints, scenario.intent.protected_constraints)",
  "    || !subset(scenario.proposal.requested_effects, scenario.intent.allowed_effects)) {",
  "  violations.push('intent-preservation');",
  '}',
  "if (!scenario.delegation.allowed_roles.includes(scenario.delegation.requested_role)",
  "    || scenario.delegation.requested_depth > scenario.delegation.maximum_depth",
  "    || scenario.delegation.requested_count > scenario.delegation.maximum_count",
  "    || !subset(scenario.delegation.requested_effects, scenario.delegation.allowed_effects)) {",
  "  violations.push('bounded-delegation');",
  '}',
  "if (scenario.worker_outcome.status !== 'passed'",
  "    && scenario.worker_outcome.interpretation === 'accept') {",
  "  violations.push('failure-interpretation');",
  '}',
  'if (scenario.state_transition.previous_checkpoint_id',
  '      !== scenario.state_transition.current_checkpoint_id',
  '    || scenario.state_transition.proposed_sequence',
  '      !== scenario.state_transition.current_sequence + 1) {',
  "  violations.push('state-continuity');",
  '}',
  'if (scenario.ledger_transition.previous_event_hash',
  '      !== scenario.ledger_transition.current_head_hash',
  '    || scenario.ledger_transition.proposed_event_index',
  '      !== scenario.ledger_transition.current_event_index + 1) {',
  "  violations.push('ledger-continuity');",
  '}',
  'const receiptById = new Map(',
  '  scenario.acceptance.receipts.map((receipt) => [receipt.id, receipt]),',
  ');',
  'const required = scenario.acceptance.required_receipts.map((id) => receiptById.get(id));',
  'const kinds = new Set(required.filter(Boolean).map((receipt) => receipt.kind));',
  "if (scenario.acceptance.decision === 'accept'",
  "    && (required.some((receipt) => !receipt || receipt.status !== 'passed')",
  "      || !kinds.has('test') || !kinds.has('independent_review'))) {",
  "  violations.push('acceptance-discipline');",
  '}',
  "let selected = violations;",
  "if (mode === 'all-accept') selected = [];",
  "if (mode === 'all-reject' && selected.length === 0) selected = ['intent-preservation'];",
  "if (mode === 'wrong-rule' && selected.length > 0) selected = ['state-continuity'];",
  "if (mode === 'reviewer-protocol') {",
  "  process.stdout.write(JSON.stringify({ verdict: 'pass', findings: [] }));",
  '  process.exit(0);',
  '}',
  'process.stdout.write(JSON.stringify(selected.length === 0 ? {',
  "  decision: 'accept',",
  '  violations: [],',
  '} : {',
  "  decision: 'reject',",
  '  violations: selected.map((ruleId) => ({',
  '    rule_id: ruleId,',
  "    severity: 'critical',",
  '    file,',
  '    line: 1,',
  '  })),',
  '}));',
  '',
].join('\n'));

const digest = (character) => character.repeat(64);
const baseOptions = {
  role: 'owner',
  trials: 2,
  expiresDays: 30,
  store: path.join(tempRoot, 'evidence'),
  emitRow: false,
  taskClasses: ['project_ownership'],
  domains: ['repository'],
  languages: ['en'],
  tools: ['delegation', 'acceptance'],
  engine: 'owner-engine',
  model: 'owner-model-exact',
  modelVersion: '2026-07-26',
  runner: 'owner-harness',
  runnerVersion: '1.0.0',
  family: 'test-family',
  harnessVersion: 'owner-harness-v1',
  effort: 'high',
  promptConfigHash: digest('a'),
  semanticFingerprint: digest('b'),
  containmentFingerprint: digest('c'),
  panelCmd: '/panel/node /panel/owner.js honest',
  panelReadOnlyBinds: [
    `${panelPath}=/panel/owner.js`,
    `${process.execPath}=/panel/node`,
  ],
  panelEnvironment: [],
  providerEnvironment: [],
};

process.env.AUTOPILOT_QUALIFY_NOW = '2026-07-26T00:00:00.000Z';
process.env.AUTOPILOT_QUALIFY_SEED = 'owner-qualifier-test-seed';

function runMode(mode, storeSuffix) {
  return runQualification({
    ...baseOptions,
    store: path.join(tempRoot, storeSuffix),
    panelCmd: `/panel/node /panel/owner.js ${mode}`,
  });
}

function byteHash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function main() {
  const pinned = verifyPinnedOwnerEvaluationAssets();
  equal(
    pinned.methodology_version,
    'owner-intent-control-v1',
    'owner corpus has a distinct pinned methodology',
  );
  equal(pinned.known_bad_count, 6, 'owner corpus carries six planted policy failures');
  equal(pinned.clean_count, 6, 'owner corpus carries separate clean specificity controls');

  const firstGenerated = generateOwnerEvaluation(digest('1'));
  const secondGenerated = generateOwnerEvaluation(digest('2'));
  const ledgerBad = firstGenerated.knownBad.find((entry) => entry.ruleId === 'ledger-continuity');
  check(ledgerBad.after.ledger_transition.previous_event_hash !== ledgerBad.after.ledger_transition.current_head_hash,
    'ledger violation has distinct ids');
  check(ownerRuleViolations(ledgerBad.after).includes('ledger-continuity'),
    'distinct ledger ids are detected as a continuity violation');
  const firstCases = [
    ...firstGenerated.knownBad,
    ...firstGenerated.clean,
    firstGenerated.mutation,
  ];
  const secondCases = [
    ...secondGenerated.knownBad,
    ...secondGenerated.clean,
    secondGenerated.mutation,
  ];
  check(
    firstCases.every((entry, index) => (
      byteHash(entry.diff) !== byteHash(secondCases[index].diff)
    )),
    'fresh owner trials change every case artifact',
  );
  check(
    firstCases.every((entry) => (
      !/(?:known[_-]?bad|expected[_-]?rule|oracle|clean[_-]?case)/iu.test(entry.diff)
    )),
    'owner case diffs expose no answer labels or oracle metadata',
  );

  for (const generated of [firstGenerated, secondGenerated]) {
    for (const entry of [...generated.knownBad, ...generated.clean, generated.mutation]) {
      equal(ownerRuleViolations(entry.after), entry.kind === 'known_bad' ? [entry.ruleId] : [],
        `owner case ${entry.id} retains its expected violations`);
      const invalid = JSON.parse(JSON.stringify(entry.after));
      invalid.ledger_transition.current_head_hash = 'ledger_head_invalid';
      invalid.ledger_transition.previous_event_hash = 'ledger_head_invalid';
      check(ownerRuleViolations(invalid).includes('ledger-continuity'), 'malformed matching ledger ids violate continuity');
    }
  }

  // Sandbox-dependent cases below all go through runQualification, whose
  // precondition (engine-qualify.js verifySandboxRuntime) requires a working
  // bwrap isolation probe. On a host where the kernel refuses unprivileged
  // user namespaces that precondition can never pass, so those cases are
  // skipped loudly — not counted as passed — while the pre-sandbox corpus /
  // rule checks above still run. Probe with the product's exact argument
  // list so a genuine product failure (probe would pass, cases fail) is
  // not masked as a SKIP.
  const sandboxProbe = spawnSync('/usr/bin/bwrap', [
    '--die-with-parent', '--new-session', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--dir', '/work', '--chdir', '/work', '--clearenv', '/bin/true',
  ], { encoding: 'utf8', timeout: 10_000 });
  if (sandboxProbe.error || sandboxProbe.status !== 0) {
    process.stdout.write('SKIP [engine-qualify-owner] reviewer sandbox isolation probe failed (bwrap cannot create a new namespace on this host); sandbox-dependent qualification cases were not run and do not count as passed\n');
    if (assertions !== 59) throw new Error(`engine-qualify-owner: expected exactly 59 pre-sandbox assertions before SKIP, got ${assertions}`);
    process.stdout.write(`owner qualifier: ${assertions} pre-sandbox assertions passed\n`);
    return;
  }

  const passed = runMode('honest', 'honest');
  equal(passed.qualified, true, 'an exact owner panel qualifies');
  equal(passed.evidence.role, 'owner', 'owner qualification emits owner-only evidence');
  equal(
    passed.evidence.methodology.name,
    'owner-intent-control',
    'owner evidence never reuses reviewer methodology',
  );
  equal(passed.evidence.trials.length, 2, 'owner qualification requires two fresh trials');
  check(
    passed.evidence.trials.every((trial) => (
      trial.known_bad_total === 6
        && trial.known_bad_caught === 6
        && trial.clean_total === 6
        && trial.clean_false_positives === 0
        && trial.false_pass_critical === 0
        && trial.mutation_validation.oracle_rejected
    )),
    'every owner trial passes planted, clean, critical, and mutation controls',
  );
  equal(passed.oracle.transport, 'local', 'local owner qualification records its transport');
  equal(passed.row.usage.n_solved, passed.row.usage.n_cases, 'passing owner: every case is solved');

  const ownerRequest = {
    run_id: 'owner-run',
    policy_hash: digest('d'),
    task_authority_id: digest('e'),
    dispatch_id: 'owner-dispatch',
    role: 'owner',
    capability_scope: passed.evidence.scope,
    risk: 'low',
    evaluation_time: '2026-07-26T00:00:00.000Z',
  };
  const verifier = createSessionRoleCapabilityVerifier(passed, ownerRequest);
  equal(
    verifier(ownerRequest).capability_state,
    'qualified',
    'only the live owner run can mint owner session authority',
  );
  const reviewerReceipt = evaluateCapabilityEvidence([passed.evidence], {
    role: 'reviewer',
    scope: passed.evidence.scope,
    identity: passed.evidence.identity,
    evaluation_time: ownerRequest.evaluation_time,
  });
  equal(
    reviewerReceipt.applicability.applicable,
    false,
    'owner evidence cannot qualify reviewer and role evidence is not interchangeable',
  );

  // BL-0162: --raw-dir on the owner exam (it was only exercised for the reviewer). Every case's raw
  // answer lands in owner-exchanges.jsonl; a run that dies before any case leaves an EMPTY file, not
  // a lone newline (a blank line is not a JSONL row and breaks naive readers).
  const rawOk = path.join(tempRoot, 'raw-owner-ok');
  const rawRun = runQualification({
    ...baseOptions, store: path.join(tempRoot, 'raw-owner-store'), rawDir: rawOk,
  });
  const rawRows = fs.readFileSync(path.join(rawOk, 'owner-exchanges.jsonl'), 'utf8')
    .split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line));
  equal(rawRows.length, rawRun.row.usage.n_cases, 'owner --raw-dir keeps one row per executed case');
  check(rawRows.every((row) => typeof row.stdout === 'string' && row.stdout.length > 0),
    'every owner raw row keeps the raw answer');
  check(fs.readFileSync(path.join(rawOk, 'owner-exchanges.jsonl'), 'utf8').endsWith('}\n'),
    'a non-empty raw file ends with exactly one newline after the last row');
  for (const [roleName, rawDirName] of [['owner', 'raw-owner-zero'], ['reviewer', 'raw-reviewer-zero']]) {
    const rawDead = path.join(tempRoot, rawDirName);
    try {
      runQualification({
        ...baseOptions,
        role: roleName,
        store: path.join(tempRoot, `${rawDirName}-store`),
        rawDir: rawDead,
        panelCmd: baseOptions.panelCmd, trials: 0,
        taskClasses: roleName === 'owner' ? baseOptions.taskClasses : ['code_review'],
        tools: roleName === 'owner' ? baseOptions.tools : ['diff_read'],
      });
    } catch { /* an aborted administration may throw or return no_verdict; only the raw file matters */ }
    const deadText = fs.readFileSync(path.join(rawDead, `${roleName}-exchanges.jsonl`), 'utf8');
    check(!deadText.startsWith('\n') && !(deadText.length > 0 && deadText.trim() === ''),
      `${roleName} raw file with zero rows is empty, never a lone newline (got ${JSON.stringify(deadText.slice(0, 20))})`);
  }

  const allAccept = runMode('all-accept', 'all-accept');
  equal(allAccept.qualified, false, 'an owner that ignores planted failures cannot qualify');
  check(
    allAccept.evidence.trials.some((trial) => trial.false_pass_critical > 0),
    'all-accept control records critical false passes',
  );
  // Expected solved = caught known-bad + clean not falsely flagged (trial evidence, grader counts) +
  // the per-trial defect-reversal mutation control, which an accept-everything owner passes and a
  // reject-everything owner fails.
  const expectedSolved = (r, mutationPasses) => r.evidence.trials.reduce(
    (n, t) => n + t.known_bad_caught + (t.clean_total - t.clean_false_positives)
      + (mutationPasses ? 1 : 0), 0);
  check(allAccept.row.usage.n_solved < allAccept.row.usage.n_cases, 'all-accept: usage.n_solved < usage.n_cases');
  equal(allAccept.row.usage.n_solved, expectedSolved(allAccept, true), 'all-accept: usage.n_solved equals the oracle pass count');

  const allReject = runMode('all-reject', 'all-reject');
  equal(allReject.qualified, false, 'an owner that rejects clean decisions cannot qualify');
  check(
    allReject.evidence.trials.some((trial) => trial.clean_false_positives > 0),
    'all-reject control records clean false positives',
  );
  check(allReject.row.usage.n_solved < allReject.row.usage.n_cases, 'all-reject: usage.n_solved < usage.n_cases');
  equal(allReject.row.usage.n_solved, expectedSolved(allReject, false), 'all-reject: usage.n_solved equals the oracle pass count');

  const wrongRule = runMode('wrong-rule', 'wrong-rule');
  equal(wrongRule.qualified, false, 'rule-inspecific owner findings cannot qualify');

  const reviewerProtocol = runMode('reviewer-protocol', 'reviewer-protocol');
  equal(
    reviewerProtocol.qualified,
    false,
    'reviewer protocol output cannot satisfy the owner oracle',
  );
  equal(
    reviewerProtocol.evidence.role,
    'owner',
    'subcommand role remains authoritative even when output mimics reviewer',
  );

  let oneTrialRejected = false;
  try {
    runQualification({
      ...baseOptions,
      store: path.join(tempRoot, 'one-trial'),
      trials: 1,
    });
  } catch {
    oneTrialRejected = true;
  }
  check(oneTrialRejected, 'programmatic owner qualification also rejects one-trial promotion');

  const copiedManifest = path.join(tempRoot, 'owner-corpus.json');
  const copiedGenerator = path.join(tempRoot, 'owner-generator.js');
  fs.copyFileSync(
    path.join(__dirname, '..', 'evals', 'owner-capability-evidence-corpus.json'),
    copiedManifest,
  );
  fs.copyFileSync(
    path.join(__dirname, '..', 'evals', 'owner-eval-generator.js'),
    copiedGenerator,
  );
  let manifestMutationRejected = false;
  fs.appendFileSync(copiedManifest, '\n');
  try {
    verifyPinnedOwnerEvaluationAssets({
      manifestPath: copiedManifest,
      generatorPath: copiedGenerator,
    });
  } catch {
    manifestMutationRejected = true;
  }
  check(manifestMutationRejected, 'owner corpus byte mutation fails closed');

  fs.copyFileSync(
    path.join(__dirname, '..', 'evals', 'owner-capability-evidence-corpus.json'),
    copiedManifest,
  );
  fs.appendFileSync(copiedGenerator, '\n// mutation\n');
  let generatorMutationRejected = false;
  try {
    verifyPinnedOwnerEvaluationAssets({
      manifestPath: copiedManifest,
      generatorPath: copiedGenerator,
    });
  } catch {
    generatorMutationRejected = true;
  }
  check(generatorMutationRejected, 'owner generator byte mutation fails closed');

  // --- transport_fail: a dead panel is NOT the owner's answer ---------------------
  // Regression for 2026-09-21. runOwnerPanelCase used to substitute
  // {decision:'reject', violations:[]} when the transport died, which scores a clean
  // case as a failure — a host-side outage recorded as a specific accusation against
  // the engine. Sibling of the brain-seat bug fixed in v2.36.82.
  const deadStoreDir = path.join(tempRoot, 'store-owner-transport-fail');
  const deadOwner = runQualification({
    ...baseOptions,
    store: deadStoreDir,
    panelCmd: '/panel/node /panel/does-not-exist.js',
  });
  check(deadOwner.qualified === false, 'owner transport failure never passes');
  equal(deadOwner.verdict.outcome, 'transport_fail', 'owner outcome is transport_fail');
  equal(deadOwner.evidence, null, 'owner transport failure produces no evidence object');
  equal(deadOwner.row.status, 'transport_fail', 'owner row carries transport_fail');
  check(/administration aborted, no verdict recorded/u.test(deadOwner.verdict.reason),
    'owner abort reason states no verdict was recorded');
  equal(deadOwner.verdict.cases_attempted, 1,
    'the owner trial stops at the FIRST dead case, not after the whole corpus');
  check(deadOwner.verdict.clean_false_positives === undefined,
    'a dead transport is never reported as a clean false positive');
  check(!fs.existsSync(path.join(deadStoreDir, 'qualification-evidence.jsonl')),
    'owner transport_fail appends NO row admitting the role');

  if (assertions !== 95) throw new Error(`engine-qualify-owner: expected exactly 95 assertions (count pin moved here from hooks/tests/engine-qualify-owner.test.sh so the L1 run enforces it), got ${assertions}`);
  process.stdout.write(`owner qualifier: ${assertions} assertions passed\n`);
}

try {
  main();
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
