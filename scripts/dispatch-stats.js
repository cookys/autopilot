#!/usr/bin/env node
'use strict';
// scripts/dispatch-stats.js — count two numbers out of the dispatch run manifests (read-only).
//
//   first-try  One "trip" (趟) = all kept records with the same fleet_task and the same branch
//              with its trailing -r<digits> stripped, sorted by started_epoch. A trip counts as
//              第一次就交件 when it holds exactly ONE record and that record's final_status is
//              "committed"; two or more records (engine switch, re-dispatch, ... — judged by each
//              record's runner+model, never the branch name) never count. A trip with ANY record
//              missing ended_epoch that started less than 4h ago is still
//              running and drops out entirely; an older one without ended_epoch was killed and
//              counts as not delivered.
//   verify     One row per kept record that has both commit and ended_epoch, classified in order:
//              1  跑到測試        verify_verdict.kind "tested", or tip_verify "fail" with no
//                                 verify_verdict.kind "not_verified"
//              2  只查語法        kind "syntax_only"
//              3  想跑沒跑到      kind "not_verified" and cause "not_run"
//              4  沒有驗證來源    tip_verify "no_source" | "skipped_by_flag" | "skipped_by_host",
//                                 or verify_verdict.cause "no_source" | "skipped"
//              5  沒驗到（其他）  kind "not_verified", any other cause
//              6  紀錄沒寫分類    everything else
//
// Both modes read <runs-dir>/*.manifest.json (regular files only, opened non-blocking so a FIFO
// swapped in at the path cannot hang the scan). A file that is unreadable, not valid JSON, or not
// a JSON object is skipped and counted; when the count is non-zero it is reported on its own line
// directly above the summary line, and always in the `skipped` field of --json output.
//
// Records kept (both modes): role === "implementer", fleet_task a 26-char ULID (Crockford base32,
// the same alphabet as scripts/lib/event-attribution.js), branch not starting with "probe/",
// repo_identity not containing "/iso-rb" (absent passes). A record without a usable started_epoch
// (first-try) or ended_epoch (verify) drops from its mode but is NOT counted in skipped — the
// file itself parsed fine.
//
// Manifest fields used: run_id, fleet_task, branch, runner, model, started_epoch (seconds),
// ended_epoch, final_status, commit, pin_reason, tip_verify ("pass" | "fail" | "no_source" |
// "skipped_by_flag" | "skipped_by_host" | null), verify_verdict ({kind, cause, count, text} or
// absent); plus role and repo_identity for the record filter.
//
//   node scripts/dispatch-stats.js <first-try|verify> --runs <dir> [--runs <dir>...]
//                                  [--since <ISO>] [--until <ISO>] [--limit N] [--entry-only] [--json]
//     first-try  trips only, newest first: --since/--until bound the trip's FIRST record
//                started_epoch (--until exclusive); --limit N keeps the newest N (default 10);
//                --entry-only keeps only trips whose first record's pin_reason starts with
//                "dispatch entry:". One line per trip: start time, task last 6, base branch,
//                each attempt as runner/model:final_status (| separated, trip order),
//                first-try=yes|no; then the line  第一次就交件 X/Y.
//     verify     rows only, newest first by ended_epoch: --since/--until bound ended_epoch
//                (--until exclusive); --limit N keeps the newest N (default 20). One line per
//                row: end time, task last 6, branch, commit (first 12 chars), class; then one
//                line with the six class counts.
//   --json prints one JSON object instead of text lines: first-try -> {trips, first_try, total,
//   skipped}; verify -> {rows, counts, total, skipped}.
//
// READ-ONLY: never writes, never deletes, never runs git, never touches ~/.claude.
// Exit codes: 0 ok (including zero trips/rows); 2 usage (unknown flag, bad value, --entry-only
// with verify, missing --runs).
// Node >= 20.10, built-in modules only.

const fs = require('fs');
const path = require('path');

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const ENTRY_PREFIX = 'dispatch entry:';
const FIRST_LIMIT = 10;
// Past the rail's 3h hard timeout a record without ended_epoch can no longer be running.
const RUNNING_WINDOW_S = 4 * 3600;
const VERIFY_LIMIT = 20;
const VERIFY_CLASSES = ['跑到測試', '只查語法', '想跑沒跑到', '沒有驗證來源', '沒驗到（其他）', '紀錄沒寫分類'];
// O_RDONLY plus O_NONBLOCK where the platform defines it: a FIFO swapped in at the path between
// readdir and open cannot block (same trick as scripts/lib/dispatch-runs-manifests.js).
const OPEN_FLAGS =
  fs.constants.O_RDONLY | (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);

const USAGE = `usage: node scripts/dispatch-stats.js <first-try|verify> --runs <dir> [--runs <dir>...]
                                  [--since <ISO>] [--until <ISO>] [--limit N] [--entry-only] [--json]

  first-try   trips (same fleet_task + branch sans trailing -rN) delivered on the first record
  verify      finished records (commit + ended_epoch) classified by verify_verdict / tip_verify

  --runs <dir>      scan this runs dir for *.manifest.json (repeatable; at least one required)
  --since <ISO>     inclusive lower bound (first-try: trip's first started_epoch; verify: ended_epoch)
  --until <ISO>     exclusive upper bound (same fields)
  --limit N         keep the newest N (first-try default ${FIRST_LIMIT}, verify default ${VERIFY_LIMIT})
  --entry-only      first-try: only trips whose first record's pin_reason starts with "dispatch entry:"
  --json            one JSON object instead of text lines
  -h, --help        this text`;

function die(msg) {
  process.stderr.write(`${msg}\n\n${USAGE}\n`);
  process.exit(2);
}

function parseEpochFlag(flag, value) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) die(`invalid ${flag} value: ${value} (expected an ISO date)`);
  return ms;
}

function parseLimit(value) {
  if (!/^\d+$/.test(value)) die(`invalid --limit value: ${value} (expected a non-negative integer)`);
  return Number(value);
}

function parseArgs(argv) {
  const mode = argv[0];
  if (mode === '-h' || mode === '--help') {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  if (mode !== 'first-try' && mode !== 'verify') die(`unknown mode: ${mode === undefined ? '(missing)' : mode}`);
  const args = { mode, runs: [], since: null, until: null, limit: null, entryOnly: false, json: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) die(`missing value for ${a}`);
      return v;
    };
    if (a === '--runs') args.runs.push(path.resolve(next()));
    else if (a === '--since') args.since = parseEpochFlag('--since', next());
    else if (a === '--until') args.until = parseEpochFlag('--until', next());
    else if (a === '--limit') args.limit = parseLimit(next());
    else if (a === '--entry-only') args.entryOnly = true;
    else if (a === '--json') args.json = true;
    else if (a === '-h' || a === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else die(`unknown argument: ${a}`);
  }
  if (args.runs.length === 0) die('at least one --runs <dir> is required');
  if (args.entryOnly && args.mode === 'verify') die('--entry-only only applies to first-try');
  return args;
}

// started_epoch/ended_epoch as positive finite seconds (number or numeric string), else null.
function toEpoch(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) > 0) return Number(v);
  return null;
}

const iso = (epochSeconds) => new Date(epochSeconds * 1000).toISOString();

// A file-level failure (unreadable, not valid JSON, not a JSON object) counts in skipped.
function readManifests(dirs) {
  const records = [];
  let skipped = 0;
  for (const dir of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      process.stderr.write(`note: cannot read runs dir ${dir} (${(e && e.code) || e}); skipped\n`);
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.manifest.json')) continue;
      const file = path.join(dir, ent.name);
      let fd;
      try {
        fd = fs.openSync(file, OPEN_FLAGS);
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
          skipped++;
          continue;
        }
        const buf = Buffer.alloc(st.size);
        let off = 0;
        while (off < st.size) {
          const n = fs.readSync(fd, buf, off, st.size - off, off);
          if (n === 0) break;
          off += n;
        }
        const obj = JSON.parse(buf.toString('utf8', 0, off));
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          skipped++;
          continue;
        }
        records.push(obj);
      } catch (_e) {
        skipped++;
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch (_closeErr) {
            // a close failure stays inside this file's boundary: the read above already
            // decided the outcome (recorded or skipped)
          }
        }
      }
    }
  }
  return { records, skipped };
}

function isImplementerRecord(r) {
  return (
    r.role === 'implementer' &&
    typeof r.fleet_task === 'string' &&
    ULID_RE.test(r.fleet_task) &&
    typeof r.branch === 'string' &&
    !r.branch.startsWith('probe/') &&
    (typeof r.repo_identity !== 'string' || !r.repo_identity.includes('/iso-rb'))
  );
}

// trip key branch: the branch without its trailing -r<digits> retry suffix
const baseBranch = (branch) => branch.replace(/-r\d+$/, '');

function runFirstTry(args, records, skipped) {
  const trips = new Map();
  for (const r of records) {
    const started = toEpoch(r.started_epoch);
    if (started === null) continue;
    const key = `${r.fleet_task}\u0000${baseBranch(r.branch)}`;
    if (!trips.has(key)) trips.set(key, []);
    trips.get(key).push({ r, started, ended: toEpoch(r.ended_epoch) });
  }
  const kept = [];
  for (const recs of trips.values()) {
    recs.sort((a, b) => a.started - b.started);
    const first = recs[0];
    const now = Date.now() / 1000;
    if (recs.some((x) => x.ended === null && now - x.started < RUNNING_WINDOW_S)) continue; // still running
    if (args.entryOnly && !String(first.r.pin_reason ?? '').startsWith(ENTRY_PREFIX)) continue;
    const startMs = first.started * 1000;
    if (args.since !== null && startMs < args.since) continue;
    if (args.until !== null && startMs >= args.until) continue; // --until exclusive
    kept.push({
      fleet_task: first.r.fleet_task,
      branch: baseBranch(first.r.branch),
      started_epoch: first.started,
      started_iso: iso(first.started),
      attempts: recs.map((x) => ({
        run_id: x.r.run_id === null || x.r.run_id === undefined ? null : String(x.r.run_id),
        runner: x.r.runner === null || x.r.runner === undefined ? null : String(x.r.runner),
        model: x.r.model === null || x.r.model === undefined ? null : String(x.r.model),
        final_status: x.r.final_status === null || x.r.final_status === undefined ? null : String(x.r.final_status),
        started_epoch: x.started,
        ended_epoch: x.ended,
      })),
      firstTry: recs.length === 1 && first.ended !== null && first.r.final_status === 'committed',
    });
  }
  kept.sort((a, b) => b.started_epoch - a.started_epoch);
  const shown = kept.slice(0, args.limit === null ? FIRST_LIMIT : args.limit);
  const firstTryCount = shown.filter((t) => t.firstTry).length;

  if (args.json) {
    return `${JSON.stringify(
      {
        mode: 'first-try',
        trips: shown.map(({ firstTry, ...t }) => ({ ...t, first_try: firstTry })),
        first_try: firstTryCount,
        total: shown.length,
        skipped,
      },
      null,
      2
    )}\n`;
  }
  const lines = shown.map((t) => {
    const attempts = t.attempts
      .map((a) => `${a.runner ?? '-'}/${a.model ?? '-'}:${a.final_status ?? '-'}`)
      .join(' | ');
    return `${t.started_iso} ${t.fleet_task.slice(-6)} ${t.branch} ${attempts} first-try=${t.firstTry ? 'yes' : 'no'}`;
  });
  if (skipped > 0) lines.push(`跳過 ${skipped} 個壞檔`);
  lines.push(`第一次就交件 ${firstTryCount}/${shown.length}`);
  return lines.join('\n') + '\n';
}

function classify(r) {
  const vv = r.verify_verdict && typeof r.verify_verdict === 'object' && !Array.isArray(r.verify_verdict) ? r.verify_verdict : null;
  const kind = vv && typeof vv.kind === 'string' ? vv.kind : null;
  const cause = vv && typeof vv.cause === 'string' ? vv.cause : null;
  const tip = typeof r.tip_verify === 'string' ? r.tip_verify : null;
  if (kind === 'tested' || (tip === 'fail' && kind !== 'not_verified')) return '跑到測試';
  if (kind === 'syntax_only') return '只查語法';
  if (kind === 'not_verified' && cause === 'not_run') return '想跑沒跑到';
  if (tip === 'no_source' || tip === 'skipped_by_flag' || tip === 'skipped_by_host' || cause === 'no_source' || cause === 'skipped')
    return '沒有驗證來源';
  if (kind === 'not_verified') return '沒驗到（其他）';
  return '紀錄沒寫分類';
}

function runVerify(args, records, skipped) {
  let rows = [];
  for (const r of records) {
    const ended = toEpoch(r.ended_epoch);
    if (ended === null) continue;
    if (typeof r.commit !== 'string' || r.commit === '') continue;
    rows.push({ r, ended });
  }
  rows = rows.filter((x) => {
    const ms = x.ended * 1000;
    if (args.since !== null && ms < args.since) return false;
    if (args.until !== null && ms >= args.until) return false; // --until exclusive
    return true;
  });
  rows.sort((a, b) => b.ended - a.ended);
  const shown = rows.slice(0, args.limit === null ? VERIFY_LIMIT : args.limit);

  const counts = Object.fromEntries(VERIFY_CLASSES.map((c) => [c, 0]));
  const detailed = shown.map(({ r, ended }) => {
    const category = classify(r);
    counts[category]++;
    return {
      fleet_task: r.fleet_task,
      branch: typeof r.branch === 'string' ? r.branch : null,
      commit: r.commit,
      ended_epoch: ended,
      ended_iso: iso(ended),
      category,
    };
  });

  if (args.json) {
    return `${JSON.stringify({ mode: 'verify', rows: detailed, counts, total: shown.length, skipped }, null, 2)}\n`;
  }
  const lines = detailed.map(
    (d) => `${d.ended_iso} ${d.fleet_task.slice(-6)} ${d.branch ?? '-'} ${d.commit.slice(0, 12)} ${d.category}`
  );
  if (skipped > 0) lines.push(`跳過 ${skipped} 個壞檔`);
  lines.push(VERIFY_CLASSES.map((c) => `${c} ${counts[c]}`).join(' '));
  return lines.join('\n') + '\n';
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const dirs = [...new Map(args.runs.map((d) => [d, d])).keys()]; // resolved-path de-dupe, order kept
  const { records, skipped } = readManifests(dirs);
  const kept = records.filter(isImplementerRecord);
  const out = args.mode === 'first-try' ? runFirstTry(args, kept, skipped) : runVerify(args, kept, skipped);
  process.stdout.write(out);
}

main();
