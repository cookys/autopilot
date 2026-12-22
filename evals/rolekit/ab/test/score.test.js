'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const score = require('../score.js');
const { tmpDir, rm, writeCell } = require('./helpers.js');

function baseRecord(out, { cell_id, topic_id, group, rep = 1, passed = false, final_status = 'committed', timed_out = false, invalid = false, infra_failure = false, kit_loaded = true, attempt = 1, acceptance_rc = null }) {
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
    role_kit: group === 'none' ? null : 'b'.repeat(64),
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
  return n;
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
    const r = score.scoreOut(out);
    assert.strictEqual(r.valid_cells.total, 180);
    assert.strictEqual(r.gap_kit_minus_none_pp, 9.9);
    assert.strictEqual(r.conditions.gap_kit_none_ge_10pp, false);
    assert.strictEqual(r.verdict, 'not_pass');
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
    assert.strictEqual(r.verdict, 'not_pass');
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
    assert.strictEqual(r.conditions.valid_cells_180, false);
    assert.strictEqual(r.verdict, 'incomplete');
    assert.strictEqual(r.pass, null);
    assert.notStrictEqual(r.verdict, 'not_pass');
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

test('score CLI prints JSON and a short text summary; --json prints JSON only', () => {
  const out = tmpDir('rkab-score-');
  try {
    grid(out, 30, (t, group) => (group === 'kit' ? t < 18 : t < 15));
    const cli = path.join(__dirname, '..', 'score.js');
    const plain = cp.spawnSync('node', [cli, '--out', out], { encoding: 'utf8' });
    assert.strictEqual(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /rolekit AB: pass/);
    assert.match(plain.stdout, /valid cells: none=60 kit=60 placebo=60 total=180\/180/);
    const json = cp.spawnSync('node', [cli, '--out', out, '--json'], { encoding: 'utf8' });
    assert.strictEqual(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.strictEqual(parsed.verdict, 'pass');
  } finally { rm(out); }
});
