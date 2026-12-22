#!/usr/bin/env node
'use strict';
// score.js -- score a role-kit none/kit/placebo run under --out.
//
// Reads <out>/cells/*.json (latest attempt per cell_id), writes JSON and a short
// text summary. The pass rule is fixed:
//   * valid cells == 180
//   * kit - none >= 10 percentage points AND kit - placebo >= 10 percentage points
//   * for both comparisons, paired topic wins > losses (two reps averaged per topic)
// If valid cells < 180 the verdict is "incomplete": pass is null, neither pass nor fail.

const fs = require('fs');
const path = require('path');

const GROUPS = ['none', 'kit', 'placebo'];
const REQUIRED_VALID_CELLS = 180;
const THRESHOLD_PP = 10;

function gapAtLeast10pp(aPass, aTotal, bPass, bTotal) {
  if (!(aTotal > 0) || !(bTotal > 0)) return false;
  const ap = BigInt(aPass); const at = BigInt(aTotal);
  const bp = BigInt(bPass); const bt = BigInt(bTotal);
  return BigInt(10) * (ap * bt - bp * at) >= at * bt;
}

function gapPercentPoints(aPass, aTotal, bPass, bTotal) {
  if (!(aTotal > 0) || !(bTotal > 0)) return null;
  const n = aPass * bTotal - bPass * aTotal;
  const d = aTotal * bTotal;
  return Number(((n * 100) / d).toFixed(4));
}

function loadRecords(outDir) {
  const dir = path.join(outDir, 'cells');
  const recs = [];
  if (!fs.existsSync(dir)) return recs;
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    let rec;
    try { rec = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { throw new Error(`unreadable cell record ${p}: ${e.message}`); }
    if (!rec || typeof rec.cell_id !== 'string' || !GROUPS.includes(rec.group)) throw new Error(`malformed cell record ${p}`);
    recs.push({ ...rec, _file: name });
  }
  return recs;
}

function isPassed(v) {
  return v === true || v === 1;
}

function failureCategory(r) {
  if (r.timed_out === true) return 'timeout';
  const st = r.final_status || 'unknown';
  if (st === 'timeout' || st === 'timed_out' || st === 'verify_timeout') return 'timeout';
  if (st === 'no_op') return 'no_op';
  if (st === 'verify_failed') return 'verify_failed';
  if (st === 'failure') return 'failure';
  if (st === 'committed') return 'acceptance_failed';
  return st;
}

function scoreOut(outDir) {
  const out = path.resolve(outDir);
  const all = loadRecords(out);
  const byCell = new Map();
  for (const r of all) {
    if (!byCell.has(r.cell_id)) byCell.set(r.cell_id, []);
    byCell.get(r.cell_id).push(r);
  }
  const latest = [];
  for (const [, recs] of byCell) {
    recs.sort((a, b) => (Number(a.attempt) || 0) - (Number(b.attempt) || 0) || String(a._file).localeCompare(String(b._file)));
    latest.push(recs[recs.length - 1]);
  }

  const valid = latest.filter((r) => r.invalid !== true && r.infra_failure !== true);
  const validCounts = Object.fromEntries(GROUPS.map((g) => [g, 0]));
  const passedCounts = Object.fromEntries(GROUPS.map((g) => [g, 0]));
  const groupCells = Object.fromEntries(GROUPS.map((g) => [g, []]));
  for (const r of valid) {
    validCounts[r.group] += 1;
    groupCells[r.group].push(r);
    if (isPassed(r.passed)) passedCounts[r.group] += 1;
  }
  const validTotal = valid.length;

  const passRate = {};
  for (const g of GROUPS) passRate[g] = validCounts[g] ? passedCounts[g] / validCounts[g] : null;

  const gapKitNone = gapPercentPoints(passedCounts.kit, validCounts.kit, passedCounts.none, validCounts.none);
  const gapKitPlacebo = gapPercentPoints(passedCounts.kit, validCounts.kit, passedCounts.placebo, validCounts.placebo);

  const paired = (other) => {
    const topics = new Set();
    for (const g of ['kit', other]) for (const r of groupCells[g]) topics.add(r.topic_id);
    const avg = { kit: new Map(), [other]: new Map() };
    for (const g of ['kit', other]) {
      for (const r of groupCells[g]) {
        if (!avg[g].has(r.topic_id)) avg[g].set(r.topic_id, []);
        avg[g].get(r.topic_id).push(isPassed(r.passed) ? 1 : 0);
      }
    }
    let wins = 0; let losses = 0; let ties = 0; let compared = 0;
    for (const t of topics) {
      const ka = avg.kit.get(t); const oa = avg[other].get(t);
      if (!ka || !ka.length || !oa || !oa.length) continue;
      compared += 1;
      const k = ka.reduce((s, x) => s + x, 0) / ka.length;
      const o = oa.reduce((s, x) => s + x, 0) / oa.length;
      if (k > o) wins += 1;
      else if (k < o) losses += 1;
      else ties += 1;
    }
    return { wins, losses, ties, topics: compared };
  };
  const pairKitNone = paired('none');
  const pairKitPlacebo = paired('placebo');

  const kitLoadedRate = {};
  for (const g of GROUPS) {
    const cells = latest.filter((r) => r.group === g);
    const ok = cells.filter((r) => r.kit_loaded === true).length;
    kitLoadedRate[g] = cells.length ? ok / cells.length : null;
  }

  const failureReasons = {};
  for (const r of valid) {
    if (isPassed(r.passed)) continue;
    const cat = failureCategory(r);
    failureReasons[cat] = (failureReasons[cat] || 0) + 1;
  }
  const sortedFailures = Object.fromEntries(Object.keys(failureReasons).sort().map((k) => [k, failureReasons[k]]));

  const infraCount = latest.filter((r) => r.infra_failure === true).length;
  const invalidCount = latest.filter((r) => r.invalid === true).length;
  const infraAttempts = all.filter((r) => r.infra_failure === true).length;
  const invalidAttempts = all.filter((r) => r.invalid === true).length;

  const enabled = validTotal > 0 && validCounts.none > 0 && validCounts.kit > 0 && validCounts.placebo > 0;
  const cond = {
    valid_cells_180: validTotal === REQUIRED_VALID_CELLS,
    gap_kit_none_ge_10pp: enabled && gapAtLeast10pp(passedCounts.kit, validCounts.kit, passedCounts.none, validCounts.none),
    gap_kit_placebo_ge_10pp: enabled && gapAtLeast10pp(passedCounts.kit, validCounts.kit, passedCounts.placebo, validCounts.placebo),
    wins_gt_losses_kit_none: pairKitNone.wins > pairKitNone.losses,
    wins_gt_losses_kit_placebo: pairKitPlacebo.wins > pairKitPlacebo.losses,
  };

  let verdict;
  let pass;
  if (validTotal < REQUIRED_VALID_CELLS) {
    verdict = 'incomplete';
    pass = null;
  } else {
    pass = cond.valid_cells_180 && cond.gap_kit_none_ge_10pp && cond.gap_kit_placebo_ge_10pp
      && cond.wins_gt_losses_kit_none && cond.wins_gt_losses_kit_placebo;
    verdict = pass ? 'pass' : 'not_pass';
  }

  return {
    verdict,
    pass,
    required_valid_cells: REQUIRED_VALID_CELLS,
    threshold_pp: THRESHOLD_PP,
    valid_cells: { ...validCounts, total: validTotal },
    passed_cells: passedCounts,
    pass_rate: passRate,
    gap_kit_minus_none_pp: gapKitNone,
    gap_kit_minus_placebo_pp: gapKitPlacebo,
    paired: {
      kit_vs_none: pairKitNone,
      kit_vs_placebo: pairKitPlacebo,
    },
    kit_loaded_rate: kitLoadedRate,
    failure_reasons: sortedFailures,
    infra_count: infraCount,
    invalid_count: invalidCount,
    infra_attempts: infraAttempts,
    invalid_attempts: invalidAttempts,
    conditions: cond,
    total_records: all.length,
    cells: latest.length,
  };
}

function shortText(r) {
  const pct = (x) => (x === null ? 'n/a' : `${(x * 100).toFixed(2)}%`);
  const pp = (x) => (x === null ? 'n/a' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}pp`);
  const lines = [];
  lines.push(`rolekit AB: ${r.verdict}${r.pass === null ? '' : ` (pass=${r.pass})`}`);
  lines.push(`valid cells: none=${r.valid_cells.none} kit=${r.valid_cells.kit} placebo=${r.valid_cells.placebo} total=${r.valid_cells.total}/${r.required_valid_cells}`);
  lines.push(`pass rate: none=${pct(r.pass_rate.none)} kit=${pct(r.pass_rate.kit)} placebo=${pct(r.pass_rate.placebo)}`);
  lines.push(`gaps: kit-none=${pp(r.gap_kit_minus_none_pp)} kit-placebo=${pp(r.gap_kit_minus_placebo_pp)}`);
  lines.push(`paired kit vs none: W=${r.paired.kit_vs_none.wins} L=${r.paired.kit_vs_none.losses} T=${r.paired.kit_vs_none.ties}`);
  lines.push(`paired kit vs placebo: W=${r.paired.kit_vs_placebo.wins} L=${r.paired.kit_vs_placebo.losses} T=${r.paired.kit_vs_placebo.ties}`);
  lines.push(`kit_loaded: none=${pct(r.kit_loaded_rate.none)} kit=${pct(r.kit_loaded_rate.kit)} placebo=${pct(r.kit_loaded_rate.placebo)}`);
  const fails = Object.entries(r.failure_reasons).map(([k, v]) => `${k}=${v}`).join(' ') || 'none';
  lines.push(`failure reasons: ${fails}`);
  lines.push(`infra=${r.infra_count} invalid=${r.invalid_count}`);
  return `${lines.join('\n')}\n`;
}

module.exports = { scoreOut, gapAtLeast10pp, gapPercentPoints, failureCategory, REQUIRED_VALID_CELLS, THRESHOLD_PP };

if (require.main === module) {
  try {
    const argv = process.argv.slice(2);
    let out = null;
    let jsonOnly = false;
    for (let i = 0; i < argv.length; i += 1) {
      if (argv[i] === '--out') { out = argv[i + 1]; i += 1; }
      else if (argv[i] === '--json') jsonOnly = true;
      else throw new Error(`unknown option ${argv[i]}`);
    }
    if (!out) throw new Error('--out <dir> is required');
    const r = scoreOut(out);
    process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    if (!jsonOnly) process.stdout.write(`\n${shortText(r)}`);
  } catch (e) {
    process.stderr.write(`score: ${e.message}\n`);
    process.exit(2);
  }
}
