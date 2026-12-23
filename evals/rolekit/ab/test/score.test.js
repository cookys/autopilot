'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const score = require('../score.js');
const { tmpDir, rm, writeCell } = require('./helpers.js');

function baseRecord(out, { cell_id, topic_id, group, rep = 1, passed = false, final_status = 'committed', timed_out = false, invalid = false, infra_failure = false, kit_loaded = true, attempt = 1, acceptance_rc = null, role_kit, expected_role_kit }) {
  const rec = {
    cell_id,
    topic_id,
    group,
    rep,
    attempt,
    run_id: `run-${cell_id}`,
    final_status,
    commit: final_status === 'committed' ? 'a'.repeat(40) : null,
    acceptance_rc: acceptance_rc === null ? (passed ? 0 : 1) : acceptance_rc,
    passed,
    role_kit: role_kit !== undefined ? role_kit : (group === 'none' ? null : 'b'.repeat(64)),
    expected_role_kit: expected_role_kit !== undefined ? expected_role_kit : (group === 'none' ? null : 'b'.repeat(64)),
    kit_loaded,
    timed_out,
    infra_failure,
    infra_reason: infra_failure ? 'engine_unavailable' : null,
    invalid,
    invalid_reason: invalid ? 'missing_kit_record' : null,
  };
  writeCell(out, rec);
  return rec;
}

function grid(out, topicCount, passedFor) {
  let n = 0;
  for (let t = 0; t < topicCount; t += 1) {
    for (let rep = 1; rep <= 2; rep += 1) {
      for (const group of ['none', 'kit', 'placebo']) {
        const topic_id = `t${t}`;
        baseRecord(out, {
          cell_id: `${topic_id}__${group}__r${rep}`,
          topic_id,
          group,
          rep,
          passed: passedFor(t, group, rep),
        });
        n += 1;
      }
    }
  }
  // The run's topics file: topic count and reps (2) from which the expected
  // cell count is derived (topicCount x 3 groups x 2 reps).
  writeTopicsFile(out, topicCount, 2);
  return n;
}

function topicsDoc(topicCount, reps, excluded) {
  const topics = [];
  for (let t = 0; t < topicCount; t += 1) topics.push({ id: `t${t}` });
  const doc = { topics };
  if (reps !== undefined) doc.reps = reps;
  if (excluded !== undefined) doc.excluded_before_start = excluded;
  return doc;
}

function writeTopicsFile(out, topicCount, reps, excluded) {
  fs.writeFileSync(path.join(out, 'topics.json'), JSON.stringify(topicsDoc(topicCount, reps, excluded), null, 2));
}

function writeTopicsAt(file, topicCount, reps, excluded) {
  fs.writeFileSync(file, JSON.stringify(topicsDoc(topicCount, reps, excluded), null, 2));
}

function writeFreeze(out, topicCount, reps) {
  fs.writeFileSync(path.join(out, 'freeze.json'), JSON.stringify({
    schema: 1,
    seed: 20261222,
    topics_sha256: '0'.repeat(64),
    kit_sha256: '0'.repeat(64),
    placebo_sha256: '0'.repeat(64),
    params_sha256: '0'.repeat(64),
    params: { reps, topic_count: topicCount },
  }, null, 2));
}

test('score: exactly 10 percentage points with more wins than losses passes', () => {
  const out = tmpDir('rkab-score-');
  try {
    const n = grid(out, 30, (t, group) => (group === 'kit' ? t < 18 : t < 15));
    assert.strictEqual(n, 180);
    const r = score.scoreOut(out);
    assert.strictEqual(r.valid_cells.total, 180);
    assert.strictEqual(r.gap_kit_minus_none_pp, 10);
    assert.strictEqual(r.gap_kit_minus_placebo_pp, 10);
    assert.deepStrictEqual(r.paired.kit_vs_none, { wins: 3, losses: 0, ties: 27, topics: 30 });
    assert.deepStrictEqual(r.paired.kit_vs_placebo, { wins: 3, losses: 0, ties: 27, topics: 30 });
    assert.strictEqual(r.kit_loaded_rate.none, 1);
    assert.strictEqual(r.kit_loaded_rate.kit, 1);
    assert.strictEqual(r.kit_loaded_rate.placebo, 1);
    assert.strictEqual(r.verdict, 'pass');
    assert.strictEqual(r.pass, true);
    assert.ok(r.conditions.gap_kit_none_ge_10pp && r.conditions.gap_kit_placebo_ge_10pp);
    assert.ok(r.conditions.wins_gt_losses_kit_none && r.conditions.wins_gt_losses_kit_placebo);
    assert.ok(r.conditions.role_kit_ids_match);
    assert.strictEqual(r.required_valid_cells, 180);
    assert.strictEqual(r.ci_kit_minus_none_pp.resamples, 10000);
    assert.ok(r.ci_kit_minus_none_pp.upper > 10);
    assert.ok(r.ci_kit_minus_placebo_pp.upper > 10);
  } finally { rm(out); }
});

test('score: 9.9 percentage points is not enough; the threshold is exact, not float-rounded', () => {
  assert.strictEqual(score.gapAtLeast10pp(36, 60, 30, 60), true);
  assert.strictEqual(score.gapAtLeast10pp(7, 8, 97, 125), false);
  assert.strictEqual(score.gapAtLeast10pp(600, 1000, 501, 1000), false);
  assert.strictEqual(score.gapAtLeast10pp(600, 1000, 500, 1000), true);
  const out = tmpDir('rkab-score-');
  try {
    let i = 0;
    const add = (group, passed, count, prefix) => {
      for (let k = 0; k < count; k += 1) {
        baseRecord(out, {
          cell_id: `${prefix}${k}`,
          topic_id: `${prefix}t${k % 30}`,
          group,
          rep: Math.floor(k / 30) + 1,
          passed: k < passed,
        });
        i += 1;
      }
    };
    add('none', 97, 125, 'n');
    add('kit', 7, 8, 'k');
    add('placebo', 0, 47, 'p');
    assert.strictEqual(i, 180);
    // 30 topics x 3 groups x 2 reps: derived, not hardcoded.
    writeTopicsFile(out, 30, 2);
    const r = score.scoreOut(out);
    assert.strictEqual(r.valid_cells.total, 180);
    assert.strictEqual(r.gap_kit_minus_none_pp, 9.9);
    assert.strictEqual(r.conditions.gap_kit_none_ge_10pp, false);
    // The gap is just under 10pp and the topic bootstrap cannot separate it
    // from noise, so the three-way verdict is inconclusive, not no_effect.
    assert.strictEqual(r.verdict, 'inconclusive');
    assert.strictEqual(r.pass, false);
  } finally { rm(out); }
});

test('score: 10pp gaps but more paired losses than wins does not pass', () => {
  const out = tmpDir('rkab-score-');
  try {
    grid(out, 30, (t, group, rep) => {
      if (t <= 6) return group === 'kit';
      if (t <= 14) return (group === 'none' || group === 'placebo') && rep === 1;
      return false;
    });
    const r = score.scoreOut(out);
    assert.strictEqual(r.valid_cells.total, 180);
    assert.strictEqual(r.gap_kit_minus_none_pp, 10);
    assert.strictEqual(r.gap_kit_minus_placebo_pp, 10);
    assert.deepStrictEqual(r.paired.kit_vs_none, { wins: 7, losses: 8, ties: 15, topics: 30 });
    assert.deepStrictEqual(r.paired.kit_vs_placebo, { wins: 7, losses: 8, ties: 15, topics: 30 });
    assert.ok(r.conditions.gap_kit_none_ge_10pp && r.conditions.gap_kit_placebo_ge_10pp);
    assert.strictEqual(r.conditions.wins_gt_losses_kit_none, false);
    assert.strictEqual(r.conditions.wins_gt_losses_kit_placebo, false);
    assert.strictEqual(r.conditions.role_kit_ids_match, true);
    // Gaps reach 10pp but paired losses dominate: neither pass nor no_effect.
    assert.strictEqual(r.verdict, 'inconclusive');
    assert.strictEqual(r.pass, false);
  } finally { rm(out); }
});

test('score: 179 valid cells is incomplete, neither pass nor fail', () => {
  const out = tmpDir('rkab-score-');
  try {
    grid(out, 30, (t, group) => (group === 'kit' ? t < 18 : t < 15));
    fs.rmSync(path.join(out, 'cells', 't0__none__r1.a1.json'));
    const r = score.scoreOut(out);
    assert.strictEqual(r.valid_cells.total, 179);
    assert.strictEqual(r.required_valid_cells, 180);
    assert.strictEqual(r.topic_count, 30);
    assert.strictEqual(r.reps, 2);
    assert.strictEqual(r.conditions.valid_cells, false);
    assert.strictEqual(r.verdict, 'incomplete');
    assert.strictEqual(r.pass, null);
    assert.notStrictEqual(r.verdict, 'inconclusive');
    assert.notStrictEqual(r.verdict, 'pass');
  } finally { rm(out); }
});

test('score: failure reasons, infra and invalid counts are reported', () => {
  const out = tmpDir('rkab-score-');
  try {
    grid(out, 30, () => true);
    // turn six valid cells into distinct engine failures
    const cellsDir = path.join(out, 'cells');
    const rewrite = (id, patch) => {
      const file = path.join(cellsDir, `${id}.a1.json`);
      const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...rec, ...patch }, null, 2));
    };
    rewrite('t0__none__r1', { passed: false, final_status: 'failure' });
    rewrite('t0__none__r2', { passed: false, final_status: 'failure', timed_out: true });
    rewrite('t0__kit__r1', { passed: false, final_status: 'no_op' });
    rewrite('t0__kit__r2', { passed: false, final_status: 'verify_failed' });
    rewrite('t0__placebo__r1', { passed: false, final_status: 'committed', acceptance_rc: 1 });
    rewrite('t0__placebo__r2', { passed: false, final_status: 'failure' });
    baseRecord(out, { cell_id: 'inv1__kit__r1', topic_id: 'inv1', group: 'kit', invalid: true, kit_loaded: false });
    baseRecord(out, { cell_id: 'inf1__none__r1', topic_id: 'inf1', group: 'none', infra_failure: true, kit_loaded: false });
    const r = score.scoreOut(out);
    assert.strictEqual(r.valid_cells.total, 180);
    assert.deepStrictEqual(r.failure_reasons, {
      acceptance_failed: 1,
      failure: 2,
      no_op: 1,
      timeout: 1,
      verify_failed: 1,
    });
    assert.strictEqual(r.invalid_count, 1);
    assert.strictEqual(r.infra_count, 1);
    assert.strictEqual(r.invalid_attempts, 1);
    assert.strictEqual(r.infra_attempts, 1);
    assert.ok(r.kit_loaded_rate.kit < 1);
    assert.ok(r.kit_loaded_rate.none < 1);
    assert.strictEqual(r.kit_loaded_rate.placebo, 1);
  } finally { rm(out); }
});

test('score CLI prints JSON and a short Chinese text summary; --json prints JSON only', () => {
  const out = tmpDir('rkab-score-');
  try {
    grid(out, 30, (t, group) => (group === 'kit' ? t < 18 : t < 15));
    const cli = path.join(__dirname, '..', 'score.js');
    const plain = cp.spawnSync('node', [cli, '--out', out], { encoding: 'utf8' });
    assert.strictEqual(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /角色套件 AB：通過/);
    assert.match(plain.stdout, /有效格數：none=60 kit=60 placebo=60 共=180\/180/);
    assert.match(plain.stdout, /95% 信賴區間/);
    const json = cp.spawnSync('node', [cli, '--out', out, '--json'], { encoding: 'utf8' });
    assert.strictEqual(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.strictEqual(parsed.verdict, 'pass');
  } finally { rm(out); }
});

test('score: 22 topics give 132 expected cells from the topics file; 131 is incomplete', () => {
  const out = tmpDir('rkab-score-');
  try {
    const n = grid(out, 22, (t, group) => (group === 'kit' ? t < 14 : t < 11));
    assert.strictEqual(n, 132);
    const r = score.scoreOut(out);
    assert.strictEqual(r.required_valid_cells, 132);
    assert.strictEqual(r.topic_count, 22);
    assert.strictEqual(r.reps, 2);
    assert.strictEqual(r.valid_cells.total, 132);
    assert.strictEqual(r.verdict, 'pass');
    assert.strictEqual(r.pass, true);
    fs.rmSync(path.join(out, 'cells', 't0__none__r1.a1.json'));
    const short = score.scoreOut(out);
    assert.strictEqual(short.valid_cells.total, 131);
    assert.strictEqual(short.required_valid_cells, 132);
    assert.strictEqual(short.verdict, 'incomplete');
    assert.strictEqual(short.pass, null);
  } finally { rm(out); }
});

test('score: expected count comes from freeze.json (params.reps + topic_count) when no topics file', () => {
  const out = tmpDir('rkab-score-');
  try {
    grid(out, 30, (t, group) => (group === 'kit' ? t < 18 : t < 15));
    fs.rmSync(path.join(out, 'topics.json'));
    writeFreeze(out, 30, 2);
    const r = score.scoreOut(out);
    assert.strictEqual(r.required_valid_cells, 180);
    assert.strictEqual(r.verdict, 'pass');
  } finally { rm(out); }
});

test('score: expected count is read from --topics and errors out when no source is present', () => {
  const out = tmpDir('rkab-score-');
  const topicsFile = path.join(tmpDir('rkab-topics-'), 'topics.json');
  try {
    grid(out, 30, (t, group) => (group === 'kit' ? t < 18 : t < 15));
    fs.rmSync(path.join(out, 'topics.json'));
    writeTopicsAt(topicsFile, 30, 2);
    const r = score.scoreOut(out, { topicsPath: topicsFile });
    assert.strictEqual(r.required_valid_cells, 180);
    assert.strictEqual(r.verdict, 'pass');
    const bare = tmpDir('rkab-score-');
    try {
      grid(bare, 30, () => true);
      fs.rmSync(path.join(bare, 'topics.json'));
      assert.throws(() => score.scoreOut(bare), /找不到應有格數來源/);
    } finally { rm(bare); }
  } finally { rm(out); rm(path.dirname(topicsFile)); }
});

test('score: no_effect when both 95% CI upper bounds are below 10pp', () => {
  const out = tmpDir('rkab-score-');
  try {
    // Kit beats the controls by exactly one cell (one rep of one topic), so
    // the topic-bootstrap upper bounds stay well below 10pp.
    grid(out, 30, (t, group, rep) => (t < 15 || (group === 'kit' && t === 15 && rep === 1)));
    const r = score.scoreOut(out);
    assert.strictEqual(r.valid_cells.total, 180);
    assert.strictEqual(r.gap_kit_minus_none_pp, 1.6667);
    assert.strictEqual(r.gap_kit_minus_placebo_pp, 1.6667);
    assert.ok(r.ci_kit_minus_none_pp.upper < 10, `upper=${r.ci_kit_minus_none_pp.upper}`);
    assert.ok(r.ci_kit_minus_placebo_pp.upper < 10, `upper=${r.ci_kit_minus_placebo_pp.upper}`);
    assert.strictEqual(r.verdict, 'no_effect');
    assert.strictEqual(r.pass, false);
  } finally { rm(out); }
});

test('score: inconclusive when a gap sits near the threshold and the CI straddles 10pp', () => {
  const out = tmpDir('rkab-score-');
  try {
    // Mixed per-topic outcomes, so the topic bootstrap spreads: the point gap
    // is under 10pp but the 95% upper bound reaches past it.
    grid(out, 30, (t, group, rep) => {
      if (t < 10) return group === 'kit' ? rep === 1 : false;
      if (t < 20) return group !== 'kit' ? rep === 2 : false;
      return false;
    });
    const r = score.scoreOut(out);
    assert.strictEqual(r.gap_kit_minus_none_pp, 0);
    assert.ok(r.ci_kit_minus_none_pp.upper >= 10, `upper=${r.ci_kit_minus_none_pp.upper}`);
    assert.strictEqual(r.verdict, 'inconclusive');
    assert.strictEqual(r.pass, false);
  } finally { rm(out); }
});

test('score: bootstrap is deterministic across two runs on the same input', () => {
  const out = tmpDir('rkab-score-');
  try {
    grid(out, 30, (t, group) => (group === 'kit' ? t < 17 : t < 15));
    const first = score.scoreOut(out);
    const second = score.scoreOut(out);
    assert.deepStrictEqual(second.ci_kit_minus_none_pp, first.ci_kit_minus_none_pp);
    assert.deepStrictEqual(second.ci_kit_minus_placebo_pp, first.ci_kit_minus_placebo_pp);
    assert.strictEqual(second.verdict, first.verdict);
  } finally { rm(out); }
});

test('score: excluded_before_start is echoed verbatim, id and reason unrewritten', () => {
  const out = tmpDir('rkab-score-');
  try {
    grid(out, 22, (t, group) => (group === 'kit' ? t < 14 : t < 11), );
    writeTopicsFile(out, 22, 2, [
      { id: 't99', reason: '題目在開考前重複：與 t3 同一任務' },
      { id: 't100', reason: 'brief 雜湊在凍結前變動（原文照抄：sha 不符）' },
    ]);
    const r = score.scoreOut(out);
    assert.deepStrictEqual(r.excluded_before_start, [
      { id: 't99', reason: '題目在開考前重複：與 t3 同一任務' },
      { id: 't100', reason: 'brief 雜湊在凍結前變動（原文照抄：sha 不符）' },
    ]);
    const cli = path.join(__dirname, '..', 'score.js');
    const plain = cp.spawnSync('node', [cli, '--out', out], { encoding: 'utf8' });
    assert.strictEqual(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /開考前剔除：/);
    assert.match(plain.stdout, /t99：題目在開考前重複：與 t3 同一任務/);
    assert.match(plain.stdout, /t100：brief 雜湊在凍結前變動（原文照抄：sha 不符）/);
  } finally { rm(out); }
});

test('score: a mismatched role-kit id blocks pass', () => {
  const out = tmpDir('rkab-score-');
  try {
    grid(out, 30, (t, group) => (group === 'kit' ? t < 18 : t < 15));
    const file = path.join(out, 'cells', 't0__kit__r1.a1.json');
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...rec, role_kit: 'c'.repeat(64) }, null, 2));
    const r = score.scoreOut(out);
    assert.strictEqual(r.conditions.role_kit_ids_match, false);
    assert.strictEqual(r.pass, false);
    assert.strictEqual(r.verdict, 'inconclusive');
  } finally { rm(out); }
});
