#!/usr/bin/env node
'use strict';

// list-standin-reviews.js — every review that was NAMED for one model inside a time window, from
// the local dispatch records only. Written for the 2026-12-28 GLM-5.3-Flash stand-in question
// (Fleet-Task 01MAY3MJADXHZ6N29VPTRXKJWV): which reviews asked for <model> might have been
// answered by a different engine. Read-only: it writes nothing and never reads a credential file
// or a Claude config directory.
//
// Usage:
//   node scripts/list-standin-reviews.js [--since <ISO>] [--until <ISO>] [--model <name>]
//       [--root <dir> ...] [--repo <dir>] [--ref <rev>]
//
//   --since / --until  ISO timestamps; --since is inclusive, --until exclusive. A row whose time
//                      cannot be parsed is OUTSIDE the window and is not printed (never guessed
//                      into it). A --since/--until value that cannot be parsed is a usage error:
//                      exit 2, no TSV. Without --since/--until every row is in scope.
//   --model            the model name the review was dispatched for; default GLM-5.3-Flash.
//                      Matched case-insensitively, whole-value: the record's engine must equal
//                      this name, so "GLM-5.3-Flash-v2" is a different engine and never matches
//                      "GLM-5.3-Flash".
//   --root             repeatable. A directory of review records to scan (the named shapes above
//                      plus direct result files recognized by content; default: none, so only
//                      the dispatch ledger is read).
//   --repo             the git repo the merge question is asked of (default: this repo).
//   --ref              the ref a reviewed head is tested for ancestry against (default
//                      origin/develop; an absent ref makes that column "unknown", never "no").
//
// Two sources are read, both optional — a missing one yields no rows, never an error:
//
//   1. the dispatch usage ledger (schema dispatch_usage/1, written by scripts/lib/dispatch-usage.js):
//      <state dir>/dispatch-usage-YYYYMM.jsonl. The state dir is AUTOPILOT_STATE_DIR, else
//      $XDG_STATE_HOME/autopilot, else $HOME/.local/state/autopilot (lib/state-dir.js), so tests and
//      probes pin AUTOPILOT_STATE_DIR to a sandbox and never read the live state. A row is a review
//      when its role is "reviewer" (the role dispatch-review.sh stamps) or its run manifest names
//      the review role. Its columns: seat = `seat`; ticket = fleet_task (the same value as
//      upstream.task_id on older rows); head = `commit` (the reviewed commit a run recorded, else
//      unknown — the ledger does not always carry one); family = familyOfEngine(model) from
//      scripts/lib/stage-write.js, re-derived from the model name, never stored; x_backend =
//      `served_by.runner` (the runner that actually served the response, blank when nothing named
//      one); record path = the ledger file.
//
//   2. review records under each --root, found by name — and by content for a direct result
//      that names no time of its own (in a named or an unclaimed name):
//      - `review.json` — a seat result in the shapes scripts/dispatch-review.sh emits
//        (schemas/review-result.schema.json): model, runner, verdict, status, head_sha.
//      - `receipt-<phase>.json` — the hetero-review-loop.js finalize receipt (chain, verdict,
//        phase). Each chain generation's seats are listed; a seat whose engine matches --model is
//        printed with that generation's head. Its verdict is the seat's own, else the generation's
//        `verdict`, else the generation's `status`; only the last generation falls back to the
//        receipt's own `verdict`, since that describes the round rather than one seat in it.
//      - `seat-<id>.json` under a `review-<phase>/g<N>/` directory — the per-seat artifact.
//      - any other `*.json` — a direct dispatch-review.sh result (e.g. out-xxx/glm.json from
//        `--runner local --model GLM-5.3-Flash`) that never reached the usage ledger. Recognized
//        by CONTENT only: it must parse to an object, name a non-empty string `verdict` and the
//        engine — `served_model` (the transport's own name for who answered), else `model` — and
//        the engine must equal --model. An engine with a -NVFP4 suffix is the real engine that
//        served, not a stand-in, and is not listed. Every file over MAX_CONTENT_RECORD_BYTES
//        (2 MB) is named on stderr and skipped BEFORE it is read — whether its name claims a
//        shape or not; a name is no reason to pull an unbounded file into memory. A file that
//        does not parse is simply not a review result and is skipped without a word.
//      A record with no timestamp is OUT of every window (there is nothing to filter on, so
//      printing it would answer a question the record cannot answer); it is counted in `scanned`.
//      The one exception is a direct result that names no time of its own — whether it sits in
//      an unclaimed name or in a named one (a review.json or receipt whose content is a direct
//      result) — the file's mtime is its time, and its record_path carries ` (time from mtime)`
//      so the row says where its time came from. A record whose run_id was already listed (from
//      the ledger, or an earlier file) is the same review seen twice and is listed once, the
//      earlier row kept.
//      A direct result carries no seat or ticket at all, and those columns are blank for it.
//
// Columns (TSV, one header line, tab-separated, no quoting):
//   seat  ticket  head_sha  author_engine_family  x_backend  verdict  merged  record_path
// A field that no record supplies is the literal `unknown`; a field the record supplies as empty
// (x_backend when nothing named a server, merged when the ref or the commit is unknown) is empty.
// For a content-recognized direct result, `seat` and `ticket` are blank — the record does not
// carry the fields at all — and `record_path` carries ` (time from mtime)` when its time is the
// file mtime rather than a field of the record.
// Nothing is ever inferred: no engine name is reconstructed from a verdict, no merge status from a
// branch name.
//
// Exit: 0 for a listing (an unreadable ledger or root is a warning on stderr, not a failure — this
// is a read-only listing, and a silently empty column would be a lie, so the warning says so);
// 2 for a usage error (unknown flag, missing flag value, unparseable --since/--until), which
// prints no TSV.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { stateDir } = require('./lib/state-dir');
const { familyOfEngine } = require('./lib/stage-write');

const UNKNOWN = 'unknown';
const DEFAULT_MODEL = 'GLM-5.3-Flash';
const DEFAULT_REF = 'origin/develop';
// A content-recognized file larger than this is not a review result worth reading into memory.
const MAX_CONTENT_RECORD_BYTES = 2 * 1024 * 1024; // 2 MB
const COLUMNS = ['seat', 'ticket', 'head_sha', 'author_engine_family', 'x_backend', 'verdict', 'merged', 'record_path'];
const SHAPES = {
  'review.json': 'seat_result',
};
// receipt-<phase>.json (hetero-review-loop.js finalize) and seat-<id>.json (the per-seat artifact).
const RECEIPT_RE = /^receipt-.+\.json$/;
const SEAT_ARTIFACT_RE = /^seat-.+\.json$/;

// ---- args ----------------------------------------------------------------------------------------------------
function usage() {
  process.stdout.write(
    'Usage: node scripts/list-standin-reviews.js [--since <ISO>] [--until <ISO>] [--model <name>]\n' +
    '                     [--root <dir> ...] [--repo <dir>] [--ref <rev>]\n' +
    `  --model defaults to ${DEFAULT_MODEL}; --ref defaults to ${DEFAULT_REF}; --root is repeatable.\n`);
}

function parseArgs(argv) {
  // Errors ride on the returned object (`error`), never on process.exitCode: this module is
  // require()d by tests and other tools, and a global would poison every later run() in the
  // same process. Only the require.main entry below turns the returned code into an exit code.
  const out = { roots: [], model: DEFAULT_MODEL, ref: DEFAULT_REF, since: null, until: null, repo: null, error: 0 };
  const known = new Set(['--since', '--until', '--model', '--root', '--repo', '--ref', '-h', '--help']);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') { out.help = true; continue; }
    if (!a.startsWith('--')) { process.stderr.write(`list-standin-reviews: ignoring a positional argument: ${a}\n`); continue; }
    if (!known.has(a)) { process.stderr.write(`list-standin-reviews: unknown flag ${a}\n`); out.error = 2; continue; }
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) { process.stderr.write(`list-standin-reviews: ${a} needs a value\n`); out.error = 2; continue; }
    i += 1;
    if (a === '--root') out.roots.push(val);
    else if (a === '--model') out.model = val;
    else if (a === '--ref') out.ref = val;
    else if (a === '--repo') out.repo = val;
    else if (a === '--since') out.since = val;
    else out.until = val;
  }
  return out;
}

function warn(msg) {
  try { fs.writeSync(2, `list-standin-reviews: ${msg}\n`); } catch (_) { /* nothing left to do */ }
}

// A filesystem failure's errno name (EACCES, ENOTDIR, ...), or the message when the error carries no
// code. The code is the part that says what to go look at — EACCES is a permission, ENOENT a path,
// EISDIR a shape mistake — and Node's own message would repeat both the code and the path the
// warning already names.
function fsErrno(err) {
  if (err && typeof err.code === 'string' && err.code) return err.code;
  if (err && typeof err.message === 'string' && err.message) return err.message;
  return 'error';
}

// An ISO timestamp -> epoch ms, or null. `Date.parse` already rejects a bare name and a
// non-date string; the NaN guard is what keeps that from becoming a window edge.
function epochMs(iso) {
  if (typeof iso !== 'string' || !iso.trim()) return null;
  const ms = Date.parse(iso.trim());
  return Number.isFinite(ms) ? ms : null;
}

// ---- model matching ------------------------------------------------------------------------------------------
// Whole-value, case-insensitive: the record's engine must equal the --model name. A longer name
// is a different engine — `GLM-5.3-Flash-v2` never matches `GLM-5.3-Flash` — and so is a name
// that merely contains it.
function modelMatcher(name) {
  const needle = String(name || '').trim().toLowerCase();
  if (!needle) return () => false;
  return (value) => typeof value === 'string' && value.trim().toLowerCase() === needle;
}

// ---- record time --------------------------------------------------------------------------------------
// The first timestamp a record names, as epoch ms, or null when it names none. Ledger rows carry
// epoch seconds (started_at, else ended_at); review records carry ISO strings (written_at,
// started_at). Both are accepted here because both shapes occur; a value that is neither is null.
function timeOf(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of ['written_at', 'started_at', 'ended_at', 'created_at']) {
    const v = obj[key];
    if (typeof v === 'number' && Number.isFinite(v)) {
      // Epoch seconds for a ledger row, epoch milliseconds for anything else: a value below
      // 1e11 cannot be milliseconds (that is 1973), so the unit is decided by magnitude, not guessed.
      return v < 1e11 ? v * 1000 : v;
    }
    if (typeof v === 'string' && v.trim()) {
      const ms = epochMs(v);
      if (ms !== null) return ms;
    }
  }
  return null;
}

function inWindow(ms, sinceMs, untilMs) {
  if (ms === null) return false;
  if (sinceMs !== null && ms < sinceMs) return false;
  if (untilMs !== null && ms >= untilMs) return false;
  return true;
}

// ---- merge status ------------------------------------------------------------------------------------------
// `git merge-base --is-ancestor <head> <ref>`: 0 = merged, 1 = not, anything else (or a head the
// repo cannot resolve, or no ref at all) = unknown. Never throws.
function mergedStatus(head, ref, repo, cache) {
  if (!head || head === UNKNOWN) return UNKNOWN;
  if (!ref || !repo) return UNKNOWN;
  if (!cache.has(ref)) {
    const probe = spawnSync('git', ['--no-pager', 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repo, encoding: 'utf8' });
    cache.set(ref, !probe.error && !probe.signal && probe.status === 0);
  }
  if (!cache.get(ref)) return UNKNOWN;
  const r = spawnSync('git', ['--no-pager', 'merge-base', '--is-ancestor', '--end-of-options', head, ref], { cwd: repo, encoding: 'utf8' });
  if (r.error || r.signal) return UNKNOWN;
  if (r.status === 0) return 'yes';
  if (r.status === 1) return 'no';
  return UNKNOWN;
}

// ---- source 1: the dispatch usage ledger ---------------------------------------------------------------------
function ledgerFiles(env) {
  const dir = (env.AUTOPILOT_STATE_DIR && path.isAbsolute(env.AUTOPILOT_STATE_DIR))
    ? env.AUTOPILOT_STATE_DIR
    : stateDir(env);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^dispatch-usage-\d{6}\.jsonl$/.test(n)).sort();
  } catch (_) {
    return { dir, files: [], error: 'state dir not readable' };
  }
  return { dir, files: names.map((n) => path.join(dir, n)), error: null };
}

function readJsonl(file) {
  const rows = [];
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    // The file is named and the run continues: the rows in it are simply not in this listing, and
    // a warning is the only thing that keeps that from reading as "there were none".
    warn(`${file}: cannot read (${fsErrno(err)}); its rows are missing from this listing`);
    return { rows, torn: 0 };
  }
  let torn = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
      else torn += 1;
    } catch (_) { torn += 1; }
  }
  return { rows, torn };
}

// A ledger row is a review when its own role says reviewer. A row whose role is anything else is
// not this script's business (the ledger also carries implementer, consult and author rows).
function isReviewRow(row) {
  return row && typeof row.role === 'string' && row.role === 'reviewer';
}

function ledgerRow(row, file) {
  const model = typeof row.model === 'string' && row.model ? row.model : null;
  const served = row.served_by && typeof row.served_by === 'object' ? row.served_by : {};
  return {
    seat: typeof row.seat === 'string' && row.seat ? row.seat : UNKNOWN,
    ticket: typeof row.fleet_task === 'string' && row.fleet_task
      ? row.fleet_task
      : (row.upstream && typeof row.upstream.task_id === 'string' && row.upstream.task_id ? row.upstream.task_id : UNKNOWN),
    head: typeof row.commit === 'string' && row.commit ? row.commit : UNKNOWN,
    family: model ? familyOfEngine(model) : UNKNOWN,
    // x_backend: the runner the transport named as serving. Absent means nothing named one, which
    // is an empty cell, not "unknown" — the record does carry the field's absence.
    x_backend: typeof served.runner === 'string' && served.runner ? served.runner : '',
    verdict: typeof row.verdict === 'string' && row.verdict ? row.verdict : UNKNOWN,
    record_path: file,
    time_ms: timeOf(row),
    model,
  };
}

// ---- source 2: review records under a --root ---------------------------------------------------------------------
function walk(dir, out, depth) {
  if (depth > 12) return;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    warn(`${dir}: cannot list (${fsErrno(err)}); whatever is inside it is missing from this listing`);
    return;
  }
  names.sort();
  for (const name of names) {
    const full = path.join(dir, name);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch (err) {
      // One unreadable entry does not stop the walk: the rest of the tree is still worth listing.
      warn(`${full}: cannot stat (${fsErrno(err)}); skipped`);
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) { walk(full, out, depth + 1); continue; }
    if (!st.isFile()) continue;
    // Every *.json is scanned: the name decides its shape, and a file holding a direct result
    // that names no time of its own is judged by content and windowed by mtime (named or
    // unclaimed). The size limit is applied before any file is read.
    if (name.endsWith('.json')) out.push(full);
  }
}

function readJson(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch (_) {
    return null;
  }
}

// A chain generation's seats: hetero-review-loop.js writes `{ id, status, engine, family, ... }`.
// The family there is a stored value; this script re-derives it from the engine name instead, so a
// stale or wrong stored family never reaches the report.
//
// The verdict is the most specific thing the record names for that seat: the seat's own, then the
// generation's, then the generation's `status` (the field older receipts used for the same thing).
// Only the LAST generation falls back to the receipt's own `verdict` — that one describes the round
// as a whole, so reading it onto an earlier generation would report a conclusion that seat was not
// part of. Nothing named is `unknown`.
function receiptVerdict(seat, gen, doc, isLastGen) {
  const candidates = [seat.verdict, gen.verdict, gen.status];
  if (isLastGen) candidates.push(doc.verdict);
  for (const v of candidates) {
    if (typeof v === 'string' && v) return v;
  }
  return UNKNOWN;
}

function receiptRecords(doc, file, matches, emit) {
  const chain = Array.isArray(doc.chain) ? doc.chain : [];
  // The last generation that is actually a generation: a malformed trailing entry must not change
  // what the real last generation answers with.
  let lastGen = -1;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (chain[i] && typeof chain[i] === 'object') { lastGen = i; break; }
  }
  for (let i = 0; i < chain.length; i += 1) {
    const gen = chain[i];
    if (!gen || typeof gen !== 'object') continue;
    const head = typeof gen.head === 'string' && gen.head ? gen.head : UNKNOWN;
    const seats = Array.isArray(gen.seats) ? gen.seats : [];
    for (const seat of seats) {
      if (!seat || typeof seat !== 'object') continue;
      const engine = typeof seat.engine === 'string' && seat.engine ? seat.engine : null;
      if (!engine || !matches(engine)) continue;
      emit({
        seat: typeof seat.id === 'string' && seat.id ? seat.id : UNKNOWN,
        ticket: typeof doc.task_id === 'string' && doc.task_id ? doc.task_id : UNKNOWN,
        head,
        family: familyOfEngine(engine),
        x_backend: '',
        verdict: receiptVerdict(seat, gen, doc, i === lastGen),
        record_path: file,
        time_ms: timeOf(doc),
        model: engine,
      });
    }
  }
}

function seatResultRecords(doc, file, matches, emit) {
  const model = typeof doc.model === 'string' && doc.model ? doc.model : null;
  if (!model || !matches(model)) return;
  emit({
    seat: typeof doc.seat === 'string' && doc.seat ? doc.seat : UNKNOWN,
    ticket: typeof doc.task_id === 'string' && doc.task_id ? doc.task_id : UNKNOWN,
    head: typeof doc.head_sha === 'string' && doc.head_sha ? doc.head_sha : UNKNOWN,
    family: familyOfEngine(model),
    // x_backend: a seat result names the model that served, not a backend, so there is nothing to
    // read here — an empty cell, never a copy of the requested model.
    x_backend: '',
    verdict: typeof doc.verdict === 'string' && doc.verdict ? doc.verdict : UNKNOWN,
    record_path: file,
    time_ms: timeOf(doc),
    model,
  });
}

// ---- source 2b: a direct result file, recognized by content ----------------------------------------------------------------
// A *.json no name pattern claimed, as a direct dispatch-review.sh result (the review named for
// one model whose result file, e.g. out-xxx/glm.json, never reached the usage ledger). It must
// name a review conclusion (a non-empty string verdict) and the engine — served_model, the
// transport's own name for who answered, else model. An engine with a -NVFP4 suffix is the real
// engine, not a stand-in. Nothing is inferred: a file that names none of these is not a review
// result and is skipped without a word.
function directResultRecord(doc, file, st, matches) {
  const verdict = typeof doc.verdict === 'string' && doc.verdict ? doc.verdict : null;
  const served = typeof doc.served_model === 'string' && doc.served_model ? doc.served_model : null;
  const requested = typeof doc.model === 'string' && doc.model ? doc.model : null;
  const engine = served || requested;
  if (!verdict || !engine) return null;
  if (engine.toLowerCase().endsWith('-nvfp4')) return null; // the real engine served: not a stand-in
  if (!matches(engine)) return null;
  const ownTime = timeOf(doc);
  // A result of this shape names no time; the file's mtime is its time, and the row says so.
  const fromMtime = ownTime === null;
  return {
    // A direct result does not carry seat or ticket at all, so those columns are blank for it —
    // different from a named-and-missing field, which is `unknown`.
    seat: typeof doc.seat === 'string' && doc.seat ? doc.seat : '',
    ticket: (typeof doc.fleet_task === 'string' && doc.fleet_task) || (typeof doc.task_id === 'string' && doc.task_id) || '',
    head: typeof doc.head_sha === 'string' && doc.head_sha ? doc.head_sha : UNKNOWN,
    family: familyOfEngine(engine),
    // A direct result names the model that served, not a structured backend: nothing to read.
    x_backend: '',
    verdict,
    record_path: fromMtime ? `${file} (time from mtime)` : file,
    time_ms: fromMtime ? st.mtimeMs : ownTime,
    model: engine,
    run_id: typeof doc.run_id === 'string' && doc.run_id ? doc.run_id : null,
    from_mtime: fromMtime,
  };
}

// ---- main ----------------------------------------------------------------------------------------------------
function run(argv, env) {
  const args = parseArgs(argv);
  if (args.help) { usage(); return 0; }
  if (args.error) return args.error;

  const sinceMs = args.since === null ? null : epochMs(args.since);
  const untilMs = args.until === null ? null : epochMs(args.until);
  // An unparseable bound is a usage error, not an empty window: exiting 0 here would silently
  // turn "your filter is broken" into "everything is in scope", so no TSV is printed at all.
  if (args.since !== null && sinceMs === null) { warn(`--since is not an ISO timestamp: ${args.since}`); return 2; }
  if (args.until !== null && untilMs === null) { warn(`--until is not an ISO timestamp: ${args.until}`); return 2; }
  if (sinceMs !== null && untilMs !== null && untilMs <= sinceMs) warn(`--until is not after --since; the window is empty`);

  const matches = modelMatcher(args.model);
  const repo = args.repo ? path.resolve(args.repo) : process.cwd();
  const mergeCache = new Map();
  const rows = [];
  const stats = { ledger_rows: 0, ledger_files: 0, records_scanned: 0, records_without_time: 0, records_from_mtime: 0 };
  // Every review already listed, keyed by run_id: a later file naming the same run_id is the same
  // review seen twice, and the earlier row is the one kept (the ledger is read first, so its row
  // wins). Nothing else is joined — a record without a run_id cannot be correlated, and is never
  // guessed to be a duplicate.
  const listedRunIds = new Set();

  // Every --root record enters through here: a record whose run_id is already listed is not
  // listed again; a record that names no time cannot be placed in a window and is counted
  // instead, so "nothing in this window" stays distinguishable from "records exist but carry no
  // timestamp".
  const emitFileRecord = (rec) => {
    if (rec.run_id && listedRunIds.has(rec.run_id)) return;
    if (rec.time_ms === null) { stats.records_without_time += 1; return; }
    if (!inWindow(rec.time_ms, sinceMs, untilMs)) return;
    if (rec.run_id) listedRunIds.add(rec.run_id);
    if (rec.from_mtime) stats.records_from_mtime += 1;
    rows.push(rec);
  };

  const ledger = ledgerFiles(env);
  stats.ledger_files = ledger.files.length;
  if (ledger.error) warn(`${ledger.dir}: ${ledger.error}; no ledger rows`);
  for (const file of ledger.files) {
    const { rows: raw, torn } = readJsonl(file);
    if (torn) warn(`${file}: ${torn} line(s) skipped (torn or foreign)`);
    for (const row of raw) {
      stats.ledger_rows += 1;
      if (!isReviewRow(row)) continue;
      const rec = ledgerRow(row, file);
      if (!matches(rec.model)) continue;
      if (!inWindow(rec.time_ms, sinceMs, untilMs)) continue;
      if (typeof row.run_id === 'string' && row.run_id) listedRunIds.add(row.run_id);
      rows.push(rec);
    }
  }

  for (const root of args.roots) {
    const abs = path.resolve(root);
    if (!fs.existsSync(abs)) { warn(`--root ${root}: does not exist`); continue; }
    const found = [];
    walk(abs, found, 0);
    for (const file of found) {
      stats.records_scanned += 1;
      let st;
      try {
        st = fs.statSync(file);
      } catch (err) {
        warn(`${file}: cannot stat (${fsErrno(err)}); skipped`);
        continue;
      }
      // The size limit is applied before ANY file under a --root is read, whether its name
      // claims a shape or not: a name is no reason to pull an unbounded file into memory.
      if (st.size > MAX_CONTENT_RECORD_BYTES) {
        warn(`${file}: larger than ${MAX_CONTENT_RECORD_BYTES} bytes; skipped`);
        continue;
      }
      const base = path.basename(file);
      const shape = SHAPES[base] || (RECEIPT_RE.test(base) ? 'finalize_receipt' : (SEAT_ARTIFACT_RE.test(base) ? 'seat_result' : null));
      const doc = readJson(file);
      if (shape === null) {
        // A *.json no name pattern claimed: a direct dispatch-review.sh result, recognized by
        // content only (see directResultRecord).
        if (!doc) continue; // not a JSON object: not a review result, and there is nothing to name
        const rec = directResultRecord(doc, file, st, matches);
        if (rec) emitFileRecord(rec);
        continue;
      }
      if (!doc) { warn(`${file}: not a JSON object; skipped`); continue; }
      // A named file holding a direct result that names no time of its own (model and verdict,
      // no timestamp field) is judged by content like an unclaimed file: its mtime is its time,
      // instead of staying out of every window.
      if (timeOf(doc) === null) {
        const rec = directResultRecord(doc, file, st, matches);
        if (rec) { emitFileRecord(rec); continue; }
      }
      if (shape === 'finalize_receipt') receiptRecords(doc, file, matches, emitFileRecord);
      else seatResultRecords(doc, file, matches, emitFileRecord);
    }
  }

  rows.sort((a, b) => (a.time_ms === null ? 0 : a.time_ms) - (b.time_ms === null ? 0 : b.time_ms)
    || a.record_path.localeCompare(b.record_path));
  const out = [`seat\tticket\thead_sha\tauthor_engine_family\tx_backend\tverdict\tmerged\trecord_path`];
  for (const rec of rows) {
    out.push([
      rec.seat,
      rec.ticket,
      rec.head,
      rec.family,
      rec.x_backend,
      rec.verdict,
      mergedStatus(rec.head, args.ref, repo, mergeCache),
      rec.record_path,
    ].join('\t'));
  }
  process.stdout.write(`${out.join('\n')}\n`);
  warn(`scanned ${stats.ledger_files} ledger file(s) / ${stats.ledger_rows} row(s); ${stats.records_scanned} record(s) under --root, ${stats.records_without_time} matching record(s) had no timestamp and stayed out of every window, ${stats.records_from_mtime} direct result(s) named no time of their own and were placed by file mtime`);
  return 0;
}

if (require.main === module) {
  process.exitCode = run(process.argv.slice(2), process.env);
}

module.exports = { modelMatcher, timeOf, inWindow, parseArgs, run, COLUMNS, DEFAULT_MODEL, DEFAULT_REF, MAX_CONTENT_RECORD_BYTES, directResultRecord };