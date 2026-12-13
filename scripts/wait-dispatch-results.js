#!/usr/bin/env node
'use strict';
// wait-dispatch-results — block until detached dispatches have landed their exit files.
//
// PROBLEM (chatgpt-tunnel-host, 2026-09-12, defect (B)): a foreman that dispatched N hands
// through the detached rails had no primitive to wait for them — it polled `ls` in a Bash
// loop (the exact spin foreman-guard exists to stop) and could not tell "not finished" from
// "never started". The contract it needed already exists: every detached rail
// (scripts/lib/dispatch-detach.sh, dispatch-hetero.sh's EXIT_FILE) lands
//   <ledger>.results/<run_id>.<stage>.exit          — the worker's exit code, written LAST,
//   <ledger>.results/<run_id>.<stage>.result.json   — the durable result
// atomically (tmp + rename). The waiter IS the mother seat, so acknowledgement is the
// default: every landed result gets <key>.ack.json bound to the result file's SHA-256
// (a result that has not landed yet gets no receipt; --ack stays accepted as a
// compatibility no-op, --no-ack turns writing off). The overdue_unacknowledged count
// covers only the requested keys, using result-file mtime.
//
// USAGE:
//   wait-dispatch-results.js --ledger <path> --expect <run_id>.<stage> [--expect …]
//                            [--timeout <secs>] [--poll <secs>] [--json] [--no-ack]
//   --results-dir <dir>   use an explicit results dir instead of "<ledger>.results"
//                         (repeatable; --readout counts every dir together)
//   --readout             one line over all results in the --results-dir(s), never
//                         writing acknowledgements:
//                         G2 overdue_unacknowledged=<n> 總數=<n> panel=<n> hetero=<n>
//                         foreman=<n> 重複派工=<n>
//                         Source by key: ends ".foreman" → foreman; contains ".seat-"
//                         → panel; otherwise hetero (dispatch-hetero / foreman hands).
//   --runs-dir <dir>      dispatch-manifest dir for the 重複派工 count (--readout only).
//                         Default: the rails' own answer — $AUTOPILOT_DISPATCH_RUNS_DIR, else
//                         lib/runtime-paths.js railRunsDir (fast-tmp default applied first, then
//                         the RAM-backed chain; 01M9PJ17: a bare ${TMPDIR:-/tmp} here counted a
//                         DIFFERENT directory than the rail wrote); a missing dir counts 0.
//                         Reads every *.manifest.json: two runs with the same non-empty
//                         fleet_task AND prompt_file whose time windows overlap (empty
//                         ended_epoch = now) form one duplicate group; 重複派工 is the
//                         sum of (group size − 1). Unreadable/incomplete manifests skip.
//
// OUTPUT (stdout, one JSON object):
//   { "complete": bool, "results_dir": "…", "waited_secs": n,
//     "done":    [ { "key", "exit_code", "exit_file", "result_file", "result_present" } ],
//     "missing": [ "<key>", … ] }
// EXIT: 0 every expected key landed; 1 timeout — `missing` names what never landed;
//       2 usage / cannot run. The exit code of each hand is DATA in `done[]`, never this
//       tool's exit: a hand that failed still LANDED, and the caller reads its result.
//
// TRUST: the presence of an .exit file is the rail's own write (dispatch-detach.sh line
// `printf "%s" "$rc" > "$DD_EXIT.tmp.$$" && mv …`), not a worker claim. An .exit file whose
// content is not an integer is reported as landed with exit_code null — the file exists, the
// rail is what wrote it, and the caller decides what a malformed code means.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { railRunsDir } = require('./lib/runtime-paths');

function usage(msg) {
  process.stderr.write(`wait-dispatch-results: ${msg}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = { ledger: null, resultsDirs: [], expect: [], timeout: 3600, poll: 2 };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    const need = () => { if (v === undefined) usage(`${k} needs a value`); i += 1; return v; };
    if (k === '--ledger') out.ledger = need();
    else if (k === '--results-dir') out.resultsDirs.push(need());
    else if (k === '--runs-dir') out.runsDir = need();
    else if (k === '--expect') out.expect.push(need());
    else if (k === '--timeout') out.timeout = Number(need());
    else if (k === '--poll') out.poll = Number(need());
    else if (k === '--ack') out.ack = true; // compatibility no-op: waiting acks by default
    else if (k === '--no-ack') out.noAck = true;
    else if (k === '--readout') out.readout = true;
    else if (k === '--json') { /* default; accepted for symmetry with the other rails */ }
    else if (k === '--help' || k === '-h') { process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\n').filter(l => l.startsWith('//')).join('\n') + '\n'); process.exit(0); }
    else usage(`unknown argument: ${k}`);
  }
  if (!out.ledger && out.resultsDirs.length === 0) usage('--ledger <path> (or --results-dir <dir>) is required');
  if (!out.readout && out.expect.length === 0) usage('at least one --expect <run_id>.<stage> is required');
  if (out.readout && (out.ack || out.noAck || out.expect.length)) usage('--readout cannot be combined with --ack, --no-ack or --expect');
  for (const e of out.expect) {
    if (!/^[A-Za-z0-9._-]+\.[A-Za-z0-9_-]+$/.test(e) || e.includes('/') || e.includes('..')) usage(`--expect must be <run_id>.<stage> (got: ${e})`);
  }
  if (!Number.isFinite(out.timeout) || out.timeout < 0) usage('--timeout must be a non-negative number of seconds');
  if (!Number.isFinite(out.poll) || out.poll <= 0) usage('--poll must be a positive number of seconds');
  if (out.resultsDirs.length === 0) {
    if (!out.ledger) usage('--ledger <path> is required when --results-dir is absent');
    out.resultsDirs = [`${out.ledger}.results`];
  }
  return out;
}

function readExit(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return undefined; }
  const t = raw.trim();
  return /^-?\d+$/.test(t) ? Number(t) : null;
}

function snapshot(dirs, keys) {
  const done = [];
  const missing = [];
  for (const key of keys) {
    let exitFile = null;
    let code;
    for (const dir of dirs) {
      const candidate = path.join(dir, `${key}.exit`);
      code = readExit(candidate);
      if (code !== undefined) { exitFile = candidate; break; }
    }
    if (code === undefined) { missing.push(key); continue; }
    const dir = path.dirname(exitFile);
    const resultFile = path.join(dir, `${key}.result.json`);
    done.push({ key, exit_code: code, exit_file: exitFile, result_file: resultFile, result_present: fs.existsSync(resultFile) });
  }
  return { done, missing };
}

// Key → rail source. ".foreman" suffix → foreman; ".seat-" anywhere → panel; else hetero.
function sourceOf(key) {
  if (key.endsWith('.foreman')) return 'foreman';
  if (key.includes('.seat-')) return 'panel';
  return 'hetero';
}

// Duplicate dispatches over the manifest dir: two runs sharing a non-empty fleet_task AND
// a non-empty prompt_file whose time windows overlap (ended_epoch empty = still running).
// 重複派工 = Σ(group size − 1). A broken or incomplete manifest is skipped, never fatal.
function countDuplicates(dir) {
  let names;
  try { names = fs.readdirSync(dir).filter(f => f.endsWith('.manifest.json')); } catch { return 0; }
  const now = Math.floor(Date.now() / 1000);
  const groups = new Map();
  for (const name of names) {
    let row;
    try { row = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (!row || typeof row !== 'object') continue;
    const task = typeof row.fleet_task === 'string' ? row.fleet_task.trim() : '';
    const prompt = typeof row.prompt_file === 'string' ? row.prompt_file.trim() : '';
    const start = Number(row.started_epoch);
    if (!task || !prompt || !Number.isFinite(start)) continue;
    const rawEnd = row.ended_epoch;
    const end = rawEnd === null || rawEnd === undefined || rawEnd === '' || Number(rawEnd) === 0 ? now : Number(rawEnd);
    const endTs = Number.isFinite(end) && end > 0 ? end : now;
    const gk = `${task}\u0000${prompt}`;
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk).push([start, endTs]);
  }
  let dupes = 0;
  for (const intervals of groups.values()) {
    // Overlap clusters: sort by start, merge while the next start ≤ the running max end.
    intervals.sort((a, b) => a[0] - b[0]);
    let clusterSize = 1;
    let clusterMaxEnd = intervals[0][1];
    for (let i = 1; i < intervals.length; i += 1) {
      if (intervals[i][0] <= clusterMaxEnd) {
        clusterSize += 1;
        clusterMaxEnd = Math.max(clusterMaxEnd, intervals[i][1]);
      } else {
        dupes += clusterSize - 1;
        clusterSize = 1;
        clusterMaxEnd = intervals[i][1];
      }
    }
    dupes += clusterSize - 1;
  }
  return dupes;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const started = Date.now();
  if (opts.readout) {
    let total = 0;
    let overdue = 0;
    const bySource = { panel: 0, hetero: 0, foreman: 0 };
    for (const dir of opts.resultsDirs) {
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.result.json'));
      for (const file of files) {
        const key = file.slice(0, -'.result.json'.length);
        const result = path.join(dir, file);
        const digest = crypto.createHash('sha256').update(fs.readFileSync(result)).digest('hex');
        let valid = false;
        try {
          const ack = JSON.parse(fs.readFileSync(path.join(dir, `${key}.ack.json`), 'utf8'));
          valid = ack.key === key && ack.sha256 === digest && Number.isFinite(Date.parse(ack.acknowledged_at));
        } catch (e) { if (e.code && e.code !== 'ENOENT') throw e; }
        if (!valid && Date.now() - fs.statSync(result).mtimeMs > 600000) overdue++;
        total += 1;
        bySource[sourceOf(key)] += 1;
      }
    }
    const runsDir = opts.runsDir || railRunsDir(process.env);
    const dupes = countDuplicates(runsDir);
    process.stdout.write(`G2 overdue_unacknowledged=${overdue} 總數=${total} panel=${bySource.panel} hetero=${bySource.hetero} foreman=${bySource.foreman} 重複派工=${dupes}\n`);
    return;
  }
  let snap = snapshot(opts.resultsDirs, opts.expect);
  while (snap.missing.length > 0 && (Date.now() - started) / 1000 < opts.timeout) {
    const remaining = opts.timeout - (Date.now() - started) / 1000;
    await sleep(Math.max(0, Math.min(opts.poll, remaining)) * 1000);
    snap = snapshot(opts.resultsDirs, opts.expect);
  }
  const complete = snap.missing.length === 0;
  const ackEnabled = !opts.noAck;
  let overdue = 0;
  for (const item of snap.done) {
    const ackFile = path.join(path.dirname(item.exit_file), `${item.key}.ack.json`);
    let digest = null;
    try { digest = crypto.createHash('sha256').update(fs.readFileSync(item.result_file)).digest('hex'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (ackEnabled && digest) {
      fs.writeFileSync(ackFile, JSON.stringify({ key: item.key, sha256: digest, acknowledged_at: new Date().toISOString() }) + '\n');
    }
    let acknowledged = false;
    try {
      const ack = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
      acknowledged = !!digest && ack.key === item.key && ack.sha256 === digest && Number.isFinite(Date.parse(ack.acknowledged_at));
    } catch (e) { if (e.code && e.code !== 'ENOENT') throw e; }
    if (!acknowledged && digest && Date.now() - fs.statSync(item.result_file).mtimeMs > 600000) overdue++;
  }
  process.stdout.write(JSON.stringify({
    complete,
    results_dir: opts.resultsDirs.length === 1 ? opts.resultsDirs[0] : opts.resultsDirs,
    waited_secs: Math.round((Date.now() - started) / 100) / 10,
    overdue_unacknowledged: overdue,
    done: snap.done,
    missing: snap.missing,
  }) + '\n');
  process.exit(complete ? 0 : 1);
}

main().catch((e) => { process.stderr.write(`wait-dispatch-results: ${e && e.message ? e.message : e}\n`); process.exit(2); });
