#!/usr/bin/env node
'use strict';
// score.js -- score a role-kit none/kit/placebo run under --out.
//
// Reads <out>/cells/*.json (latest attempt per cell_id), writes JSON and a short
// text summary. The expected cell count is NOT hardcoded: it is
//   topic count x 3 groups x reps
// derived from the topics file (--topics, or <out>/topics.json) and/or
// <out>/freeze.json (params.reps, and a topic count when freeze carries one).
// If the count cannot be derived from those sources the run is refused: no
// guessing. A topics file may also carry `excluded_before_start`; those
// entries are reported verbatim (id and reason, unrewritten).
//
// Pass rule (unchanged): valid cells == expected, kit - none >= 10 percentage
// points AND kit - placebo >= 10 percentage points, paired topic wins > losses
// for both comparisons, and every valid cell's role-kit id matches. If valid
// cells < expected the verdict is "incomplete": pass is null.
// Otherwise the verdict is three-way:
//   pass        every pass condition holds;
//   no_effect   both gaps' 95% bootstrap CI upper bounds are below 10pp
//               (resampling by topic, 10000 draws, fixed seed, a topic's
//               cells drawn together);
//   inconclusive complete but neither of the above.

const fs = require('fs');
const path = require('path');

const GROUPS = ['none', 'kit', 'placebo'];
const THRESHOLD_PP = 10;
const BOOTSTRAP_RESAMPLES = 10000;
const BOOTSTRAP_SEED = 20261223;
const BOOTSTRAP_LEVEL = 0.95;

function round4(x) {
  return Number(x.toFixed(4));
}

function loadJsonFile(file, what) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { throw new Error(`${what} unreadable ${file}: ${e.message}`); }
  try { return JSON.parse(raw); } catch (e) { throw new Error(`${what} is not JSON ${file}: ${e.message}`); }
}

// Topics-file shape mirrors run-cells.js loadTopics: a bare array, or
// {topics:[...]}. An optional top-level `reps` (or params.reps) and
// `excluded_before_start` are honoured when present.
function topicsDocParts(doc, source) {
  if (Array.isArray(doc)) return { topics: doc, reps: null, hasExcluded: false, excluded: [] };
  if (doc && typeof doc === 'object' && Array.isArray(doc.topics)) {
    const reps = doc.reps !== undefined ? doc.reps : (doc.params && doc.params.reps !== undefined ? doc.params.reps : null);
    return {
      topics: doc.topics,
      reps,
      hasExcluded: Object.prototype.hasOwnProperty.call(doc, 'excluded_before_start'),
      excluded: doc.excluded_before_start,
    };
  }
  throw new Error(`topics file must be an array or {topics:[...]}: ${source}`);
}

function normalizeExcluded(raw, source) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`excluded_before_start must be an array: ${source}`);
  return raw.map((entry) => {
    if (typeof entry === 'string') return { id: entry, reason: null };
    if (entry && typeof entry === 'object') {
      const id = entry.id !== undefined ? entry.id : (entry.topic_id !== undefined ? entry.topic_id
        : (entry.topic !== undefined ? entry.topic : (entry.number !== undefined ? entry.number : entry.no)));
      if (typeof id !== 'string' || !id) throw new Error(`excluded_before_start entry has no topic id: ${source}`);
      const reason = entry.reason !== undefined ? entry.reason : entry.why;
      return { id, reason: reason === undefined ? null : reason };
    }
    throw new Error(`excluded_before_start entry must be a string or object: ${source}`);
  });
}

function freezeTopicCount(freeze) {
  if (Array.isArray(freeze.topics)) return freeze.topics.length;
  for (const k of ['topic_count', 'topics_count', 'topicCount', 'num_topics']) {
    if (Number.isInteger(freeze[k])) return freeze[k];
  }
  const p = freeze.params;
  if (p && typeof p === 'object') {
    for (const k of ['topic_count', 'topics_count', 'topicCount', 'num_topics']) {
      if (Number.isInteger(p[k])) return p[k];
    }
  }
  return null;
}

function freezeReps(freeze) {
  if (freeze.params && typeof freeze.params === 'object' && Number.isInteger(freeze.params.reps)) return freeze.params.reps;
  if (Number.isInteger(freeze.reps)) return freeze.reps;
  return null;
}

function freezeTopicsPath(freeze) {
  for (const k of ['topics_path', 'topics_file', 'topics']) {
    if (typeof freeze[k] === 'string') return freeze[k];
  }
  const p = freeze.params;
  if (p && typeof p === 'object') {
    for (const k of ['topics_path', 'topics_file']) {
      if (typeof p[k] === 'string') return p[k];
    }
  }
  return null;
}

function resolveExpectation(outDir, opts = {}) {
  const out = path.resolve(outDir);
  const topicsPathOpt = typeof opts.topicsPath === 'string' ? opts.topicsPath
    : (typeof opts.topics === 'string' ? opts.topics : null);
  let topicCount = null;
  let reps = null;
  let excluded = [];
  let excludedFromTopicsFile = false;

  if (topicsPathOpt) {
    const parts = topicsDocParts(loadJsonFile(topicsPathOpt, 'topics file'), topicsPathOpt);
    topicCount = parts.topics.length;
    if (parts.reps !== null) reps = parts.reps;
    excludedFromTopicsFile = parts.hasExcluded;
    excluded = normalizeExcluded(parts.excluded, topicsPathOpt);
  } else {
    const topicsJson = path.join(out, 'topics.json');
    if (fs.existsSync(topicsJson)) {
      const parts = topicsDocParts(loadJsonFile(topicsJson, 'topics file'), topicsJson);
      topicCount = parts.topics.length;
      if (parts.reps !== null) reps = parts.reps;
      excludedFromTopicsFile = parts.hasExcluded;
      excluded = normalizeExcluded(parts.excluded, topicsJson);
    }
  }

  const freezePath = path.join(out, 'freeze.json');
  if (fs.existsSync(freezePath)) {
    const freeze = loadJsonFile(freezePath, 'freeze.json');
    if (!freeze || typeof freeze !== 'object' || Array.isArray(freeze)) throw new Error(`freeze.json must be an object: ${freezePath}`);
    if (topicCount === null) {
      topicCount = freezeTopicCount(freeze);
      if (topicCount === null && freezeTopicsPath(freeze)) {
        const tp = freezeTopicsPath(freeze);
        const parts = topicsDocParts(loadJsonFile(tp, 'topics file'), tp);
        topicCount = parts.topics.length;
        if (reps === null && parts.reps !== null) reps = parts.reps;
        if (!excludedFromTopicsFile) {
          excludedFromTopicsFile = parts.hasExcluded;
          excluded = normalizeExcluded(parts.excluded, tp);
        }
      }
    }
    if (reps === null) reps = freezeReps(freeze);
    if (!excludedFromTopicsFile && Object.prototype.hasOwnProperty.call(freeze, 'excluded_before_start')) {
      excluded = normalizeExcluded(freeze.excluded_before_start, freezePath);
    }
  }

  if (topicCount === null || reps === null) {
    throw new Error(`找不到應有格數來源：需要題目數與重考次數，請提供 --topics 題目檔，或在 <out> 放 freeze.json（需含題目數與 params.reps）或 topics.json；不猜格數（out=${out}）`);
  }
  if (!Number.isInteger(topicCount) || topicCount < 1) throw new Error(`題目數必須為正整數，得到 ${topicCount}`);
  if (!Number.isInteger(reps) || reps < 1) throw new Error(`重考次數必須為正整數，得到 ${reps}`);
  return {
    topic_count: topicCount,
    groups: GROUPS.length,
    reps,
    required_valid_cells: topicCount * GROUPS.length * reps,
    excluded_before_start: excluded,
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 95% percentile CI for the kit-vs-other pass-rate gap (in percentage points),
// resampling topics with replacement so all of a topic's cells move together.
// Returns null when no topic has valid cells in both groups.
function bootstrapGapCI(kitByTopic, otherByTopic) {
  const topics = [...kitByTopic.keys()].filter((t) => otherByTopic.has(t)).sort();
  if (!topics.length) return null;
  const rng = mulberry32(BOOTSTRAP_SEED);
  const n = topics.length;
  const gaps = new Array(BOOTSTRAP_RESAMPLES);
  for (let i = 0; i < BOOTSTRAP_RESAMPLES; i += 1) {
    let kitSum = 0; let otherSum = 0;
    for (let j = 0; j < n; j += 1) {
      const t = topics[Math.floor(rng() * n)];
      kitSum += kitByTopic.get(t);
      otherSum += otherByTopic.get(t);
    }
    gaps[i] = ((kitSum - otherSum) / n) * 100;
  }
  gaps.sort((a, b) => a - b);
  const loIdx = Math.floor((1 - BOOTSTRAP_LEVEL) / 2 * BOOTSTRAP_RESAMPLES);
  const hiIdx = Math.ceil((1 - (1 - BOOTSTRAP_LEVEL) / 2) * BOOTSTRAP_RESAMPLES) - 1;
  return { lower: round4(gaps[loIdx]), upper: round4(gaps[hiIdx]), level: BOOTSTRAP_LEVEL, resamples: BOOTSTRAP_RESAMPLES, seed: BOOTSTRAP_SEED };
}

function perTopicPassRates(groupCells) {
  const acc = new Map();
  for (const r of groupCells) {
    if (!acc.has(r.topic_id)) acc.set(r.topic_id, []);
    acc.get(r.topic_id).push(isPassed(r.passed) ? 1 : 0);
  }
  const rates = new Map();
  for (const [t, vals] of acc) rates.set(t, vals.reduce((s, x) => s + x, 0) / vals.length);
  return rates;
}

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

function scoreOut(outDir, opts = {}) {
  const out = path.resolve(outDir);
  const expectation = resolveExpectation(out, opts);
  const required = expectation.required_valid_cells;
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
  // Role-kit ids: every valid non-none cell must carry exactly the id the run
  // froze for its group, and every valid none cell must carry none. When a
  // record has no expected id recorded, the actual id must at least agree
  // within its group (no two distinct ids inside one group).
  const roleKitIds = {};
  let roleKitMismatch = false;
  for (const g of GROUPS) {
    const ids = new Set();
    for (const r of groupCells[g]) {
      if (g === 'none') {
        if (r.role_kit !== null && r.role_kit !== undefined) roleKitMismatch = true;
        continue;
      }
      if (typeof r.expected_role_kit === 'string' && r.expected_role_kit) {
        if (r.role_kit !== r.expected_role_kit) roleKitMismatch = true;
      } else if (typeof r.role_kit === 'string' && r.role_kit) {
        ids.add(r.role_kit);
      } else {
        roleKitMismatch = true;
      }
    }
    roleKitIds[g] = [...ids].sort();
    if (ids.size > 1) roleKitMismatch = true;
  }

  const cond = {
    valid_cells: validTotal === required,
    gap_kit_none_ge_10pp: enabled && gapAtLeast10pp(passedCounts.kit, validCounts.kit, passedCounts.none, validCounts.none),
    gap_kit_placebo_ge_10pp: enabled && gapAtLeast10pp(passedCounts.kit, validCounts.kit, passedCounts.placebo, validCounts.placebo),
    wins_gt_losses_kit_none: pairKitNone.wins > pairKitNone.losses,
    wins_gt_losses_kit_placebo: pairKitPlacebo.wins > pairKitPlacebo.losses,
    role_kit_ids_match: !roleKitMismatch,
  };

  let verdict;
  let pass;
  let ci = null;
  if (validTotal < required) {
    verdict = 'incomplete';
    pass = null;
  } else {
    const kitRates = perTopicPassRates(groupCells.kit);
    const ciNone = bootstrapGapCI(kitRates, perTopicPassRates(groupCells.none));
    const ciPlacebo = bootstrapGapCI(kitRates, perTopicPassRates(groupCells.placebo));
    ci = { kit_minus_none: ciNone, kit_minus_placebo: ciPlacebo };
    pass = cond.valid_cells && cond.gap_kit_none_ge_10pp && cond.gap_kit_placebo_ge_10pp
      && cond.wins_gt_losses_kit_none && cond.wins_gt_losses_kit_placebo && cond.role_kit_ids_match;
    if (pass) {
      verdict = 'pass';
    } else if (ciNone && ciPlacebo && ciNone.upper < THRESHOLD_PP && ciPlacebo.upper < THRESHOLD_PP) {
      verdict = 'no_effect';
    } else {
      verdict = 'inconclusive';
    }
  }

  return {
    verdict,
    pass,
    required_valid_cells: required,
    topic_count: expectation.topic_count,
    reps: expectation.reps,
    groups: expectation.groups,
    threshold_pp: THRESHOLD_PP,
    excluded_before_start: expectation.excluded_before_start,
    valid_cells: { ...validCounts, total: validTotal },
    passed_cells: passedCounts,
    pass_rate: passRate,
    gap_kit_minus_none_pp: gapKitNone,
    gap_kit_minus_placebo_pp: gapKitPlacebo,
    ci_kit_minus_none_pp: ci ? ci.kit_minus_none : null,
    ci_kit_minus_placebo_pp: ci ? ci.kit_minus_placebo : null,
    role_kit_ids: roleKitIds,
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
  const ciText = (c) => (c ? `[${c.lower.toFixed(2)}, ${c.upper.toFixed(2)}]pp 95%` : 'n/a');
  const verdictText = {
    pass: '通過',
    no_effect: '無效果',
    inconclusive: '分不出來',
    incomplete: '未考完',
  }[r.verdict] || r.verdict;
  const lines = [];
  lines.push(`角色套件 AB：${verdictText}${r.pass === null ? '' : `（pass=${r.pass}）`}`);
  lines.push(`有效格數：none=${r.valid_cells.none} kit=${r.valid_cells.kit} placebo=${r.valid_cells.placebo} 共=${r.valid_cells.total}/${r.required_valid_cells}（題目 ${r.topic_count} × 3 組 × 重考 ${r.reps} 次）`);
  lines.push(`通過率：none=${pct(r.pass_rate.none)} kit=${pct(r.pass_rate.kit)} placebo=${pct(r.pass_rate.placebo)}`);
  lines.push(`差距：kit−none=${pp(r.gap_kit_minus_none_pp)}（95% 信賴區間 ${ciText(r.ci_kit_minus_none_pp)}） kit−placebo=${pp(r.gap_kit_minus_placebo_pp)}（95% 信賴區間 ${ciText(r.ci_kit_minus_placebo_pp)}）`);
  lines.push(`配對 kit 對 none：勝=${r.paired.kit_vs_none.wins} 敗=${r.paired.kit_vs_none.losses} 平=${r.paired.kit_vs_none.ties}`);
  lines.push(`配對 kit 對 placebo：勝=${r.paired.kit_vs_placebo.wins} 敗=${r.paired.kit_vs_placebo.losses} 平=${r.paired.kit_vs_placebo.ties}`);
  lines.push(`kit_loaded：none=${pct(r.kit_loaded_rate.none)} kit=${pct(r.kit_loaded_rate.kit)} placebo=${pct(r.kit_loaded_rate.placebo)}`);
  const fails = Object.entries(r.failure_reasons).map(([k, v]) => `${k}=${v}`).join(' ') || 'none';
  lines.push(`失敗原因：${fails}`);
  lines.push(`infra=${r.infra_count} invalid=${r.invalid_count}`);
  if (Array.isArray(r.excluded_before_start) && r.excluded_before_start.length) {
    lines.push('開考前剔除：');
    for (const e of r.excluded_before_start) {
      lines.push(e.reason === null || e.reason === undefined ? `  ${e.id}` : `  ${e.id}：${e.reason}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

module.exports = { scoreOut, resolveExpectation, bootstrapGapCI, gapAtLeast10pp, gapPercentPoints, failureCategory, THRESHOLD_PP, BOOTSTRAP_RESAMPLES, BOOTSTRAP_SEED };

if (require.main === module) {
  try {
    const argv = process.argv.slice(2);
    let out = null;
    let topics = null;
    let jsonOnly = false;
    for (let i = 0; i < argv.length; i += 1) {
      if (argv[i] === '--out') { out = argv[i + 1]; i += 1; }
      else if (argv[i] === '--topics') { topics = argv[i + 1]; i += 1; }
      else if (argv[i] === '--json') jsonOnly = true;
      else throw new Error(`unknown option ${argv[i]}`);
    }
    if (!out) throw new Error('--out <dir> is required');
    const r = scoreOut(out, { topicsPath: topics });
    process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    if (!jsonOnly) process.stdout.write(`\n${shortText(r)}`);
  } catch (e) {
    process.stderr.write(`score: ${e.message}\n`);
    process.exit(2);
  }
}
