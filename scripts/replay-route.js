#!/usr/bin/env node
'use strict';

// replay-route.js — offline replay of the routing decision (task 01MASSMV6GZ231ZP3GB69SF3RZ).
//
//   node scripts/replay-route.js --ledger <dispatch-usage.jsonl> --quota <fleet-seats-quota.json>
//        [--role implementer] [--format jsonl|table] [--limit <n>] [--summary]
//        [--population cloud-impl|all|<tsv>] [--since-days <n>] [--connectivity <json>]
//
// Input:
//   --ledger  a dispatch_usage/1 ledger (scripts/lib/dispatch-usage.js jsonl; "last row
//             wins" per run_id, the main lane feeds the last seven days of it)
//   --quota   one `fleet seats --quota --json` snapshot (array; kind "harness" rows are
//             the engine readings — the same shape scripts/lib/quota-table.js reads live)
//   --limit   only the first <n> population rows (oldest first) are replayed
//   --population  cloud-impl (default): only rows that actually dispatched to a cloud
//             non-Claude implementer are replayed; all: every role-matching row; or a
//             TSV file (route5b point 14) with the header
//             `run_id started_at seat runner model status` (tab separated) — when given,
//             ONLY those rows are used and every row is accounted (see dispositions).
//             started_at is epoch seconds and is converted to a number at load
//             (route5c point 1); a row without a finite number is excluded with reason
//             bad_started_at. wall_secs/size/role/repo fields the list does not carry
//             are filled from the --ledger row with the same run_id (the list wins).
//   --since-days <n>  keep only the rows of the last <n> days counted back from the last
//             row (route5b point 10); default 7
//   --connectivity <json>  per-engine connectivity segments (route5b point 13):
//             [{"engine":"kimi","from":<epoch sec>,"to":<epoch sec>,"state":"up|down|unknown"}].
//             REQUIRED (route6 point 2): without it the replay prints the usage and
//             exits 2 — it never defaults to "everything connected". For EVERY cloud
//             engine the selector could pick, the row's state comes from this file: a
//             `down` or `unknown` segment at the row's time — or no segment at all, or
//             an engine the file never names — is "no connectivity reading": the engine
//             is marked and skipped for that row (never picked). This governs
//             connectivity only: a paid subscription without a quota reading still
//             dispatches up to its concurrent cap.
//   --summary print one JSON line with population/excluded/new/old/reasons/filtered/
//             assumptions/dispositions/cn_violations instead of per-row output
// Output: one JSON line per dispatch, oldest first:
//   { run_id, seat, repo, started_at, old: {runner, model, engine},
//     new: {engine, runner, model, reason}, skipped, cn_violation, disposition }
//
// End-of-replay cap self-audit (route5c point 2): the emitted picks are re-judged
// against the configured concurrent caps and the MiniMax 5-hour cell cap — from the
// picks alone, never the selector's own counters. Both caps are a property of the
// SUBSCRIPTION: the engines under one paid subscription (minimax, minimax-m4) are
// aggregated before either check (route6 point 6). Over-cap picks list
// `cap_violations` (in --summary, else one stderr line) and exit 1.
//
// The new pick is scripts/pace-select.js selectEngine over the production routing tables
// with each row judged at its own started_at against SIMULATED state — never one moment's
// readings for the whole ledger:
//   - in-flight counts: the row's NEW pick holds its subscription's slot for the row's
//     wall_secs; a row without one runs for the engine's median wall_secs over the
//     ledger's own rows for that engine;
//   - MiniMax short window (ASSUMPTION, printed in --summary.assumptions): at most 3
//     picks per fixed 5-hour cell, the grid starting at the whole hour of the first
//     replayed record. Kimi and opencode-go have no known short-window numbers: only
//     their concurrent caps apply;
//   - codex weekly window (ASSUMPTION): each new codex pick consumes an estimated
//     percentage — the quota snapshot's reading-history consumption divided by the
//     ledger's actual codex dispatch count in the same span — or a fixed default when
//     that is not estimable; the window restarts at 0 at every 7-day reset.
//
// Repo rules (route5b points 5, 8 and 12): the replay never treats its own working
// directory as a row's repo. Each row's repo comes from the record's `repo` field when
// it carries one, else from the dispatch seat's last segment (`twgameproject--x` is a
// game repo, `autopilot--x` fleet code, …), and the cloud-Chinese verdict is judged
// per row from the table in SEAT_REPO_CN_RULES below. Actual (live) selection keeps
// the existing repo checks unchanged.
//
// Population (cloud-impl): the row's old dispatch ran on a cloud non-Claude engine —
// its runner/model maps to an engine family that is neither a local engine
// (implementer_engines with local: true, plus the local GLM seat, cc-shim → endpoint
// glm) nor a Claude implementation (a claude* runner, or the agyclaude family). The
// classification is engineFamilyOf in scripts/pace-select.js — the same function live
// routing uses, runner-level so a codex model the pool tables never heard of (astra,
// sol) still counts as codex (route5b point 9). Exam rows are excluded (task
// 01MASSMV6GZ231ZP3GB69SF3RZ). A row is an exam when any of
//   - row.exam === true (an explicit marker),
//   - row.stage === 'exam',
//   - its branch (row.branch, else row.branch_name) carries an `exam` segment when split
//     on - _ / . — "exam/seal-1227" and "hetero-exam-seal" count, "examseal" does not.
// Excluded rows are counted per reason in --summary.excluded and never replayed.
//
// Hermetic by contract (route5b point 4): the replay reads its input files and nothing
// live — no fleet call, no observation store, no dispatch-runs manifests, no ambient
// live directory. The CN gate runs in its test-off mode (a real dispatch re-runs the
// real gate). A selectEngine that cannot answer records new.engine null with its reason.
//
// Everything that cannot vary between rows is computed once per session: the engine
// readings over the quota snapshot, the paid-subscription state, the pool-name
// expansion (memoized in lib/quota-table) and the repo classes. The in-flight counts
// come from a sweep over the start-sorted ledger, not a full rescan per row.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { selectEngine, loadPools, loadRoles, engineFamilyOf } = require('./pace-select.js');
const quotaTable = require('./lib/quota-table');

const WEEK_MS = 7 * 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
// ASSUMPTION: the MiniMax short window allows at most three picks per fixed 5-hour cell.
const MINIMAX_FIVE_HOUR_CAP = 3;
const FIVE_HOUR_CELL_MS = 5 * HOUR_MS;
// ASSUMPTION fallback: codex pct consumed per pick when neither the quota history nor
// the ledger's codex count supports an estimate.
const CODEX_DEFAULT_PCT_PER_PICK = 2;
// route5b point 10: the population window, counted back from the last row.
const DEFAULT_SINCE_DAYS = 7;

const USAGE = 'usage: replay-route.js --ledger <jsonl> --quota <json> --connectivity <json> [--role implementer] [--format jsonl|table] [--limit <n>] [--summary] [--population cloud-impl|all|<tsv>] [--since-days <n>]';

// --- D 節：repo → 雲端中國模型規則（route5b point 12，PM 硬條件）-----------------
//
// 每一件的 repo：紀錄有 repo 欄就先用它；沒有就從派工席名最後一段推。對照表只有
// 這一個常數（附註解），重放的 cn_violations 判定與選路的排除都從它來；實際選路
// 仍照現有的 repo 檢查（lib/game-repo-gate.js），不改寬。allowed 是「准用的雲端
// 中國引擎」：'all' = 全部（noncq-pools.json 標 cloud_cn 的引擎）；空陣列 = 全不准；
// 其他認得出 repo 的席只准 opencode-go 的 GLM（glm-go）；推不出來的席當作不准。
const SEAT_REPO_CN_RULES = [
  {
    // fleet／autopilot 程式碼：Kimi、MiniMax、DeepSeek、Qoder CN、opencode-go 的 GLM 都可以。
    cls: 'fleet',
    prefixes: ['fleet--', 'fleet-glm--', 'autopilot--'],
    allowed: 'all',
  },
  {
    // 正式遊戲 repo：任何雲端中國模型都不准。
    cls: 'game',
    prefixes: ['twgameproject--', 'revival.3d--', 'gogogo--'],
    allowed: [],
  },
  {
    // PM 席：不准任何雲端中國模型。
    cls: 'pm',
    prefixes: ['pm--'],
    allowed: [],
  },
];
// Other recognized repos: only these explicitly listed private repo names (route6
// point 1) — 'other' is an allow-list, not a catch-all. They get the same -/.
// suffix matching the table above uses.
const OTHER_REPO_NAMES = ['hangar', 'mnemos', 'llm-gw', 'codeforge'];
// Other recognized repo names: only opencode-go's GLM.
const OTHER_REPO_ALLOWED_CN = ['glm-go'];
// 席名／repo 名推不出 repo：當作不准。
const UNKNOWN_REPO_ALLOWED_CN = [];

// The noncq/routing pools flagged cloud_cn — the cloud Chinese engines the rules talk
// about. Read from the pool docs directly, independent of any selector filtering.
function cloudCnEngineKeys(pools) {
  return Object.values(pools || {})
    .filter((e) => e && typeof e === 'object' && e.cloud_cn === true && typeof e.key === 'string')
    .map((e) => e.key);
}

// 'twgameproject--fix-x' -> 'twgameproject'; 'autopilot--claude/deep--x' -> 'deep'.
function seatLastSegment(seat) {
  const parts = String(seat || '').split('/').filter((p) => p.trim() !== '');
  return parts.length > 0 ? parts[parts.length - 1].trim() : '';
}

// A repo name -> its rule row. Recognized names are the rule prefixes (without the
// `--`) or a `name-*` seat/repo derived from them, plus the explicit OTHER_REPO_NAMES
// private-repo list; anything else derives no repo (null) — "cannot derive a repo ->
// not allowed", so no cloud Chinese model ever dispatches there (route6 point 1: the
// old catch-all made every unrecognized seat, e.g. `lane--claude`, glm-go-eligible).
function classifyRepoName(name) {
  const n = String(name || '').trim().toLowerCase();
  if (n === '') return null;
  for (const rule of SEAT_REPO_CN_RULES) {
    for (const prefix of rule.prefixes) {
      const base = prefix.replace(/--$/, '');
      if (n === base || n.startsWith(`${base}-`) || n.startsWith(`${base}.`)) return rule;
    }
  }
  for (const base of OTHER_REPO_NAMES) {
    if (n === base || n.startsWith(`${base}-`) || n.startsWith(`${base}.`)) {
      return { cls: 'other', allowed: OTHER_REPO_ALLOWED_CN };
    }
  }
  return null;
}

// One row's repo class: the record's `repo` field wins, else the seat's last segment.
// A seat segment without a `--` boundary derives no repo -> treated as not allowed.
function repoClassOfRow(row, cloudCnKeys) {
  const repoField = typeof row.repo === 'string' ? row.repo.trim() : '';
  let rule = null;
  if (repoField !== '') {
    rule = classifyRepoName(repoField.split(/[/:\\]/).filter(Boolean).pop() || '');
  } else {
    const segment = seatLastSegment(row.seat);
    if (segment.includes('--')) rule = classifyRepoName(segment.split('--')[0]);
  }
  if (!rule) return { cls: 'unknown', allowed: UNKNOWN_REPO_ALLOWED_CN.slice() };
  const allowed = rule.allowed === 'all' ? cloudCnKeys.slice() : rule.allowed.slice();
  return { cls: rule.cls, allowed };
}

// The independent CN audit (route5b point 12): judged AFTER the pick, from the row's
// repo class and the pools' cloud_cn flags alone — never from the selector's filters.
// Removing the selector's filtering changes nothing here: this judge re-derives both
// sides, which is what makes it the safety net for the trial run.
function cnViolationOf(row, pick, cloudCnKeys, allowed) {
  const engine = pick && pick.engine;
  if (!engine || !cloudCnKeys.includes(engine)) return null;
  if (allowed.includes(engine)) return null;
  return { run_id: row.run_id || null, seat: row.seat ?? null, engine };
}

// --- connectivity (route5b point 13) -------------------------------------------

// [{"engine":"kimi","from":<sec>,"to":<sec>,"state":"up|down|unknown"}] — from/to are
// epoch seconds, `to` exclusive. Returns {segments, engines}; invalid input throws.
function parseConnectivity(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`--connectivity must be JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed)) throw new Error('--connectivity must be a JSON array of segments');
  const segments = [];
  const engines = new Set();
  for (const seg of parsed) {
    if (!seg || typeof seg !== 'object') throw new Error('--connectivity segments must be objects');
    const { engine, from, to, state } = seg;
    if (typeof engine !== 'string' || engine.trim() === '') throw new Error('--connectivity segment needs an engine');
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) throw new Error(`--connectivity segment ${engine}: from/to must be epoch seconds (to >= from)`);
    if (!['up', 'down', 'unknown'].includes(state)) throw new Error(`--connectivity segment ${engine}: state must be up|down|unknown`);
    segments.push({ engine: engine.trim(), from, to, state });
    engines.add(engine.trim());
  }
  return { segments, engines };
}

// The engine's connectivity state at epoch second t. A tracked engine with no covering
// segment counts as "unknown" — "no connectivity reading" (route5b point 13).
function connectivityStateAt(segments, engine, tSec) {
  let state = 'unknown';
  for (const seg of segments) {
    if (seg.engine !== engine) continue;
    if (tSec >= seg.from && tSec < seg.to) state = seg.state;
  }
  return state;
}

// --- population TSV (route5b point 14) ------------------------------------------

// Header `run_id started_at seat runner model status`, tab separated; one row per line,
// no collapsing — every line gets exactly one disposition. started_at is epoch SECONDS
// and is converted to a number here, at load (route5c point 1): the export writes it as
// text ("1797708607") and a text value survives every later gate as an unusable date —
// a row whose started_at is not a finite number is excluded with reason
// `bad_started_at` instead of being replayed with no time.
function loadPopulationTsv(file) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length === 0) throw new Error('--population TSV is empty (needs the header row)');
  const header = lines[0].split('\t').map((s) => s.trim());
  const need = ['run_id', 'started_at', 'seat', 'runner', 'model', 'status'];
  for (const col of need) {
    if (!header.includes(col)) throw new Error(`--population TSV header must contain ${need.join(' ')} (got ${header.join(' ')})`);
  }
  return lines.slice(1).map((line, i) => {
    const cells = line.split('\t');
    const row = {};
    header.forEach((col, j) => { row[col] = (cells[j] ?? '').trim(); });
    row.started_at = Number(row.started_at);
    row._line = i + 1;
    return row;
  });
}

// route5c point 1: the TSV names the population but carries only its six (or fewer)
// columns — wall_secs, size, role and repo come from the --ledger row with the same
// run_id. A column the list DOES carry (a non-empty cell) wins; the ledger only fills
// the gaps. The ledger stays the usage evidence; it never replaces the population.
function enrichPopulationRows(rows, ledgerFile, readFile = fs.readFileSync) {
  const byRun = new Map();
  for (const row of readLedgerFile(ledgerFile, readFile)) {
    const id = row.run_id || row.runId;
    if (id && !byRun.has(id)) byRun.set(id, row);
  }
  for (const row of rows) {
    const src = byRun.get(row.run_id);
    if (!src || typeof src !== 'object') continue;
    for (const field of ['wall_secs', 'size', 'role', 'repo']) {
      const cur = row[field];
      if ((cur === undefined || cur === null || cur === '') && src[field] !== undefined) row[field] = src[field];
    }
  }
  return rows;
}

// The raw ledger read shared by readLedger and enrichPopulationRows: every parsed row,
// no run_id collapsing (the caller owns the semantics).
function readLedgerFile(file, readFile = fs.readFileSync) {
  const rows = [];
  for (const line of readFile(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue; // a torn tail line never stops the replay
    }
    if (!row || typeof row !== 'object') continue;
    rows.push(row);
  }
  return rows;
}

function parseArgs(argv) {
  const out = { ledger: null, quota: null, role: 'implementer', format: 'jsonl', limit: null, summary: false, population: 'cloud-impl', populationFile: null, sinceDays: DEFAULT_SINCE_DAYS, connectivity: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--ledger') out.ledger = argv[++i];
    else if (a === '--quota') out.quota = argv[++i];
    else if (a === '--role') out.role = argv[++i];
    else if (a === '--format') out.format = argv[++i];
    else if (a === '--connectivity') out.connectivity = argv[++i];
    else if (a === '--population') {
      const v = argv[++i];
      if (v !== 'cloud-impl' && v !== 'all') out.populationFile = v;
      else out.population = v;
    } else if (a === '--since-days') {
      const n = Number(argv[++i]);
      if (!Number.isSafeInteger(n) || n < 1) throw new Error('--since-days needs a positive integer');
      out.sinceDays = n;
    } else if (a === '--limit') {
      const n = Number(argv[++i]);
      if (!Number.isSafeInteger(n) || n < 1) throw new Error('--limit needs a positive integer');
      out.limit = n;
    } else if (a === '--summary') out.summary = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!out.help && (!out.ledger || !out.quota)) {
    throw new Error('--ledger and --quota are required');
  }
  return out;
}

// dispatch_usage/1 "last row wins" per run_id.
function readLedger(file) {
  const byRun = new Map();
  for (const row of readLedgerFile(file)) {
    const id = row.run_id || row.runId;
    if (!id) continue;
    byRun.set(id, row);
  }
  return [...byRun.values()];
}

function epochMs(row) {
  const v = row.started_at ?? row.startedAt;
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v > 1e11 ? v : v * 1000; // seconds vs ms heuristics: both ledgers exist
  }
  const t = Date.parse(String(v || ''));
  return Number.isNaN(t) ? null : t;
}

function endMs(row, started) {
  const v = row.ended_at ?? row.endedAt;
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v > 1e11 ? v : v * 1000;
  }
  const t = Date.parse(String(v || ''));
  if (!Number.isNaN(t)) return t;
  const wall = Number(row.wall_secs);
  if (Number.isFinite(wall) && started !== null) return started + wall * 1000;
  return started;
}

// Exam judgment — the rules live in the file head (task 01MASSMV6GZ231ZP3GB69SF3RZ).
function isExamRow(row) {
  if (row.exam === true) return true;
  if (String(row.stage || '').trim().toLowerCase() === 'exam') return true;
  const branch = String(row.branch || row.branch_name || '');
  if (branch === '') return false;
  return branch.split(/[-_/.]/).some((seg) => seg.toLowerCase() === 'exam');
}

// Concurrent paid-subscription occupancy at time T, from the ledger itself.
function runningCounts(rows, atMs) {
  const counts = {};
  for (const row of rows) {
    const start = epochMs(row);
    if (start === null || start > atMs) continue;
    const end = endMs(row, start);
    if (end !== null && end <= atMs) continue;
    const sub = quotaTable.subOfManifest({ runner: row.runner, endpoint: row.endpoint });
    if (sub) counts[sub] = (counts[sub] || 0) + 1;
  }
  return counts;
}

// Median wall_secs per engine family over the ledger's own rows for that engine — the
// fallback when a replayed row carries no wall_secs of its own. Classified with
// engineFamilyOf (route5b point 9), the same runner-level judgment live routing uses.
function medianWallByEngine(rows, pools) {
  const walls = new Map();
  for (const row of rows) {
    const w = Number(row.wall_secs);
    if (!Number.isFinite(w) || w < 0) continue;
    const key = engineFamilyOf(row, pools);
    if (!key || key === 'unknown_engine' || key === 'claude' || key === 'local') continue;
    if (!walls.has(key)) walls.set(key, []);
    walls.get(key).push(w);
  }
  const median = new Map();
  for (const [key, list] of walls.entries()) {
    list.sort((a, b) => a - b);
    const mid = Math.floor(list.length / 2);
    median.set(key, list.length % 2 === 1 ? list[mid] : (list[mid - 1] + list[mid]) / 2);
  }
  return median;
}

// Dispatch completion times per engine family, from the replay's own ledger — the
// injected evidence for the untrusted-reading judgment (route5b point 7). A row counts
// as completed when it carries an end (ended_at, or a wall_secs that ends it).
function completionsByEngine(rows, pools) {
  const out = new Map();
  for (const row of rows) {
    const hasEnd = (row.ended_at ?? row.endedAt) !== undefined || Number.isFinite(Number(row.wall_secs));
    if (!hasEnd) continue;
    const at = epochMs(row);
    if (at === null) continue;
    const end = endMs(row, at);
    if (end === null || !Number.isFinite(end)) continue;
    const key = engineFamilyOf(row, pools);
    if (!key || key === 'unknown_engine' || key === 'claude' || key === 'local') continue;
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(end);
  }
  return out;
}

// --- the end-of-replay cap self-audit (route5c point 2) -------------------------

// Re-derives every capped limit from the replay's own picks alone — { engine, start,
// end } epoch-ms intervals, one per emitted output row. Nothing from the selector's
// own counters (the in-flight sweep, the cell counts) is reused: a selector that
// stopped checking its caps is exactly what this audit exists to catch.
//   engineSubs        Map engine key -> subscription name; engines without an entry
//                     are not cap-judged
//   subCaps           Map subscription name -> concurrent cap
//   fiveHourSubs      subscription names whose shared 5-hour cell cap is fiveHourCap
//   fiveHourCap       picks allowed per cell (MINIMAX_FIVE_HOUR_CAP)
//   gridStart         epoch ms the fixed 5-hour cells start from
// The engines of ONE subscription share every cap (route6 point 6: minimax and
// minimax-m4 are one MiniMax account), so the picks are aggregated per subscription
// before either check — never per engine name.
// Returns a list of { subscription, kind, ... } violations; empty when every cap held.
function capViolationsOf(picks, { engineSubs = new Map(), subCaps = new Map(), fiveHourSubs = [], fiveHourCap = MINIMAX_FIVE_HOUR_CAP, gridStart = 0, cellMs = FIVE_HOUR_CELL_MS }) {
  const violations = [];
  const bySub = new Map();
  for (const p of picks || []) {
    if (!p || typeof p !== 'object' || typeof p.engine !== 'string') continue;
    const sub = engineSubs instanceof Map ? engineSubs.get(p.engine) : undefined;
    if (sub === undefined) continue;
    if (!bySub.has(sub)) bySub.set(sub, []);
    bySub.get(sub).push(p);
  }
  for (const [sub, list] of bySub.entries()) {
    const cap = subCaps instanceof Map ? subCaps.get(sub) : undefined;
    if (Number.isFinite(cap) && cap >= 1) {
      // Peak overlap over the pick intervals; an end exactly at a start frees the
      // slot first (the same `end <= at` semantics the live sweep uses).
      const events = [];
      for (const { start, end } of list) {
        if (!Number.isFinite(start)) continue;
        events.push([start, 1], [Math.max(Number(end) || start, start), -1]);
      }
      events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      let cur = 0;
      let peak = 0;
      for (const [, delta] of events) {
        cur += delta;
        if (cur > peak) peak = cur;
      }
      if (peak > cap) violations.push({ subscription: sub, kind: 'concurrent', peak, cap, picks: list.length });
    }
  }
  if (Number.isFinite(fiveHourCap) && fiveHourCap >= 1) {
    for (const sub of fiveHourSubs) {
      const list = bySub.get(sub) || [];
      const cells = new Map();
      for (const { start } of list) {
        if (!Number.isFinite(start)) continue;
        const ci = Math.floor((start - gridStart) / cellMs);
        cells.set(ci, (cells.get(ci) || 0) + 1);
      }
      for (const [ci, count] of [...cells.entries()].sort((a, b) => a[0] - b[0])) {
        if (count > fiveHourCap) violations.push({ subscription: sub, kind: 'five_hour_cell', cell: ci, count, cap: fiveHourCap });
      }
    }
  }
  return violations;
}

function main(argv) {
  let flags;
  try {
    flags = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`replay-route.js: ${err.message}\n`);
    return 2;
  }
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  // route6 point 2: no connectivity file, no replay — the tool never defaults to
  // "every engine reachable".
  if (!flags.connectivity) {
    process.stderr.write(`replay-route.js: --connectivity is required\n${USAGE}\n`);
    return 2;
  }

  let quotaRows;
  try {
    quotaRows = JSON.parse(fs.readFileSync(flags.quota, 'utf8'));
  } catch (err) {
    process.stderr.write(`replay-route.js: cannot read quota table: ${err.message}\n`);
    return 2;
  }
  if (!Array.isArray(quotaRows)) {
    process.stderr.write('replay-route.js: quota table must be a JSON array (fleet seats --quota --json)\n');
    return 2;
  }
  let populationRows = null;
  if (flags.populationFile !== null) {
    try {
      populationRows = enrichPopulationRows(loadPopulationTsv(flags.populationFile), flags.ledger);
    } catch (err) {
      process.stderr.write(`replay-route.js: ${err.message}\n`);
      return 2;
    }
  }
  let connectivity = null;
  if (flags.connectivity !== null) {
    try {
      connectivity = parseConnectivity(fs.readFileSync(flags.connectivity, 'utf8'));
    } catch (err) {
      process.stderr.write(`replay-route.js: ${err.message}\n`);
      return 2;
    }
  }

  // route6 "另外": every narrowed-away row is counted per reason in summary.excluded —
  // also in the no-list modes — so the input row count reconciles with the summary.
  const excludedCounts = {};
  const bump = (map, k) => { map[k] = (map[k] || 0) + 1; };

  // route5b point 14: a population TSV replaces the ledger outright — every line is
  // kept as-is (no run_id collapsing) and accounted; the ledger mode keeps the
  // dispatch_usage "last row wins" semantics.
  let ledger = populationRows !== null ? populationRows : readLedger(flags.ledger);
  if (populationRows === null) {
    // route6 "另外": a row whose role does not match is an accounted exclusion.
    ledger = ledger.filter((r) => {
      const role = String(r.role || 'implementer');
      if (role !== flags.role) {
        bump(excludedCounts, 'role');
        return false;
      }
      return true;
    });
  }
  ledger.sort((a, b) => (epochMs(a) ?? 0) - (epochMs(b) ?? 0));

  // route5b point 10: keep only the rows of the last --since-days days, counted back
  // from the last row; the population span is reported in the summary. In the
  // population-TSV mode nothing is dropped silently (route5b point 14: every input row
  // is accounted) — narrowing flags turn rows into excluded dispositions instead.
  const lastMs = ledger.length > 0 ? epochMs(ledger[ledger.length - 1]) : null;
  const sinceMs = lastMs !== null ? lastMs - flags.sinceDays * DAY_MS : null;
  if (populationRows !== null) {
    for (const row of ledger) {
      // route5c point 1: a row whose started_at never became a number has no time at
      // all — an accounted exclusion (bad_started_at), never a replayed row. A row
      // already narrowed away keeps its first reason.
      const bad = !Number.isFinite(Number(row.started_at)) ? 'bad_started_at' : null;
      const narrowed = sinceMs !== null && (epochMs(row) ?? Infinity) < sinceMs ? 'before_since_days' : null;
      if (bad ?? narrowed) row._excluded = row._excluded ?? (bad ?? narrowed);
    }
    if (flags.limit !== null) {
      ledger.forEach((row, i) => { if (i >= flags.limit && !row._excluded) row._excluded = 'beyond_limit'; });
    }
  } else if (sinceMs !== null) {
    // route6 "另外": the time-range narrows are accounted too.
    ledger = ledger.filter((r) => {
      const keep = (epochMs(r) ?? Infinity) >= sinceMs;
      if (!keep) bump(excludedCounts, 'before_since_days');
      return keep;
    });
  }

  const pools = loadPools();
  // Same override the pace-select CLI honors.
  const roles = loadRoles(process.env.AUTOPILOT_PACE_ROLES || undefined);
  // Old-engine mapping over every pool source: noncq-pools.json, the scarce routing-table
  // pools (codex A/B, deepseek-flash, glm-go) and the implementer engines (the local seats).
  const allPools = { ...(roles && typeof roles.pools === 'object' ? roles.pools : {}), ...pools };
  for (const [name, e] of Object.entries(require('./lib/routing-table').implementerEngines() || {})) {
    if (e && typeof e === 'object' && !allPools[name]) allPools[name] = e;
  }

  // route5b point 12: the D-section repo table, resolved once — the cloud Chinese
  // engines come from the pool flags, the per-row allowance from the seat/repo rules.
  const cloudCnKeys = cloudCnEngineKeys(allPools);

  // Population filter (cloud-impl, the default): keep the rows that actually dispatched
  // to a cloud non-Claude implementer; count the rest per excluded reason. In the
  // population-TSV mode (route5b point 14) the same classification runs over the file's
  // rows — the file defines the universe, the replay does not drop rows silently any
  // more: every excluded row is an accounted disposition with its reason.
  const dispositions = { selected: 0, unavailable: 0, excluded: {} }; // route5b point 14
  // Local engine keys (population judgment): the routing table's local implementer
  // engines plus the local GLM seat (cc-shim, endpoint glm).
  const localKeys = new Set(['glm']);
  for (const e of Object.values(require('./lib/routing-table').implementerEngines() || {})) {
    if (e && typeof e === 'object' && e.local === true && typeof e.key === 'string') localKeys.add(e.key);
  }
  // route6 point 2: the cloud engines the selector could pick for this role — every
  // one of them needs a connectivity reading at the row's time. An engine the
  // connectivity file does not name counts as "no reading" (connectivity_unknown),
  // never as silently connected.
  const cloudEngineKeys = new Set();
  for (const k of (Array.isArray(roles[flags.role]) ? roles[flags.role] : [])) {
    if (!localKeys.has(k)) cloudEngineKeys.add(k);
  }
  const populationReasonOf = (row) => {
    if (isExamRow(row)) return 'exam';
    const runner = String(row.runner || '');
    const family = engineFamilyOf(row, allPools);
    if (runner.startsWith('claude') || family === 'agyclaude' || family === 'claude') return 'claude';
    if (!family || family === 'unknown_engine') return 'unknown_engine';
    if (family === 'local' || localKeys.has(family)) return 'local';
    return null;
  };
  if (populationRows !== null || flags.population === 'cloud-impl') {
    const kept = [];
    for (const row of ledger) {
      const reason = row._excluded ?? populationReasonOf(row);
      if (reason) {
        bump(excludedCounts, reason);
        if (populationRows !== null) {
          // route5b point 14: the TSV mode never drops a row — an excluded row stays in
          // the population with its reason, one disposition like every other row.
          row._excluded = reason;
          dispositions.excluded[reason] = (dispositions.excluded[reason] || 0) + 1;
        }
      }
      if (populationRows === null && reason) continue;
      kept.push(row);
    }
    if (populationRows === null) ledger = kept; // the TSV mode accounts exclusions per row instead
  }
  if (flags.limit !== null && populationRows === null) ledger = ledger.slice(0, flags.limit);

  // Computed once per session, never once per row: the readings over the quota
  // snapshot (they do not depend on the row clock) and the paid-subscription
  // caps/refusals. Only `running` varies per row, from the sweep below. The untrusted
  // judgment (route5b point 7) feeds off the replay's own ledger completions — never a
  // live read.
  const completions = completionsByEngine(ledger, allPools);
  const readings = quotaTable.engineReadings(quotaRows, completions);
  // route6 point 3: the replay never uses a reading the row could not see. A quota row
  // read AFTER this row's started_at (last_read_ms / read_at_ms later than started_at)
  // — and a dispatch completion recorded after it — does not exist at that moment, for
  // the weekly window, the 5-hour window, reading_pace and the untrusted judgment
  // alike. codex's weekly simulation is exempt (below): its reset is a fixed period, so
  // the snapshot's anchor back-computes to the row's own window.
  const stateAtMemo = new Map();
  const rowStateAt = (atMs) => {
    const memoHit = stateAtMemo.get(atMs);
    if (memoHit) return memoHit;
    const visible = quotaRows.filter((r) => r && typeof r === 'object' && quotaTable.recencyMs(r) <= atMs);
    const completionsAt = new Map();
    for (const [k, list] of completions.entries()) {
      completionsAt.set(k, list.filter((t) => t <= atMs));
    }
    const out = {
      readings: quotaTable.engineReadings(visible, completionsAt),
      reading_pace: quotaTable.readingPaceByEngine(visible),
    };
    stateAtMemo.set(atMs, out);
    return out;
  };
  // The full-snapshot view (used only for the codex reset anchor and the fallback for
  // rows without a usable started_at; every timed row is judged through rowStateAt).
  const readingPace = quotaTable.readingPaceByEngine(quotaRows);
  const medianWall = medianWallByEngine(ledger, allPools);

  // codex weekly simulation: pct per pick from the reading history (delta over the
  // observed span) divided by the ledger's actual codex dispatches in that span; a
  // fixed default when either side is missing.
  const codexReading = readings.get('codex') || null;
  const codexResetAnchor = codexReading && codexReading.reset_ms !== null && codexReading.reset_ms !== undefined
    ? codexReading.reset_ms
    : null;
  const hist = quotaTable.readingPaceByEngine(quotaRows).codex || null;
  let codexPctPerPick = CODEX_DEFAULT_PCT_PER_PICK;
  let codexPctSource = 'fixed_default';
  // route5c point 1: the codex dispatch count comes from the dispatch_usage ledger —
  // also in the population-TSV mode, exactly like the no-list mode. The TSV only names
  // the population; the ledger stays the usage evidence.
  const codexUsageRows = populationRows !== null
    ? readLedger(flags.ledger).filter((r) => String(r.role || 'implementer') === flags.role)
    : ledger;
  if (hist && hist.delta_pct > 0) {
    const codexRowsInSpan = codexUsageRows.filter((row) => {
      if (engineFamilyOf(row, allPools) !== 'codex') return false;
      const at = epochMs(row);
      return at !== null && at >= hist.first_ms && at <= hist.last_ms;
    }).length;
    if (codexRowsInSpan > 0) {
      codexPctPerPick = hist.delta_pct / codexRowsInSpan;
      codexPctSource = 'estimated_from_history_and_ledger';
    }
  }
  // route5c point 1: a fallback to the fixed default is named in the assumptions.
  const codexFixedDefaultReason = codexPctSource === 'fixed_default'
    ? (hist && hist.delta_pct > 0 ? 'no_codex_rows_in_ledger_span' : 'no_codex_reading_history')
    : null;
  const codexPicks = []; // start times of the replay's own codex picks
  const simulatedCodexUsed = (at) => {
    if (codexResetAnchor === null) return null;
    const windowEnd = codexResetAnchor + Math.ceil((at - codexResetAnchor) / WEEK_MS) * WEEK_MS;
    const windowStart = windowEnd - WEEK_MS;
    const picks = codexPicks.filter((p) => p >= windowStart && p <= at).length;
    return { used: Math.min(100, picks * codexPctPerPick), windowEnd };
  };

  // Hermetic by contract (route5b point 4): the replay reads its input files and
  // nothing live — the CN gate runs test-off, and the observation store / dispatch-runs
  // manifests are pointed at a throwaway dir (running counts come from the ledger
  // instead). The prefix is not in the residue registry: the try/finally removes the
  // directory on every path, and the signal handlers below on the interrupt paths.
  let sandbox;
  try {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route-'));
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.once(sig, () => {
        try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* already gone */ }
        process.exit(sig === 'SIGINT' ? 130 : 143);
      });
    }
    const env = {
      ...process.env,
      AUTOPILOT_TEST_CN_GATE_OFF: '1',
      AUTOPILOT_GROK_PROBE: 'off',
      AUTOPILOT_LIVE_DIR: sandbox,
      AUTOPILOT_DISPATCH_RUNS_DIR: sandbox,
    };

    const paidSubs = quotaTable.paidSubState({ env, now: new Date(), roles });
    // The minimax engines the 5-hour cell cap applies to, from the routing table.
    const minimaxCfg = roles.paid_subscriptions && typeof roles.paid_subscriptions === 'object'
      ? roles.paid_subscriptions.minimax
      : null;
    const minimaxKeys = minimaxCfg && Array.isArray(minimaxCfg.engines) && minimaxCfg.engines.length > 0
      ? minimaxCfg.engines
      : ['minimax'];
    // The grid anchors at the whole hour of the first replayed record that HAS a time —
    // a bad_started_at row carries no time and must not move the grid to epoch 0.
    const firstTimedMs = (() => {
      for (const row of ledger) {
        const m = epochMs(row);
        if (m !== null) return m;
      }
      return null;
    })();
    const gridStart = firstTimedMs !== null
      ? Math.floor(firstTimedMs / HOUR_MS) * HOUR_MS
      : 0;
    const cellCounts = new Map();

    const summary = {
      rows: 0,
      population: populationRows !== null ? flags.populationFile : flags.population,
      excluded: excludedCounts,
      old: {},
      new: {},
      reasons: {},
      filtered: {},
      assumptions: {
        minimax_five_hour: {
          cap_per_cell: MINIMAX_FIVE_HOUR_CAP,
          cell_hours: FIVE_HOUR_CELL_MS / HOUR_MS,
          grid: 'fixed cells from the whole hour of the first replayed record',
        },
        concurrent_only_engines: ['kimi', 'opencode-go'],
        codex_weekly: {
          pct_per_pick: Math.round(codexPctPerPick * 100) / 100,
          source: codexPctSource,
          ...(codexFixedDefaultReason ? { fixed_default_reason: codexFixedDefaultReason } : {}),
          window: '7-day window restarts at 0 on every reset',
        },
      },
    };
    const filteredCounts = new Map(); // "engine|reason" -> count
    const violations = []; // route5b point 12: the independent CN audit
    const auditPicks = []; // route5c point 2: one { engine, start, end } per emitted pick
    // In-flight sweep: the ledger is start-sorted, so the dispatches running at the
    // current row's start are exactly the expired-pruned `active` — and occupancy follows
    // the NEW pick, not the old runner: a newly selected paid-subscription engine holds
    // its subscription's slot for the row's wall_secs — or the engine's median wall when
    // the row carries none (task 01MASSMV6GZ231ZP3GB69SF3RZ).
    const active = []; // { sub, end } — new picks still holding a subscription slot
    for (const row of ledger) {
      // route5b point 14: an excluded population row is its own disposition — emitted
      // with its reason, never a silent drop.
      if (row._excluded) {
        if (!flags.summary) {
          const out = {
            run_id: row.run_id || null,
            seat: row.seat ?? null,
            repo: repoClassOfRow(row, cloudCnKeys).cls,
            started_at: row.started_at ?? null,
            old: { runner: row.runner ?? null, model: row.model ?? null, engine: engineFamilyOf(row, allPools) },
            new: { engine: null, runner: null, model: null, reason: row._excluded },
            disposition: 'excluded',
            excluded_reason: row._excluded,
          };
          if (flags.format === 'table') {
            process.stdout.write(`${out.started_at ?? '-'}\t${(out.old.runner ?? '-') + '/' + (out.old.model ?? '-')} -> excluded (${row._excluded})\n`);
          } else {
            process.stdout.write(JSON.stringify(out) + '\n');
          }
        }
        continue;
      }
      const at = epochMs(row);
      const when = at !== null ? new Date(at) : new Date();
      if (at === null) {
        // A row without a usable start never counts as in flight (runningCounts agrees).
        paidSubs.running = {};
      } else {
        for (let i = active.length - 1; i >= 0; i -= 1) {
          if (active[i].end <= at) active.splice(i, 1);
        }
        const running = {};
        for (const a of active) running[a.sub] = (running[a.sub] || 0) + 1;
        paidSubs.running = running;
      }
      // route5b point 12: this row's repo, from its own record or its dispatch seat —
      // never from the replay's working directory (route5b point 8).
      const repoClass = repoClassOfRow(row, cloudCnKeys);
      const barredCn = cloudCnKeys.filter((k) => !repoClass.allowed.includes(k));
      // route5b point 13 + route6 point 2: connectivity segments judge EVERY cloud
      // engine this row could pick, at this row's time. down/unknown — or a gap, or
      // an engine the file never names — is "no connectivity reading": marked and
      // skipped, never treated as reachable. kimi is judged here like every tracked
      // engine AND rides the broker hook below, so the selector's own kimi exclusion
      // agrees with the evidence.
      const rowSec = at !== null ? Math.floor(at / 1000) : null;
      const skipped = [];
      const connectivityExcluded = [];
      if (rowSec !== null) {
        for (const engine of cloudEngineKeys) {
          const state = connectivityStateAt(connectivity.segments, engine, rowSec);
          if (state !== 'up') {
            connectivityExcluded.push(engine);
            skipped.push({ engine, reason: state === 'down' ? 'connectivity_down' : 'connectivity_unknown' });
          }
        }
      }
      // The simulated readings: this row's visible readings (route6 point 3) with
      // codex's weekly usage advanced by the replay's own picks (assumption — see the
      // file head; the reset anchor is exempt from the visibility cut).
      let effectiveReadings;
      let rowReadingPace;
      if (at !== null) {
        const st = rowStateAt(at);
        effectiveReadings = st.readings;
        rowReadingPace = st.reading_pace;
      } else {
        effectiveReadings = readings;
        rowReadingPace = readingPace;
      }
      if (codexResetAnchor !== null && at !== null) {
        const sim = simulatedCodexUsed(at);
        if (sim !== null) {
          effectiveReadings = new Map(effectiveReadings);
          effectiveReadings.set('codex', {
            ...codexReading,
            used_pct: sim.used,
            reset_ms: sim.windowEnd,
            last_read_ms: at,
          });
        }
      }
      const paceRows = quotaTable.paceRowsFromReadings(effectiveReadings, when.getTime())
        .flatMap((row0) => quotaTable.poolNamesForKey(row0.pool).map((name) => ({ ...row0, pool: name })));
      const pace = {
        schema: 'capacity.pace/1',
        generated_at: when.toISOString(),
        rows: paceRows,
        five_hour: quotaTable.fiveHourOnlyMap(effectiveReadings),
        untrusted: (() => {
          const m = {};
          for (const [key, r] of effectiveReadings.entries()) if (r.untrusted === true) m[key] = true;
          return m;
        })(),
        reading_pace: rowReadingPace,
      };
      // The MiniMax 5-hour cell: a full cell excludes the minimax engines for this pick.
      const excludeKeys = [];
      if (at !== null) {
        const ci = Math.floor((at - gridStart) / FIVE_HOUR_CELL_MS);
        if ((cellCounts.get(ci) || 0) >= MINIMAX_FIVE_HOUR_CAP) excludeKeys.push(...minimaxKeys);
      }
      let pick = { engine: null, reason: 'select_failed' };
      try {
        // All the row-local exclusions in one place: the MiniMax 5-hour cell cap, the
        // D-section repo bar (route5b point 12) and the connectivity skips (point 13).
        const excludeList = [...new Set([...excludeKeys, ...barredCn, ...connectivityExcluded])];
        pick = selectEngine({
          pace,
          pools,
          roles,
          role: flags.role,
          checkEndpoint: () => true,
          // route5b point 13: the replay never asserts connectivity it has no evidence
          // for. kimi named in the connectivity file is judged at this row's time
          // (down/unknown/gap -> not reachable); an untracked kimi is already skipped
          // by the connectivity pass above — the quota and cap rules still apply.
          brokerAvailable: connectivity.engines.has('kimi') && rowSec !== null
            ? () => connectivityStateAt(connectivity.segments, 'kimi', rowSec) === 'up'
            : () => true,
          now: when,
          env,
          // route5b point 8: the repo is the row's own (seat/record derived) — the
          // selector's cwd-based judgment is bypassed with the per-row verdict.
          cnRepoBarred: repoClass.allowed.length === 0,
          cnLimitChecked: true,
          paidSubs,
          ...(excludeList.length > 0 ? { exclude: excludeList } : {}),
        });
      } catch (err) {
        pick = { engine: null, reason: `select_failed:${err && err.message ? err.message : 'error'}` };
      }
      // The pick occupies its subscription's slot from now for the row's wall_secs —
      // concurrency is a property of the provider account, not of the old engine. A row
      // without wall_secs occupies for the engine's median wall over the ledger.
      if (at !== null && pick.engine) {
        const wall = Number(row.wall_secs);
        const secs = Number.isFinite(wall) ? wall : (medianWall.get(pick.engine) ?? null);
        const holdEnd = secs !== null ? at + secs * 1000 : endMs(row, at);
        const sub = paidSubs.engines.get(pick.engine);
        if (sub !== undefined) active.push({ sub, end: holdEnd });
        auditPicks.push({ engine: pick.engine, start: at, end: holdEnd });
        if (minimaxKeys.includes(pick.engine)) {
          const ci = Math.floor((at - gridStart) / FIVE_HOUR_CELL_MS);
          cellCounts.set(ci, (cellCounts.get(ci) || 0) + 1);
        }
        if (pick.engine === 'codex') codexPicks.push(at);
      }
      for (const f of pick.filtered || []) filteredCounts.set(`${f.engine}|${f.reason}`, (filteredCounts.get(`${f.engine}|${f.reason}`) || 0) + 1);
      for (const s of skipped) filteredCounts.set(`${s.engine}|${s.reason}`, (filteredCounts.get(`${s.engine}|${s.reason}`) || 0) + 1);
      // The independent CN audit, after the pick (route5b point 12).
      const violation = cnViolationOf(row, pick, cloudCnKeys, repoClass.allowed);
      if (violation) violations.push(violation);
      if (flags.summary) {
        summary.rows += 1;
        bump(summary.old, engineFamilyOf(row, allPools) ?? '(none)');
        bump(summary.new, pick.engine ?? '(none)');
        bump(summary.reasons, pick.reason ?? 'pace_unknown');
        if (populationRows !== null) {
          if (violation) { /* still a disposition: the pick happened */ }
          if (pick.engine) dispositions.selected += 1;
          else dispositions.unavailable += 1;
        }
        continue;
      }
      const out = {
        run_id: row.run_id || null,
        seat: row.seat ?? null,
        repo: repoClass.cls,
        started_at: row.started_at ?? null,
        old: {
          runner: row.runner ?? null,
          model: row.model ?? null,
          engine: engineFamilyOf(row, allPools),
        },
        new: {
          engine: pick.engine,
          runner: pick.runner ?? null,
          model: pick.model ?? null,
          reason: pick.engine ? (pick.reason ?? null) : (pick.reason ?? 'pace_unknown'),
        },
        ...(skipped.length > 0 ? { skipped } : {}),
        ...(violation ? { cn_violation: violation } : {}),
      };
      if (populationRows !== null) {
        out.disposition = pick.engine ? 'selected' : 'unavailable';
        if (pick.engine) dispositions.selected += 1;
        else dispositions.unavailable += 1;
      }
      if (flags.format === 'table') {
        process.stdout.write(`${out.started_at ?? '-'}\t${(out.old.runner ?? '-') + '/' + (out.old.model ?? '-')} -> ${(out.new.engine ?? 'null')}\n`);
      } else {
        process.stdout.write(JSON.stringify(out) + '\n');
      }
    }
    // route5c point 2: the end-of-replay self-audit — the emitted picks judged against
    // the configured caps, from the picks alone. A violation lists cap_violations and
    // exits 1 (both output modes; the per-row stdout stays one line per dispatch).
    // route6 point 6: the caps are a property of the subscription — minimax and
    // minimax-m4 share the MiniMax account's concurrent cap and 5-hour cell cap.
    const capViolations = capViolationsOf(auditPicks, {
      engineSubs: paidSubs.engines,
      subCaps: paidSubs.caps,
      fiveHourSubs: ['minimax'],
      fiveHourCap: MINIMAX_FIVE_HOUR_CAP,
      gridStart,
    });
    if (capViolations.length > 0 && !flags.summary) {
      process.stderr.write(`replay-route.js: cap_violations ${JSON.stringify(capViolations)}\n`);
    }
    // route5b point 14: every population row accounted — selected + unavailable +
    // excluded must equal the input line count, else exit 1 (both output modes).
    if (populationRows !== null) {
      const total = dispositions.selected + dispositions.unavailable
        + Object.values(dispositions.excluded).reduce((a, b) => a + b, 0);
      if (total !== populationRows.length) {
        process.stderr.write(`replay-route.js: disposition total ${total} != input rows ${populationRows.length}\n`);
        return 1;
      }
    }
    if (flags.summary) {
      summary.filtered = [...filteredCounts.entries()]
        .map(([k, count]) => ({ engine: k.split('|')[0], reason: k.split('|')[1], count }))
        .sort((a, b) => a.engine.localeCompare(b.engine) || a.reason.localeCompare(b.reason));
      // route5b point 10: the population's span — the rows that carry a time; a
      // bad_started_at row has none and does not extend or anchor the span.
      const timedRows = ledger.filter((r) => epochMs(r) !== null);
      const firstMs = timedRows.length > 0 ? epochMs(timedRows[0]) : null;
      const lastRowMs = timedRows.length > 0 ? epochMs(timedRows[timedRows.length - 1]) : null;
      summary.population_from = firstMs !== null ? new Date(firstMs).toISOString() : null;
      summary.population_to = lastRowMs !== null ? new Date(lastRowMs).toISOString() : null;
      // route5b point 12: the per-item CN violations.
      summary.cn_violations = violations;
      if (populationRows !== null) {
        summary.dispositions = {
          ...dispositions,
          excluded: { ...dispositions.excluded },
          total: dispositions.selected + dispositions.unavailable
            + Object.values(dispositions.excluded).reduce((a, b) => a + b, 0),
          input_rows: populationRows.length,
        };
      }
      // route5c point 2: the cap self-audit result travels with the summary.
      summary.cap_violations = capViolations;
      process.stdout.write(JSON.stringify(summary) + '\n');
    }
    return capViolations.length > 0 ? 1 : 0;
  } finally {
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = {
  main,
  readLedger,
  runningCounts,
  loadPopulationTsv,
  enrichPopulationRows,
  capViolationsOf,
  parseConnectivity,
  connectivityStateAt,
  classifyRepoName,
  repoClassOfRow,
  cnViolationOf,
  cloudCnEngineKeys,
  SEAT_REPO_CN_RULES,
  OTHER_REPO_NAMES,
  OTHER_REPO_ALLOWED_CN,
  UNKNOWN_REPO_ALLOWED_CN,
};
