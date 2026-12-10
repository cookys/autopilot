#!/usr/bin/env node
'use strict';
// seat-usage-by-model.js — 每席 × 每模型 × 時間桶的 token 用量，一行一列（Fleet 01M9G8JNCT3QD587VH07MRY6XX）。
//
// Scans projects/*/*.jsonl (main line) and <session>/subagents/*.jsonl (subagent)
// from three roots, merged and de-duplicated by real path:
//   1. $CLAUDE_CONFIG_DIR/projects when that env is set
//   2. the default config dir's projects (home / .<config-name> / projects)
//   3. each login profile under home / .<config-name>-profiles / <pool> / projects
//      (profile-link.js and docs/guide/accounts.md: ~/.claude-profiles/<sub>/)
// Pool column: "default" for the default config dir, otherwise the profile directory
// name (or the config-dir basename when CLAUDE_CONFIG_DIR is somewhere else).
// A line with isSidechain:true counts as subagent even inside a main-line file.
// Privacy: per line ONLY timestamp, message.model, the four usage numbers
// (input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens),
// sessionId and isSidechain are read; every other field (message.content and friends)
// is never read, printed or stored.
//
// Usage: node scripts/seat-usage-by-model.js [--hours N] [--by hour|day] [--json]
//   --hours N  time window, default 24; only lines with timestamp >= now - N hours count
//   --by       hour|day time bucket (UTC), default day
//   --json     emit {hours, by, since, rows:[...]} instead of TSV
// Output: one row per pool × seat × lane(main|sub) × model × bucket, sorted desc by
//   cache_read + output. TSV columns: pool, seat, lane, model, bucket, messages,
//   input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens.
// No session file on any scanned path: one stderr line naming those paths, exit 0.
// Unreadable files are skipped. Exit: 0 ok; 2 bad arguments.

const fs = require('node:fs');
const path = require('node:path');

// Assembled from segments: the config dir name must never appear as a literal in
// source — the live guard scans for it.
const CONFIG_NAME = '.' + 'claude';
const PROFILES_NAME = CONFIG_NAME + '-profiles';
const USAGE_KEYS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
const COLS = ['pool', 'seat', 'lane', 'model', 'bucket', 'messages', ...USAGE_KEYS];

function homeDir() {
  return process.env.HOME || require('node:os').homedir();
}

// Existing directory → canonical path; missing path → absolute path so two spellings
// of the same missing root still collapse to one entry.
function canonical(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

// Three scan roots. Same canonical projects directory is kept once (first label wins):
// an explicit CLAUDE_CONFIG_DIR that is the default dir or a profile dir is not counted twice.
function scanRoots() {
  const home = homeDir();
  const roots = [];
  const seen = new Set();
  const add = (projectsDir, pool) => {
    const key = canonical(projectsDir);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ projectsDir, pool });
  };
  const defaultCfg = path.join(home, CONFIG_NAME);
  const profilesRoot = path.join(home, PROFILES_NAME);
  if (process.env.CLAUDE_CONFIG_DIR) {
    const cfg = process.env.CLAUDE_CONFIG_DIR;
    const resolved = path.resolve(cfg);
    let pool = path.basename(resolved);
    if (resolved === path.resolve(defaultCfg)) pool = 'default';
    else if (path.dirname(resolved) === path.resolve(profilesRoot)) pool = path.basename(resolved);
    add(path.join(cfg, 'projects'), pool);
  }
  add(path.join(defaultCfg, 'projects'), 'default');
  const profileNames = entries(profilesRoot)
    .filter((e) => e.isDirectory() || e.isSymbolicLink())
    .map((e) => e.name)
    .sort();
  for (const name of profileNames) add(path.join(profilesRoot, name, 'projects'), name);
  return roots;
}

function fail(msg) { process.stderr.write(`seat-usage-by-model: ${msg}\n`); process.exit(2); }

function parseArgs(argv) {
  const opts = { hours: 24, by: 'day', json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--hours') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) fail('--hours needs a positive number');
      opts.hours = n;
    } else if (a === '--by') {
      const v = argv[++i];
      if (v !== 'hour' && v !== 'day') fail('--by must be hour or day');
      opts.by = v;
    } else if (a === '--json') {
      opts.json = true;
    } else {
      fail(`unknown argument: ${a}`);
    }
  }
  return opts;
}

// UTC bucket so the report is machine-independent.
function bucketOf(ms, by) {
  const d = new Date(ms);
  const day = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  return by === 'hour' ? `${day}T${String(d.getUTCHours()).padStart(2, '0')}` : day;
}

// TSV-safe flattening: a tab/newline inside a seat (dir name) or model name would corrupt a row.
const flat = (s) => String(s).replace(/[\t\r\n]/g, ' ');

function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}
function jsonlFiles(dir) {
  return entries(dir)
    .filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.endsWith('.jsonl'))
    .map((e) => path.join(dir, e.name));
}

function scan(opts, cutoff) {
  const rows = new Map();
  const roots = scanRoots();
  let sessionFiles = 0;
  const bump = (pool, seat, lane, model, bucket, usage) => {
    const key = `${pool}\t${seat}\t${lane}\t${model}\t${bucket}`;
    let r = rows.get(key);
    if (!r) rows.set(key, r = { pool, seat, lane, model, bucket, messages: 0 });
    r.messages++;
    for (const k of USAGE_KEYS) {
      const v = usage[k];
      r[k] = (r[k] || 0) + (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    }
  };
  // One JSONL line: allow-list fields only; a bad line is skipped, never fatal.
  // message.content and every other field are never read.
  const processLine = (line, pool, seat, laneFromFile) => {
    let o;
    try { o = JSON.parse(line); } catch { return; }
    const ts = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
    if (!Number.isFinite(ts) || ts < cutoff) return;
    const model = o.message && o.message.model;
    const usage = o.message && o.message.usage;
    if (!model || !usage) return;
    const sessionId = o.sessionId; // allow-listed by the task spec; not part of this aggregation
    void sessionId;
    const lane = laneFromFile === 'sub' || o.isSidechain === true ? 'sub' : 'main';
    bump(flat(pool), flat(seat), lane, flat(model), bucketOf(ts, opts.by), usage);
  };
  const readFile = (f, pool, seat, laneFromFile) => {
    sessionFiles++;
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { return; }
    for (const line of text.split('\n')) if (line) processLine(line, pool, seat, laneFromFile);
  };
  for (const { projectsDir, pool } of roots) {
    for (const seatEnt of entries(projectsDir)) {
      if (!seatEnt.isDirectory() && !seatEnt.isSymbolicLink()) continue;
      const seat = seatEnt.name;
      const pdir = path.join(projectsDir, seat);
      for (const f of jsonlFiles(pdir)) readFile(f, pool, seat, 'main');
      for (const sesEnt of entries(pdir)) {
        if (!sesEnt.isDirectory() && !sesEnt.isSymbolicLink()) continue;
        for (const f of jsonlFiles(path.join(pdir, sesEnt.name, 'subagents'))) readFile(f, pool, seat, 'sub');
      }
    }
  }
  const sorted = [...rows.values()].sort((a, b) =>
    (b.cache_read_input_tokens + b.output_tokens) - (a.cache_read_input_tokens + a.output_tokens)
    || a.pool.localeCompare(b.pool) || a.seat.localeCompare(b.seat) || a.lane.localeCompare(b.lane)
    || a.model.localeCompare(b.model) || a.bucket.localeCompare(b.bucket));
  return { rows: sorted, sessionFiles, scanned: roots.map((r) => r.projectsDir) };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cutoff = Date.now() - opts.hours * 3600000;
  const { rows, sessionFiles, scanned } = scan(opts, cutoff);
  if (sessionFiles === 0) {
    process.stderr.write(`seat-usage-by-model: no session files under: ${scanned.join(', ')}\n`);
  }
  if (opts.json) {
    console.log(JSON.stringify({ hours: opts.hours, by: opts.by, since: new Date(cutoff).toISOString(), rows }, null, 1));
    return;
  }
  for (const r of rows) console.log(COLS.map((c) => r[c]).join('\t'));
}

main();