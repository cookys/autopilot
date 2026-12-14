'use strict';

const assert = require('node:assert/strict');
const lc = require('./loop-convergence');

const cases = [];
function test(name, fn) {
  cases.push({ name, fn });
}

function blocker(id, locus, kind) {
  return { id, locus_key: locus, kind, status: 'open' };
}

function finding(partial) {
  return { id: 'f', severity: 'blocking', failure_scenario: 'reachable when x', introduced_by_change: false, cites_changed: false, ...partial };
}

test('NC1 reworded re-raise', () => {
  const locus = lc.planLocusKey('R1', 'scope');
  const prior = [blocker('b1', locus, 'accepted')];
  const findings = [
    finding({ id: 'f1', locus_key: locus, failure_scenario: 'claim wording one' }),
    finding({ id: 'f2', locus_key: locus, failure_scenario: 'claim wording two, different text' }),
  ];
  const classified = lc.classifyFindings({
    generation: 2,
    findings,
    priorBlockers: prior,
    locusChanged: () => true,
  });
  assert.deepEqual(classified.map((row) => row.class), ['re_raised', 're_raised']);
  assert.deepEqual(classified.map((row) => row.joins), ['b1', 'b1']);
  assert.equal(classified.some((row) => row.class === 'new'), false);
  const checked = lc.evaluatePriorChecks({
    priorBlockers: prior,
    results: [{ id: 'b1', status: 'fixed' }],
    digestUnchanged: false,
    reRaisedIds: ['b1'],
  });
  assert.deepEqual(checked.updated, [{ id: 'b1', status: 'open' }]);
  const open = lc.computeOpen({
    generation: 2,
    updated: checked.updated,
    priorBlockers: prior,
    classified,
    newRejectedIds: [],
  });
  assert.equal(open.count, 1);
  assert.equal(open.items[0].id, 'b1');
  assert.notEqual(lc.computeOutcome({ generation: 2, openHistory: [1, open.count] }), 'converged');
});

test('NC2 failed repair', () => {
  const locus = lc.codeLocusKey('cap-check', ['scripts/lib/cap.js']);
  const prior = [blocker('b1', locus, 'accepted')];
  const checked = lc.evaluatePriorChecks({
    priorBlockers: prior,
    results: [{ id: 'b1', status: 'not_fixed' }],
    digestUnchanged: false,
  });
  const open = lc.computeOpen({
    generation: 2,
    updated: checked.updated,
    priorBlockers: prior,
    classified: [],
    newRejectedIds: [],
  });
  assert.equal(open.count, 1);
  const outcome = lc.computeOutcome({ generation: 2, openHistory: [1, open.count] });
  assert.notEqual(outcome, 'converged');
  const unanswered = lc.evaluatePriorChecks({
    priorBlockers: prior,
    results: null,
    digestUnchanged: false,
  });
  assert.equal(unanswered.unanswered, true);
  assert.deepEqual(unanswered.updated, [{ id: 'b1', status: 'open' }]);
  const openUnanswered = lc.computeOpen({
    generation: 2,
    updated: unanswered.updated,
    priorBlockers: prior,
    classified: [],
    newRejectedIds: [],
  });
  assert.notEqual(lc.computeOutcome({ generation: 2, openHistory: [1, openUnanswered.count] }), 'converged');
});

test('NC3 divergence', () => {
  // plan-loop ceiling (4): the divergence rule is plan-side; the code cap is 2 (M1b).
  assert.equal(lc.computeOutcome({ generation: 3, openHistory: [2, 1, 1], cap: lc.PLAN_CAP }), 'diverging');
  assert.equal(lc.computeOutcome({ generation: 3, openHistory: [3, 2, 1], cap: lc.PLAN_CAP }), 'continue');
});

test('NC4 cap', () => {
  // M1b: the code cap is 2 (was 5); generation 3 is outside 1..cap and a code repair round is never dispatched.
  assert.equal(lc.CAP, 2);
  assert.equal(lc.computeOutcome({ generation: 2, openHistory: [1, 0] }), 'converged');
  assert.equal(lc.computeOutcome({ generation: 2, openHistory: [1, 2] }), 'cap');
  assert.throws(() => lc.computeOutcome({ generation: 3, openHistory: [1, 1, 1] }), RangeError);
});

test('NC5 scope', () => {
  const changed = { anchors: ['scope'], paths: ['scripts/lib/scheduler.js'] };
  const cited = 'repair relies on `scripts/lib/scheduler.js:12`';
  const prose = 'the scheduler heading word still fails on the previous snapshot';
  const basename = 'still fails in `scheduler.js` as before';
  assert.equal(lc.citesChangedLocus(cited, changed), true);
  assert.equal(lc.citesChangedLocus(prose, changed), false);
  assert.equal(lc.citesChangedLocus(basename, changed), false);
  assert.equal(lc.citesChangedLocus('caused by #scope after the edit', changed), true);
  assert.equal(lc.citesChangedLocus('the word scope appears in prose', changed), false);
  const locus = 'locus-unchanged';
  const base = { generation: 3, priorBlockers: [], locusChanged: () => false };
  const cls = (partial) => lc.classifyFindings({ ...base, findings: [finding({ locus_key: locus, ...partial })] })[0].class;
  assert.equal(cls({ introduced_by_change: true, cites_changed: true, failure_scenario: cited }), 'new');
  assert.equal(cls({ introduced_by_change: true, cites_changed: false, failure_scenario: prose }), 'out_of_scope');
  assert.equal(cls({ introduced_by_change: true, cites_changed: false, failure_scenario: basename }), 'out_of_scope');
  assert.equal(cls({ introduced_by_change: false, cites_changed: true, failure_scenario: cited }), 'out_of_scope');
});

test('CJK anchors, H1 span, duplicate headings', () => {
  const cjk = lc.planSections('## 問題\n甲\n## 範圍\n乙\n');
  const anchors = cjk.map((section) => section.anchor);
  assert.ok(anchors.includes('問題'));
  assert.ok(anchors.includes('範圍'));
  assert.notEqual(anchors[anchors.indexOf('問題')], '');
  const before = lc.planSections('# Title\n\nkeep\n\n## b\n\nold\n');
  const after = lc.planSections('# Title\n\nkeep\n\n## b\n\nnew\n');
  const h1 = (sections) => sections.find((section) => section.anchor === 'title');
  assert.equal(h1(before).sha256, h1(after).sha256);
  assert.notEqual(
    before.find((section) => section.anchor === 'b').sha256,
    after.find((section) => section.anchor === 'b').sha256,
  );
  const dup = lc.planSections('# A\n\n# A\n');
  assert.deepEqual(dup.map((section) => section.anchor), ['a', 'a-2']);
});

test('cross-kind status, digestUnchanged, demotion', () => {
  const accepted = [blocker('a', 'L', 'accepted')];
  const refuted = [blocker('r', 'L', 'refuted')];
  assert.throws(() => lc.evaluatePriorChecks({ priorBlockers: accepted, results: [{ id: 'a', status: 'refutation_holds' }], digestUnchanged: false }), TypeError);
  assert.throws(() => lc.evaluatePriorChecks({ priorBlockers: refuted, results: [{ id: 'r', status: 'fixed' }], digestUnchanged: false }), TypeError);
  const digested = lc.evaluatePriorChecks({ priorBlockers: accepted, results: [{ id: 'a', status: 'fixed' }], digestUnchanged: true });
  assert.deepEqual(digested.updated, [{ id: 'a', status: 'not_fixed' }]);
  const empty = finding({ id: 'e', locus_key: 'L2', failure_scenario: '   ' });
  const run = (generation) => lc.classifyFindings({ generation, findings: [empty], priorBlockers: [], locusChanged: () => false })[0];
  assert.equal(run(3).class, 'demoted');
  assert.equal(run(3).reason, 'no_reachable_scenario');
  assert.equal(run(1).class, 'new');
  const reRaise = lc.classifyFindings({ generation: 3, findings: [finding({ id: 'x', locus_key: 'L', failure_scenario: '' })], priorBlockers: accepted, locusChanged: () => false })[0];
  assert.equal(reRaise.class, 're_raised');
  assert.equal(reRaise.joins, 'a');
  assert.equal(lc.POLICY_VERSION, 2);
  assert.equal(lc.CAP, 2); // M1b: code cap lowered 5 -> 2
});

// depth0-R (PM ruling 01M9SS39Q6 item 3): at the cap, a blocking finding whose class is
// test-coverage shaped is auto-demoted even with a written scenario; a blocking finding with a
// written reachable scenario (product defect) is NOT demoted and stays blocking.
// Negative control: remove the coverage-class demotion branch in classifyFindings and the first
// assertion below turns red (the coverage finding classifies as 'new' and blocks).
test('depth0-R: coverage-class demotes at the cap, reachable-scenario defect does not', () => {
  const classify = (generation, partial) => lc.classifyFindings({
    generation,
    findings: [finding({ locus_key: 'L', ...partial })],
    priorBlockers: [],
    locusChanged: () => true,
  })[0];
  const coverage = classify(2, { id: 'c1', class: 'test-coverage', failure_scenario: 'input -> wrong result' });
  assert.equal(coverage.class, 'demoted');
  assert.equal(coverage.reason, 'coverage_class');
  const coverageSpaced = classify(2, { id: 'c2', class: 'Test Coverage', failure_scenario: 'input -> wrong result' });
  assert.equal(coverageSpaced.class, 'demoted');
  assert.equal(coverageSpaced.reason, 'coverage_class');
  const negativeControl = classify(2, { id: 'c3', class: 'negative-control', failure_scenario: 'input -> wrong result' });
  assert.equal(negativeControl.class, 'demoted');
  assert.equal(negativeControl.reason, 'coverage_class');
  // The product defect with a reachable scenario stays blocking at every generation.
  const defect = classify(2, { id: 'd1', class: 'logic-drift', failure_scenario: 'empty input list -> uncaught TypeError' });
  assert.equal(defect.class, 'new');
  assert.equal(defect.reason, null);
  const defectG3 = classify(3, { id: 'd2', class: 'logic-drift', failure_scenario: 'empty input list -> uncaught TypeError' });
  assert.equal(defectG3.class, 'new');
  // Below the cap the coverage rule does not fire: a coverage class is still a note only from
  // generation 2 on (the same boundary as the no-scenario rule).
  const earlyCoverage = classify(1, { id: 'c4', class: 'test-coverage', failure_scenario: 'input -> wrong result' });
  assert.equal(earlyCoverage.class, 'new');
});

let failed = 0;
for (const item of cases) {
  try {
    item.fn();
    console.log('PASS ' + item.name);
  } catch (error) {
    failed += 1;
    console.log('FAIL ' + item.name);
    console.error(error);
  }
}
if (failed) process.exit(1);
