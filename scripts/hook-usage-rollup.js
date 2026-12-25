#!/usr/bin/env node
'use strict';
/**
 * hook-usage-rollup — hourly per-hook usage rows from the local guard logs (單 01MAKQK7M6B8X0KF897WM3HM6Q).
 *
 * node scripts/hook-usage-rollup.js roll
 * node scripts/hook-usage-rollup.js export --hours N --out <file>     (rolls first, then writes the rows)
 *
 * One JSONL row per hour × seat × hook, numbers and names only — never commands, paths, tool
 * contents, conversations, sessions or digests:
 *
 *   {"schema":"hook_usage/1","hour":"2026-12-25T07:00:00Z","host":"…","os_user":"…","seat":"…",
 *    "hook":"…","runs":0,"blocked":0,"warned":0,"timeouts":0,"fail_open":0,"cpu_s":0,
 *    "timed_runs":0,"hist":{"<bucket>":count},"in_chain":false}
 *
 * `hist` is the duration distribution, bucket = Math.floor(Math.log2(Math.max(ms,1))*4); the
 * receiver sums buckets across hours before deriving median/p95, so only the bucket counts travel.
 * `timed_runs` is the number of rows a duration is known for. `seat` is "(unknown)" when the raw
 * row carries none. `blocked` counts block (guard-stats) and deny (gate-events) alike. Rows are
 * sorted by hour, hook, seat and written to `<state dir>/hook-usage/<UTC-date>.jsonl`, replaced
 * atomically (temp file + rename in the same directory).
 *
 * ---- inputs -----------------------------------------------------------------------------------------------
 * guard-stats.jsonl (+ .1) at hook-log.js statsPath() — the same resolution its writer uses, so
 * AUTOPILOT_GUARD_STATS / AUTOPILOT_GUARD_STATS_MAX_BYTES are honored; gate-events.jsonl (+ .1) at
 * the recordGate() resolution (AUTOPILOT_GATE_EVENTS override, else the XDG state dir). The output
 * directory is stateDir() from scripts/lib/state-dir.js plus hook-usage/. Either input may be off.
 *
 * ---- result → column mapping (what each writer records today) ---------------------------------------------
 * guard-stats (`result`, hooks/_shared/hook-log.js classify() + stop-aggregator kinds):
 *   block      → blocked
 *   warn       → warned
 *   error      → fail_open (classify: exit code neither 0 nor 2 — the hook errored, the call passes)
 *   allow / rewrite / ask / would_block / anything else → runs only
 * gate-events (`result`, hooks/_shared/gate-registry.js + gate-preload.js + post-tool-chain-lib.js):
 *   deny       → blocked
 *   warn       → warned
 *   guard_incomplete, inner_timeout, chain_abort → timeouts (the judgement did not finish)
 *   allow / skipped_* / auto_registered / anything else → runs only
 *   gate-events never records an error-then-pass verdict (gateResult folds errors into warn), so its
 *   fail_open contribution is always 0 — not guessed, just absent. Durations: guard-stats `seconds`
 *   (a real measurement) feeds hist/timed_runs; gate-events `ms` feeds hist only for ms > 0, because
 *   0 is the placeholder the skip paths write, not a measurement.
 *
 * ---- summation rules for the two files (decided; no per-row matching, no common id) ------------------------
 *   a. guard-stats has any row for that (hour, hook): runs, blocked, warned, cpu_s, hist, timed_runs
 *      come from guard-stats only; gate-events adds only timeouts and fail_open (to the errors guard-stats has). The a/b
 *      decision is per (hour, hook), never per seat — old guard-stats rows carry no seat name. Under
 *      a, a gate-events row for a seat with no guard-stats row keeps its own seat name and its runs
 *      is 0.
 *   b. guard-stats has no guard row for that (hour, hook): every field comes from gate-events; cpu_s is that of
 *      its process rows, 0 without any.
 *   c. see a — the (hour, hook) unit is the rule; do not ask for a common row id.
 *
 * ---- cpu_s: process rows first (單 01M9V94HT5PSXH5PH9X1P428SF) ---------------------------------------------
 * guard-stats carries two row kinds. `kind:proc` (hooks/_shared/proc-row.js) is written once per
 * hook node process at exit and holds that process's whole CPU: cpu_s (process.cpuUsage user+sys)
 * plus child_cpu_s (reaped children via /proc/self/stat cutime+cstime; null when unreadable). In an
 * hour that has proc rows, cpu_s is summed from proc rows only — the guard rows of the same hours
 * carry per-member snapshots of one shared process's cumulative counters and would multiply the
 * CPU. Hours without any proc row are legacy data: those guard rows are cumulative counters for
 * one process, so the same process contributes its increment (two rows of 1s then 2s count as 2s,
 * not 3s), not the sum of the snapshots. A row with `pid` is grouped by that pid. Without
 * one, the members of one tool chain are grouped together and any other hook by itself, and a gap over 2 s starts a new
 * process (see legacyGroup). A drop in the counter always starts a new process. The in_chain marking below
 * still applies on top. A proc row
 * never counts as a run, block or timeout: those come from the guard rows, as before. A proc row
 * whose `at` is null (the sh fast path, which does not exec date(1)) takes the hour of the previous
 * row in the same file that has a UTC timestamp; with no such row it is an unusable line. The CLI `roll`
 * reports one line: how many hours have proc rows, of all hours seen.
 *
 * ---- in_chain (CPU double counting) -----------------------------------------------------------------------
 * Chain members run inside ONE shared chain process and their guard-stats row is written at process
 * exit from process.resourceUsage() — the whole chain process's cumulative CPU, not the member's
 * own. When the chain itself (post-tool-chain, stop-aggregator via its native runner) also has a
 * guard-stats row in the same hour, summing member rows on top of the chain row would multiply the
 * CPU. So: a member hook's row is marked in_chain:true exactly when the chain has a guard-stats row
 * in that hour and the member has no process row of its own (those are standalone processes); reports sum cpu_s over in_chain:false rows only. In hours without a chain row the
 * member rows stay in_chain:false and their own process CPU (a standalone run) still counts.
 * Member sets are read live from hooks/post-tool-chain-lib.js (MEMBERS ∪ PARALLEL_MEMBERS ∪
 * PRE_MEMBERS) and hooks/stop-aggregator-lib.js (MEMBERS), the same source scripts/hook-member-stats.js reads.
 *
 * ---- rerun policy (why recompute + per-row max) ------------------------------------------------------------
 * Every run recomputes ALL hours from the raw files that exist right now (.1 first, then the current
 * file) and never accumulates into a stored counter, so a raw row can never be counted twice. Hours
 * the raw files still fully cover therefore recompute identically or larger (the current file only
 * grows). Rows can only leave the raw window when a rotation renames the current file over .1: the
 * hours that existed only in the overwritten .1 vanish from the recompute, and the previous result
 * is then the best evidence left. Merging old and new per row, keeping the larger value of each
 * number (mergeRow), covers both directions at once: monotone hours take the recompute, lost hours keep the
 * stored numbers, and running twice on unchanged input is byte-identical. `runs` alone cannot decide:
 * a hook with process rows only has runs 0 in both, and the two raw files rotate separately. Reads are
 * line-by-line (1 MB chunks); a torn last line of a file being appended is a skipped bad line that
 * the next run reads whole. No lock is taken: two concurrent runs both write atomically and the
 * merged superset survives either order.
 *
 * ---- retention ---------------------------------------------------------------------------------------------
 * Day files older than 14 days are deleted, and only files this tool produced (name
 * <YYYY-MM-DD>.jsonl in hook-usage/ whose first line carries schema hook_usage/1).
 *
 * ---- daily files (單 01MA6CR59EE13MR5XBR6A7CWF4) ------------------------------------------------------------
 * Every roll also writes one row per day × hook × seat into `hook-usage/daily/<UTC-date>.jsonl`
 * (schema `hook_daily/1`, atomic replace, kept 30 days; only own files are pruned — name and first
 * line must match). Fields, numbers and names only:
 *
 *   {"schema":"hook_daily/1","day":"2026-12-25","host":"…","os_user":"…","seat":"…","hook":"…",
 *    "runs":0,"blocked":0,"warned":0,"median_ms":12.5,"max_ms":40}
 *
 * runs/blocked/warned sum the day's hourly rows. `max_ms` is the largest measured duration of the
 * day (the max of the hourly `max_ms`); `median_ms` is derived from the day's merged `hist` — a
 * GROUPED APPROXIMATION (分組近似值): the raw milliseconds are not in the rows, the nearest-rank
 * bucket is reported at its geometric midpoint. No duration data → null, never 0; counts have no
 * null. Hooks whose executions the guard/gate rows do not record (the process-row-only hooks:
 * intent-capture, log-error, audit-log, context-budget, lease-progress-emit, opt-in-multiplexer,
 * failure-escalation, suggest-compact, state-checkpoint, cost-tracker) get their `runs` from the
 * {"kind":"proc"} rows' `members` names — a hook's own process row names itself, chain members are
 * named by the chain executor. An execution counts once: process-row runs are added only for
 * (hour, seat, hook) keys whose guard/gate runs are 0 (an hour key the raw guard/gate rows already
 * cover is not added again). Rows the fast path wrote without loading the hook carry
 * `members: []` and count nothing. blocked/warned are NOT readable from process rows → null for
 * those keys, never 0. The daily rows are max-merged per field against the stored day file (the
 * rerun policy above), so raw rotation never shrinks a stored count; the median is the current
 * grouped estimate over the hist the recompute still sees.
 *
 * Only Node built-ins. Not a gate: it never blocks, warns or reminds — a failed roll exits non-zero
 * and nothing else happens.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { stateDir } = require('./lib/state-dir');
const { statsPath } = require('../hooks/_shared/hook-log');
const chainLib = require('../hooks/post-tool-chain-lib');
const stopLib = require('../hooks/stop-aggregator-lib');
const { quantile } = require('./hook-usage-report');

const SCHEMA = 'hook_usage/1';
const DAILY_SCHEMA = 'hook_daily/1';
const UNKNOWN = '(unknown)';
const RETAIN_DAYS = 14;
const DAILY_RETAIN_DAYS = 30;
const READ_CHUNK = 1 << 20;

const CHAIN_HOOKS = new Set(['post-tool-chain', 'stop-aggregator']);
const MEMBER_HOOKS = new Set([...chainLib.MEMBERS, ...chainLib.PARALLEL_MEMBERS, ...chainLib.PRE_MEMBERS, ...stopLib.MEMBERS]);

// bucket = Math.floor(Math.log2(Math.max(ms,1))*4) — the decided formula, verbatim.
function bucketOf(ms) {
  return Math.floor(Math.log2(Math.max(ms, 1)) * 4);
}

// "2026-12-25T07:14:33.123Z" → "2026-12-25T07:00:00Z"; null when `at` is not a UTC ISO timestamp.
function hourOf(at) {
  if (typeof at !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}):\d{2}:\d{2}(?:\.\d+)?Z$/.exec(at);
  if (!m || !Number.isFinite(Date.parse(at))) return null;
  return `${m[1]}:00:00Z`;
}

function newAcc() {
  // Plain objects (not Object.create(null)) so JSON.stringify of hist works directly.
  // cpu_ms: the legacy guard-row increment (cumulative cpu_user_s+cpu_sys_s, per pid or hook);
  // cpu_ms_proc: the {"kind":"proc"} process rows (cpu_s+child_cpu_s, hooks/_shared/proc-row.js).
  // Which one lands in the row's cpu_s is decided per hour in combine() — proc rows when the hour
  // has any, legacy otherwise.
  // proc_rows: how many of them; an accumulator with proc rows only (runs 0) is not a guard-stats row.
  // max_ms: the largest measured duration (guard seconds, gate ms) in the hour; null without any —
  // the hist keeps only buckets, the exact maximum needs its own field.
  return { runs: 0, blocked: 0, warned: 0, timeouts: 0, fail_open: 0, cpu_ms: 0, cpu_ms_proc: 0, proc_rows: 0, timed_runs: 0, max_ms: null, hist: {} };
}

// Legacy guard rows without a pid: which rows may belong to one process. Tool-chain members share the chain's process, so
// they form one group per chain; every other hook (Stop members are child processes) is its own group. Within a group the
// next row is the same process only when its cumulative CPU did not drop and it came within SAME_PROCESS_MS, the rule
// scripts/hook-cpu-window.sh uses.
const SAME_PROCESS_MS = 2000;
const PRE_CHAIN = new Set(chainLib.PRE_MEMBERS);
const POST_CHAIN = new Set([...chainLib.MEMBERS, ...chainLib.PARALLEL_MEMBERS]);
function legacyGroup(hook) {
  if (PRE_CHAIN.has(hook)) return 'c:pre';
  return POST_CHAIN.has(hook) ? 'c:post' : `h:${hook}`;
}

// Aggregate one source file pair into `hours` (Map hour → Map seat → Map hook → acc).
// `timed` decides ms handling: 'seconds' (guard-stats, accept 0) or 'ms' (gate-events, 0 is the
// skip placeholder, not a measurement). `procHours` collects `hour\0seat` keys that have at least
// one {"kind":"proc"} process row; `procRuns` counts the member names those rows carry
// (`hour\0seat\0hook` → executions — the row's own process names itself, chain members are named
// by the chain executor; the fast path's rows carry members: [] and count nothing). Returns the
// number of bad (unparseable or unusable) lines.
function aggregateSource(files, kind, hours, procHours, procRuns) {
  const hookField = kind === 'seconds' ? 'hook' : 'gate';
  // Last cumulative CPU (ms) and time of one legacy process. Keyed by hour, seat and either pid or legacyGroup().
  const legacyCpu = new Map();
  let bad = 0;
  for (const file of files) {
    // Fast-path proc rows store at:null. Hour follows the previous timestamped row in THIS file.
    let prevHour = null;
    for (const line of linesOf(file)) {
      let row;
      try { row = JSON.parse(line); } catch { bad++; continue; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) { bad++; continue; }
      const hook = typeof row[hookField] === 'string' ? row[hookField] : '';
      const ownHour = hourOf(row.at);
      if (ownHour) prevHour = ownHour;
      const hour = ownHour || (kind === 'seconds' && row.kind === 'proc' && row.at == null ? prevHour : null);
      if (!hook || !hour) { bad++; continue; }
      const seat = typeof row.seat === 'string' && row.seat ? row.seat : UNKNOWN;
      let bySeat = hours.get(hour);
      if (!bySeat) { bySeat = new Map(); hours.set(hour, bySeat); }
      let byHook = bySeat.get(seat);
      if (!byHook) { byHook = new Map(); bySeat.set(seat, byHook); }
      let acc = byHook.get(hook);
      if (!acc) { acc = newAcc(); byHook.set(hook, acc); }
      if (kind === 'seconds' && row.kind === 'proc') {
        // One row per hook process (單 01M9V94HT5PSXH5PH9X1P428SF): the process's CPU total,
        // counted exactly once. Never a guard verdict — runs/blocked/timeouts stay with the
        // guard rows below; a proc row must not count as one more allow.
        const cpu = Number(row.cpu_s);
        const child = Number(row.child_cpu_s);
        if (Number.isFinite(cpu)) acc.cpu_ms_proc += Math.round(cpu * 1000);
        if (Number.isFinite(child)) acc.cpu_ms_proc += Math.round(child * 1000);
        acc.proc_rows++;
        procHours.add(`${hour}\u0000${seat}`);
        if (Array.isArray(row.members)) {
          for (const member of row.members) {
            if (typeof member !== 'string' || !member) continue;
            const key = `${hour}\u0000${seat}\u0000${member.slice(0, 120)}`;
            procRuns.set(key, (procRuns.get(key) || 0) + 1);
          }
        }
        continue;
      }
      const result = row.result;
      acc.runs++;
      if (result === 'block' || result === 'deny') acc.blocked++;
      if (result === 'warn') acc.warned++;
      if (result === 'error') acc.fail_open++; // guard-stats only: gate-events never writes it
      if (result === 'guard_incomplete' || result === 'inner_timeout' || result === 'chain_abort') acc.timeouts++;
      if (kind === 'seconds') {
        const cpuUser = Number(row.cpu_user_s);
        const cpuSys = Number(row.cpu_sys_s);
        const hasUser = Number.isFinite(cpuUser);
        const hasSys = Number.isFinite(cpuSys);
        if (hasUser || hasSys) {
          // Cumulative counters: keep the increment since this process's previous row. Two rows
          // of 1s then 2s add 1s + 1s = 2s. A pid separates processes; without one, legacyGroup() and the time do.
          const ms = (hasUser ? Math.round(cpuUser * 1000) : 0) + (hasSys ? Math.round(cpuSys * 1000) : 0);
          const pid = row.pid;
          const pidOk = (typeof pid === 'number' && Number.isInteger(pid) && pid > 0)
            || (typeof pid === 'string' && /^[0-9]+$/.test(pid) && pid !== '0');
          const group = pidOk ? `p:${Number(pid)}` : legacyGroup(hook);
          const key = `${hour}\0${seat}\0${group}`;
          const prev = legacyCpu.get(key);
          const t = Date.parse(row.at);
          const same = prev && ms >= prev.ms && (pidOk || Math.abs(t - prev.t) <= SAME_PROCESS_MS);
          legacyCpu.set(key, { ms, t });
          acc.cpu_ms += same ? ms - prev.ms : ms;
        }
        const sec = Number(row.seconds);
        if (Number.isFinite(sec) && sec >= 0) {
          acc.timed_runs++;
          const ms = Math.round(sec * 1000);
          if (acc.max_ms === null || ms > acc.max_ms) acc.max_ms = ms;
          const b = bucketOf(ms);
          acc.hist[b] = (acc.hist[b] || 0) + 1;
        }
      } else {
        const ms = Number(row.ms);
        if (Number.isFinite(ms) && ms > 0) {
          acc.timed_runs++;
          if (acc.max_ms === null || ms > acc.max_ms) acc.max_ms = ms;
          const b = bucketOf(Math.round(ms));
          acc.hist[b] = (acc.hist[b] || 0) + 1;
        }
      }
    }
  }
  return bad;
}

// Line-by-line streaming read: 1 MB chunks, never the whole file. A missing file is no rows.
function* linesOf(file) {
  if (!file) return;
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

// gate-events path at the recordGate() resolution (hooks/_shared/hook-log.js): the override, else
// the XDG state dir. 'off' means the writer never wrote → no input. null likewise.
function gateEventsPath(env) {
  const override = env && typeof env.AUTOPILOT_GATE_EVENTS === 'string' ? env.AUTOPILOT_GATE_EVENTS.trim() : '';
  if (override) return override.toLowerCase() === 'off' ? null : override;
  const base = (env && env.XDG_STATE_HOME) || path.join((env && env.HOME) || os.homedir(), '.local', 'state');
  return path.join(base, 'autopilot', 'gate-events.jsonl');
}

// Raw rows → per-day output rows, keyed and combined by the decided rules. Returns Map <UTC-date> →
// Map <hour\useat\uhook> → output row object (without host/os_user, which are per-run constants).
// `procRuns` (from the process rows' member names) feeds the daily rows: for an (hour, seat, hook)
// whose guard/gate runs are 0, the process rows' member count is that key's run count — an
// execution the guard/gate rows already cover is never added twice. Returns { days, daily }:
// `daily` maps <UTC-date> → Map <seat\uhook> → daily row (without host/os_user).
function combine(guardHours, gateHours, procHours, procRuns) {
  // (hour, hook) pairs with any guard row (runs > 0; process rows alone say nothing about verdicts) — the
  // rule-a/b decision ignores the seat.
  const gsHourHook = new Set();
  for (const [hour, bySeat] of guardHours) {
    for (const byHook of bySeat.values()) {
      for (const [hook, acc] of byHook) if (acc.runs > 0) gsHourHook.add(`${hour}\u0000${hook}`);
    }
  }
  // Chain rows per hour decide the members' in_chain flag.
  const chainHours = new Set();
  for (const [hour, bySeat] of guardHours) {
    for (const byHook of bySeat.values()) {
      for (const hook of CHAIN_HOOKS.keys()) if (byHook.has(hook)) chainHours.add(hour);
    }
  }

  const days = new Map();
  // Daily accumulation (per day, per seat\0hook): sums over the day's hourly rows, the merged hist
  // for the median, and the process-row runs for keys the guard/gate rows do not record.
  const dailyAccs = new Map();
  const dailyAcc = (day, row, procOverride) => {
    const key = `${row.seat}\u0000${row.hook}`;
    let byKey = dailyAccs.get(day);
    if (!byKey) { byKey = new Map(); dailyAccs.set(day, byKey); }
    let g = byKey.get(key);
    if (!g) {
      g = { seat: row.seat, hook: row.hook, runs: 0, blocked: 0, warned: 0, hist: new Map(), max_ms: null, evidence: false };
      byKey.set(key, g);
    }
    // Process-row runs fill in only where the guard/gate rows recorded none (no double count).
    const procN = row.runs === 0
      ? (procOverride !== undefined ? procOverride : (procRuns.get(`${row.hour}\u0000${row.seat}\u0000${row.hook}`) || 0))
      : 0;
    g.runs += row.runs + procN;
    g.blocked += row.blocked;
    g.warned += row.warned;
    if (row.runs > 0 || row.timeouts > 0 || row.fail_open > 0) g.evidence = true;
    for (const [b, n] of Object.entries(row.hist)) g.hist.set(Number(b), (g.hist.get(Number(b)) || 0) + n);
    if (row.max_ms !== null && (g.max_ms === null || row.max_ms > g.max_ms)) g.max_ms = row.max_ms;
  };
  const put = (day, row) => {
    let rows = days.get(day);
    if (!rows) { rows = new Map(); days.set(day, rows); }
    rows.set(`${row.hour}\u0000${row.seat}\u0000${row.hook}`, row);
    dailyAcc(day, row);
  };
  // CPU source per (hour, seat): a hour that has {"kind":"proc"} process rows is measured by them
  // (the process total, once); the guard rows' cumulative per-member numbers would double count it.
  // Hours without any proc row are the pre-proc legacy data: the per-process increment (not the
  // sum of cumulative snapshots) with the in_chain marking below stays the source. Gate-events
  // rows never carry CPU.
  const hasProc = (hour, seat) => procHours.has(`${hour}\u0000${seat}`);
  const outRow = (hour, seat, hook, fields, inChain, useProc) => ({
    schema: SCHEMA, hour, host: '', os_user: '', seat, hook,
    runs: fields.runs, blocked: fields.blocked, warned: fields.warned, timeouts: fields.timeouts,
    fail_open: fields.fail_open, cpu_s: Math.round(useProc ? fields.cpu_ms_proc : fields.cpu_ms) / 1000,
    timed_runs: fields.timed_runs, max_ms: fields.max_ms, hist: fields.hist, in_chain: inChain,
  });
  // A member's process rows are its own standalone processes, never snapshots of the chain: such a row's CPU is
  // the proc sum and must stay in the host total.
  const inChain = (hour, hook, acc) => MEMBER_HOOKS.has(hook) && !CHAIN_HOOKS.has(hook) && chainHours.has(hour) && !acc.proc_rows;
  const zero = newAcc();

  for (const [hour, gateBySeat] of gateHours) {
    for (const [seat, gateByHook] of gateBySeat) {
      for (const [hook, gateAcc] of gateByHook) {
        const ruleA = gsHourHook.has(`${hour}\u0000${hook}`);
        const g = (guardHours.get(hour) && guardHours.get(hour).get(seat) && guardHours.get(hour).get(seat).get(hook)) || zero;
        if (ruleA) {
          // a: counts from guard-stats (this seat's own, runs 0 when it has none); gate-events
          // adds only timeouts and fail_open, under its own seat name.
          const e = gateAcc;
          put(hour.slice(0, 10), outRow(hour, seat, hook, {
            ...g, timeouts: e.timeouts, fail_open: g.fail_open + e.fail_open,
          }, inChain(hour, hook, g), hasProc(hour, seat)));
        } else {
          // b: no guard row for that (hour, hook) — every field from gate-events, the CPU from its process rows.
          put(hour.slice(0, 10), outRow(hour, seat, hook, { ...gateAcc, cpu_ms_proc: g.cpu_ms_proc }, inChain(hour, hook, g), hasProc(hour, seat)));
        }
      }
    }
  }
  for (const [hour, guardBySeat] of guardHours) {
    for (const [seat, guardByHook] of guardBySeat) {
      for (const [hook, guardAcc] of guardByHook) {
        if (gateHours.get(hour) && gateHours.get(hour).get(seat) && gateHours.get(hour).get(seat).has(hook)) continue;
        // No gate-events row for this key: every field is guard-stats' own.
        put(hour.slice(0, 10), outRow(hour, seat, hook, guardAcc, inChain(hour, hook, guardAcc), hasProc(hour, seat)));
      }
    }
  }
  // Process-row mentions for keys with no hourly row at all (a chain member the guard/gate rows
  // never recorded has no accumulator of its own): the day gets its runs from the member names.
  for (const [key, count] of procRuns) {
    const [hour, seat, hook] = key.split('\u0000');
    const dayRows = days.get(hour.slice(0, 10));
    if (dayRows && dayRows.has(`${hour}\u0000${seat}\u0000${hook}`)) continue; // covered by its hourly row
    dailyAcc(hour.slice(0, 10), { hour, seat, hook, runs: 0, blocked: 0, warned: 0, timeouts: 0, fail_open: 0, hist: {}, max_ms: null }, count);
  }
  // Daily rows: blocked/warned only where guard/gate rows saw the executions — process rows name
  // the hook but carry no verdict, so null (never 0). median from the merged hist (grouped
  // approximation), max_ms from the hourly maxima.
  const daily = new Map();
  for (const [day, byKey] of dailyAccs) {
    const rows = new Map();
    for (const [key, g] of byKey) {
      rows.set(key, {
        schema: DAILY_SCHEMA, day, host: '', os_user: '', seat: g.seat, hook: g.hook,
        runs: g.runs, blocked: g.evidence ? g.blocked : null, warned: g.evidence ? g.warned : null,
        median_ms: quantile(g.hist, 0.5), max_ms: g.max_ms,
      });
    }
    daily.set(day, rows);
  }
  return { days, daily };
}

function dayFileName(date) { return `${date}.jsonl`; }

// One stored row and its recompute: no number may shrink (the rerun policy in the header). The CPU keeps the in_chain flag
// it was measured under, and hist belongs to its timed_runs. max_ms keeps the larger measurement; a stored row from
// before the field existed has none and counts as null — never guessed into a number.
function mergeRow(old, now) {
  const n = (v) => Number(v) || 0;
  const out = { ...now };
  for (const f of ['runs', 'blocked', 'warned', 'timeouts', 'fail_open']) out[f] = Math.max(n(old[f]), n(now[f]));
  if (n(old.cpu_s) > n(now.cpu_s)) { out.cpu_s = old.cpu_s; out.in_chain = old.in_chain; }
  if (n(old.timed_runs) > n(now.timed_runs)) { out.timed_runs = old.timed_runs; out.hist = old.hist; }
  const oldMax = Number.isFinite(old.max_ms) ? old.max_ms : null;
  const nowMax = Number.isFinite(now.max_ms) ? now.max_ms : null;
  out.max_ms = nowMax === null ? oldMax : oldMax === null ? nowMax : Math.max(oldMax, nowMax);
  return out;
}

// One stored daily row and its recompute: the counts keep the larger value (raw rotation must not
// shrink them), null (process-row-only, no verdict visible) yields to a measured number and vice
// versa. The median is the current grouped estimate; the stored one survives only when the
// recompute lost every duration.
function mergeDailyRow(old, now) {
  const n = (v) => (Number.isFinite(v) ? v : null);
  const maxN = (a, b) => (a === null ? b : b === null ? a : Math.max(a, b));
  const out = { ...now };
  out.runs = Math.max(n(old.runs) || 0, n(now.runs) || 0);
  out.blocked = maxN(n(old.blocked), n(now.blocked));
  out.warned = maxN(n(old.warned), n(now.warned));
  out.max_ms = maxN(n(old.max_ms), n(now.max_ms));
  if (now.median_ms === null && old.median_ms !== null) out.median_ms = old.median_ms;
  return out;
}

// Merge the recomputed rows into the existing day files and replace each file atomically — hourly
// rows in outDir, the day's daily rows in outDir/daily (schema hook_daily/1).
function writeDays(outDir, days, daily) {
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  for (const [day, rows] of days) {
    const file = path.join(outDir, dayFileName(day));
    const merged = new Map(rows);
    let oldLines = [];
    try { oldLines = fs.readFileSync(file, 'utf8').split('\n'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const line of oldLines) {
      if (!line.trim()) continue;
      let old;
      try { old = JSON.parse(line); } catch { continue; }
      if (!old || typeof old.hour !== 'string' || typeof old.seat !== 'string' || typeof old.hook !== 'string') continue;
      const key = `${old.hour}\u0000${old.seat}\u0000${old.hook}`;
      const now = merged.get(key);
      merged.set(key, now ? mergeRow(old, now) : old);
    }
    const outRows = [...merged.values()].sort((a, b) =>
      a.hour !== b.hour ? (a.hour < b.hour ? -1 : 1) : a.hook !== b.hook ? (a.hook < b.hook ? -1 : 1) : a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0);
    const body = `${outRows.map((r) => JSON.stringify(r)).join('\n')}${outRows.length ? '\n' : ''}`;
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, file);
    const dailyRows = daily && daily.get(day);
    if (dailyRows && dailyRows.size) writeDailyFile(path.join(outDir, 'daily'), day, dailyRows);
  }
}

// One day's daily rows, merged with the stored file and replaced atomically.
function writeDailyFile(dailyDir, day, newRows) {
  fs.mkdirSync(dailyDir, { recursive: true, mode: 0o700 });
  const file = path.join(dailyDir, dayFileName(day));
  const merged = new Map(newRows);
  let oldLines = [];
  try { oldLines = fs.readFileSync(file, 'utf8').split('\n'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const line of oldLines) {
    if (!line.trim()) continue;
    let old;
    try { old = JSON.parse(line); } catch { continue; }
    if (!old || old.schema !== DAILY_SCHEMA || typeof old.day !== 'string' || typeof old.seat !== 'string' || typeof old.hook !== 'string') continue;
    const key = `${old.seat}\u0000${old.hook}`;
    const now = merged.get(key);
    merged.set(key, now ? mergeDailyRow(old, now) : old);
  }
  const outRows = [...merged.values()].sort((a, b) => a.hook !== b.hook ? (a.hook < b.hook ? -1 : 1) : a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0);
  const body = `${outRows.map((r) => JSON.stringify(r)).join('\n')}${outRows.length ? '\n' : ''}`;
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Delete own day files older than `retainDays`: matching name, first line carries `schema`.
function pruneOwnDayFiles(dir, now, retainDays, schema) {
  const cutoff = new Date(now - retainDays * 86400000).toISOString().slice(0, 10);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) || name.slice(0, 10) >= cutoff) continue;
    const file = path.join(dir, name);
    let first = '';
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(256);
        first = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, null));
      } finally { fs.closeSync(fd); }
    } catch { continue; }
    if (first.includes(schema)) { try { fs.unlinkSync(file); } catch { /* gone is fine */ } }
  }
}

function identity(env) {
  let host = UNKNOWN;
  let user = UNKNOWN;
  try { host = os.hostname() || UNKNOWN; } catch { /* keep placeholder */ }
  try { user = os.userInfo({ encoding: 'utf8' }).username || UNKNOWN; } catch { user = (env && env.USER) || UNKNOWN; }
  return { host, user };
}

// One roll pass. Returns { days: [...], rows, bad, proc_hours, hours } for the caller and tests.
function roll(env = process.env, now = Date.now()) {
  const outDir = path.join(stateDir(env), 'hook-usage');
  const guardFile = statsPath(env);
  const gateFile = gateEventsPath(env);
  const guardHours = new Map();
  const gateHours = new Map();
  const procHours = new Set(); // hour\0seat keys with at least one {"kind":"proc"} row
  const procRuns = new Map(); // hour\0seat\0hook → executions the process rows name
  const bad = { guard: 0, gate: 0 };
  if (guardFile) {
    bad.guard += aggregateSource([`${guardFile}.1`, guardFile], 'seconds', guardHours, procHours, procRuns);
  }
  if (gateFile) {
    bad.gate += aggregateSource([`${gateFile}.1`, gateFile], 'ms', gateHours, procHours, procRuns);
  }
  const { days, daily } = combine(guardHours, gateHours, procHours, procRuns);
  const { host, user } = identity(env);
  let rowCount = 0;
  for (const rows of days.values()) {
    for (const row of rows.values()) {
      // host/os_user keys already exist (outRow wrote placeholders): assignment keeps their position.
      row.host = host;
      row.os_user = user;
      rowCount++;
    }
  }
  for (const rows of daily.values()) {
    for (const row of rows.values()) {
      row.host = host;
      row.os_user = user;
    }
  }
  writeDays(outDir, days, daily);
  pruneOwnDayFiles(outDir, now, RETAIN_DAYS, SCHEMA);
  pruneOwnDayFiles(path.join(outDir, 'daily'), now, DAILY_RETAIN_DAYS, DAILY_SCHEMA);
  // Coverage line: how many hours the process rows (the honest CPU source) cover, of all hours seen.
  const allHours = new Set([...guardHours.keys(), ...gateHours.keys()]);
  const procHourSet = new Set([...procHours].map((k) => k.split('\u0000')[0]));
  return { days: [...days.keys()].sort(), rows: rowCount, bad: bad.guard + bad.gate, proc_hours: procHourSet.size, hours: allHours.size };
}

// Last N hours: the current hour and the N-1 before it. Rolls first (the decided shape: an export is
// always preceded by a roll), then collects rows across the day files.
function exportHours(count, outFile, env = process.env, now = Date.now()) {
  roll(env, now);
  const outDir = path.join(stateDir(env), 'hook-usage');
  const from = new Date(now);
  from.setUTCHours(from.getUTCHours(), 0, 0, 0);
  const cutoff = new Date(from.getTime() - (count - 1) * 3600000).toISOString().replace('.000Z', 'Z');
  const rows = [];
  let names = [];
  try { names = fs.readdirSync(outDir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
    for (const line of linesOf(path.join(outDir, name))) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row && row.schema === SCHEMA && typeof row.hour === 'string' && row.hour >= cutoff) rows.push(row);
    }
  }
  rows.sort((a, b) => a.hour !== b.hour ? (a.hour < b.hour ? -1 : 1) : a.hook !== b.hook ? (a.hook < b.hook ? -1 : 1) : a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0);
  const body = `${rows.map((r) => JSON.stringify(r)).join('\n')}${rows.length ? '\n' : ''}`;
  const tmp = `${outFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, outFile);
  return rows.length;
}

function usage() {
  process.stderr.write('usage: hook-usage-rollup.js roll | export --hours N --out <file>\n');
  process.exitCode = 64;
}

function cli(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'roll') {
    const r = roll();
    if (r.bad > 0) process.stderr.write(`hook-usage-rollup: skipped ${r.bad} bad line(s)\n`);
    process.stderr.write(`hook-usage-rollup: hours with proc rows: ${r.proc_hours} of ${r.hours}\n`);
    return;
  }
  if (cmd === 'export') {
    let hours = null;
    let out = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--hours') hours = Number(rest[++i]);
      else if (rest[i] === '--out') out = rest[++i];
      else { usage(); return; }
    }
    if (!Number.isInteger(hours) || hours < 1 || !out) { usage(); return; }
    exportHours(hours, out);
    return;
  }
  usage();
}

module.exports = { roll, exportHours, bucketOf, hourOf, SCHEMA, DAILY_SCHEMA, UNKNOWN };

if (require.main === module) cli(process.argv.slice(2));
