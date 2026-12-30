#!/usr/bin/env node
'use strict';
// slim-first-round-compare.js — read-only before/after first-round token comparison per seat.
//
//   node scripts/slim-first-round-compare.js --cutoff <ISO-8601 | epoch-seconds>
//       [--ledger FILE]... [--first-round FILE]...
//       [--exclude NAME]... [--json] [--out FILE]
//
// Sources (numbers only; no conversation content is ever read):
//   (a) dispatch-usage ledger (dispatch_usage/1, scripts/lib/dispatch-usage.js):
//       <state dir>/dispatch-usage-YYYYMM.jsonl. Only role=implementer rows with a
//       non-empty per_request_tokens array; per_request_tokens[0] is the run's
//       first request. First-round tokens follow scripts/implementer-ctx-stats.js:
//       claude-family runners (claude-native, claude, cc-shim, claude-code) are
//       input_tokens + cached_input_tokens; every other runner counts
//       input_tokens only (cached_input_tokens when input_tokens is absent).
//       Rows of the same run_id are last-row-wins across all --ledger inputs.
//       Seat is the row's seat, falling back to requester.member; a row
//       without either is skipped. --out naming (through a symlink alias)
//       any input path is refused before writing, so a report can never
//       overwrite its own inputs.
//   (b) --first-round files: numbers-only JSONL samples, one per line, produced
//       locally by a probe such as scripts/measure-session-usage.js (usage fields
//       only). Fields: seat, role (main | implementer), ts or started_at (epoch
//       seconds or ISO string), input_tokens, cached_input_tokens,
//       cache_creation_input_tokens. First-round tokens are the sum of the three
//       token fields (missing fields count as 0; all three missing skips the line).
//       Extra fields are ignored and never printed. This script never opens a
//       transcript or any account config directory.
//
// Comparison: --cutoff is the slimming point; ts < cutoff is "before",
// ts >= cutoff is "after". Per (seat, role, period) the earliest sample wins and
// the group size is reported as before_n / after_n. Rows are sorted main first,
// then implementer, then seat lexicographic. A missing side prints 缺 in the
// table and null in JSON.
//
// Exclusion (built-in default list, --exclude appends): mnemos, phone-lab,
// openclaw-ops, alfred, 城之戰, revival.3d, twgameproject. A seat whose
// lowercased address contains any excluded word is dropped entirely and counted
// in excluded; excluded seats never appear in the output.
//
// Default output is a TSV table plus one summary line. --json prints
// {schema: "slim-first-round-compare/1", cutoff: <ISO>, rows, summary} instead.
// --out writes the stdout content to the named file only; otherwise stdout.
// Read-only: no state, ledger, or config file is ever created or modified.
// Exit: 0 done; 2 bad argument (missing/unparsable --cutoff, unknown flag,
// unreadable input). Bad data lines are skipped and counted, never fatal.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');

const DEFAULT_EXCLUDES = ['mnemos', 'phone-lab', 'openclaw-ops', 'alfred', '城之戰', 'revival.3d', 'twgameproject'];
const CACHE_ADDITIVE = new Set(['claude-native', 'claude', 'cc-shim', 'claude-code']);
const ROLE_ORDER = { main: 0, implementer: 1 };

function isNonNegInt(v) { return typeof v === 'number' && Number.isInteger(v) && v >= 0; }
function strOrNull(v) { return typeof v === 'string' && v.length > 0 ? v : null; }

function parseTs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    const s = v > 1e12 ? Math.floor(v / 1000) : Math.floor(v);
    return s >= 0 ? s : null;
  }
  if (typeof v === 'string' && v.length > 0 && v.length <= 40) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) { const s = Math.floor(t / 1000); return s >= 0 ? s : null; }
  }
  return null;
}

function parseArgs(argv) {
  const out = { cutoff: null, cutoffSec: null, ledgers: [], firstRounds: [], excludes: [...DEFAULT_EXCLUDES], json: false, out: null };
  const next = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new RangeError(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--cutoff') {
      const v = next(i, a); i += 1;
      if (/^\d+$/.test(v)) out.cutoffSec = Number(v);
      else { const t = Date.parse(v); if (!Number.isFinite(t)) throw new RangeError(`unparsable --cutoff: ${v}`); out.cutoffSec = Math.floor(t / 1000); }
      out.cutoff = new Date(out.cutoffSec * 1000).toISOString().replace(/\.000Z$/, 'Z');
    } else if (a === '--ledger') out.ledgers.push(next(i, a)), i += 1;
    else if (a === '--first-round') out.firstRounds.push(next(i, a)), i += 1;
    else if (a === '--exclude') out.excludes.push(next(i, a)), i += 1;
    else if (a === '--json') out.json = true;
    else if (a === '--out') out.out = next(i, a), i += 1;
    else throw new RangeError(`unknown argument ${a}`);
  }
  if (out.cutoffSec === null) throw new RangeError('--cutoff is required');
  return out;
}

function isExcluded(seat, excludes) {
  const s = String(seat || '').toLowerCase();
  return excludes.some((e) => s.includes(String(e).toLowerCase()));
}

// dispatch-usage row -> normalized sample {seat, role, ts, tokens} or null.
function ledgerSample(row) {
  if (!row || typeof row !== 'object' || row.role !== 'implementer') return null;
  const seat = strOrNull(row.seat) || strOrNull(row.requester && row.requester.member);
  if (!seat) return null;
  const ts = isNonNegInt(row.started_at) ? row.started_at : null;
  if (ts === null) return null;
  const prt = row.per_request_tokens;
  if (!Array.isArray(prt) || !prt.length) return null;
  const first = prt[0];
  if (!first || typeof first !== 'object') return null;
  const inp = isNonNegInt(first.input_tokens) ? first.input_tokens : null;
  const cached = isNonNegInt(first.cached_input_tokens) ? first.cached_input_tokens : null;
  if (inp === null && cached === null) return null;
  const tokens = CACHE_ADDITIVE.has(String(row.runner || '').toLowerCase())
    ? (inp || 0) + (cached || 0)
    : (inp !== null ? inp : cached);
  return { seat, role: 'implementer', ts, tokens };
}

// --first-round JSONL object -> normalized sample or null. Extra fields ignored.
function sampleFromObject(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const seat = strOrNull(o.seat);
  if (!seat) return null;
  if (o.role !== 'main' && o.role !== 'implementer') return null;
  const ts = parseTs(o.ts !== undefined ? o.ts : o.started_at);
  if (ts === null) return null;
  const fields = ['input_tokens', 'cached_input_tokens', 'cache_creation_input_tokens'];
  const vals = fields.map((k) => (typeof o[k] === 'number' && Number.isFinite(o[k]) && o[k] >= 0 ? o[k] : null));
  if (vals.every((v) => v === null)) return null;
  return { seat, role: o.role, ts, tokens: vals.reduce((a, v) => a + (v || 0), 0) };
}

function readLines(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { throw new RangeError(`cannot read ${file}: ${e.code || e.message}`); }
  return text.split('\n');
}

// Parse one ledger file into the shared byRun map (last row wins by run_id).
// Returns the number of bad lines skipped. Normalization happens only after
// every --ledger file has been read, so the map is shared across inputs.
function readLedgerRows(file, byRun) {
  let skipped = 0;
  for (const line of readLines(file)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { skipped += 1; continue; }
    if (!row || typeof row !== 'object' || typeof row.run_id !== 'string') { skipped += 1; continue; }
    byRun.set(row.run_id, row);
  }
  return skipped;
}

function samplesFromByRun(byRun) {
  const samples = [];
  let skipped = 0;
  for (const row of byRun.values()) {
    const s = ledgerSample(row);
    if (s) samples.push(s); else skipped += 1;
  }
  return { samples, skipped };
}

// Returns {samples, skipped}. Rows are deduped last-row-wins by run_id
// before sampling; every deduped row that yields no sample counts as skipped.
function collectLedger(file) {
  const byRun = new Map();
  const badLines = readLedgerRows(file, byRun);
  const { samples, skipped } = samplesFromByRun(byRun);
  return { samples, skipped: badLines + skipped };
}

// All --ledger files share one run_id map: the last row for a run_id across
// every input wins, and the run is counted once.
function collectLedgers(files) {
  const byRun = new Map();
  let badLines = 0;
  for (const f of files) badLines += readLedgerRows(f, byRun);
  const { samples, skipped } = samplesFromByRun(byRun);
  return { samples, skipped: badLines + skipped };
}

function collectFirstRound(file) {
  const samples = [];
  let skipped = 0;
  for (const line of readLines(file)) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { skipped += 1; continue; }
    const s = sampleFromObject(o);
    if (s) samples.push(s); else skipped += 1;
  }
  return { samples, skipped };
}

// samples: normalized {seat, role, ts, tokens}. Returns {rows, summary} where
// summary omits `skipped` (the caller knows how many input lines were dropped).
// Excluded samples are counted and never enter a group.
function buildComparison(samples, cutoffSec, excludeList) {
  const groups = new Map();
  let excluded = 0;
  for (const s of samples) {
    if (!s || typeof s !== 'object') continue;
    if (isExcluded(s.seat, excludeList || [])) { excluded += 1; continue; }
    const period = s.ts < cutoffSec ? 'before' : 'after';
    const key = `${s.seat}\0${s.role}`;
    let g = groups.get(key);
    if (!g) { g = { seat: s.seat, role: s.role, before: null, after: null, before_ts: null, after_ts: null, before_n: 0, after_n: 0 }; groups.set(key, g); }
    if (period === 'before') { g.before_n += 1; if (g.before_ts === null || s.ts < g.before_ts) { g.before_ts = s.ts; g.before = s.tokens; } }
    else { g.after_n += 1; if (g.after_ts === null || s.ts < g.after_ts) { g.after_ts = s.ts; g.after = s.tokens; } }
  }
  const rows = [...groups.values()].map((g) => ({
    seat: g.seat, role: g.role, before: g.before, after: g.after, before_n: g.before_n, after_n: g.after_n,
  }));
  rows.sort((a, b) => ((ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9)) || (a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0));
  const summary = {
    seats: rows.length,
    both: rows.filter((r) => r.before !== null && r.after !== null).length,
    before_only: rows.filter((r) => r.before !== null && r.after === null).length,
    after_only: rows.filter((r) => r.before === null && r.after !== null).length,
    excluded,
  };
  return { rows, summary };
}

function renderTable(rows, summary) {
  const L = ['seat\trole\tbefore\tafter\tbefore_n\tafter_n'];
  for (const r of rows) L.push([r.seat, r.role, r.before === null ? '缺' : r.before, r.after === null ? '缺' : r.after, r.before_n, r.after_n].join('\t'));
  L.push(`# seats=${summary.seats} both=${summary.both} before_only=${summary.before_only} after_only=${summary.after_only} excluded=${summary.excluded} skipped=${summary.skipped}`);
  return L.join('\n') + '\n';
}

// Canonical identity for path comparison: realpath when the path exists
// (resolves symlink aliases), else the realpath of its parent + basename.
function resolveCompare(p) {
  try { return fs.realpathSync(p); } catch { /* fall through */ }
  try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); } catch { /* fall through */ }
  return path.resolve(p);
}

// Returns the input path that --out would clobber, or null. Compared by
// realpath so a symlink alias of an input file counts as the same path, and
// by dev+ino when both exist so a hard link to an input file counts too
// (realpath cannot distinguish two names for the same inode).
function outClobbersInput(args) {
  if (!args.out) return null;
  const outKey = resolveCompare(args.out);
  let outStat = null;
  try { outStat = fs.statSync(args.out); } catch { /* --out does not exist yet */ }
  for (const f of [...args.ledgers, ...args.firstRounds]) {
    if (resolveCompare(f) === outKey) return f;
    if (outStat) {
      try {
        const inStat = fs.statSync(f);
        if (inStat.dev === outStat.dev && inStat.ino === outStat.ino) return f;
      } catch { /* input unreadable: collect* reports it */ }
    }
  }
  return null;
}

function main(argv) {
  let args;
  try { args = parseArgs(argv); } catch (e) { process.stderr.write(`slim-first-round-compare: ${e.message}\n`); return 2; }
  const clobbered = outClobbersInput(args);
  if (clobbered) { process.stderr.write(`slim-first-round-compare: --out resolves to input file ${clobbered}; refusing to overwrite input\n`); return 2; }
  const samples = [];
  let skipped = 0;
  try {
    // Append one sample at a time: spreading a whole (possibly huge) array
    // into push() can hit the engine's argument-count limit.
    if (args.ledgers.length) { const r = collectLedgers(args.ledgers); for (const s of r.samples) samples.push(s); skipped += r.skipped; }
    for (const f of args.firstRounds) { const r = collectFirstRound(f); for (const s of r.samples) samples.push(s); skipped += r.skipped; }
  } catch (e) { process.stderr.write(`slim-first-round-compare: ${e.message}\n`); return 2; }
  const { rows, summary } = buildComparison(samples, args.cutoffSec, args.excludes);
  summary.skipped = skipped;
  let text;
  if (args.json) text = JSON.stringify({ schema: 'slim-first-round-compare/1', cutoff: args.cutoff, rows, summary }, null, 2) + '\n';
  else text = renderTable(rows, summary);
  if (args.out) { try { fs.writeFileSync(args.out, text); } catch (e) { process.stderr.write(`slim-first-round-compare: cannot write ${args.out}: ${e.code || e.message}\n`); return 2; } }
  else process.stdout.write(text);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { DEFAULT_EXCLUDES, parseArgs, parseTs, ledgerSample, sampleFromObject, collectLedger, collectLedgers, collectFirstRound, buildComparison, renderTable, main };
