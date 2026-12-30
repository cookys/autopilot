#!/usr/bin/env node
'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const findingClass = require('./lib/finding-class.js');

const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finding-class-'));
  temps.push(dir);
  return dir;
}

function review(klass, sites) {
  return { findings: [{ class: klass, class_sites: sites, severity: 'Major', text: klass }] };
}

function reportFor(klass) {
  return {
    class_scan: [{ class: klass, sites: [{ site: 'a.js:1', test: 'a.test.js' }] }],
  };
}

test('review JSON missing class is invalid', () => {
  const result = findingClass.validateReview({ findings: [{ class_sites: ['a.js:1'] }] });
  assert.equal(result.ok, false);
  assert.match(result.reason, /lacks class/);
});

test('review JSON with empty class_sites is invalid', () => {
  const result = findingClass.validateReview({ findings: [{ class: 'bad-value', class_sites: [] }] });
  assert.equal(result.ok, false);
  assert.match(result.reason, /empty class_sites/);
});

test('complete review JSON is valid', () => {
  const result = findingClass.validateReview(review('bad-value', ['a.js:1', 'b.js:4']));
  assert.equal(result.ok, true);
  assert.deepEqual(result.findings[0].class_sites, ['a.js:1', 'b.js:4']);
});

test('fix report missing class_scan names that class', () => {
  const missing = findingClass.missingClassScan({ class_scan: [] }, ['bad-value']);
  assert.equal(missing, 'bad-value');
});

test('plain-text finding without class is invalid', () => {
  const result = findingClass.validateReviewText('🟠 [id] MUST-FIX the check skips a second site');
  assert.equal(result.ok, false);
  assert.match(result.reason, /lacks class/);
});

test('severity word without MUST-FIX still requires class', () => {
  const result = findingClass.validateReviewText('Major [id] broken check');
  assert.equal(result.ok, false);
  assert.match(result.reason, /lacks class/);
});

test('emoji finding without MUST-FIX still requires class', () => {
  const result = findingClass.validateReviewText('🟠 [id] broken check');
  assert.equal(result.ok, false);
  assert.match(result.reason, /lacks class/);
});

test('splitFindingsList partitions a findings string without dropping text', () => {
  const fenced = '- alpha stays\n  with indent\n```\n- not a new item\n```\n1. beta numbered\nplain tail';
  assert.deepEqual(findingClass.splitFindingsList(fenced), [
    '- alpha stays\n  with indent\n```\n- not a new item\n```',
    '1. beta numbered\nplain tail',
  ]);
  assert.equal(findingClass.splitFindingsList(fenced).join('\n'), fenced);
  assert.deepEqual(findingClass.splitFindingsList('none'), []);
  assert.deepEqual(findingClass.splitFindingsList('  N/A\n'), []);
  assert.deepEqual(findingClass.splitFindingsList('No Findings'), []);
  assert.deepEqual(findingClass.splitFindingsList('just one paragraph'), ['just one paragraph']);
  const jsonLine = '[{"class":"alpha","class_sites":["a.js:1"]},{"class":"beta","class_sites":["b.js:2"]}]';
  assert.deepEqual(findingClass.splitFindingsList(jsonLine), [
    '{"class":"alpha","class_sites":["a.js:1"]}',
    '{"class":"beta","class_sites":["b.js:2"]}',
  ]);
  assert.deepEqual(
    findingClass.splitFindingsList('🔴 [a] one\nclass: alpha\n🟠 [b] two'),
    ['🔴 [a] one\nclass: alpha', '🟠 [b] two'],
  );
});

test('unindented detail bullet stays with the current severity-headed finding', () => {
  const headed = '🔴 [a] one\n- detail stays\nclass: alpha\n🟠 [b] two\n* second detail';
  assert.deepEqual(findingClass.splitFindingsList(headed), [
    '🔴 [a] one\n- detail stays\nclass: alpha',
    '🟠 [b] two\n* second detail',
  ]);
  assert.deepEqual(
    findingClass.splitFindingsList('Major [a] one\n+ detail stays\nMinor [b] two'),
    ['Major [a] one\n+ detail stays', 'Minor [b] two'],
  );
  assert.deepEqual(findingClass.splitFindingsList('- alpha\n- beta'), ['- alpha', '- beta']);
  assert.deepEqual(
    findingClass.splitFindingsList('- intro\n🔴 [a] one\n- detail stays'),
    ['- intro', '🔴 [a] one\n- detail stays'],
  );
});

test('legacy colon severity prose stays on the line parser', () => {
  const colon = findingClass.validateReviewText('Critical: SQL injection vulnerability\n\nMajor: Unhandled promise rejection');
  assert.equal(colon.ok, true);
  assert.equal(colon.json, false);
});

test('demandsClass recognizes every bracketed-id severity header shape', () => {
  // One row per severity level: its emoji, English word, and Chinese word.
  const levels = [
    { emoji: '🔴', word: 'Critical', zh: '嚴重' },
    { emoji: '🟠', word: 'Major', zh: '主要' },
    { emoji: '🟡', word: 'Minor', zh: '次要' },
    { emoji: '🔵', word: 'Suggestion', zh: '建議' },
  ];
  for (const { emoji, word, zh } of levels) {
    // Every required header shape, each followed by a bracketed id, must demand a class.
    const positives = [
      `${emoji} [id]`,            // emoji alone
      `${word} [id]`,             // word alone
      `${word.toLowerCase()} [id]`, // word, lowercase (case-insensitive)
      `${emoji} ${word} [id]`,    // emoji then word
      `**${word}** [id]`,         // bold word
      `${emoji} **${word}** [id]`, // emoji then bold word
      `${zh} [id]`,               // Chinese word alone
      `${emoji} ${zh} [id]`,      // emoji then Chinese word
      `**${zh}** [id]`,           // bold Chinese word
      `${emoji} **${zh}** [id]`,  // emoji then bold Chinese word
    ];
    for (const line of positives) {
      assert.equal(findingClass.demandsClass(line), true, `expected true for: ${line}`);
    }
  }
  assert.equal(findingClass.demandsClass('CRITICAL [id]'), true, 'uppercase word must match');

  // Colon prose and prose without a bracketed id must NOT demand a class.
  const negatives = [
    'Critical: text',
    'Major issue here',
    '🟠 text without id',
  ];
  for (const line of negatives) {
    assert.equal(findingClass.demandsClass(line), false, `expected false for: ${line}`);
  }
});

test('two emoji findings where only one has metadata are rejected', () => {
  const text = [
    '🟠 [id-a] first check',
    'class: emoji-split',
    'class_sites: a.js:1',
    '🟠 [id-b] second check has no metadata',
  ].join('\n');
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, false);
  assert.match(result.reason, /lacks class/);
});

test('two emoji findings each with metadata count as two', () => {
  const text = [
    '🟠 [id-a] first',
    'class: emoji-a',
    'class_sites: a.js:1',
    '🟠 [id-b] second',
    'class: emoji-b',
    'class_sites: b.js:2',
  ].join('\n');
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, true);
  assert.equal(result.findings.length, 2);
  assert.equal(result.findings[0].class, 'emoji-a');
  assert.equal(result.findings[1].class, 'emoji-b');
});

test('plain-text finding with class and class_sites is kept', () => {
  const text = '🟠 [id] MUST-FIX skipped site\nclass: bad-value\nclass_sites: a.js:1 b.js:4';
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, true);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].class, 'bad-value');
  assert.deepEqual(result.findings[0].class_sites, ['a.js:1', 'b.js:4']);
});

test('mixed JSON and unstructured text is invalid and keeps no partial findings', () => {
  const text = [
    '{"class":"bad-value","class_sites":["a.js:1"],"severity":"Major","text":"json"}',
    '🟠 [other] MUST-FIX plain sibling with no class',
  ].join('\n');
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, false);
  assert.equal(result.findings, undefined);
  assert.match(result.reason, /mixed JSON and unstructured findings/);
});

test('string class_scan site without a covering test names that class', () => {
  const missing = findingClass.missingClassScan(
    { class_scan: [{ class: 'bad-value', sites: ['a.js:1'] }] },
    ['bad-value'],
  );
  assert.equal(missing, 'bad-value');
});

test('object-map class_scan rejects an invalid row and names the class', () => {
  const missing = findingClass.missingClassScan(
    { class_scan: { 'bad-value': [{}] } },
    ['bad-value'],
  );
  assert.equal(missing, 'bad-value');
});

test('object-map class_scan accepts path:line plus a nonempty test', () => {
  const missing = findingClass.missingClassScan(
    { class_scan: { 'Bad Value': [{ site: 'a.js:1', test: 'a.test.js' }] } },
    ['bad-value'],
  );
  assert.equal(missing, null);
});

test('normaliser collapses Bad Value, bad_value, and bad-value', () => {
  assert.equal(findingClass.normalizeClass('Bad Value'), 'bad-value');
  assert.equal(findingClass.normalizeClass('bad_value'), 'bad-value');
  assert.equal(findingClass.normalizeClass('bad-value '), 'bad-value');
  assert.equal(findingClass.sameClass('Bad Value', 'bad_value'), true);
});

const CLASSES = ['bad-value', 'missing-field', 'stale-age', 'old-format', 'display-surface'];

test('five classes escalate when round 2 repeats the class; a different class does not', () => {
  for (const klass of CLASSES) {
    const repeated = findingClass.repeatedClass(
      review(klass, ['a.js:1']),
      review(klass, ['b.js:9']),
    );
    assert.equal(repeated, klass);
    assert.equal(`same_class_repeat:${repeated}`, `same_class_repeat:${klass}`);
  }
  const other = findingClass.repeatedClass(
    review('bad-value', ['a.js:1']),
    review('missing-field', ['c.js:2']),
  );
  assert.equal(other, null);
  const folded = findingClass.repeatedClass(
    review('Bad Value', ['a.js:1']),
    review('bad_value', ['b.js:2']),
  );
  assert.equal(folded, 'bad-value');
});

test('fix-round CLI rejects a missing class_scan and escalates a repeated class', () => {
  const dir = tempDir();
  const ledger = path.join(dir, 'ledger');
  const reviewPath = path.join(dir, 'review.json');
  const reportPath = path.join(dir, 'report.json');
  const prevPath = path.join(dir, 'prev.json');
  const loop = path.join(__dirname, 'hetero-review-loop.js');
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir };

  function run(args) {
    return spawnSync(process.execPath, [loop, 'fix-round', '--ledger', ledger, '--phase', 'p', ...args], {
      encoding: 'utf8',
      env,
    });
  }

  fs.writeFileSync(reviewPath, JSON.stringify({ findings: [{ class_sites: ['a.js:1'] }] }));
  fs.writeFileSync(reportPath, JSON.stringify(reportFor('bad-value')));
  let res = run(['--generation', '1', '--review', reviewPath, '--report', reportPath, '--implementer-engine', 'grok']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /lacks class/);

  fs.writeFileSync(reviewPath, JSON.stringify(review('bad-value', [])));
  res = run(['--generation', '1', '--review', reviewPath, '--report', reportPath, '--implementer-engine', 'grok']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /empty class_sites/);

  fs.writeFileSync(reviewPath, JSON.stringify(review('bad-value', ['a.js:1'])));
  fs.writeFileSync(reportPath, JSON.stringify({ note: 'no scan' }));
  res = run(['--generation', '1', '--review', reviewPath, '--report', reportPath, '--implementer-engine', 'grok']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /missing class_scan for bad-value/);
  const rejected = JSON.parse(fs.readFileSync(path.join(ledger, 'review-p', 'class-gate.json'), 'utf8'));
  assert.equal(rejected.merged, false);
  assert.equal(rejected.missing_class, 'bad-value');

  fs.writeFileSync(reportPath, JSON.stringify(reportFor('bad-value')));
  for (const klass of CLASSES) {
    fs.writeFileSync(prevPath, JSON.stringify(review(klass, ['a.js:1'])));
    fs.writeFileSync(reviewPath, JSON.stringify(review(klass, ['b.js:9'])));
    fs.writeFileSync(reportPath, JSON.stringify(reportFor(klass)));
    res = run([
      '--generation', '2', '--review', reviewPath, '--report', reportPath,
      '--prev', prevPath, '--implementer-engine', 'grok', '--ladder', 'grok,other-engine',
    ]);
    assert.equal(res.status, 0, res.stderr);
    const state = JSON.parse(fs.readFileSync(path.join(ledger, 'review-p', 'class-gate.json'), 'utf8'));
    assert.equal(state.reason, `same_class_repeat:${klass}`);
    assert.equal(state.to, 'other-engine');
    assert.notEqual(state.to, state.from);
    const brief = fs.readFileSync(path.join(ledger, 'review-p', 'g2', 'hands-brief.md'), 'utf8');
    assert.match(brief, new RegExp(`Class ${klass} sites`));
    assert.match(brief, /class_scan/);
    assert.match(brief, /other-engine/);
  }

  fs.writeFileSync(prevPath, JSON.stringify(review('bad-value', ['a.js:1'])));
  fs.writeFileSync(reviewPath, JSON.stringify(review('missing-field', ['c.js:3'])));
  fs.writeFileSync(reportPath, JSON.stringify(reportFor('missing-field')));
  res = run([
    '--generation', '2', '--review', reviewPath, '--report', reportPath,
    '--prev', prevPath, '--implementer-engine', 'grok', '--ladder', 'grok,other-engine',
  ]);
  assert.equal(res.status, 0, res.stderr);
  const quiet = JSON.parse(fs.readFileSync(path.join(ledger, 'review-p', 'class-gate.json'), 'utf8'));
  assert.equal(quiet.status, 'accepted');
  assert.equal(quiet.reason, undefined);
});

// depth0-R (PM ruling 01M9SS39Q6 item 3) + review astra D0R: the coverage-class demotion is gated
// on the generation cap — a coverage finding with a written scenario demotes ONLY at the cap
// (generationAtCap), below the cap it stays blocking; a blocking finding whose failure_scenario
// is present and empty keeps no_reachable_scenario at every admission. A product defect with a
// written scenario is untouched. A missing field is scenario_missing, not this demotion.
// Negative controls: (1) remove the cap gate (coverage demotes at any generation) and the
// below-cap assertion turns red; (2) restore the unanchored substring match and the
// latest-version case demotes (red).
test('demoteNoScenario: coverage class demotes at the cap only; defect with scenario stays', () => {
  // Below the cap (no generationAtCap): a coverage class with a scenario written stays blocking.
  const earlyCoverage = findingClass.demoteNoScenario({
    severity: 'Major', class: 'test-coverage', class_sites: ['a.js:1'], failure_scenario: 'input -> wrong', text: 'coverage gap',
  });
  assert.equal(earlyCoverage.demoted, false, 'a coverage class below the cap is not demoted (review astra D0R premature-coverage-demotion)');
  assert.equal(earlyCoverage.finding.severity, 'Major');
  // At the cap: a coverage class demotes even with a scenario written, with coverage_class.
  const covWithScenario = findingClass.demoteNoScenario({
    severity: 'Major', class: 'test_coverage', class_sites: ['a.js:1'], failure_scenario: 'input -> wrong', text: 'coverage gap',
  }, { generationAtCap: true });
  assert.equal(covWithScenario.demoted, true, 'at the cap a coverage class demotes even with a scenario written');
  assert.equal(covWithScenario.finding.demotion_reason, 'coverage_class');
  const covNoScenario = findingClass.demoteNoScenario({
    severity: 'Major', class: 'test-coverage', class_sites: ['a.js:1'], failure_scenario: '', text: 'coverage gap',
  }, { generationAtCap: true });
  assert.equal(covNoScenario.demoted, true);
  assert.equal(covNoScenario.finding.severity, 'Minor');
  assert.equal(covNoScenario.finding.demotion_reason, 'coverage_class');
  const negControl = findingClass.demoteNoScenario({
    severity: 'Major', class: 'negative-control', class_sites: ['a.js:1'], failure_scenario: 'input -> wrong', text: 'x',
  }, { generationAtCap: true });
  assert.equal(negControl.demoted, true);
  assert.equal(negControl.finding.demotion_reason, 'coverage_class');
  // The no-reachable-scenario rule still demotes an explicitly empty field at EVERY admission.
  const noScenario = findingClass.demoteNoScenario({
    severity: 'Major', class: 'logic-drift', class_sites: ['a.js:1'], failure_scenario: '', text: 'no scenario',
  });
  assert.equal(noScenario.demoted, true);
  assert.equal(noScenario.finding.demotion_reason, 'no_reachable_scenario');
  const noScenarioAtCap = findingClass.demoteNoScenario({
    severity: 'Major', class: 'logic-drift', class_sites: ['a.js:1'], failure_scenario: '', text: 'no scenario',
  }, { generationAtCap: true });
  assert.equal(noScenarioAtCap.demoted, true, 'no-scenario demotion fires at the cap too');
  assert.equal(noScenarioAtCap.finding.demotion_reason, 'no_reachable_scenario');
  const defect = findingClass.demoteNoScenario({
    severity: 'Major', class: 'logic-drift', class_sites: ['a.js:1'], failure_scenario: 'empty input -> uncaught TypeError', text: 'defect',
  });
  assert.equal(defect.demoted, false, 'a product defect with a reachable scenario is not demoted');
  assert.equal(defect.finding.severity, 'Major');
  const minor = findingClass.demoteNoScenario({
    severity: 'Minor', class: 'test-coverage', class_sites: ['a.js:1'], text: 'note',
  }, { generationAtCap: true });
  assert.equal(minor.demoted, false, 'a non-blocking severity is never demoted');
});

// review astra D0R cap-stamp-precedence: a finding ADMITTED (stamped demoted_to_note) before the
// cap keeps its stamp, but at the cap the shared precedence rule applies to stamped findings too —
// coverage outranks the stale no_reachable_scenario stamp. demoteNoScenario on a stamped finding
// at the cap re-decides the reason through the SAME precedence (coverage class FIRST): a stamped
// coverage-class finding gets coverage_class, a stamped non-coverage finding keeps its recorded
// reason. The stamp itself is never undone (the finding stays a note); only the recorded reason
// follows the precedence. Negative control: make demotionDecision ignore the coverage branch for
// findings that already carry demoted_to_note and the coverage assertion below turns red
// (no_reachable_scenario) while convergence still assigns coverage_class — the drift.
test('demoteNoScenario: stamped coverage finding at the cap re-decides to coverage_class', () => {
  // A coverage-class finding stamped no_reachable_scenario at admission (the no-scenario rule ran,
  // coverage was NOT demoted early), re-judged at the cap: coverage precedence outranks the stamp.
  const stampedCoverage = findingClass.demoteNoScenario({
    severity: 'Major', class: 'test-coverage', class_sites: ['a.js:1'], failure_scenario: '', text: 'coverage gap',
    demoted_to_note: true, demotion_reason: 'no_reachable_scenario',
  }, { generationAtCap: true });
  assert.equal(stampedCoverage.demoted, true, 'a stamped blocking coverage finding is re-demoted at the cap');
  assert.equal(stampedCoverage.finding.demotion_reason, 'coverage_class',
    'coverage precedence outranks the stale admission stamp at the cap (review astra D0R cap-stamp-precedence)');
  // A stamped NON-coverage finding keeps its recorded reason: the no-scenario stamp is correct.
  const stampedPlain = findingClass.demoteNoScenario({
    severity: 'Major', class: 'logic-drift', class_sites: ['a.js:1'], failure_scenario: '', text: 'no scenario',
    demoted_to_note: true, demotion_reason: 'no_reachable_scenario',
  }, { generationAtCap: true });
  assert.equal(stampedPlain.demoted, true);
  assert.equal(stampedPlain.finding.demotion_reason, 'no_reachable_scenario',
    'a non-coverage stamp keeps its reason — coverage precedence only applies to coverage classes');
  // The stamp is never undone: the finding stays a note at Minor either way.
  assert.equal(stampedCoverage.finding.severity, 'Minor');
  assert.equal(stampedPlain.finding.severity, 'Minor');
  // review astra D0R3 cap-stamp-negative-control: the precedence rule is verified through the
  // STAMPED finding itself — a coverage-class finding already carrying demoted_to_note with
  // no_reachable_scenario. At the cap the shared precedence outranks the stale stamp (coverage
  // class FIRST), so the recorded reason flips to coverage_class; the stamp is never undone.
  // Negative control: make demotionDecision ignore the coverage branch for findings that already
  // carry demoted_to_note (the precedence reverted) and the assertion below turns red
  // (no_reachable_scenario) while the cap path in hetero-review-loop.test.js still assigns
  // coverage_class — the drift astra D0R3 names.
  const minorStampedCoverage = findingClass.demoteNoScenario({
    severity: 'Minor', class: 'test-coverage', class_sites: ['a.js:1'], text: 'coverage note stamped at admission',
    demoted_to_note: true, demotion_reason: 'no_reachable_scenario',
  }, { generationAtCap: true });
  // demoteNoScenario does NOT re-decide a non-blocking finding: it keeps the stamp verbatim.
  // (The cap's re-decision of a stamped Minor is capDemoteDecision's job — the collect-to-finalize
  // regression in hetero-review-loop.test.js covers that path end to end.)
  assert.equal(minorStampedCoverage.demoted, false,
    'demoteNoScenario leaves a stamped Minor coverage finding undemoted (non-blocking severity is not re-decided here)');
  assert.equal(minorStampedCoverage.finding.demotion_reason, 'no_reachable_scenario',
    'the admission stamp survives demoteNoScenario untouched');
  assert.equal(minorStampedCoverage.finding.severity, 'Minor');
  // The shared precedence rule on the SAME stamped input at BLOCKING severity: coverage wins at
  // the cap, the stamp is kept below the cap (the blocking path the admission/cap rules share).
  const blockingStampedDecision = findingClass.demotionDecision({
    severity: 'Major', class: 'test-coverage', class_sites: ['a.js:1'], failure_scenario: '',
    demoted_to_note: true, demotion_reason: 'no_reachable_scenario',
  }, { generationAtCap: true });
  assert.equal(blockingStampedDecision.demoted, true);
  assert.equal(blockingStampedDecision.reason, 'coverage_class',
    'the shared precedence rule decides coverage_class for the stamped coverage input at the cap');
  const blockingStampedEarly = findingClass.demotionDecision({
    severity: 'Major', class: 'test-coverage', class_sites: ['a.js:1'], failure_scenario: '',
    demoted_to_note: true, demotion_reason: 'no_reachable_scenario',
  }, { generationAtCap: false });
  assert.equal(blockingStampedEarly.demoted, true, 'the no-scenario rule still demotes below the cap');
  assert.equal(blockingStampedEarly.reason, 'no_reachable_scenario',
    'below the cap the coverage branch is gated: the stamped reason is kept');
});

// review astra D0R coverage-substring-match: the coverage-class match is on COMPLETE normalized
// terms, never an unanchored substring. "latest-version" contains the substring "test" (in
// "latest") but is not a coverage class — it must NOT be demoted, at the cap or below.
// Negative control: restore the old /test|coverage|negative[- ]?control/ substring match and the
// latest-version assertions below turn red (the finding demotes with coverage_class).
test('isCoverageClass matches whole terms only: latest-version is not a coverage class', () => {
  assert.equal(findingClass.isCoverageClass('latest-version'), false, 'latest-version must not match the test substring inside latest');
  assert.equal(findingClass.isCoverageClass('latest'), false);
  assert.equal(findingClass.isCoverageClass('contest'), false, 'contest contains test but is not a coverage class');
  assert.equal(findingClass.isCoverageClass('coverage-matrix'), true, 'coverage as a whole term matches');
  assert.equal(findingClass.isCoverageClass('test-coverage'), true);
  assert.equal(findingClass.isCoverageClass('test_coverage'), true);
  assert.equal(findingClass.isCoverageClass('Test Coverage'), true);
  assert.equal(findingClass.isCoverageClass('negative-control'), true);
  assert.equal(findingClass.isCoverageClass('negative control'), true);
  assert.equal(findingClass.isCoverageClass('latest-test'), true, 'test as a whole term matches');
  // End to end: a reachable Major defect in latest-version stays blocking at the cap.
  const latestVersion = findingClass.demoteNoScenario({
    severity: 'Major', class: 'latest-version', class_sites: ['a.js:1'], failure_scenario: 'stale cache -> wrong version served', text: 'reachable defect',
  }, { generationAtCap: true });
  assert.equal(latestVersion.demoted, false, 'a reachable latest-version defect is not demoted at the cap');
  assert.equal(latestVersion.finding.severity, 'Major');
});

// Ticket 01MAAR2ME9G92DSCQEHHDC3C73: a missing failure_scenario field is not
// evidence that the scenario is unreachable. Keep the original severity, mark
// scenario_missing, and leave the chair to judge. Only a field that is present
// and judged unreachable (empty / whitespace) demotes to a note.
// Negative control: treat a missing field as no_reachable_scenario and the
// first assertions turn red (severity Minor, demoted_to_note).
test('missing failure_scenario keeps MUST-FIX and marks scenario_missing; explicit unreachable demotes', () => {
  const missing = findingClass.demoteNoScenario({
    severity: 'Major',
    class: 'logic-drift',
    class_sites: ['a.js:1'],
    text: 'MUST-FIX real defect with no failure_scenario field',
  });
  assert.equal(missing.demoted, false, 'a missing failure_scenario field must not demote a MUST-FIX');
  assert.equal(missing.finding.severity, 'Major', 'missing field keeps the original severity');
  assert.equal(missing.finding.scenario_missing, true, 'missing field is marked scenario_missing for the chair');
  assert.equal(missing.finding.demoted_to_note, undefined, 'missing field is not stamped demoted_to_note');

  const admitted = findingClass.validateReview({
    findings: [{
      id: 'seat-finding',
      seat: 's1',
      severity: 'Major',
      class: 'record-shape-mismatch',
      class_sites: ['a.js:1'],
      text: 'MUST-FIX with only class/id/seat/severity/text',
    }],
  });
  assert.equal(admitted.ok, true);
  assert.equal(admitted.findings[0].severity, 'Major', 'validateReview keeps MUST-FIX when the field is absent');
  assert.equal(admitted.findings[0].scenario_missing, true);
  assert.equal(admitted.findings[0].demoted_to_note, undefined);

  const unreachable = findingClass.demoteNoScenario({
    severity: 'Major',
    class: 'logic-drift',
    class_sites: ['a.js:1'],
    failure_scenario: '',
    text: 'MUST-FIX with an explicitly empty failure_scenario',
  });
  assert.equal(unreachable.demoted, true, 'an explicitly filled unreachable scenario still demotes');
  assert.equal(unreachable.finding.severity, 'Minor');
  assert.equal(unreachable.finding.demotion_reason, 'no_reachable_scenario');
  assert.notEqual(unreachable.finding.scenario_missing, true, 'an explicit empty field is unreachable, not scenario_missing');

  const whitespace = findingClass.demoteNoScenario({
    severity: 'Major',
    class: 'logic-drift',
    class_sites: ['a.js:1'],
    failure_scenario: '   ',
    text: 'MUST-FIX with a whitespace-only failure_scenario',
  });
  assert.equal(whitespace.demoted, true);
  assert.equal(whitespace.finding.demotion_reason, 'no_reachable_scenario');
});

// Ticket 01MAAR2ME9G92DSCQEHHDC3C73 repair: review-seat findings_list items are
// strings, not objects, so they have no failure_scenario field. Parse
// failure_scenario= (and synonyms such as 失敗情境：) from the text. A parsed
// unreachable value demotes to a note; no marker stays scenario_missing and
// MUST-FIX. Negative control: skip the parse and the unreachable string stays
// Major with scenario_missing.
test('string finding with unreachable failure_scenario= demotes to a note', () => {
  const text = [
    '🟠 [str-empty] MUST-FIX real defect',
    'class: logic-drift',
    'class_sites: a.js:1',
    'failure_scenario=',
  ].join('\n');
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].severity, 'Minor', 'unreachable string scenario demotes to a note');
  assert.equal(result.findings[0].demoted_to_note, true);
  assert.equal(result.findings[0].demotion_reason, 'no_reachable_scenario');
  assert.notEqual(result.findings[0].scenario_missing, true);

  const zh = findingClass.validateReviewText([
    '🟠 [str-zh] MUST-FIX real defect',
    'class: logic-drift',
    'class_sites: a.js:1',
    '失敗情境：',
  ].join('\n'));
  assert.equal(zh.ok, true, zh.reason);
  assert.equal(zh.findings[0].severity, 'Minor', 'empty 失敗情境： is unreachable');
  assert.equal(zh.findings[0].demotion_reason, 'no_reachable_scenario');

  const listed = findingClass.validateReview({
    findings: [[
      '🟠 [str-list] MUST-FIX real defect',
      'class: logic-drift',
      'class_sites: a.js:1',
      'failure_scenario=',
    ].join('\n')],
  });
  assert.equal(listed.ok, true, listed.reason);
  assert.equal(listed.findings[0].severity, 'Minor');
  assert.equal(listed.findings[0].demotion_reason, 'no_reachable_scenario');
});

test('string finding without a scenario marker stays MUST-FIX and marks scenario_missing', () => {
  const text = [
    '🟠 [str-missing] MUST-FIX real defect',
    'class: logic-drift',
    'class_sites: a.js:1',
  ].join('\n');
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].severity, 'Major', 'no marker keeps MUST-FIX');
  assert.equal(result.findings[0].scenario_missing, true);
  assert.equal(result.findings[0].demoted_to_note, undefined);

  const listed = findingClass.validateReview({
    findings: [[
      '🟠 [str-list-missing] MUST-FIX real defect',
      'class: logic-drift',
      'class_sites: a.js:1',
    ].join('\n')],
  });
  assert.equal(listed.ok, true, listed.reason);
  assert.equal(listed.findings[0].severity, 'Major');
  assert.equal(listed.findings[0].scenario_missing, true);
});

// Ticket 01MAAR2ME9G92DSCQEHHDC3C73 repair: parseScenarioMarker used `\s*`
// around the separator, and `\s` matches newlines, so an empty marker that is
// not the last line captured the following field. That value looked reachable,
// the finding stayed Major, and a truly unreachable string finding was not
// demoted. Negative control: restore `\s*` around the separator and this
// assertion turns red (severity Major, scenario `class: logic-drift`).
test('empty failure_scenario= before the next field line stays empty and demotes', () => {
  const text = [
    '🟠 [str-cross] MUST-FIX real defect',
    'failure_scenario=',
    'class: logic-drift',
    'class_sites: a.js:1',
  ].join('\n');
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].failure_scenario, '', 'empty marker must not capture the following field line');
  assert.equal(result.findings[0].severity, 'Minor', 'unreachable empty marker before the next field still demotes');
  assert.equal(result.findings[0].demoted_to_note, true);
  assert.equal(result.findings[0].demotion_reason, 'no_reachable_scenario');
  assert.notEqual(result.findings[0].scenario_missing, true);
});

// Ticket 01MAAR2ME9G92DSCQEHHDC3C73 repair: the same regex matched
// failure_scenario / 失敗情境 after any whitespace, so claim prose ending in
// `failure_scenario=` was treated as a present empty scenario and the MUST-FIX
// was silently demoted. Negative control: drop the line-start anchor and this
// assertion turns red (severity Minor, demoted_to_note).
test('claim prose ending in failure_scenario= is not a field line and stays MUST-FIX', () => {
  const text = [
    '🟠 [str-unanchored] MUST-FIX real defect',
    'class: logic-drift',
    'class_sites: a.js:1',
    'the claim prose ends with failure_scenario=',
  ].join('\n');
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].severity, 'Major', 'prose ending in failure_scenario= is not a present empty scenario');
  assert.equal(result.findings[0].scenario_missing, true);
  assert.equal(result.findings[0].demoted_to_note, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(result.findings[0], 'failure_scenario'), false);
});

// Inline class/class_sites on the same line as the prose (fleet--claude
// review-1798608584-2800788-8637: valid review judged no_verdict).
test('inline class and class_sites after prose on one line validate', () => {
  const text = '🟠 [partial-evidence-lost] MUST-FIX A replay killed by the timeout keeps no evidence. class: incomplete-evidence; class_sites: ["deploy/mirror-min/replay.sh:40", "deploy/mirror-min/replay.sh:42"]; failure_scenario: a candidate times out before its receipt is written.';
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].class, 'incomplete-evidence');
  assert.deepEqual(result.findings[0].class_sites, ['deploy/mirror-min/replay.sh:40', 'deploy/mirror-min/replay.sh:42']);
});

test('inline class_sites with a bracket inside a quoted path parses whole', () => {
  const text = '🟡 [quoted-closing-bracket] MUST-FIX example. class: truncated-json-array; class_sites: ["src/a]b.js:10"]; failure_scenario: valid JSON path truncated at inner bracket.';
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.findings[0].class_sites, ['src/a]b.js:10']);
});

test('prose mentioning class: does not shadow the standalone class field', () => {
  const text = [
    '🟠 [prose-class-shadowing] MUST-FIX the claim says `the class: broken; crashes`',
    'class: incorrect-crash',
    'class_sites: a.js:1',
    'failure_scenario: prose first match would pick broken.',
  ].join('\n');
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.findings[0].class, 'incorrect-crash');
});

test('inline class immediately before class_sites wins over earlier prose class:', () => {
  const text = '🟠 [inline-class-shadowed] MUST-FIX the class: old-value; was renamed. class: intended-value; class_sites: ["a.js:1"]';
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.findings[0].class, 'intended-value');
});

test('standalone class field after class_sites still validates', () => {
  const text = [
    '🟠 [class-field-order] MUST-FIX example.',
    'class_sites: ["a.js:1"]',
    'class: missing-check',
    'failure_scenario: class field after sites.',
  ].join('\n');
  const result = findingClass.validateReviewText(text);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.findings[0].class, 'missing-check');
});
