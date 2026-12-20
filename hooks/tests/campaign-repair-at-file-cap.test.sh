# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# campaign repair at the changed-file cap: usage.changed_files is the CUMULATIVE DISTINCT path set
# vs the campaign base (SET, never summed), and the reducer's ceiling is `usage > max`. A campaign
# whose first pass touched every scope path (usage == max) therefore keeps usage at max through a
# repair confined to the same paths, yet the pre-spend checks blocked at `usage >= max`, so a
# repair/disposition resume was unreachable (2nd occurrence; first: CHANGELOG "changed_files 13 >=
# max_changed_files 13"). Repair-type resumes now block pre-spend only at `usage > max`; the first
# pass (PREPARED/IMPLEMENTING), churn, wall and the write-time ceiling are unchanged.
#
# Stages: A pure eligibility table (cli.js) incl. the over-cap and first-pass negatives; B a REAL
# ledger parked in AWAITING_DISPOSITION at the cap -> intake claims it, a repair confined to the
# counted paths completes at usage == cap, a repair adding a path beyond the cap is refused by the
# reducer (usage unchanged), usage never decreases; C cli/intake use ONE shared predicate;
# D the admission advisory (cap == output_paths with repairs allowed); E real sealed contract through
# runCampaignIntake plus the stderr rendering; F cli.js vs campaign-intake.js side by side per phase
# (BOUNDARY_REJECTED / REVIEWING / AWAITING_DISPOSITION / AWAITING_CONVERGENCE_ADJUDICATION, recorded
# calls to the shared predicate + verdict).
# RED at 7a239e565caaa42b96dc9c4534f9563f5966c16a (new suite, unmodified src), 22 failed / 13 passed:
#   FAIL AWAITING_DISPOSITION at the cap is resumable: 'a_AWAITING_DISPOSITION_at_cap=resumable' not found
#   FAIL real AWAITING_DISPOSITION at the cap is cli-resumable: 'b_cli_eligibility=resumable' not found
#   FAIL intake admits the disposition resume at the cap: 'b_intake_status=claimed' not found (rejected campaign_file_budget_exhausted)
#   FAIL one shared pre-spend predicate is exported: 'c_helper_exported=true' not found
#   FAIL advisory fires when cap == output_paths and repairs are allowed: 'd_cap_equals_paths_repairs=...' not found
# Mutation: helper reverted to `used >= max` for every phase -> 14 FAIL (all of (a), the real-ledger intake and repair stages).
# Stage G (real CLI, advisory on stderr) mutation: bin/autopilot.js advisory write moved to stdout -> RED, 4 fail (G rows only).
# Stage F mutations (each applied alone, then restored; all restored = green, 54 assertions):
#   M1 cli.js: `repair: false,` added to the predicate call -> RED, 11 fail (only the four repair-phase AT-cap rows, a_disposition_churn_cap, a_disposition_wall_exhausted, b_cli_eligibility, f_AWAITING_DISPOSITION_blocked and the BOUNDARY_REJECTED / AWAITING_DISPOSITION / AWAITING_CONVERGENCE_ADJUDICATION parity rows; below/over-cap rows and f_AWAITING_CONVERGENCE_ADJUDICATION_blocked stay green)
#   M2 campaign-intake.js: predicate replaced by inline `usage >= max` -> RED, 11 fail (b_intake_status=claimed, repair lifecycle b_*, c_intake_uses_helper, f_BOUNDARY_REJECTED/AWAITING_DISPOSITION parity, intake-reached-predicate)
#   M3 cli.js: `!reviewingResumable && ` removed -> RED, 1 fail (f_REVIEWING parity: cli now calls the predicate, intake does not)
#   M4 cli.js: predicate negated -> RED, 22 fail (every a_* row of the four repair phases plus PREPARED, a_disposition_churn_cap/wall_exhausted, b_cli_eligibility, f_* blocked/parity; a_IMPLEMENTING_at_cap stays green because IMPLEMENTING exits before the predicate)
TEST_NAME="campaign-repair-at-file-cap"
. "$(dirname "$0")/lib.sh"
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true

OUT="$(node - "$REPO_ROOT" "$TEST_TMP" <<'NODE'
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const [root, testTmp] = process.argv.slice(2);
// Stage F recorder: wraps the shared pre-spend predicate BEFORE cli.js / campaign-intake.js load (both
// destructure it at require time), so every call either side makes is captured with its arguments.
const iccShared = require(path.join(root, 'src', 'engine', 'implementation-campaign'));
const realPreSpend = iccShared.changedFilesPreSpendBlocked;
const preSpendCalls = [];
iccShared.changedFilesPreSpendBlocked = (a) => {
  const r = realPreSpend(a);
  preSpendCalls.push(`${a.phase}:${a.usage && a.usage.changed_files}/${a.limits && a.limits.max_changed_files}:repair=${a.repair}->${r}`);
  return r;
};
const { AutopilotEngine } = require(path.join(root, 'src', 'engine'));
const icc = require(path.join(root, 'src', 'engine', 'implementation-campaign'));
const intake = require(path.join(root, 'src', 'engine', 'campaign-intake'));
const campaignCli = require(path.join(root, 'src', 'campaign', 'cli'));
const {
  campaignLedgerContract,
  openCampaignLedger,
} = require(path.join(root, 'hooks', 'tests', 'lib', 'implementation-campaign-ledger-fixture'));

// ---- A. eligibility table (pure) -------------------------------------------------
const digest = icc.canonicalDigest({ fixture: 'a' });
const review = { kind: 'product_review', digest };
const state = {
  phase: 'AWAITING_DISPOSITION',
  live_lease: null,
  started_at: '2026-07-26T00:00:00.000Z',
  usage: { changed_files: 0, churn: 0 },
  limits: { max_changed_files: 4, max_churn: 8, max_wall_seconds: 120 },
  awaiting_disposition: { findings_digest: digest },
  last_output_artifact_digest: icc.canonicalDigest(review),
};
const gitCandidate = { kind: 'git_candidate', commit: 'a'.repeat(40) };
const baseProj = {
  state, latest_lease: { state: 'dead' }, candidate_reference: gitCandidate,
  last_artifact_reference: review,
};
const at = (phase, files, extra = {}) => ({
  ...baseProj, ...extra,
  state: { ...state, ...(extra.state || {}), phase, usage: { changed_files: files, churn: 0 } },
});
const code = (p) => campaignCli.campaignResumeEligibility(p, '2026-07-26T00:00:01.000Z')
  .reason_code || 'resumable';
for (const phase of ['AWAITING_DISPOSITION', 'BOUNDARY_REJECTED', 'VERTICAL_VERIFICATION', 'ADJUDICATING']) {
  console.log(`a_${phase}_at_cap=${code(at(phase, 4))}`);
  console.log(`a_${phase}_below_cap=${code(at(phase, 3))}`);
  console.log(`a_${phase}_over_cap=${code(at(phase, 5))}`);
}
console.log(`a_PREPARED_at_cap=${code(at('PREPARED', 4))}`);
console.log(`a_PREPARED_below_cap=${code(at('PREPARED', 3))}`);
console.log(`a_IMPLEMENTING_at_cap=${code(at('IMPLEMENTING', 4))}`);
console.log(`a_boundary_unbound_churn_cap=${code({
  ...at('BOUNDARY_REJECTED', 4), candidate_reference: null, state: { ...at('BOUNDARY_REJECTED', 4).state, usage: { changed_files: 4, churn: 8 } },
})}`);
console.log(`a_boundary_git_candidate_churn_cap=${code({
  ...at('BOUNDARY_REJECTED', 4), state: { ...at('BOUNDARY_REJECTED', 4).state, usage: { changed_files: 4, churn: 8 } },
})}`);
console.log(`a_vertical_churn_cap=${code({
  ...at('VERTICAL_VERIFICATION', 4), state: { ...at('VERTICAL_VERIFICATION', 4).state, usage: { changed_files: 4, churn: 8 } },
})}`);
console.log(`a_disposition_churn_cap=${code({
  ...at('AWAITING_DISPOSITION', 4), state: { ...at('AWAITING_DISPOSITION', 4).state, usage: { changed_files: 4, churn: 8 } },
})}`);
console.log(`a_disposition_wall_exhausted=${campaignCli.campaignResumeEligibility(
  at('AWAITING_DISPOSITION', 4), '2026-07-26T01:00:00.000Z').reason_code}`);

// ---- shared fixture -----------------------------------------------------------------
const seats = [
  { role: 'qc', runner: 'cc-shim', model: 'claude-opus-4-6', effort: 'high', endpoint: null, family: 'anthropic' },
  { role: 'qc', runner: 'cc-shim', model: 'gpt-5.4', effort: 'high', endpoint: null, family: 'openai' },
  { role: 'qc', runner: 'cc-shim', model: 'glm-4.7', effort: 'high', endpoint: null, family: 'zai' },
];
const roster = {
  reviewer_engine: seats[0].model, reviewer_effort: 'high', reviewer_runner: 'cc-shim',
  reviewer_qualified: true, implementer_engine: 'fixture-implementer',
  implementer_effort: 'high', implementer_runner: 'fixture',
  loop_max_rounds: 3, loop_convergence_verdict: 'SHIP-AS-IS', min_panel_size: 3,
  qc_panel_seats_complete: true, qc_panel_seats: seats, in_rail_review: 'panel',
  override_admitted_seats: ['qc_panel[0]', 'qc_panel[1]', 'qc_panel[2]'],
};
function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
// A real ledger whose campaign reaches REVIEWING through BOUNDARY_REJECTED (committed
// candidate bound) -> vertical_verified, exactly the reducer edge production uses.
function reviewingFixture(name, { usageFiles = null, churnFull = false } = {}) {
  const repo = path.join(testTmp, name, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', '<email>']);
  git(repo, ['config', 'user.name', 'Reviewing Resume']);
  fs.writeFileSync(path.join(repo, 'src', 'seed.txt'), `${name}\n`);
  fs.writeFileSync(path.join(repo, 'fixture.js'), 'process.exit(0);\n');
  // shadow-mode mission governance so the real campaign seal (used by the real intake) verifies
  const gov = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'owner-kernel-governance.json'), 'utf8'));
  gov.mission_convergence = {
    schema_version: 1, enforcement_mode: 'shadow', max_campaigns: 8, max_wall_seconds: 7200,
    max_tool_calls: 1000, max_engine_attempts: 100, max_external_wait_seconds: 600,
    max_canonical_changed_files: 100, max_output_bytes: 1000000, max_deliverables: 8,
    max_parallel: 3, max_batches: 4, max_graph_depth: 4, max_gate_attempts: 16, closure_ratio: 1,
    max_stagnant_campaigns: 2,
  };
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'owner-kernel-governance.json'), `${JSON.stringify(gov, null, 2)}\n`);
  git(repo, ['add', 'src/seed.txt', 'fixture.js', '.claude/owner-kernel-governance.json']);
  git(repo, ['commit', '-qm', 'fixture']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  const commonRaw = git(repo, ['rev-parse', '--git-common-dir']);
  const commonDir = fs.realpathSync(
    path.isAbsolute(commonRaw) ? commonRaw : path.join(repo, commonRaw),
  );
  const branch = `impl/${name}`;
  const contract = campaignLedgerContract({
    repoIdentity: `git-common-dir:${commonDir}`,
    ticket: `reviewing-resume-${name}`,
    baseSha,
    branch,
  });
  const contractPath = path.join(testTmp, name, 'campaign.json');
  const sealPath = path.join(testTmp, name, 'campaign.seal.json');
  const promptFile = path.join(testTmp, name, 'prompt.txt');
  // The real intake keys the campaign by sha256(contract file bytes); the ledger fixture keys
  // it by canonicalDigest(contract). Writing the canonical compact form makes them one identity.
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : (v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v));
  fs.writeFileSync(contractPath, JSON.stringify(canon(contract)));
  execFileSync(process.execPath, [
    path.join(root, 'scripts', 'implementation-campaign-check.js'),
    'seal', '--contract', contractPath, '--repo', repo, '--mission-mode', 'shadow', '--out', sealPath,
  ], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  fs.writeFileSync(promptFile, 'bounded implementation\n');
  const opened = openCampaignLedger({
    root, repo,
    ledger: path.join(commonDir, 'autopilot', 'implementation-campaign.jsonl'),
    contract, startedAt: '2026-08-30T00:00:00.000Z',
  });
  const worktree = path.join(testTmp, name, 'candidate');
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', branch, worktree, baseSha]);
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'src', 'out.txt'), 'x\n');
  execFileSync('git', ['-C', worktree, 'add', 'src/out.txt']);
  execFileSync('git', ['-C', worktree, 'commit', '-qm', 'candidate']);
  const candidate = git(worktree, ['rev-parse', 'HEAD']);
  const control = {
    ...opened.control, contract_path: contractPath, seal_path: sealPath,
    full_enforcement: false, shadow_axes: ['mission'], steps: [],
  };
  return {
    repo, base: baseSha, branch, candidate, worktree, contract, contractPath, sealPath,
    promptFile, control, ledger: opened.ledger, campaignId: opened.campaignId, commonDir,
    usageFiles, churnFull,
  };
}
function boundaryResult(fx) {
  return {
    status: 'boundary_rejected', runner: 'fixture', model: 'fixture-implementer',
    containment: 'plain', contained: true, branch: fx.branch, base: fx.base,
    commit: fx.candidate, files_changed: 1, insertions: 1, deletions: 0,
    worktree: fx.worktree, agent_log: null,
    run_id: `run-${fx.campaignId.slice(0, 8)}`, dispatch_id: `d-${fx.campaignId.slice(0, 8)}`,
    error: "boundary_rejected: changed path 'docs/leak.md' is outside sealed output surface",
    boundary: 'rejected', boundary_code: 'unauthorized_output_path',
    boundary_reason: "boundary_rejected: changed path 'docs/leak.md' is outside sealed output surface",
    candidate_ref: fx.candidate, possibly_effectful: true, mutation_failed: false,
    unknown_status: false, dispatcher_called: true, model_calls: 1, mutation_attempts: 1,
    gate_attempts: 1, resources_created: 1, zero_diff_receipt_digest: null,
  };
}
function toReviewing(fx, { disposition = false, stopAtBoundary = false, convergence = false } = {}) {
  const { parseImplementationOutput } = require(path.join(root, 'src', 'runners', 'implementer'));
  const stdout = `${JSON.stringify(boundaryResult(fx))}\n`;
  const r = new AutopilotEngine({
    cwd: fx.repo,
    clock: () => '2026-08-30T00:00:01.000Z',
    campaignIntake() { return fx.control; },
    campaignAdmissionReleaser() { return { status: 'released' }; },
    implementationDispatcher() {
      return {
        error: null, status: 0, signal: null, stdout, stderr: '', parseError: null,
        result: parseImplementationOutput(stdout),
      };
    },
  }).runImplementationReviewLoop({
    promptFile: fx.promptFile, branch: fx.branch, base: fx.base, roster,
    campaignContract: fx.contractPath, campaignSeal: fx.sealPath,
  });
  assert.strictEqual(r.phase, 'boundary_rejected');
  if (stopAtBoundary) {
    parkDead(fx);
    return fx.control.current_state;
  }
  const evidence = icc.canonicalDigest({ passed: true, fixture: fx.campaignId });
  const appended = intake.appendCampaignEvent({
    repo: fx.repo,
    campaignControl: fx.control,
    observedAt: '2026-08-30T00:00:02.000Z',
    eventType: icc.CAMPAIGN_EVENTS.VERTICAL_VERIFIED,
    generation: fx.control.current_state.generation,
    stageIdentity: 'campaign-verification:fixture',
    payload: { passed: true, evidence_digest: evidence },
    artifactReference: { kind: 'verification_receipt', digest: evidence },
    ...(fx.usageFiles === null ? {} : { usage: {
      changed_files: fx.usageFiles,
      ...(fx.churnFull ? { churn: fx.control.current_state.limits.max_churn } : {}),
    } }),
  });
  assert.strictEqual(appended.state.phase, icc.CAMPAIGN_STATES.REVIEWING);
  let last = appended;
  if (convergence) {
    fx.control.current_state = appended.state;
    last = intake.appendCampaignEvent({
      repo: fx.repo, campaignControl: fx.control, observedAt: '2026-08-30T00:00:03.000Z',
      eventType: icc.CAMPAIGN_EVENTS.AWAITING_CONVERGENCE,
      generation: fx.control.current_state.generation,
      stageIdentity: 'campaign-convergence:fixture',
      payload: {
        reason: 'budget exhausted', exceeded_axes: ['changed_files'],
        budget_receipt_digest: icc.canonicalDigest({ fixture: 'budget' }),
      },
    });
    assert.strictEqual(last.state.phase, icc.CAMPAIGN_STATES.AWAITING_CONVERGENCE_ADJUDICATION);
  }
  if (disposition) {
    fx.control.current_state = appended.state;
    const reviewDigest = icc.canonicalDigest({ fixture: 'product-review', id: fx.campaignId });
    const rc = intake.appendCampaignEvent({
      repo: fx.repo, campaignControl: fx.control, observedAt: '2026-08-30T00:00:03.000Z',
      eventType: icc.CAMPAIGN_EVENTS.REVIEW_COMPLETED,
      generation: fx.control.current_state.generation,
      stageIdentity: 'campaign-review:fixture',
      payload: { review_digest: reviewDigest },
      artifactReference: { kind: 'product_review', digest: reviewDigest },
    });
    fx.control.current_state = rc.state;
    last = intake.appendCampaignEvent({
      repo: fx.repo, campaignControl: fx.control, observedAt: '2026-08-30T00:00:04.000Z',
      eventType: icc.CAMPAIGN_EVENTS.AWAITING_DISPOSITION,
      generation: fx.control.current_state.generation,
      stageIdentity: 'campaign-disposition:fixture',
      payload: {
        reason: 'findings need a disposition',
        findings_digest: icc.canonicalDigest({ fixture: 'findings' }),
        candidate_ref: fx.candidate,
      },
    });
    assert.strictEqual(last.state.phase, icc.CAMPAIGN_STATES.AWAITING_DISPOSITION);
  }
  parkDead(fx);
  return last.state;
}
function parkDead(fx) {
  execFileSync('bash', [
    path.join(root, 'scripts', 'run-ledger.sh'), 'stage-transition',
    '--ledger', fx.ledger, '--run-id', fx.campaignId, '--stage', 'campaign',
    '--generation', String(fx.control.generation_claim.generation),
    '--nonce', fx.control.generation_claim.nonce, '--to-state', 'dead',
    '--idempotency-key', `park:${fx.campaignId}`,
  ], { cwd: fx.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function claim(fx, state) {
  return intake.claimCampaignGeneration({
    campaignId: fx.campaignId,
    contractDigest: fx.control.contract_digest,
    initialState: state,
    ledgerPath: fx.ledger,
    repo: fx.repo,
    resume: true,
    observedAt: '2026-08-30T00:00:05.000Z',
    base: fx.base,
  });
}


// ---- B. real ledger: AWAITING_DISPOSITION with the first pass at the cap -------------------
const fxB = reviewingFixture('repair-cap', { usageFiles: 4 });
const stateB = toReviewing(fxB, { disposition: true });
console.log(`b_phase=${stateB.phase} usage_files=${stateB.usage.changed_files} cap=${stateB.limits.max_changed_files}`);
const projB = campaignCli.projectCampaign(campaignCli.loadRows(fxB.ledger), fxB.campaignId);
console.log(`b_cli_eligibility=${campaignCli.campaignResumeEligibility(projB, '2026-08-30T00:00:05.000Z').reason_code || 'resumable'}`);
const claimedB = claim(fxB, stateB);
console.log(`b_intake_status=${claimedB.status} code=${claimedB.code || claimedB.reason_code || ''}`);

// write side: the repair lifecycle on the claimed generation (only when the claim was admitted)
function repairTo(fx, claimed, files, tag) {
  let ctl = { ...fx.control, current_state: claimed.resumed_state, generation_claim: claimed };
  const app = (input) => {
    const a = intake.appendCampaignEvent({ repo: fx.repo, campaignControl: ctl, ...input });
    ctl = { ...ctl, current_state: a.state };
    return a;
  };
  const E = icc.CAMPAIGN_EVENTS;
  const g = ctl.current_state.generation;
  app({
    observedAt: '2026-08-30T00:00:06.000Z', eventType: E.DISPOSITION_RESUMED, generation: g,
    stageIdentity: `disp-${tag}`,
    payload: { registry_complete: true, registry_digest: icc.canonicalDigest({ r: tag }) },
  });
  app({
    observedAt: '2026-08-30T00:00:07.000Z', eventType: E.REPAIR_AUTHORIZED, generation: g + 1,
    stageIdentity: `auth-${tag}`,
    payload: {
      registry_complete: true, registry_digest: icc.canonicalDigest({ r: tag }),
      repair_gate_passed: true, repair_gate_digest: icc.canonicalDigest({ gate: tag }),
    },
  });
  app({
    observedAt: '2026-08-30T00:00:08.000Z', eventType: E.REPAIR_STARTED, generation: g + 1,
    stageIdentity: `campaign-mutation:${g + 1}`, payload: { sealed_contract: true },
  });
  return app({
    observedAt: '2026-08-30T00:00:09.000Z', eventType: E.REPAIR_COMPLETED, generation: g + 1,
    stageIdentity: `campaign-mutation:${g + 1}`, usage: { changed_files: files },
    payload: { scope_check_passed: true, scope_check_digest: icc.canonicalDigest({ s: tag }) },
  });
}
if (claimedB.status === 'claimed') {
  try {
    const done = repairTo(fxB, claimedB, 4, 'same-paths');
    console.log(`a_repair_same_paths phase=${done.state.phase} usage_files=${done.state.usage.changed_files}`);
  } catch (error) { console.log(`a_repair_same_paths ERROR ${error.code || ''} ${error.message}`); }
  // (b) a repair adding a path beyond the cap: reducer refuses, durable usage untouched
  const fxB2 = reviewingFixture('repair-cap-new-path', { usageFiles: 4 });
  const stateB2 = toReviewing(fxB2, { disposition: true });
  const claimedB2 = claim(fxB2, stateB2);
  try {
    repairTo(fxB2, claimedB2, 5, 'new-path');
    console.log('b_repair_new_path=accepted');
  } catch (error) { console.log(`b_repair_new_path=refused code=${error.code}`); }
  const afterB2 = campaignCli.projectCampaign(campaignCli.loadRows(fxB2.ledger), fxB2.campaignId);
  console.log(`b_new_path_usage_after=${afterB2.state.usage.changed_files}`);
  // usage never decreases
  const fxB3 = reviewingFixture('repair-cap-decrease', { usageFiles: 4 });
  const stateB3 = toReviewing(fxB3, { disposition: true });
  const claimedB3 = claim(fxB3, stateB3);
  try {
    repairTo(fxB3, claimedB3, 3, 'decrease');
    console.log('b_repair_decrease=accepted');
  } catch (error) { console.log(`b_repair_decrease=refused code=${error.code}`); }
}

// ---- C. cli and intake share ONE predicate ---------------------------------------------
const cliSrc = fs.readFileSync(path.join(root, 'src', 'campaign', 'cli.js'), 'utf8');
const intakeSrc = fs.readFileSync(path.join(root, 'src', 'engine', 'campaign-intake.js'), 'utf8');
const engineSrc = fs.readFileSync(path.join(root, 'src', 'engine', 'autopilot-engine.js'), 'utf8');
const hasHelper = typeof icc.changedFilesPreSpendBlocked === 'function';
console.log(`c_helper_exported=${hasHelper}`);
console.log(`c_cli_uses_helper=${/changedFilesPreSpendBlocked\(/.test(cliSrc)}`);
console.log(`c_intake_uses_helper=${/changedFilesPreSpendBlocked\(/.test(intakeSrc)}`);
console.log(`c_engine_uses_helper=${/changedFilesPreSpendBlocked\(/.test(engineSrc)}`);
if (hasHelper) {
  const rows = [];
  for (const phase of ['PREPARED', 'IMPLEMENTING', 'BOUNDARY_REJECTED', 'VERTICAL_VERIFICATION',
    'ADJUDICATING', 'AWAITING_DISPOSITION', 'REPAIRING', 'REVIEWING']) {
    for (const files of [3, 4, 5]) {
      rows.push(`${phase}:${files}=${icc.changedFilesPreSpendBlocked({
        phase, usage: { changed_files: files }, limits: { max_changed_files: 4 },
      })}`);
    }
  }
  console.log(`c_table=${rows.join(',')}`);
}

// ---- F. cli vs intake, side by side per phase: SAME ledger, each side's calls to the shared predicate ----
// Real parked ledgers (the reducer refuses usage above the cap, so over-cap rows are covered by stage A
// and the table in C): BOUNDARY_REJECTED (usage 1), REVIEWING and AWAITING_DISPOSITION (usage at the cap).
{
  const fxBoundary = reviewingFixture('parity-boundary');
  const fxReviewing = reviewingFixture('parity-reviewing', { usageFiles: 4 });
  const cases = [
    ['BOUNDARY_REJECTED', fxBoundary, toReviewing(fxBoundary, { stopAtBoundary: true })],
    ['REVIEWING', fxReviewing, toReviewing(fxReviewing)],
    ['AWAITING_DISPOSITION', fxB, null],
    ['AWAITING_CONVERGENCE_ADJUDICATION', null, null],
    // BL-0360: the same two waits with the churn budget spent (file budget below the cap).
    ['AWAITING_DISPOSITION_CHURN_FULL', null, null],
    ['AWAITING_CONVERGENCE_ADJUDICATION_CHURN_FULL', null, null],
    // BL-0360: ledger advanced PAST the wait (REVIEWING) with the churn budget spent: both sides must refuse.
    ['REVIEWING_CHURN_FULL', null, null],
  ];
  for (const [phase, fx, st] of cases) {
    const observed = '2026-08-30T00:00:05.000Z';
    // AWAITING_DISPOSITION: fxB was already claimed above, so use a fresh twin of it
    let target = fx; let state = st;
    if (phase === 'AWAITING_DISPOSITION') {
      target = reviewingFixture('parity-disposition', { usageFiles: 4 });
      state = toReviewing(target, { disposition: true });
    }
    if (phase === 'AWAITING_CONVERGENCE_ADJUDICATION') {
      // first-pass `>=`: 4/4 is the predicate-TRUE row; the wait is an exact-replay no-op, so BOTH sides admit
      target = reviewingFixture('parity-convergence', { usageFiles: 4 });
      state = toReviewing(target, { convergence: true });
    }
    if (phase === 'AWAITING_DISPOSITION_CHURN_FULL') {
      target = reviewingFixture('parity-disposition-churn', { usageFiles: 1, churnFull: true });
      state = toReviewing(target, { disposition: true });
    }
    if (phase === 'AWAITING_CONVERGENCE_ADJUDICATION_CHURN_FULL') {
      target = reviewingFixture('parity-convergence-churn', { usageFiles: 1, churnFull: true });
      state = toReviewing(target, { convergence: true });
    }
    if (phase === 'REVIEWING_CHURN_FULL') {
      target = reviewingFixture('parity-reviewing-churn', { usageFiles: 1, churnFull: true });
      state = toReviewing(target);
    }
    const projT = campaignCli.projectCampaign(campaignCli.loadRows(target.ledger), target.campaignId);
    preSpendCalls.length = 0;
    const cliResult = campaignCli.campaignResumeEligibility(projT, observed);
    const cliCallsT = preSpendCalls.splice(0).join(';') || 'none';
    const isBudget = (c) => c === 'campaign_file_budget_exhausted' || c === 'campaign_churn_budget_exhausted';
    const cliBlocked = isBudget(cliResult.reason_code);
    const claimed = claim(target, state);
    const intakeCalls = preSpendCalls.splice(0).join(';') || 'none';
    const intakeBlocked = isBudget(claimed.code) || isBudget(claimed.reason_code);
    console.log(`f_${phase}_cli_calls=${cliCallsT}`);
    console.log(`f_${phase}_intake_calls=${intakeCalls}`);
    console.log(`f_${phase}_blocked=cli:${cliBlocked},intake:${intakeBlocked}`);
    console.log(`f_${phase}_parity=${cliCallsT === intakeCalls && cliBlocked === intakeBlocked}`);
  }
}

// ---- G. BL-0360: a budget-spent durable wait is admitted AND the real engine still dispatches nothing,
// mutates nothing and spends nothing. Real engine + real intake + real ledger; the implementer and
// review dispatchers are spies. A fixture can force the wait branch to dispatch (SPY_FORCE_DISPATCH=1),
// which the spy must detect (negative control, run every time below).
function engineResume(fx, label, { forceDispatch = false } = {}) {
  const spies = { impl: 0, review: 0 };
  const rev = (ref) => git(fx.repo, ['rev-parse', ref]);
  const proj = () => campaignCli.projectCampaign(campaignCli.loadRows(fx.ledger), fx.campaignId);
  const spend = (u) => JSON.stringify([u.changed_files, u.churn, u.repair_generations]);
  const usageBefore = spend(proj().state.usage);
  const headBefore = rev(fx.branch);
  const eng = new AutopilotEngine({
    cwd: fx.repo,
    clock: () => '2026-08-30T00:00:10.000Z',
    campaignIntake(input) {
      return intake.runCampaignIntake(input, {
        readiness: () => ({ owner: 'provider_readiness', status: 'ready' }),
        contextGate: () => ({ owner: 'context_window', status: 'ready' }),
        occupancy: () => ({ owner: 'worktree_lifecycle', status: 'ready' }),
      });
    },
    implementationDispatcher() {
      spies.impl += 1;
      return { error: 'spy: implementer must not run', status: 1, signal: null, stdout: '', stderr: '', parseError: null, result: null };
    },
    reviewDispatcher() {
      spies.review += 1;
      return { error: 'spy: reviewer must not run', status: 1, signal: null, stdout: '', stderr: '', parseError: null, result: null };
    },
  });
  if (forceDispatch) {
    // negative-control fixture: the wait branch itself calls the dispatcher
    const realIntake = eng.campaignIntake.bind(eng);
    eng.campaignIntake = (input) => {
      const out = realIntake(input);
      if (out && out.generation_claim && out.generation_claim.resume_durable_wait) {
        eng.implementationDispatcher({});
      }
      return out;
    };
  }
  let result;
  try {
    result = eng.runImplementationReviewLoop({
      promptFile: fx.promptFile, branch: fx.branch, base: fx.base, roster,
      campaignContract: fx.contractPath, campaignSeal: fx.sealPath, resume: true,
    });
  } catch (e) { result = { phase: `threw:${e.message.slice(0, 120)}` }; }
  const after = proj();
  const rej = result.campaign_control && result.campaign_control.rejection;
  console.log(`g_${label}_phase=${result.phase} rejection=${rej ? rej.code : 'none'}`);
  console.log(`g_${label}_impl_calls=${spies.impl}`);
  console.log(`g_${label}_review_calls=${spies.review}`);
  console.log(`g_${label}_review_calls_ge1=${spies.review >= 1}`);
  console.log(`g_${label}_dispatch_detected=${spies.impl > 0}`);
  console.log(`g_${label}_usage_unchanged=${spend(after.state.usage) === usageBefore}`);
  console.log(`g_${label}_head_unchanged=${rev(fx.branch) === headBefore}`);
  console.log(`g_${label}_intake_budget_rejected=${Boolean(rej && /budget_exhausted/.test(rej.code))}`);
}
{
  const gDisp = reviewingFixture('spy-disposition', { usageFiles: 4, churnFull: true });
  toReviewing(gDisp, { disposition: true });
  engineResume(gDisp, 'AWAITING_DISPOSITION');
  const gConv = reviewingFixture('spy-convergence', { usageFiles: 4, churnFull: true });
  toReviewing(gConv, { convergence: true });
  engineResume(gConv, 'AWAITING_CONVERGENCE_ADJUDICATION');
  const gBound = reviewingFixture('spy-boundary');
  toReviewing(gBound, { stopAtBoundary: true });
  engineResume(gBound, 'BOUNDARY_REJECTED');
  // Negative control (always runs): the same wait fixture with the dispatcher forced to run must be detected.
  const gNeg = reviewingFixture('spy-negative', { usageFiles: 4, churnFull: true });
  toReviewing(gNeg, { disposition: true });
  engineResume(gNeg, 'NEGATIVE_FORCED_DISPATCH', { forceDispatch: true });
}

// ---- D. admission advisory -------------------------------------------------------------
const adv = intake.campaignAdmissionAdvisories;
console.log(`d_fn=${typeof adv}`);
if (typeof adv === 'function') {
  const mk = (cap, paths, repairs) => adv({
    max_changed_files: cap, max_repair_generations: repairs,
    strict_dispatch: { output_paths: paths },
  }).map((a) => a.code).join('|') || 'none';
  const p3 = ['src/a', 'src/b', 'src/c'];
  console.log(`d_cap_equals_paths_repairs=${mk(3, p3, 2)}`);
  console.log(`d_cap_below_paths_repairs=${mk(2, p3, 1)}`);
  console.log(`d_headroom=${mk(4, p3, 2)}`);
  console.log(`d_no_repairs=${mk(3, p3, 0)}`);
  console.log(`d_no_strict_dispatch=${adv({ max_changed_files: 3, max_repair_generations: 2 }).length}`);
}
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "repair-at-file-cap suite process exits 0"
echo "$OUT"
# A. cli eligibility
for ph in AWAITING_DISPOSITION BOUNDARY_REJECTED VERTICAL_VERIFICATION ADJUDICATING; do
  assert_contains "$OUT" "a_${ph}_at_cap=resumable" "$ph at the cap is resumable (repair stays within the counted paths)"
  assert_contains "$OUT" "a_${ph}_below_cap=resumable" "$ph below the cap stays resumable"
  assert_contains "$OUT" "a_${ph}_over_cap=campaign_file_budget_exhausted" "$ph over the cap is refused pre-spend"
done
assert_contains "$OUT" "a_PREPARED_at_cap=campaign_file_budget_exhausted" "first pass (PREPARED) at the cap stays refused"
assert_contains "$OUT" "a_PREPARED_below_cap=resumable" "first pass below the cap resumes"
assert_contains "$OUT" "a_IMPLEMENTING_at_cap=campaign_resume_phase_unsupported" "IMPLEMENTING at the cap stays unsupported"
# BL-0360: a durable wait (AWAITING_DISPOSITION) is an exact-replay no-op, so a spent churn budget no longer
# refuses it; a mutation-capable resume (VERTICAL_VERIFICATION) with the same spent churn is still refused.
assert_contains "$OUT" "a_disposition_churn_cap=resumable" "churn cap no longer blocks an exact-replay durable wait (disposition) at the file cap"
# BOUNDARY_REJECTED: with a git candidate the engine resumes into a full-diff review (model calls), so it is NOT a
# no-op and the spent churn budget still refuses it; with no bound candidate it is the exact-replay no-op.
assert_contains "$OUT" "a_boundary_unbound_churn_cap=resumable" "BOUNDARY_REJECTED without a git candidate is an exact-replay no-op: churn cap waived"
assert_contains "$OUT" "a_boundary_git_candidate_churn_cap=campaign_churn_budget_exhausted" "BOUNDARY_REJECTED with a git candidate re-reviews: churn cap still refuses"
assert_contains "$OUT" "a_vertical_churn_cap=campaign_churn_budget_exhausted" "churn cap still blocks a mutation-capable resume (VERTICAL_VERIFICATION)"
assert_contains "$OUT" "a_disposition_wall_exhausted=campaign_wall_budget_exhausted" "wall budget still blocks a disposition resume"
# B. real ledger
assert_contains "$OUT" "b_phase=AWAITING_DISPOSITION usage_files=4 cap=4" "fixture parks a real ledger in AWAITING_DISPOSITION at the file cap"
assert_contains "$OUT" "b_cli_eligibility=resumable" "real AWAITING_DISPOSITION at the cap is cli-resumable"
assert_contains "$OUT" "b_intake_status=claimed" "intake admits the disposition resume at the cap"
assert_contains "$OUT" "a_repair_same_paths phase=VERTICAL_VERIFICATION usage_files=4" "(a) repair on the counted paths completes; usage stays at the cap"
assert_contains "$OUT" "b_repair_new_path=refused code=FILE_BUDGET_EXCEEDED" "(b) a repair adding a path beyond the cap is refused by the reducer"
assert_contains "$OUT" "b_new_path_usage_after=4" "(b) refused repair leaves durable usage at the cap"
# The contains-check below is a prefix: renaming the reducer code to
# BUDGET_RESET_X kept the suite green (exit 0). The newline-bounded assertion
# then went red: expected code=BUDGET_RESET, saw code=BUDGET_RESET_X. Restored.
# Engine journal path (autopilot-engine.js) books Math.max and does not emit a
# decrease; fxB3 drives the reducer, whose code is BUDGET_RESET.
assert_contains "$OUT" "b_repair_decrease=refused code=BUDGET_RESET" "usage never decreases"
assert_contains "$OUT" $'b_repair_decrease=refused code=BUDGET_RESET\n' "B3 rejection code is exactly BUDGET_RESET"
# C. shared predicate
assert_contains "$OUT" "c_helper_exported=true" "one shared pre-spend predicate is exported"
assert_contains "$OUT" "c_cli_uses_helper=true" "cli.js uses the shared predicate"
assert_contains "$OUT" "c_intake_uses_helper=true" "campaign-intake.js uses the shared predicate"
assert_contains "$OUT" "c_engine_uses_helper=true" "campaignMutationBudgetStatus uses the shared predicate"
assert_contains "$OUT" "c_table=PREPARED:3=false,PREPARED:4=true,PREPARED:5=true,IMPLEMENTING:3=false,IMPLEMENTING:4=true,IMPLEMENTING:5=true,BOUNDARY_REJECTED:3=false,BOUNDARY_REJECTED:4=false,BOUNDARY_REJECTED:5=true,VERTICAL_VERIFICATION:3=false,VERTICAL_VERIFICATION:4=false,VERTICAL_VERIFICATION:5=true,ADJUDICATING:3=false,ADJUDICATING:4=false,ADJUDICATING:5=true,AWAITING_DISPOSITION:3=false,AWAITING_DISPOSITION:4=false,AWAITING_DISPOSITION:5=true,REPAIRING:3=false,REPAIRING:4=false,REPAIRING:5=true,REVIEWING:3=false,REVIEWING:4=true,REVIEWING:5=true" "predicate table: >= for first pass, > for repair phases"
# F. cli.js vs campaign-intake.js side by side
# BL-0360: the predicate is TRUE here (first-pass `>=`) and both sides still evaluate it, but a durable wait is
# a proven exact-replay no-op (no dispatch, no mutation, no gate attempt), so BOTH cli.js and intake admit it.
assert_contains "$OUT" "f_AWAITING_CONVERGENCE_ADJUDICATION_blocked=cli:false,intake:false" "AWAITING_CONVERGENCE_ADJUDICATION at 4/4 (predicate true): both sides admit the exact-replay no-op"
assert_contains "$OUT" "f_AWAITING_CONVERGENCE_ADJUDICATION_cli_calls=AWAITING_CONVERGENCE_ADJUDICATION:4/4:repair=undefined->true" "AWAITING_CONVERGENCE_ADJUDICATION: cli still evaluated the predicate (TRUE) before waiving it"
assert_contains "$OUT" "f_AWAITING_CONVERGENCE_ADJUDICATION_intake_calls=AWAITING_CONVERGENCE_ADJUDICATION:4/4:repair=undefined->true" "AWAITING_CONVERGENCE_ADJUDICATION: intake still evaluated the predicate (TRUE) before waiving it"
assert_contains "$OUT" "f_AWAITING_DISPOSITION_CHURN_FULL_blocked=cli:false,intake:false" "AWAITING_DISPOSITION with the churn budget spent: both sides admit"
assert_contains "$OUT" "f_AWAITING_CONVERGENCE_ADJUDICATION_CHURN_FULL_blocked=cli:false,intake:false" "AWAITING_CONVERGENCE_ADJUDICATION with the churn budget spent: both sides admit"
assert_contains "$OUT" "f_REVIEWING_CHURN_FULL_blocked=cli:true,intake:true" "ledger advanced past the wait (REVIEWING) with the churn budget spent: both sides refuse (no stale waiver)"
assert_contains "$OUT" "f_AWAITING_DISPOSITION_blocked=cli:false,intake:false" "AWAITING_DISPOSITION at 4/4 (repair phase): neither side refuses"
for ph in BOUNDARY_REJECTED REVIEWING AWAITING_DISPOSITION AWAITING_CONVERGENCE_ADJUDICATION AWAITING_DISPOSITION_CHURN_FULL AWAITING_CONVERGENCE_ADJUDICATION_CHURN_FULL REVIEWING_CHURN_FULL; do
  assert_contains "$OUT" "f_${ph}_parity=true" "$ph: cli.js and campaign-intake.js evaluate the pre-spend predicate identically (same calls, same verdict)"
done
assert_contains "$OUT" "f_AWAITING_DISPOSITION_intake_calls=AWAITING_DISPOSITION:4/4:repair=undefined->false" "intake really reached the predicate for the disposition resume (not vacuous parity)"
# D. advisory
assert_contains "$OUT" "d_cap_equals_paths_repairs=campaign_file_cap_no_first_pass_headroom" "advisory fires when cap == output_paths and repairs are allowed"
assert_contains "$OUT" "d_cap_below_paths_repairs=campaign_file_cap_no_first_pass_headroom" "advisory fires when cap < output_paths with repairs"
assert_contains "$OUT" "d_headroom=none" "no advisory with headroom"
assert_contains "$OUT" "d_no_repairs=none" "no advisory without repair generations"
assert_contains "$OUT" "d_no_strict_dispatch=0" "no advisory when the contract carries no output_paths"

# ---- E. REAL sealed contract through the real runCampaignIntake: the advisory reads the field a
# sealed contract actually carries (strict_dispatch.output_paths; mission_runtime + strict_dispatch
# travel together, so this is a shadow-mission contract sealed by the real `seal` command). -------
ADV_REPO="$TEST_TMP/adv-repo"
mkdir -p "$ADV_REPO/docs/plans" "$ADV_REPO/.claude"
git -C "$ADV_REPO" init -q -b main
git -C "$ADV_REPO" config user.email "<email>"
git -C "$ADV_REPO" config user.name "Advisory Test"
write_mission_governance "$ADV_REPO/.claude/owner-kernel-governance.json" shadow
printf '## Strict bridge\nx\n' > "$ADV_REPO/docs/plans/spec.md"
printf 'r\n' > "$ADV_REPO/required.txt"
git -C "$ADV_REPO" add .
git -C "$ADV_REPO" commit -qm base
ADV_OUT="$(node - "$REPO_ROOT" "$ADV_REPO" "$TEST_TMP" <<'NODE'
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const [root, repo, tmp] = process.argv.slice(2);
const { runCampaignIntake } = require(path.join(root, 'src', 'engine'));
const g = (a) => cp.execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
const base = g(['rev-parse', 'HEAD']);
const common = fs.realpathSync(path.resolve(repo, g(['rev-parse', '--git-common-dir'])));
const adapters = {
  readiness: () => ({ owner: 'provider_readiness', status: 'ready' }),
  contextGate: () => ({ owner: 'context_window', status: 'ready' }),
  occupancy: () => ({ owner: 'worktree_lifecycle', status: 'ready' }),
};
function contract(cap, outs, repairs, tag) {
  return {
    schema_version: 1, ticket: `adv-${tag}`, profile: 'poc', mission_grant_ref: '1'.repeat(64),
    repo_identity: `git-common-dir:${common}`, base_sha: base, branch: `feat/adv-${tag}`,
    vertical_acceptance: ['advisory'], allowed_path_prefixes: ['docs', 'required.txt', 'src'],
    max_changed_files: cap, baseline_churn: 10, max_growth_ratio: 1.5, max_extra_churn: 5,
    max_repair_generations: repairs, max_wall_seconds: 120, verify_cmd: 'true', rubric_ids: ['R1'],
    mission_runtime: {
      schema_version: 1, root_run_id: 'mission-root-adv', mission_lineage_id: `lineage-v1-${'a'.repeat(64)}`,
      mission_policy_digest: '2'.repeat(64), mission_graph_digest: '3'.repeat(64),
      graph_node_id: 'n', graph_node_digest: '4'.repeat(64),
    },
    strict_dispatch: {
      schema_version: 1, spec: { path: 'docs/plans/spec.md', section: 'Strict bridge' },
      required_paths: ['docs/plans/spec.md', 'required.txt'], output_paths: outs,
      allowed_path_prefixes: ['docs', 'required.txt', 'src'],
      budget: { max_changed_files: cap, max_wall_seconds: 120, max_output_bytes: 4096, max_tool_calls: 10, max_engine_attempts: 2 },
      verification_commands: ['true'],
    },
  };
}
fs.writeFileSync(path.join(tmp, 'adv-prompt.txt'), 'do\n');
const outs = ['src/a.txt', 'src/b.txt'];
for (const [tag, cap, repairs] of [['eq', 2, 2], ['gt', 3, 2], ['norep', 2, 0]]) {
  const c = contract(cap, outs, repairs, tag);
  const cpath = path.join(tmp, `adv-${tag}.json`);
  fs.writeFileSync(cpath, `${JSON.stringify(c, null, 2)}\n`);
  const spath = path.join(tmp, `adv-${tag}.seal.json`);
  cp.execFileSync(process.execPath, [
    path.join(root, 'scripts', 'implementation-campaign-check.js'), 'seal',
    '--contract', cpath, '--repo', repo, '--mission-mode', 'shadow', '--out', spath,
  ], { encoding: 'utf8' });
  const r = runCampaignIntake({
    repo, contractPath: cpath, sealPath: spath, promptFile: path.join(tmp, 'adv-prompt.txt'),
    branch: c.branch, base, roster: { implementer_engine: 'fixture-implementer' },
    observedAt: '2026-07-27T00:00:00.000Z',
  }, adapters);
  const codes = Array.isArray(r.advisories) ? r.advisories.map((a) => a.code).join('|') || 'none' : 'missing';
  console.log(`e_${tag}=${r.status} advisories=${codes}`);
  const shown = require(path.join(root, "src", "engine", "campaign-intake")).formatCampaignAdvisories({ advisories: r.advisories });
  console.log(`e_${tag}_shown=${shown.map((l) => l.split(':')[0]).join('|') || 'none'}`);
}
// An advisory without a message renders without a trailing colon (exact line, not a prefix).
const fmt = require(path.join(root, 'src', 'engine', 'campaign-intake')).formatCampaignAdvisories;
console.log(`e_nomsg_line=[${fmt({ advisories: [{ code: 'no_msg' }] }).join('|')}]`);
console.log(`e_msg_line=[${fmt({ advisories: [{ code: 'has_msg', message: 'hi' }] }).join('|')}]`);
NODE
)"
echo "$ADV_OUT"
assert_contains "$ADV_OUT" "e_eq=admitted advisories=campaign_file_cap_no_first_pass_headroom" "real intake: cap == output_paths with repairs carries the advisory on the admitted control"
assert_contains "$ADV_OUT" "e_gt=admitted advisories=none" "real intake: cap > output_paths carries no advisory"
assert_contains "$ADV_OUT" "e_norep=admitted advisories=none" "real intake: repairs disabled carries no advisory"
assert_contains "$ADV_OUT" "e_eq_shown=ADVISORY campaign_file_cap_no_first_pass_headroom" "advisory is rendered as a human-readable line"
assert_contains "$ADV_OUT" "e_gt_shown=none" "no advisory, no line rendered"
assert_contains "$ADV_OUT" "e_nomsg_line=[ADVISORY no_msg]" "an advisory without a message has no trailing colon"
assert_contains "$ADV_OUT" "e_msg_line=[ADVISORY has_msg: hi]" "an advisory with a message keeps 'code: message'"

# ---- G. the REAL CLI (bin/autopilot.js engine implement-review) with the engine loop stubbed by a
# preload: advisories must land on stderr as ADVISORY lines while stdout stays one parseable JSON
# object (an advisory written to stdout would corrupt the result the caller parses). -----------------
CLI_STUB="$TEST_TMP/cli-advisory-stub.js"
cat > "$CLI_STUB" <<'JS'
const path = require('path');
const { AutopilotEngine } = require(path.join(process.env.REPO_ROOT, 'src', 'engine'));
AutopilotEngine.prototype.runImplementationReviewLoop = function () {
  return { status: 'converged', campaign_control: { advisories: [
    { code: 'cli_probe_code', message: 'cli probe message' }, { code: 'cli_probe_bare' },
  ] } };
};
JS
CLI_OUTF="$TEST_TMP/cli.stdout"; CLI_ERRF="$TEST_TMP/cli.stderr"
env -u AUTOPILOT_LEVEL REPO_ROOT="$REPO_ROOT" node -r "$CLI_STUB" "$REPO_ROOT/bin/autopilot.js" \
  engine implement-review --legacy-unmanaged --prompt-file "$CLI_STUB" --branch b --base abc --cwd "$TEST_TMP" \
  >"$CLI_OUTF" 2>"$CLI_ERRF"; CLI_RC=$?
assert_eq "$CLI_RC" "0" "real CLI exits 0 for a converged result"
assert_contains "$(cat "$CLI_ERRF")" "ADVISORY cli_probe_code: cli probe message" "real CLI prints the advisory on stderr"
assert_eq "$(grep -x 'ADVISORY cli_probe_bare' "$CLI_ERRF")" "ADVISORY cli_probe_bare" "real CLI prints a message-less advisory without a trailing colon"
assert_not_contains "$(cat "$CLI_OUTF")" "ADVISORY" "stdout carries no advisory text"
assert_eq "$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).status)' "$CLI_OUTF")" "converged" "stdout is a single parseable JSON result"
# G. BL-0360 spies: real engine resume of a budget-spent durable wait.
for ph in AWAITING_DISPOSITION AWAITING_CONVERGENCE_ADJUDICATION; do
  assert_contains "$OUT" "g_${ph}_intake_budget_rejected=false" "$ph with a spent churn budget is admitted by the real intake"
  assert_contains "$OUT" "g_${ph}_impl_calls=0" "$ph budget-spent resume: the implementer dispatcher is never called"
  assert_contains "$OUT" "g_${ph}_review_calls=0" "$ph budget-spent resume: the review dispatcher is never called"
  assert_contains "$OUT" "g_${ph}_usage_unchanged=true" "$ph budget-spent resume: changed_files/churn/repair_generations do not grow"
  assert_contains "$OUT" "g_${ph}_head_unchanged=true" "$ph budget-spent resume: the campaign branch HEAD does not move"
done
# BOUNDARY_REJECTED with a bound git candidate is NOT a no-op: the engine resumes it into a full-diff review
# (reviewer model calls), which is why the budget waiver excludes it (durableWaitBudgetWaived).
assert_contains "$OUT" "g_BOUNDARY_REJECTED_impl_calls=0" "BOUNDARY_REJECTED resume never calls the implementer"
assert_contains "$OUT" "g_BOUNDARY_REJECTED_review_calls_ge1=true" "BOUNDARY_REJECTED with a git candidate re-reviews (>=1 review call), so it must not be budget-waived"
# Negative control inside the suite: a wait branch that dispatches is detected by the same spy.
assert_contains "$OUT" "g_NEGATIVE_FORCED_DISPATCH_dispatch_detected=true" "negative control: forcing a dispatch in the wait branch makes the spy see implementer calls > 0"
assert_contains "$OUT" "g_AWAITING_DISPOSITION_dispatch_detected=false" "positive side: the unforced wait branch dispatches nothing"
finalize_test
