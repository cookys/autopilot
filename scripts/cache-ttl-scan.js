#!/usr/bin/env node
'use strict';

// cache-ttl-scan.js — flag transcript groups whose prompt-cache writes are mostly 5m TTL.
//
// Recursively scans --dir for *.jsonl (including subagents/). Per assistant line, reads
// ONLY usage.cache_creation.ephemeral_5m_input_tokens,
// usage.cache_creation.ephemeral_1h_input_tokens, isSidechain, agentId, sessionId,
// timestamp, and message.model. Message content and every other field are never
// copied, printed, or stored.
//
// Grouping: a line is subagent when isSidechain===true or the file sits under a
// subagents/ directory; those rows group by agentId, else the file basename.
// Other rows are main and group by sessionId, else the file basename.
//
// Hit: cache writes (5m+1h) >= 1000 and 1h share < 50%.
//
// Usage: node scripts/cache-ttl-scan.js --dir <transcripts-root> [--since <ISO>] [--json]
//        [--fail-on-hit]
// Exit: 0 ok (hits may be present); 2 usage/IO; 3 --fail-on-hit and hits.length > 0.
// IO failures (readdir/read on the transcript tree) exit 2 with a content-free
// diagnostic: no message text, error text, or path is ever printed.
// Tests: scripts/cache-ttl-scan.test.js

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const WRITE_MIN = 1000;
const RATIO_1H_MAX = 0.5;
// Default stream chunk; tests may shrink this via CACHE_TTL_SCAN_READ_CHUNK.
const DEFAULT_READ_CHUNK = 64 * 1024;

function readChunkSize() {
  const n = Number(process.env.CACHE_TTL_SCAN_READ_CHUNK);
  if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  return DEFAULT_READ_CHUNK;
}

function usage() {
  process.stdout.write(
    'Usage: node scripts/cache-ttl-scan.js --dir <transcripts-root> [--since <ISO>] [--json] [--fail-on-hit]\n' +
    'Exit: 0 ok (hits may be present); 2 usage/IO; 3 --fail-on-hit and a hit.\n');
}

function fail(msg, code) {
  process.stderr.write(`cache-ttl-scan: ${msg}\n`);
  process.exit(code == null ? 2 : code);
}

function parseArgs(argv) {
  const opts = { dir: null, sinceMs: null, json: false, failOnHit: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--fail-on-hit') { opts.failOnHit = true; continue; }
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--dir' || a === '--since') {
      const v = argv[i + 1];
      if (v == null || v.startsWith('--')) fail(`${a} requires a value`);
      i += 1;
      if (a === '--dir') opts.dir = v;
      else {
        const ms = Date.parse(v);
        if (!Number.isFinite(ms)) fail('--since needs an ISO timestamp');
        opts.sinceMs = ms;
      }
      continue;
    }
    fail(`unknown argument: ${a}`);
  }
  return opts;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isAssistant(o) {
  if (!o || typeof o !== 'object') return false;
  if (o.type === 'assistant') return true;
  return !!(o.message && typeof o.message === 'object' && o.message.role === 'assistant');
}

function underSubagents(filePath) {
  return filePath.split(path.sep).includes('subagents');
}

function walkJsonl(root, acc) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch { fail('cannot enumerate a directory under --dir'); }
  for (const ent of entries) {
    const p = path.join(root, ent.name);
    if (ent.isDirectory()) walkJsonl(p, acc);
    else if ((ent.isFile() || ent.isSymbolicLink()) && ent.name.endsWith('.jsonl')) acc.push(p);
  }
}

function groupKey(kind, id) {
  return `${kind}\t${id}`;
}

function ingestLine(line, sinceMs, fileIsSub, base, bump) {
  if (!line) return;
  let o;
  try { o = JSON.parse(line); } catch { return; }
  if (!isAssistant(o)) return;

  const tsRaw = typeof o.timestamp === 'string' ? o.timestamp : null;
  if (sinceMs != null) {
    const ts = tsRaw ? Date.parse(tsRaw) : NaN;
    if (!Number.isFinite(ts) || ts < sinceMs) return;
  }

  const msg = o.message && typeof o.message === 'object' ? o.message : null;
  const usage = msg && msg.usage && typeof msg.usage === 'object' ? msg.usage : null;
  const created = usage && usage.cache_creation && typeof usage.cache_creation === 'object'
    ? usage.cache_creation : null;
  const five = created ? num(created.ephemeral_5m_input_tokens) : 0;
  const one = created ? num(created.ephemeral_1h_input_tokens) : 0;
  // Allow-listed identity fields only; message.model is read and discarded.
  const model = msg && typeof msg.model === 'string' ? msg.model : null;
  void model;
  const sessionId = typeof o.sessionId === 'string' && o.sessionId ? o.sessionId : null;
  const agentId = typeof o.agentId === 'string' && o.agentId ? o.agentId : null;
  const side = o.isSidechain === true;
  const kind = side || fileIsSub ? 'subagent' : 'main';
  const id = kind === 'subagent' ? (agentId || base) : (sessionId || base);
  bump(kind, id, five, one);
}

async function scanFile(file, sinceMs, bump) {
  const base = path.basename(file, '.jsonl');
  const fileIsSub = underSubagents(file);
  const input = fs.createReadStream(file, {
    encoding: 'utf8',
    highWaterMark: readChunkSize(),
  });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) ingestLine(line, sinceMs, fileIsSub, base, bump);
  } catch {
    fail('cannot read a transcript file under --dir');
  } finally {
    lines.close();
    input.destroy();
  }
}

async function scan(dir, sinceMs) {
  const files = [];
  walkJsonl(dir, files);
  const groups = new Map();

  const bump = (kind, id, five, one) => {
    const key = groupKey(kind, id);
    let g = groups.get(key);
    if (!g) groups.set(key, g = { group: id, kind, five_m: 0, one_h: 0 });
    g.five_m += five;
    g.one_h += one;
  };

  for (const file of files) {
    await scanFile(file, sinceMs, bump);
  }

  const hits = [];
  let fiveTotal = 0;
  let oneTotal = 0;
  for (const g of groups.values()) {
    fiveTotal += g.five_m;
    oneTotal += g.one_h;
    const write = g.five_m + g.one_h;
    const ratio_1h = write === 0 ? 0 : g.one_h / write;
    if (write >= WRITE_MIN && ratio_1h < RATIO_1H_MAX) {
      hits.push({
        group: g.group,
        kind: g.kind,
        five_m: g.five_m,
        one_h: g.one_h,
        ratio_1h,
      });
    }
  }
  hits.sort((a, b) => a.kind.localeCompare(b.kind) || a.group.localeCompare(b.group));
  return {
    hits,
    totals: {
      groups: groups.size,
      hits: hits.length,
      five_m: fiveTotal,
      one_h: oneTotal,
    },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { usage(); return; }
  if (!opts.dir) fail('--dir is required');
  let st;
  try { st = fs.statSync(opts.dir); } catch { fail(`cannot read --dir`); }
  if (!st.isDirectory()) fail('--dir is not a directory');

  const result = await scan(opts.dir, opts.sinceMs);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    process.stdout.write(`hits ${result.totals.hits} groups ${result.totals.groups} five_m ${result.totals.five_m} one_h ${result.totals.one_h}\n`);
    for (const h of result.hits) {
      process.stdout.write(`${h.kind}\t${h.group}\t${h.five_m}\t${h.one_h}\t${h.ratio_1h}\n`);
    }
  }
  // Set the code and let Node drain stdout naturally: a hard process.exit() right
  // after a large write can truncate piped output mid-JSON.
  if (opts.failOnHit && result.hits.length > 0) process.exitCode = 3;
}

main();
