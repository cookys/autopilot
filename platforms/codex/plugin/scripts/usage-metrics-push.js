#!/usr/bin/env node
'use strict';
// usage-metrics-push.js — hourly guard-deny and skill-usage counts to the fleet hub.
//
//   node scripts/usage-metrics-push.js [--hours N] [--dry-run]
//
// Rolls the local hook usage first (hook-usage-rollup.js), reads the local logs, and puts one fleet
// metrics row per hour × name. The hub overwrites (host, hour, name), so every run sends the
// COMPLETE total for each hour it covers — rerunning the same window is safe and changes nothing.
//
//   fleet metrics put guard_denies hour=<epoch hour> guard=<guard> rule=<rule> runs=<n> denies=<n>
//   fleet metrics put skill_usage  hour=<epoch hour> skill=<skill> uses=<n>
//
// epoch hour = Math.floor(ms / 3600000). `--hours N` covers the last N hours INCLUDING the current,
// unfinished one (default 3, accepted 1..26).
//
// ---- inputs (every one optional: a missing file is no data, a bad line is skipped) -----------------
//   <state dir>/hook-usage/<UTC date>.jsonl — hourly rows. The same hour × hook is summed across
//     seats. A hook's count for an hour is the sum of `runs`; only when that sum is 0 is the sum of
//     `proc_runs` used.
//   deny log — $AUTOPILOT_GATE_DENY_LOG, else <state dir>/gate-deny.jsonl. Only `ts`, `gate` and
//     `rule` are read; no other field of a row is read, sent or printed.
//   <state dir>/skill-usage-<UTC YYYY-MM>.jsonl — only `ts` and `skill`. Both months are read when
//     the window crosses a month boundary.
// The state dir is lib/state-dir.js stateDir(env). Files are read line by line, never whole.
//
// ---- guard_denies rows -----------------------------------------------------------------------------
// Only guards are sent, never every hook. The guard list is the union of the gates that ever appear
// in the deny log and the hooks whose `blocked` sums above 0 over the last 14 days of hook-usage.
// For each guard, each hour of the window that has runs or denies:
//   one row rule=total carrying that hour's run count and denies=0 (a deny-log rule that is itself
//     named `total` puts its count here: a second row would share the key and overwrite this one);
//   when the deny log has rows for that hour, one row per rule (runs=0, denies=that rule's count),
//     plus rule=unspecified denies=0 when `blocked` is above 0: an earlier run may have sent the
//     fallback below for this hour, and only a new value for the same key takes it back;
//   otherwise, when hook-usage `blocked` is above 0, one row rule=unspecified (runs=0, denies=blocked).
// The deny log wins over `blocked` when both exist: they describe the same event, so adding them
// would double it. Summing every row's runs and every row's denies therefore gives correct totals.
//
// ---- skill_usage rows ------------------------------------------------------------------------------
// One row per hour of the window × skill, uses = that hour's row count. Skill names travel as
// written (e.g. autopilot:handoff) — never renamed, never stripped of a prefix.
//
// ---- names -----------------------------------------------------------------------------------------
// guard, rule and skill must match /^[A-Za-z0-9_.:-]{1,64}$/. A row whose name does not match is
// not sent and counts as skipped, and the name is never printed. No output carries command text,
// paths, sessions or seats.
//
// ---- sending --------------------------------------------------------------------------------------
// The fleet binary is $FLEET_BIN or "fleet", spawned with no shell and a 5 s timeout, one call per
// row. Three consecutive failures stop the run and the rows left over count as failed. Exit 1 when
// anything failed; no data at all is sent=0 with exit 0. A normal run prints exactly one line,
// `usage-metrics-push: sent=<n> failed=<n> skipped=<n>`. `--dry-run` makes no fleet call and
// prints one JSON line per row instead (keys name, hour, guard, rule, runs, denies — or name, hour,
// skill, uses). Bad `--hours` prints the usage and exits 2.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { stateDir } = require('./lib/state-dir');
const { roll } = require('./hook-usage-rollup.js');

const NAME_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const HOUR_MS = 3600000;
const DEFAULT_HOURS = 3;
const MIN_HOURS = 1;
const MAX_HOURS = 26;
const ROSTER_DAYS = 14;
const FLEET_TIMEOUT_MS = 5000;
const MAX_CONSECUTIVE_FAILURES = 3;
const READ_CHUNK = 1 << 20;
const GUARD_METRIC = 'guard_denies';
const SKILL_METRIC = 'skill_usage';
const TOTAL_RULE = 'total';
const UNSPECIFIED_RULE = 'unspecified';
const USAGE = 'usage: usage-metrics-push.js [--hours N] [--dry-run]\n';

// Line-by-line streaming read: 1 MB chunks, never the whole file. A missing file is no rows.
function* linesOf(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (e) {
    if (e && e.code === 'ENOENT') return;
    throw e;
  }
  try {
    const buf = Buffer.alloc(READ_CHUNK);
    let rest = '';
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      rest += buf.toString('utf8', 0, n);
      let idx;
      while ((idx = rest.indexOf('\n')) >= 0) {
        yield rest.slice(0, idx);
        rest = rest.slice(idx + 1);
      }
    }
    if (rest.trim()) yield rest;
  } finally {
    fs.closeSync(fd);
  }
}

function* jsonLines(file) {
  for (const line of linesOf(file)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    yield row;
  }
}

function epochHourOf(iso) {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / HOUR_MS) : null;
}

function count(n) {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function denyLogPath(env, dir) {
  const override = typeof env.AUTOPILOT_GATE_DENY_LOG === 'string' ? env.AUTOPILOT_GATE_DENY_LOG.trim() : '';
  return override || path.join(dir, 'gate-deny.jsonl');
}

// Hourly rows → per (hour, hook) sums, plus the hooks whose `blocked` is above 0 inside the roster
// window. `rosterCutoff` is an epoch hour; hours at or after it count toward the roster. Day files
// before the cutoff day are not opened, and only hours from `firstHour` on are kept.
function readHookUsage(dir, rosterCutoff, firstHour) {
  const cutoffDay = new Date(Math.min(rosterCutoff, firstHour) * HOUR_MS).toISOString().slice(0, 10);
  const byHour = new Map();
  const blockedRecent = new Map();
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const name of names.sort()) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) || name.slice(0, 10) < cutoffDay) continue;
    for (const row of jsonLines(path.join(dir, name))) {
      const hour = epochHourOf(row.hour);
      const hook = row.hook;
      if (hour === null || typeof hook !== 'string') continue;
      if (hour >= rosterCutoff) {
        blockedRecent.set(hook, (blockedRecent.get(hook) || 0) + count(row.blocked));
      }
      if (hour < firstHour) continue;
      let byHook = byHour.get(hour);
      if (!byHook) { byHook = new Map(); byHour.set(hour, byHook); }
      let acc = byHook.get(hook);
      if (!acc) { acc = { runs: 0, procRuns: 0, blocked: 0 }; byHook.set(hook, acc); }
      acc.runs += count(row.runs);
      acc.procRuns += count(row.proc_runs);
      acc.blocked += count(row.blocked);
    }
  }
  return { byHour, blockedRecent };
}

// Deny log → the gates it ever names, and the per (hour, gate, rule) counts inside the window.
function readGateDeny(file, firstHour, lastHour) {
  const gates = new Set();
  const byHour = new Map();
  for (const row of jsonLines(file)) {
    const { gate, rule } = row;
    const hour = epochHourOf(row.ts);
    if (typeof gate !== 'string' || typeof rule !== 'string' || hour === null) continue;
    gates.add(gate);
    if (hour < firstHour || hour > lastHour) continue;
    let byGate = byHour.get(hour);
    if (!byGate) { byGate = new Map(); byHour.set(hour, byGate); }
    let byRule = byGate.get(gate);
    if (!byRule) { byRule = new Map(); byGate.set(gate, byRule); }
    byRule.set(rule, (byRule.get(rule) || 0) + 1);
  }
  return { gates, byHour };
}

// Skill ledger → per (hour, skill) counts, only for the months the window touches.
function readSkillUsage(dir, firstHour, lastHour) {
  const months = new Set();
  for (let h = firstHour; h <= lastHour; h += 1) months.add(new Date(h * HOUR_MS).toISOString().slice(0, 7));
  const byHour = new Map();
  for (const ym of [...months].sort()) {
    for (const row of jsonLines(path.join(dir, `skill-usage-${ym}.jsonl`))) {
      const { skill } = row;
      const hour = epochHourOf(row.ts);
      if (typeof skill !== 'string' || hour === null || hour < firstHour || hour > lastHour) continue;
      let bySkill = byHour.get(hour);
      if (!bySkill) { bySkill = new Map(); byHour.set(hour, bySkill); }
      bySkill.set(skill, (bySkill.get(skill) || 0) + 1);
    }
  }
  return byHour;
}

function guardRow(hour, guard, rule, runs, denies) {
  return { name: GUARD_METRIC, hour, guard, rule, runs, denies };
}

function skillRow(hour, skill, uses) {
  return { name: SKILL_METRIC, hour, skill, uses };
}

function namesOk(row) {
  return row.name === GUARD_METRIC
    ? NAME_RE.test(row.guard) && NAME_RE.test(row.rule)
    : NAME_RE.test(row.skill);
}

// The rows to send, in a fixed order (guards by guard then hour then rule, then skills by hour then
// skill) so two runs over the same data produce byte-identical output, plus how many rows a bad
// name kept back.
function collect(opts) {
  const env = (opts && opts.env) || process.env;
  const now = opts && opts.now !== undefined ? opts.now : Date.now();
  const hours = opts && opts.hours !== undefined ? opts.hours : DEFAULT_HOURS;
  const dir = stateDir(env);
  roll(env, now);
  const lastHour = Math.floor(now / HOUR_MS);
  const firstHour = lastHour - hours + 1;
  const hook = readHookUsage(path.join(dir, 'hook-usage'), lastHour - ROSTER_DAYS * 24, firstHour);
  const deny = readGateDeny(denyLogPath(env, dir), firstHour, lastHour);
  const skills = readSkillUsage(dir, firstHour, lastHour);

  const roster = new Set(deny.gates);
  for (const [h, blocked] of hook.blockedRecent) if (blocked > 0) roster.add(h);

  const rows = [];
  let skipped = 0;
  const push = (row) => { if (namesOk(row)) rows.push(row); else skipped += 1; };

  for (const guard of [...roster].sort()) {
    for (let hour = firstHour; hour <= lastHour; hour += 1) {
      const acc = hook.byHour.get(hour) && hook.byHour.get(hour).get(guard);
      const runs = acc ? (acc.runs > 0 ? acc.runs : acc.procRuns) : 0;
      const byRule = deny.byHour.get(hour) && deny.byHour.get(hour).get(guard);
      const denied = byRule ? [...byRule.values()].reduce((a, b) => a + b, 0) : 0;
      const blocked = acc ? acc.blocked : 0;
      if (runs === 0 && denied === 0 && blocked === 0) continue;
      push(guardRow(hour, guard, TOTAL_RULE, runs, (byRule && byRule.get(TOTAL_RULE)) || 0));
      if (denied > 0) {
        for (const rule of [...byRule.keys()].sort()) if (rule !== TOTAL_RULE) push(guardRow(hour, guard, rule, 0, byRule.get(rule)));
        if (blocked > 0 && !byRule.has(UNSPECIFIED_RULE)) push(guardRow(hour, guard, UNSPECIFIED_RULE, 0, 0));
      } else if (blocked > 0) {
        push(guardRow(hour, guard, UNSPECIFIED_RULE, 0, blocked));
      }
    }
  }
  for (const hour of [...skills.keys()].sort((a, b) => a - b)) {
    for (const skill of [...skills.get(hour).keys()].sort()) push(skillRow(hour, skill, skills.get(hour).get(skill)));
  }
  return { rows, skipped };
}

function fleetArgs(row) {
  return row.name === GUARD_METRIC
    ? ['metrics', 'put', GUARD_METRIC, `hour=${row.hour}`, `guard=${row.guard}`, `rule=${row.rule}`, `runs=${row.runs}`, `denies=${row.denies}`]
    : ['metrics', 'put', SKILL_METRIC, `hour=${row.hour}`, `skill=${row.skill}`, `uses=${row.uses}`];
}

// One fleet call per row. Three consecutive failures end the run; the rows left over count failed.
function sendRows(rows, env) {
  const bin = env.FLEET_BIN || 'fleet';
  let sent = 0;
  let failed = 0;
  let streak = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const r = spawnSync(bin, fleetArgs(rows[i]), { timeout: FLEET_TIMEOUT_MS, stdio: 'ignore' });
    if (!r.error && r.status === 0) {
      sent += 1;
      streak = 0;
    } else {
      failed += 1;
      streak += 1;
      if (streak >= MAX_CONSECUTIVE_FAILURES) {
        failed += rows.length - i - 1;
        break;
      }
    }
  }
  return { sent, failed };
}

function parseHours(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= MIN_HOURS && n <= MAX_HOURS ? n : null;
}

function main(argv, opts) {
  const env = (opts && opts.env) || process.env;
  const now = opts && opts.now !== undefined ? opts.now : Date.now();
  const write = (opts && opts.write) || ((s) => process.stdout.write(s));
  const writeErr = (opts && opts.stderr) || ((s) => process.stderr.write(s));
  let hours = DEFAULT_HOURS;
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--hours') {
      const n = parseHours(argv[i + 1]);
      if (n === null) { writeErr(USAGE); return 2; }
      hours = n;
      i += 1;
    } else { writeErr(USAGE); return 2; }
  }
  let collected;
  try { collected = collect({ env, now, hours }); } catch (e) {
    // Fixed text plus the error code only: a filesystem error message carries local paths.
    const code = e && /^[A-Z0-9_]{1,32}$/.test(String(e.code)) ? e.code : 'ERROR';
    writeErr(`usage-metrics-push: cannot read local usage data (${code})\n`);
    return 1;
  }
  const { rows, skipped } = collected;
  if (dryRun) {
    for (const row of rows) write(`${JSON.stringify(row)}\n`);
    return 0;
  }
  const { sent, failed } = sendRows(rows, env);
  write(`usage-metrics-push: sent=${sent} failed=${failed} skipped=${skipped}\n`);
  return failed > 0 ? 1 : 0;
}

module.exports = { main, collect, sendRows, NAME_RE, DEFAULT_HOURS, MIN_HOURS, MAX_HOURS };

if (require.main === module) process.exitCode = main(process.argv.slice(2));