#!/usr/bin/env node
'use strict';

// compaction-cost.js — Measure post-compaction input-token cost delta across *.jsonl transcripts.
// Usage: node scripts/compaction-cost.js --dir <transcripts dir> [--json] [--recursive] [--curve]
//        node scripts/compaction-cost.js --events [file] [--json]

const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const args = { dir: null, json: false, recursive: false, curve: false, events: undefined, eventsFile: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' && i + 1 < argv.length) {
      args.dir = argv[++i];
    } else if (a === '--events') {
      args.events = true;
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) args.eventsFile = argv[++i];
    } else if (a === '--json') {
      args.json = true;
    } else if (a === '--recursive') {
      args.recursive = true;
    } else if (a === '--curve') {
      args.curve = true;
    } else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/compaction-cost.js --dir <transcripts dir> [--json] [--recursive] [--curve]');
      console.log('       node scripts/compaction-cost.js --events [file] [--json]');
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  if (args.events === undefined && !args.dir) {
    console.error('Missing required --dir <transcripts dir> (or --events [file])');
    process.exit(2);
  }
  return args;
}

function collectJsonlFiles(dir, recursive) {
  const out = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (recursive) out.push(...collectJsonlFiles(full, true));
    } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  out.sort();
  return out;
}

// Strict allowlist: never read or retain message.content or any other field.
function extractLineFields(raw) {
  const type = typeof raw.type === 'string' ? raw.type : null;
  const subtype = typeof raw.subtype === 'string' ? raw.subtype : null;
  const timestamp = raw.timestamp !== undefined ? raw.timestamp : null;
  const msg = raw.message && typeof raw.message === 'object' ? raw.message : null;
  const model = msg && typeof msg.model === 'string' ? msg.model : null;
  const u = msg && msg.usage && typeof msg.usage === 'object' ? msg.usage : null;
  const usage = u
    ? {
        input_tokens: Number(u.input_tokens) || 0,
        cache_read_input_tokens: Number(u.cache_read_input_tokens) || 0,
        cache_creation_input_tokens: Number(u.cache_creation_input_tokens) || 0,
        output_tokens: Number(u.output_tokens) || 0,
      }
    : null;
  return { type, subtype, timestamp, model, usage };
}

function inputSideTokens(usage) {
  if (!usage) return 0;
  return usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
}

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) {
    return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  }
  return sorted[base];
}

// 1MB blocks. A line may span blocks; incomplete trailing UTF-8 stays with the half-line.
const READ_CHUNK = 1024 * 1024;

function forEachFileLine(filePath, onLine) {
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(READ_CHUNK);
  let pending = Buffer.alloc(0);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, READ_CHUNK, null);
      if (n === 0) break;
      const data = pending.length ? Buffer.concat([pending, buf.subarray(0, n)]) : buf.subarray(0, n);
      let start = 0;
      for (let i = 0; i < data.length; i++) {
        if (data[i] !== 0x0a) continue;
        let end = i;
        if (end > start && data[end - 1] === 0x0d) end--;
        onLine(data.toString('utf8', start, end));
        start = i + 1;
      }
      pending = Buffer.from(data.subarray(start));
    }
    if (pending.length) onLine(pending.toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function analyzeFile(filePath) {
  const records = [];
  forEachFileLine(filePath, (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    records.push(extractLineFields(parsed));
  });

  const eventCosts = [];
  let skipped = 0;
  const syntheticSeen = new Set();

  // "<synthetic>" is not a turn and does not consume one of the 5 slots.
  function collectSide(start, step) {
    const turns = [];
    for (let j = start; j >= 0 && j < records.length && turns.length < 5; j += step) {
      const rec = records[j];
      if (rec.type === 'system' && rec.subtype === 'compact_boundary') break;
      if (rec.type === 'assistant' && rec.model === '<synthetic>') {
        syntheticSeen.add(j);
        continue;
      }
      if (rec.type === 'assistant' && rec.usage) turns.push(rec);
    }
    return turns;
  }

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.type !== 'system' || rec.subtype !== 'compact_boundary') continue;

    const before = collectSide(i - 1, -1);
    const after = collectSide(i + 1, 1);

    if (before.length < 5 || after.length < 5) {
      skipped++;
      continue;
    }

    const beforeInputs = before.map((r) => inputSideTokens(r.usage));
    const afterInputs = after.map((r) => inputSideTokens(r.usage));
    const beforeSum = beforeInputs.reduce((acc, n) => acc + n, 0);
    const afterSum = afterInputs.reduce((acc, n) => acc + n, 0);
    // before[0] is the turn nearest the boundary (scan walks toward it).
    const growth = Math.max(0, (beforeInputs[0] - beforeInputs[beforeInputs.length - 1]) / 4);
    const model = after[0].model || 'unknown';
    eventCosts.push({
      cost: afterSum - beforeSum,
      model,
      preSize: beforeSum / beforeInputs.length,
      postBase: afterSum / afterInputs.length,
      growth,
    });
  }

  return { eventCosts, skipped, syntheticExcluded: syntheticSeen.size };
}

// One compaction cycle: mean input across the climb from postBase B up to threshold T,
// plus the compaction turn (~T) spread over (T-B)/g turns. Undefined for T<=B.
function perTurnCost(T, B, g) {
  return (B + T) / 2 + (g * T) / (T - B);
}

function buildCurve(B, g) {
  if (!(typeof g === 'number' && g > 0) || typeof B !== 'number') {
    return { curve: null, note: 'insufficient_growth' };
  }
  const curve = [];
  for (let T = 150000; T <= 450000; T += 10000) {
    if (T <= B) continue;
    curve.push({ T, perTurn: perTurnCost(T, B, g) });
  }
  if (curve.length === 0) return { curve: null, note: 'insufficient_growth' };
  let minIdx = 0;
  for (let i = 1; i < curve.length; i++) {
    if (curve[i].perTurn < curve[minIdx].perTurn) minIdx = i;
  }
  const minPerTurn = curve[minIdx].perTurn;
  const limit = minPerTurn * 1.05;
  let from = minIdx;
  let to = minIdx;
  while (from > 0 && curve[from - 1].perTurn <= limit) from--;
  while (to + 1 < curve.length && curve[to + 1].perTurn <= limit) to++;
  // perTurnCost is undefined for T <= B: no 283k/400k comparison then.
  let gap283to400 = null;
  let verdict = 'insufficient_base';
  if (B < 283000) {
    const left = perTurnCost(283000, B, g);
    const right = perTurnCost(400000, B, g);
    gap283to400 = Math.abs(right - left) / Math.min(left, right);
    verdict = gap283to400 < 0.05 ? '差不多，維持現值' : '有差';
  }
  return {
    curve,
    minT: curve[minIdx].T,
    minPerTurn,
    flat: { from: curve[from].T, to: curve[to].T },
    gap283to400,
    verdict,
  };
}

function summarize(dir, recursive) {
  const files = collectJsonlFiles(dir, recursive);
  const allCosts = [];
  const preSizes = [];
  const postBases = [];
  const growths = [];
  const byModelCosts = new Map();
  let skipped = 0;
  let syntheticExcluded = 0;

  for (const f of files) {
    const res = analyzeFile(f);
    skipped += res.skipped;
    syntheticExcluded += res.syntheticExcluded;
    for (const ev of res.eventCosts) {
      allCosts.push(ev.cost);
      preSizes.push(ev.preSize);
      postBases.push(ev.postBase);
      growths.push(ev.growth);
      if (!byModelCosts.has(ev.model)) byModelCosts.set(ev.model, []);
      byModelCosts.get(ev.model).push(ev.cost);
    }
  }

  const sorted = allCosts.slice().sort((a, b) => a - b);
  const sortNum = (xs) => xs.slice().sort((a, b) => a - b);
  const byModel = {};
  for (const [model, costs] of Array.from(byModelCosts.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    byModel[model] = quantile(sortNum(costs), 0.5);
  }

  return {
    events: allCosts.length,
    skipped,
    median: quantile(sorted, 0.5),
    p25: quantile(sorted, 0.25),
    p75: quantile(sorted, 0.75),
    byModel,
    preSizeMedian: quantile(sortNum(preSizes), 0.5),
    postBaseMedian: quantile(sortNum(postBases), 0.5),
    growthMedian: quantile(sortNum(growths), 0.5),
    syntheticExcluded,
  };
}

function printEvents(args) {
  const lib = require('./lib/compaction-events.js');
  const file = args.eventsFile || lib.eventsFile();
  const rows = lib.pairEvents(lib.readEvents(file));
  if (args.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (!rows.length) {
    console.log('no compaction events');
    return;
  }
  const dash = (v) => (v === null || v === undefined ? '-' : String(v));
  console.log('start\tend\tminutes\tseat\ttrigger\tcap\tpost_context_tokens\tunpaired\tboundary_pre_tokens\tboundary_duration_ms\tid');
  for (const r of rows) {
    console.log([dash(r.start), dash(r.end), dash(r.minutes), dash(r.seat), dash(r.trigger), dash(r.cap_attached), dash(r.post_context_tokens), dash(r.unpaired), dash(r.boundary_pre_tokens), dash(r.boundary_duration_ms), dash(r.id)].join('\t'));
  }
}

function main() {
  const args = parseArgs(process.argv);
  if (args.events !== undefined) {
    printEvents(args);
    return;
  }
  if (!fs.existsSync(args.dir) || !fs.statSync(args.dir).isDirectory()) {
    console.error('Directory does not exist');
    process.exit(1);
  }
  const summary = summarize(args.dir, args.recursive);
  if (args.curve) Object.assign(summary, buildCurve(summary.postBaseMedian, summary.growthMedian));
  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`events: ${summary.events}`);
    console.log(`skipped: ${summary.skipped}`);
    console.log(`median: ${summary.median}`);
    console.log(`p25: ${summary.p25}`);
    console.log(`p75: ${summary.p75}`);
    const models = Object.entries(summary.byModel)
      .map(([m, v]) => `${m}=${v}`)
      .join(', ');
    console.log(`byModel: ${models || 'none'}`);
    console.log(`preSizeMedian: ${summary.preSizeMedian}`);
    console.log(`postBaseMedian: ${summary.postBaseMedian}`);
    console.log(`growthMedian: ${summary.growthMedian}`);
    console.log(`syntheticExcluded: ${summary.syntheticExcluded}`);
    if (args.curve) {
      console.log(`curve: ${summary.curve == null ? 'null' : JSON.stringify(summary.curve)}`);
      if (summary.note) console.log(`note: ${summary.note}`);
      if (summary.curve) {
        console.log(`minT: ${summary.minT}`);
        console.log(`minPerTurn: ${summary.minPerTurn}`);
        console.log(`flat: ${summary.flat.from} ${summary.flat.to}`);
        console.log(`gap283to400: ${summary.gap283to400}`);
        console.log(`verdict: ${summary.verdict}`);
      }
    }
  }
}

if (require.main === module) {
  main();
}

module.exports = { summarize, analyzeFile, extractLineFields, quantile, buildCurve, perTurnCost };
