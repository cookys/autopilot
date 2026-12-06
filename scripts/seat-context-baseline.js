#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const SCHEMA = 'seat-context-baseline/1';
const DAY_MS = 24 * 60 * 60 * 1000;

function parseArgs(argv) {
  const args = {
    days: 7,
    out: null,
    ledgers: [],
    tasksDir: null,
    now: null,
    transcriptsRoot: null,
    seats: [],
    since: null,
    until: null,
    pool: null,
    cls: 'xs-s',
    compare: null,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--days' && i + 1 < argv.length) {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val <= 0) {
        throw new Error(`Invalid --days value: ${argv[i]}`);
      }
      args.days = val;
    } else if (arg === '--out' && i + 1 < argv.length) {
      args.out = argv[++i];
    } else if (arg === '--ledger' && i + 1 < argv.length) {
      args.ledgers.push(argv[++i]);
    } else if (arg === '--tasks-dir' && i + 1 < argv.length) {
      args.tasksDir = argv[++i];
    } else if (arg === '--transcripts-root' && i + 1 < argv.length) {
      args.transcriptsRoot = argv[++i];
    } else if (arg === '--seat' && i + 1 < argv.length) {
      args.seats.push(argv[++i]);
    } else if ((arg === '--since' || arg === '--until') && i + 1 < argv.length) {
      const v = argv[++i];
      if (!Number.isFinite(Date.parse(v))) throw new Error(`Invalid ${arg} ISO timestamp: ${v}`);
      args[arg.slice(2)] = v;
    } else if (arg === '--pool' && i + 1 < argv.length) {
      args.pool = argv[++i];
    } else if (arg === '--class' && i + 1 < argv.length) {
      args.cls = argv[++i];
      if (args.cls !== 'xs-s') throw new Error(`Unsupported --class: ${args.cls} (only xs-s)`);
    } else if (arg === '--compare' && i + 2 < argv.length) {
      args.compare = [argv[++i], argv[++i]];
    } else if (arg === '--now' && i + 1 < argv.length) {
      args.now = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node seat-context-baseline.js [--days N=7] [--out FILE] [--ledger FILE]... [--tasks-dir DIR] [--transcripts-root DIR] [--now ISO]\n  [--seat LABEL]... [--since ISO] [--until ISO] [--pool NAME] [--class xs-s]\n  node seat-context-baseline.js --compare A.json B.json   (exit 0 CONTINUE, 3 STOP, 4 INSUFFICIENT_N)\n'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return args;
}

function sanitizePath(p) {
  const home = os.homedir();
  if (home && p.startsWith(home)) {
    return '~' + p.slice(home.length);
  }
  return p;
}

function seatLabelFromMember(member) {
  if (typeof member !== 'string' || !member.trim()) return 'unknown';
  const parts = member.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : 'unknown';
}

function percentile(sortedValues, p) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return null;
  const idx = Math.ceil((p / 100) * sortedValues.length) - 1;
  const clamped = Math.max(0, Math.min(sortedValues.length - 1, idx));
  return sortedValues[clamped];
}

function summarizeLatency(values) {
  if (values.length === 0) {
    return { p50: null, p95: null, n: 0 };
  }
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    n: sorted.length,
  };
}

function readLedgerFiles(ledgerPaths, windowStartMs, nowMs, pool) {
  const rows = [];
  for (const filePath of ledgerPaths) {
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;
      const tsMs = Date.parse(obj.ts);
      if (!Number.isFinite(tsMs)) continue;
      if (tsMs < windowStartMs || tsMs > nowMs) continue;
      if (pool && obj.pool !== pool) continue;
      rows.push(obj);
    }
  }
  return rows;
}

function loadTask(taskId, tasksDir, cacheDir) {
  if (tasksDir) {
    const filePath = path.join(tasksDir, `${taskId}.json`);
    if (!fs.existsSync(filePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return null;
    }
  }

  const cachePath = path.join(cacheDir, `${taskId}.json`);
  if (fs.existsSync(cachePath)) {
    try {
      return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    } catch {
      // Fall through to re-fetch if cache is corrupt
    }
  }

  const res = spawnSync('timeout', ['25', 'fleet', 'task', 'show', taskId, '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status !== 0 || !res.stdout) {
    return null;
  }
  try {
    const parsed = JSON.parse(res.stdout);
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(parsed, null, 2));
    return parsed;
  } catch {
    return null;
  }
}


// first journal entry of a kind -> at_ms (epoch ms) or null
function firstJournalMs(journal, kind) {
  let best = null;
  for (const j of journal) {
    if (j && j.kind === kind && Number.isFinite(j.at_ms) && (best === null || j.at_ms < best)) best = j.at_ms;
  }
  return best;
}

// requester acceptance: journal kind accept at_ms, else done_at_ms (hub sets it when the requester accepts).
// task.accepted_at is the assignee's ack, NOT the requester's acceptance, so it is never used here.
function requesterAcceptMs(task) {
  const j = firstJournalMs(Array.isArray(task.journal) ? task.journal : [], 'accept');
  if (j !== null) return j;
  return Number.isFinite(task.done_at_ms) ? task.done_at_ms : null;
}

// transcript-derived series: NUMERIC usage fields only; every other field is dropped at parse time.
function transcriptSeries(root, windowStartMs, nowMs) {
  const crypto = require('crypto');
  const out = { seats: {}, files: 0, rows: 0 };
  let dirs;
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return null;
  }
  for (const d of dirs) {
    const label = 'seat-' + crypto.createHash('sha256').update(d.name).digest('hex').slice(0, 8);
    let files;
    try {
      files = fs.readdirSync(path.join(root, d.name)).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      let text;
      try {
        text = fs.readFileSync(path.join(root, d.name, f), 'utf8');
      } catch {
        continue;
      }
      out.files += 1;
      for (const line of text.split('\n')) {
        if (!line.includes('"usage"')) continue;
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        const u = o && o.message && o.message.usage;
        const ts = o && Date.parse(o.timestamp);
        if (!u || !Number.isFinite(ts) || ts < windowStartMs || ts > nowMs) continue;
        const day = new Date(ts).toISOString().slice(0, 10);
        const seat = (out.seats[label] = out.seats[label] || {});
        const b = (seat[day] = seat[day] || { input: 0, output: 0, cache_read: 0, cache_creation: 0, rows: 0 });
        b.input += Number(u.input_tokens) || 0;
        b.output += Number(u.output_tokens) || 0;
        b.cache_read += Number(u.cache_read_input_tokens) || 0;
        b.cache_creation += Number(u.cache_creation_input_tokens) || 0;
        b.rows += 1;
        out.rows += 1;
      }
    }
  }
  const series = {};
  for (const [label, days] of Object.entries(out.seats)) {
    series[label] = Object.keys(days).sort().map((day) => {
      const b = days[day];
      const den = b.cache_read + b.cache_creation + b.input;
      return { day, output_tokens: b.output, cache_hit_rate: den > 0 ? b.cache_read / den : null, rows: b.rows };
    });
  }
  return { label: 'transcript-derived (usage numbers only), per seat-dir per day, NOT per task; seat labels are hashes of project dir names; assistant rows may repeat streamed usage so totals can overcount', files: out.files, rows: out.rows, per_seat_per_day: series };
}

function summarizeGroup(taskEntries) {
  const nTasks = taskEntries.length;
  let totalTokensSum = 0;
  let outputTokensSum = 0;
  let ioTokensSum = 0;
  const firstProgressLatencies = [];
  const acceptedLatencies = [];
  const doneLatencies = [];
  let completedCount = 0;
  let firstPassCount = 0;
  let reopenCount = 0;
  let cacheReadSum = 0;
  let cacheWriteSum = 0;
  let inputSum = 0;
  let nRows = 0;

  for (const entry of taskEntries) {
    const { task, rows } = entry;
    let taskTotal = 0;
    let taskOutput = 0;
    let taskIo = 0;

    for (const r of rows) {
      const inp = Number(r.input_tokens) || 0;
      const out = Number(r.output_tokens) || 0;
      const cr = Number(r.cache_read_tokens) || 0;
      const cw = Number(r.cache_write_tokens) || 0;
      taskTotal += inp + out + cr + cw;
      taskOutput += out;
      taskIo += inp + out;
      cacheReadSum += cr;
      cacheWriteSum += cw;
      inputSum += inp;
      nRows += 1;
    }

    totalTokensSum += taskTotal;
    outputTokensSum += taskOutput;
    ioTokensSum += taskIo;

    const createdMs = Date.parse(task.created_at);
    const journal0 = Array.isArray(task.journal) ? task.journal : [];
    if (Number.isFinite(createdMs)) {
      if (task.first_progress_at) {
        const fpMs = Date.parse(task.first_progress_at);
        if (Number.isFinite(fpMs)) firstProgressLatencies.push(fpMs - createdMs);
      }
      const doneMs = firstJournalMs(journal0, 'result');
      if (doneMs !== null) doneLatencies.push(doneMs - createdMs);
      const accMs = requesterAcceptMs(task);
      if (accMs !== null) acceptedLatencies.push(accMs - createdMs);
    }

    const journal = Array.isArray(task.journal) ? task.journal : [];
    const rejectCount = journal.filter((j) => j && j.kind === 'reject').length;
    if (rejectCount >= 1) {
      reopenCount += 1;
    }

    const isCompleted = requesterAcceptMs(task) !== null || task.state === 'done';
    if (isCompleted) {
      completedCount += 1;
      if (rejectCount === 0) {
        firstPassCount += 1;
      }
    }
  }

  const cacheDenom = cacheReadSum + cacheWriteSum + inputSum;

  return {
    n_tasks: nTasks,
    tokens_per_task: {
      mean_total: nTasks > 0 ? totalTokensSum / nTasks : null,
      mean_output: nTasks > 0 ? outputTokensSum / nTasks : null,
      mean_io: nTasks > 0 ? ioTokensSum / nTasks : null,
      n: nTasks,
    },
    dispatch_to_first_progress_ms: summarizeLatency(firstProgressLatencies),
    dispatch_to_first_done_result_ms: summarizeLatency(doneLatencies),
    dispatch_to_requester_accept_ms: summarizeLatency(acceptedLatencies),
    first_pass_rate: {
      rate: completedCount > 0 ? firstPassCount / completedCount : null,
      first_pass: firstPassCount,
      n: completedCount,
    },
    reopen_rate: {
      rate: nTasks > 0 ? reopenCount / nTasks : null,
      reopened: reopenCount,
      n: nTasks,
    },
    cache_hit_rate: {
      rate: cacheDenom > 0 ? cacheReadSum / cacheDenom : null,
      n_rows: nRows,
    },
  };
}

function compute(rows, tasksById, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const days = opts.days ?? 7;
  const windowStartMs = opts.windowStartMs ?? nowMs - days * DAY_MS;
  const sources = Array.isArray(opts.sources) ? opts.sources : [];
  const seatFilter = Array.isArray(opts.seats) && opts.seats.length ? new Set(opts.seats) : null;
  const sinceMs = opts.sinceMs ?? windowStartMs;
  const untilMs = opts.untilMs ?? nowMs;
  const allClasses = opts.cls === 'all';

  const rowsByTask = new Map();
  for (const row of rows) {
    if (!row || typeof row.fleet_task !== 'string' || !row.fleet_task) continue;
    if (!rowsByTask.has(row.fleet_task)) {
      rowsByTask.set(row.fleet_task, []);
    }
    rowsByTask.get(row.fleet_task).push(row);
  }

  const tasksTotalInLedger = rowsByTask.size;
  let tasksUnfetched = 0;
  const eligibleEntries = [];

  for (const [taskId, taskRows] of rowsByTask.entries()) {
    const task = tasksById instanceof Map ? tasksById.get(taskId) : tasksById[taskId];
    if (!task) {
      tasksUnfetched += 1;
      continue;
    }
    if (!allClasses && task.size !== 'XS' && task.size !== 'S') continue;
    const createdMs = Date.parse(task.created_at);
    if (!Number.isFinite(createdMs) || createdMs < sinceMs || createdMs > untilMs) {
      continue;
    }

    // Determine seat label from ledger rows (last "/" segment of member)
    const seatCounts = new Map();
    for (const r of taskRows) {
      const label = seatLabelFromMember(r.member);
      seatCounts.set(label, (seatCounts.get(label) || 0) + 1);
    }
    let seatLabel = 'unknown';
    let bestCount = -1;
    for (const [label, count] of seatCounts.entries()) {
      if (count > bestCount) {
        bestCount = count;
        seatLabel = label;
      }
    }

    if (seatFilter && !seatFilter.has(seatLabel)) continue;
    eligibleEntries.push({ taskId, task, rows: taskRows, seatLabel });
  }

  const overall = summarizeGroup(eligibleEntries);
  const bySeat = new Map();
  for (const entry of eligibleEntries) {
    if (!bySeat.has(entry.seatLabel)) {
      bySeat.set(entry.seatLabel, []);
    }
    bySeat.get(entry.seatLabel).push(entry);
  }

  const perSeat = {};
  for (const [label, entries] of Array.from(bySeat.entries()).sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    perSeat[label] = summarizeGroup(entries);
  }

  const notDerivable = [];
  if (overall.n_tasks === 0) {
    notDerivable.push('tokens_per_task: n=0 (no eligible XS/S tasks in window)');
    notDerivable.push('reopen_rate: n=0 (no eligible XS/S tasks in window)');
  }
  if (overall.dispatch_to_first_progress_ms.n === 0) {
    notDerivable.push(
      'dispatch_to_first_progress_ms: n=0 (no tasks with non-null first_progress_at)'
    );
  }
  if (overall.dispatch_to_first_done_result_ms.n === 0) {
    notDerivable.push('dispatch_to_first_done_result_ms: n=0 (no journal entry of kind result)');
  }
  if (overall.dispatch_to_requester_accept_ms.n === 0) {
    notDerivable.push('dispatch_to_requester_accept_ms: n=0 (no accept journal entry and no done_at_ms)');
  }
  if (overall.first_pass_rate.n === 0) {
    notDerivable.push(
      'first_pass_rate: n=0 (no task with requester acceptance or state=done)'
    );
  }
  if (overall.cache_hit_rate.n_rows === 0) {
    notDerivable.push('cache_hit_rate: n_rows=0 (no ledger rows for eligible tasks)');
  }

  return {
    schema: SCHEMA,
    generated_at: new Date(nowMs).toISOString(),
    days,
    window_start: new Date(sinceMs).toISOString(),
    filters: { seats: seatFilter ? Array.from(seatFilter).sort() : null, since: opts.since || null, until: opts.until || null, pool: opts.pool || null, class: opts.cls || 'xs-s' },
    sources,
    ledger_span: { first_ts: rows.length ? rows.map((r) => r.ts).sort()[0] : null, last_ts: rows.length ? rows.map((r) => r.ts).sort().pop() : null, rows: rows.length },
    tasks_total_in_ledger: tasksTotalInLedger,
    tasks_unfetched: tasksUnfetched,
    tasks_size_xs_s: eligibleEntries.length,
    overall,
    per_seat: perSeat,
    not_derivable: notDerivable,
  };
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read receipt ${path.basename(p)}: ${err.message}`);
  }
}

const MIN_N = 20;

// Stop-loss on B relative to A. Quota proxy = mean input+output tokens per task (cache excluded).
function compareReceipts(a, b) {
  const pick = (r) => {
    const o = (r && r.overall) || {};
    const tpt = o.tokens_per_task || {};
    const n = o.n_tasks || 0;
    const fp = o.first_pass_rate || {};
    return {
      n_tasks: n,
      completion_rate: n > 0 && fp.n != null ? fp.n / n : null,
      first_pass_rate: fp.rate ?? null,
      cache_hit_rate: (o.cache_hit_rate || {}).rate ?? null,
      tokens_per_task_io: tpt.mean_io ?? null,
      tokens_per_task_total: tpt.mean_total ?? null,
    };
  };
  const A = pick(a);
  const B = pick(b);
  // The thresholds are inclusive: (18/20 - 19/20) * 100 is -4.999999999999993, so round away the float noise first.
  const tidy = (x) => Math.round(x * 1e9) / 1e9;
  const pp = (k) => (A[k] == null || B[k] == null ? null : tidy((B[k] - A[k]) * 100));
  const pct = (k) => (A[k] == null || B[k] == null || A[k] === 0 ? null : tidy(((B[k] - A[k]) / A[k]) * 100));
  const metrics = {};
  for (const k of ['completion_rate', 'first_pass_rate', 'cache_hit_rate']) {
    metrics[k] = { a: A[k], b: B[k], delta: A[k] == null || B[k] == null ? null : B[k] - A[k], delta_pp: pp(k) };
  }
  for (const k of ['tokens_per_task_io', 'tokens_per_task_total']) {
    metrics[k] = { a: A[k], b: B[k], delta: A[k] == null || B[k] == null ? null : B[k] - A[k], delta_pct: pct(k) };
  }
  metrics.n_tasks = { a: A.n_tasks, b: B.n_tasks, delta: B.n_tasks - A.n_tasks };

  const out = {
    quota_proxy: 'tokens_per_task_io = mean (input+output) tokens per task, cache excluded; real quota is not in the receipt',
    min_n: MIN_N,
    metrics,
    reasons: [],
    verdict: 'CONTINUE',
  };
  if (A.n_tasks < MIN_N || B.n_tasks < MIN_N) {
    out.verdict = 'INSUFFICIENT_N';
    out.reasons.push(`n_tasks A=${A.n_tasks} B=${B.n_tasks}, need >= ${MIN_N} on both sides; no verdict`);
    return out;
  }
  const m = metrics;
  if (m.completion_rate.delta_pp != null && m.completion_rate.delta_pp <= -5) out.reasons.push(`completion down ${(-m.completion_rate.delta_pp).toFixed(1)}pp (>=5pp)`);
  if (m.first_pass_rate.delta_pp != null && m.first_pass_rate.delta_pp <= -5) out.reasons.push(`first-pass down ${(-m.first_pass_rate.delta_pp).toFixed(1)}pp (>=5pp)`);
  if (m.cache_hit_rate.delta_pp != null && m.cache_hit_rate.delta_pp <= -15) out.reasons.push(`cache hit down ${(-m.cache_hit_rate.delta_pp).toFixed(1)}pp (>=15pp)`);
  const io = m.tokens_per_task_io.delta_pct;
  if (io == null) {
    out.reasons.push('tokens_per_task_io missing in receipt; cannot evaluate quota rules');
  } else {
    if (io >= 15) out.reasons.push(`io tokens/task up ${io.toFixed(1)}% (>=15%)`);
    if (io > -30) out.reasons.push(`io tokens/task change ${io.toFixed(1)}%, not down >=30% at N>=${MIN_N}`);
  }
  if (out.reasons.length) out.verdict = 'STOP';
  return out;
}

function renderCompare(res) {
  const f = (v) => (v == null ? 'n/a' : Number.isInteger(v) ? String(v) : v.toFixed(4));
  const lines = ['metric                  A            B            delta        delta_pp/%'];
  for (const [k, v] of Object.entries(res.metrics)) {
    const d = v.delta_pp != null ? v.delta_pp.toFixed(2) + 'pp' : v.delta_pct != null ? v.delta_pct.toFixed(2) + '%' : '';
    lines.push(`${k.padEnd(23)} ${f(v.a).padEnd(12)} ${f(v.b).padEnd(12)} ${f(v.delta).padEnd(12)} ${d}`);
  }
  lines.push(`quota proxy: ${res.quota_proxy}`);
  lines.push(`verdict: ${res.verdict}${res.reasons.length ? ' - ' + res.reasons.join('; ') : ''}`);
  return lines.join('\n');
}

function main() {
  const args = parseArgs(process.argv);
  if (args.compare) {
    const res = compareReceipts(readJson(args.compare[0]), readJson(args.compare[1]));
    process.stdout.write(renderCompare(res) + '\n' + JSON.stringify(res, null, 2) + '\n');
    process.exit(res.verdict === 'STOP' ? 3 : res.verdict === 'INSUFFICIENT_N' ? 4 : 0);
  }
  const nowMs = args.now ? Date.parse(args.now) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid --now ISO timestamp: ${args.now}`);
  }
  let windowStartMs = nowMs - args.days * DAY_MS;
  let untilMs = nowMs;
  if (args.since) windowStartMs = Date.parse(args.since);
  if (args.until) untilMs = Date.parse(args.until);

  const ledgerPaths =
    args.ledgers.length > 0
      ? args.ledgers
      : [path.join(os.homedir(), '.local', 'state', 'autopilot', 'costs', 'default.jsonl')];

  const rows = readLedgerFiles(ledgerPaths, windowStartMs, untilMs, args.pool);
  const taskIds = new Set();
  for (const r of rows) {
    if (typeof r.fleet_task === 'string' && r.fleet_task) {
      taskIds.add(r.fleet_task);
    }
  }

  const tasksById = new Map();
  let cacheDir = null;
  try {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-context-baseline-'));
  for (const id of taskIds) {
    const task = loadTask(id, args.tasksDir, cacheDir);
    if (task) {
      tasksById.set(id, task);
    }
  }

  } finally {
    if (cacheDir) fs.rmSync(cacheDir, { recursive: true, force: true });
  }

  const result = compute(rows, tasksById, {
    nowMs,
    days: args.days,
    windowStartMs,
    untilMs,
    sinceMs: windowStartMs,
    seats: args.seats,
    since: args.since,
    until: args.until,
    pool: args.pool,
    cls: args.cls,
    sources: ledgerPaths.map((p) => `cost.turn ledger ${path.basename(p)}`).concat(['fleet task show --json (created_at, first_progress_at, accepted_at, state, size, journal)']),
  });

  if (args.transcriptsRoot) {
    result.transcript_series = transcriptSeries(args.transcriptsRoot, windowStartMs, untilMs);
    result.sources.push('transcripts usage numeric fields (model, tokens, timestamp only)');
  } else {
    result.not_derivable.push('transcript_series: not requested (--transcripts-root)');
  }
  const json = JSON.stringify(result, null, 2) + '\n';
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, json, 'utf8');
  } else {
    process.stdout.write(json);
  }
}

module.exports = {
  percentile,
  compute,
  compareReceipts,
  transcriptSeries,
};

if (require.main === module) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }
}
