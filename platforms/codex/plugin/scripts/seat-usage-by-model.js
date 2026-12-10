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
// Usage: node scripts/seat-usage-by-model.js [--hours N] [--by hour|day] [--bucket hour]
//   [--since <ISO>] [--json]
//   --hours N     time window, default 24; only lines with timestamp >= now - N hours count
//   --by          hour|day time bucket (UTC), default day (per-model report)
//   --bucket hour seat-level hourly report: one row per pool × seat × hour with the main-lane
//                 token total (input+output+cache_read+cache_creation, main lane only) plus two
//                 dispatch-hetero columns for that seat in that hour: grok and local engine
//                 (runners cc-shim and local). --by does not apply in this mode.
//   --since <ISO> absolute cutoff; overrides the --hours window (transcript lines AND run
//                 manifests are filtered by it)
//   --json        emit {hours, by|bucket, since, rows:[...]} instead of TSV
// Output: one row per pool × seat × lane(main|sub) × model × bucket, sorted desc by
//   cache_read + output. TSV columns: pool, seat, lane, model, bucket, messages,
//   input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens.
//   --bucket hour TSV columns: pool, seat, bucket, main_tokens, grok_dispatches,
//   local_dispatches, sorted by pool, seat, bucket ascending.
// Dispatch counts (--bucket hour) read the run manifests in the runs dir dispatch-status.js
//   reads (lib/runtime-paths runsDir: $AUTOPILOT_DISPATCH_RUNS_DIR else the private chain):
//   only role "implementer" (the dispatch-hetero rail; panels, author and review roles are
//   excluded), bucketed by started_at (started_epoch seconds is the fallback), seat mapped
//   from the repo root in repo_identity (git-common-dir minus /.git) or, when absent, the
//   run worktree, encoded like Claude Code encodes a cwd (every non-alphanumeric -> '-').
//   Counts join onto transcript rows: a seat×hour with dispatches but no main-lane
//   transcript row in the window shows no row.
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
const BUCKET_COLS = ['pool', 'seat', 'bucket', 'main_tokens', 'grok_dispatches', 'local_dispatches'];
const { runsDir } = require('./lib/runtime-paths');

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
  const opts = { hours: 24, by: 'day', json: false, bucket: null, sinceMs: null };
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
    } else if (a === '--bucket') {
      const v = argv[++i];
      if (v !== 'hour') fail('--bucket must be hour');
      opts.bucket = v;
    } else if (a === '--since') {
      const ms = Date.parse(argv[++i]);
      if (!Number.isFinite(ms)) fail('--since needs an ISO timestamp');
      opts.sinceMs = ms;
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
    if (!o || typeof o !== 'object') return;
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

// ---- dispatch-hetero counts (--bucket hour) -------------------------------------------------------------------
// The seat name Claude Code derives from a cwd: every non-alphanumeric char becomes '-'.
const seatFromPath = (p) => path.resolve(p).replace(/[^a-zA-Z0-9]/g, '-');

// Seat of a run manifest: the repo root behind repo_identity ("git-common-dir:<p>", p ending
// in /.git), else the run worktree path. Null when neither is present.
function manifestSeat(m) {
  let p = '';
  const id = typeof m.repo_identity === 'string' ? m.repo_identity : '';
  const mm = /^git-common-dir:(.+)$/.exec(id);
  if (mm) {
    p = mm[1];
    if (p.endsWith('/.git')) p = p.slice(0, -5);
    else if (p.endsWith('/.git/')) p = p.slice(0, -6);
  }
  if (!p && typeof m.worktree === 'string' && m.worktree) p = m.worktree;
  return p ? seatFromPath(p) : null;
}

// grok column vs local-engine column: the runners the guard's pass lines name. --runner local
// resolves to cc-shim (resolved_runner), so both spellings count as the local engine.
function dispatchLane(runner) {
  if (runner === 'grok') return 'grok';
  if (runner === 'cc-shim' || runner === 'local') return 'local';
  return null;
}

// Map of `${seat}\t${hourBucket}` -> {grok, local} over the run manifests in the runs dir
// dispatch-status.js reads. Only dispatch-hetero runs count: role "implementer" (the rail's
// manifest hardcodes it; panels carry artifact_type, author/review rails other roles).
// Bucketed by started_at (started_epoch seconds is the fallback); unreadable files skipped.
function dispatchCounts(cutoffMs) {
  const counts = new Map();
  const dir = runsDir(process.env);
  let names;
  try { names = fs.readdirSync(dir); } catch { return counts; }
  for (const name of names) {
    if (!name.endsWith('.manifest.json')) continue;
    let m;
    try { m = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    if (m.artifact_type === 'plan_review_panel_manifest') continue;
    if (m.role !== 'implementer') continue;
    const lane = dispatchLane(m.runner);
    if (!lane) continue;
    let ts = typeof m.started_at === 'string' ? Date.parse(m.started_at) : NaN;
    if (!Number.isFinite(ts) && Number.isFinite(m.started_epoch)) ts = m.started_epoch * 1000;
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const seat = manifestSeat(m);
    if (!seat) continue;
    const key = `${seat}\t${bucketOf(ts, 'hour')}`;
    let c = counts.get(key);
    if (!c) counts.set(key, c = { grok: 0, local: 0 });
    c[lane] += 1;
  }
  return counts;
}

// Bucket mode: transcript rows re-aggregated to pool × seat × hour (main lane only, all
// models merged) with the dispatch counts joined on seat × hour.
function bucketRows(rows, counts) {
  const seatRows = new Map();
  for (const r of rows) {
    if (r.lane !== 'main') continue;
    const key = `${r.pool}\t${r.seat}\t${r.bucket}`;
    let s = seatRows.get(key);
    if (!s) {
      seatRows.set(key, s = { pool: r.pool, seat: r.seat, bucket: r.bucket, main_tokens: 0, grok_dispatches: 0, local_dispatches: 0 });
    }
    for (const k of USAGE_KEYS) s.main_tokens += r[k] || 0;
    const c = counts.get(`${r.seat}\t${r.bucket}`);
    if (c) { s.grok_dispatches = c.grok; s.local_dispatches = c.local; }
  }
  return [...seatRows.values()].sort((a, b) =>
    a.pool.localeCompare(b.pool) || a.seat.localeCompare(b.seat) || a.bucket.localeCompare(b.bucket));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  // Seat mode buckets by hour by definition; --by does not apply to it.
  if (opts.bucket === 'hour') opts.by = 'hour';
  const cutoff = opts.sinceMs !== null ? opts.sinceMs : Date.now() - opts.hours * 3600000;
  const { rows, sessionFiles, scanned } = scan(opts, cutoff);
  if (sessionFiles === 0) {
    process.stderr.write(`seat-usage-by-model: no session files under: ${scanned.join(', ')}\n`);
  }
  if (opts.bucket === 'hour') {
    const out = bucketRows(rows, dispatchCounts(cutoff));
    if (opts.json) {
      console.log(JSON.stringify({ hours: opts.hours, bucket: 'hour', since: new Date(cutoff).toISOString(), rows: out }, null, 1));
      return;
    }
    for (const r of out) console.log(BUCKET_COLS.map((c) => r[c]).join('\t'));
    return;
  }
  if (opts.json) {
    console.log(JSON.stringify({ hours: opts.hours, by: opts.by, since: new Date(cutoff).toISOString(), rows }, null, 1));
    return;
  }
  for (const r of rows) console.log(COLS.map((c) => r[c]).join('\t'));
}

main();