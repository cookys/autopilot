#!/usr/bin/env node
'use strict';

// compaction-cost.js — Measure post-compaction input-token cost delta across *.jsonl transcripts.
// Usage: node scripts/compaction-cost.js --dir <transcripts dir> [--json] [--recursive]

const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const args = { dir: null, json: false, recursive: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' && i + 1 < argv.length) {
      args.dir = argv[++i];
    } else if (a === '--json') {
      args.json = true;
    } else if (a === '--recursive') {
      args.recursive = true;
    } else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/compaction-cost.js --dir <transcripts dir> [--json] [--recursive]');
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  if (!args.dir) {
    console.error('Missing required --dir <transcripts dir>');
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

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.type !== 'system' || rec.subtype !== 'compact_boundary') continue;

    const before = [];
    for (let j = i - 1; j >= 0 && before.length < 5; j--) {
      const prev = records[j];
      if (prev.type === 'system' && prev.subtype === 'compact_boundary') break;
      if (prev.type === 'assistant' && prev.usage) {
        before.push(prev);
      }
    }

    const after = [];
    for (let j = i + 1; j < records.length && after.length < 5; j++) {
      const next = records[j];
      if (next.type === 'system' && next.subtype === 'compact_boundary') break;
      if (next.type === 'assistant' && next.usage) {
        after.push(next);
      }
    }

    if (before.length < 5 || after.length < 5) {
      skipped++;
      continue;
    }

    const beforeSum = before.reduce((acc, r) => acc + inputSideTokens(r.usage), 0);
    const afterSum = after.reduce((acc, r) => acc + inputSideTokens(r.usage), 0);
    const model = after[0].model || 'unknown';
    eventCosts.push({ cost: afterSum - beforeSum, model });
  }

  return { eventCosts, skipped };
}

function summarize(dir, recursive) {
  const files = collectJsonlFiles(dir, recursive);
  const allCosts = [];
  const byModelCosts = new Map();
  let skipped = 0;

  for (const f of files) {
    const res = analyzeFile(f);
    skipped += res.skipped;
    for (const ev of res.eventCosts) {
      allCosts.push(ev.cost);
      if (!byModelCosts.has(ev.model)) byModelCosts.set(ev.model, []);
      byModelCosts.get(ev.model).push(ev.cost);
    }
  }

  const sorted = allCosts.slice().sort((a, b) => a - b);
  const byModel = {};
  for (const [model, costs] of Array.from(byModelCosts.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    const s = costs.slice().sort((a, b) => a - b);
    byModel[model] = quantile(s, 0.5);
  }

  return {
    events: allCosts.length,
    skipped,
    median: quantile(sorted, 0.5),
    p25: quantile(sorted, 0.25),
    p75: quantile(sorted, 0.75),
    byModel,
  };
}

function main() {
  const args = parseArgs(process.argv);
  if (!fs.existsSync(args.dir) || !fs.statSync(args.dir).isDirectory()) {
    console.error('Directory does not exist');
    process.exit(1);
  }
  const summary = summarize(args.dir, args.recursive);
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
  }
}

if (require.main === module) {
  main();
}

module.exports = { summarize, analyzeFile, extractLineFields, quantile };
