#!/usr/bin/env node
'use strict';

// scripts/local-dispatch-board.js — one board over the dispatch usage ledger: per seat, the local-engine runs still
// going, the ones handed in today, today's refill triggers, and the local model gateway's live counts.
//
//   node scripts/local-dispatch-board.js [--state-dir DIR]... [--file F]... [--date YYYY-MM-DD]
//                                        [--stale-mins N] [--refill-secs N] [--fleet] [--gateway-map FILE]... [--json]
//
// Source: the `dispatch_usage/1` ledger (writer scripts/lib/dispatch-usage.js, see references/hetero-dispatch.md §
// Dispatch usage ledger). --state-dir (repeatable) reads <DIR>/dispatch-usage-YYYYMM.jsonl — lib/state-dir.js resolves
// the default when the flag is absent; --file (repeatable) names a ledger file outright, which is how a bundle pulled
// back from another host is read. A --date (default: today, UTC) picks the day the two "today" columns count.
//
// Rows of one run_id collapse to the LAST row seen (the ledger appends a start row and a finished row; the writer's
// contract is last-row-wins), read in file order: --state-dir dirs in the order given, then each --file in order.
// A run is LOCAL when isLocalRow(row) says so — the runner is `local`, the endpoint name ends in `_local`, or the
// model starts with `qwen`. That one predicate is the only definition of "local engine" here; every column uses it.
//
// Columns, per seat, all local-only:
//   running_local    last row still `running`, started_at within --stale-mins (default 30) of now. A start row left
//                    `running` past that window is a crashed run, not a live one (same rule as scripts/seat-tps.js).
//   handed_in_today  last row `committed`, ended_at on --date.
//   refills_today    runs started on --date that began within --refill-secs (default 180) of the END of that seat's
//                    previous local run. The first local run of the day has no predecessor, so it never counts.
//                    A still-running previous run is skipped: it has no end, so it cannot be a predecessor.
// A final TOTAL row sums the three columns. Plain output is a fixed-width table; --json prints one JSON line
// { schema: "local-dispatch-board/1", date, generated_at, now, stale_mins, refill_secs, sources, seats[], total,
// skipped_lines, skipped_files[] } — names and counts only, never a token, a credential or a row body.
//
// Seats come from row.seat, else requester.member, else `host:<host>`, else `(unknown)`. Rows are grouped by seat
// BEFORE the local filter, so a seat's row count in `sources` is every row read for it.
// Unreadable files print one `local-dispatch-board: warn: ...` line on stderr and are skipped; an unparseable or
// field-less line is skipped silently and counted in skipped_lines. Read-only: no file is written.
// LOCAL_BOARD_NOW (epoch seconds) pins "now" and the default --date for tests. Exit 0; bad arguments exit 2.
//
// Gateway read (§ below): the local model gateway's live status is merged by seat. URL from LOCAL_GATEWAY_STATUS_URL
// or <state>/local-gateway.json {"status_url":...}, else the hangar inventory etc/local-endpoints.tsv (§ below).
// Identity -> seat, in precedence order: the map sources — every
// --gateway-map FILE, <state>/local-gateway-map.json and every LOCAL_GATEWAY_MAP_URL (http, same 5 s timeout),
// merged in that order (first source wins on a key clash; read failures are skipped and recorded in --json
// gateway.map_errors[]); then identities[].label; then the gateway id formula SHA256("local-llm-gateway/status/v1"
// + one \0 byte + UTF8(user_id)) first 8 bytes lowercase hex — a board seat matches when "lane:<member>" hashes
// to the id, member being the seat's last `/` segment. An identity nothing maps to rides on its hash name.
// New per-seat columns gw_req_1h / gw_out_tok_1h / gw_in_flight (+ gw_req_15m when window_15m is present); the plain
// output prints `本機引擎在途 X / 92（glm X/14、27b X/14、Qwen4 A3B X/64）` above the table (X the sum of
// backends[].in_use, grouped by backend name; uncategorisable names count in the total and are listed as 其他).
// Board-vs-gateway disagreement (running_local > 0 while the gateway 15m window — or 1h when there is none —
// shows 0 requests) prints above everything as `⚠ 不一致：<席> 看板 N 路、閘道 0 請求` and lands in --json
// mismatches[]. When the gateway cannot be read (no URL, connection failure, broken JSON) the board prints
// unchanged under one `閘道讀不到：<原因>` line, exit 0.
// --json adds gateway:{ok, url_source, error?, backends, total_in_use, cap}, mismatches[] and the gw_* seat
// fields; the read is one awaited http request (5 s timeout) inside main(), so --json still prints one line.
//
// --fleet: after the local board, `fleet metrics fleet seat.local_dispatch --json` merges every seat that published
// (each courier publishes only its own seat's row; see scripts/dispatch-board-publish.js) with the local rows by
// seat name — a seat present in both keeps its local counts, remote-only seats join. Seat metrics are read on
// this courier path (`metrics fleet` for every seat, `metrics get` for one); `metrics current` is the hub TSDB
// query set and answers 404 unknown_query for seat.*. Per-seat lines print running / done_today / refills_today
// and, when the gateway read succeeded, each seat's gw_in_flight; the LAST line is `本機路數 已用 X / 92`, X the
// sum of every seat's running (the fleet-wide local-engine lanes in use). The TOTAL row and the JSON total are
// re-summed over the MERGED seats, so they never disagree with the rows on screen (grok g2 fleet-total-stale).
// When the read fails because metrics are not configured on this host, the CLI's own `metrics not configured`
// line is relayed verbatim on stderr and the exit code is 3 — never a silently empty board. Any other fleet
// failure is one warn line and the local board prints as if --fleet were absent (exit stays 0). A successful
// read whose seats[] is empty prints `fleet 上尚無席位發佈 seat.local_dispatch` on stderr (not an unexpected
// shape) and still merges, so the local board remains. --json merges into seats[] with source "local"|"remote"
// and adds fleet_local_used.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { stateDir } = require('./lib/state-dir');

const SCHEMA = 'local-dispatch-board/1';
const LEDGER_SCHEMA = 'dispatch_usage/1';
const DAY_SECS = 86400;
const DEFAULT_STALE_MINS = 30;
const DEFAULT_REFILL_SECS = 180;
const FLEET_METRIC = 'seat.local_dispatch';
const FLEET_LANES_MAX = 92;
// Gateway read constants. The status URL is never hardcoded: env LOCAL_GATEWAY_STATUS_URL, else the
// {"status_url": ...} in <state>/local-gateway.json (state-dir lib), else the hangar inventory
// (etc/local-endpoints.tsv, see hangarGatewayUrl below), else the read counts as "no URL".
const GATEWAY_ENV_URL = 'LOCAL_GATEWAY_STATUS_URL';
const GATEWAY_CONFIG_NAME = 'local-gateway.json';
const GATEWAY_MAP_NAME = 'local-gateway-map.json';
// Hangar inventory (etc/local-endpoints.tsv) is the third URL source. Tab-separated data rows
//   scope(TAB)endpoint(TAB)field(TAB)value(TAB)needs(TAB)source
// with `#` lines as comments. The selected endpoint is searched in both scopes before any fallback: host
// rows beat `*` rows for that endpoint, then the same host-then-`*` search runs for qwen4_35b_local.
// Within one scope the first row wins. The endpoint name is qwen_local by default (LOCAL_GATEWAY_ENDPOINT
// overrides); a name with no matching row in either scope falls back to qwen4_35b_local.
// Only field=URL rows count and the value must be an http(s) URL; the status URL is the value with
// /status?format=json appended. The file comes from HANGAR_LOCAL_ENDPOINTS outright, else the first existing
// of ~/live/hangar/etc/local-endpoints.tsv and ~/projects/hangar/etc/local-endpoints.tsv under $HOME.
const HANGAR_ENDPOINTS_ENV = 'HANGAR_LOCAL_ENDPOINTS';
const GATEWAY_ENDPOINT_ENV = 'LOCAL_GATEWAY_ENDPOINT';
const HANGAR_ENDPOINTS_DEFAULT = 'qwen_local';
const HANGAR_ENDPOINTS_FALLBACK = 'qwen4_35b_local';
const HANGAR_ENDPOINTS_PATHS = ['live/hangar/etc/local-endpoints.tsv', 'projects/hangar/etc/local-endpoints.tsv'];
// Newer hangar inventory (etc/local-models.tsv), tried before local-endpoints.tsv: tab-separated data rows
//   short(TAB)endpoint(TAB)family(TAB)model(TAB)also_models(TAB)url(TAB)transport(TAB)needs(TAB)context_max(TAB)compact_window(TAB)status(TAB)standin
// with `#` lines as comments and an optional header row naming the columns. A row hits when its endpoint matches
// and its url is http(s) (not `-`) and its status is not `closed`. The file comes from HANGAR_LOCAL_MODELS
// outright, else the first existing of ~/live/hangar/etc/local-models.tsv and ~/projects/hangar/etc/local-models.tsv.
// Any failure (missing/unreadable file, no usable row) falls back to the endpoints table above.
const HANGAR_MODELS_ENV = 'HANGAR_LOCAL_MODELS';
const HANGAR_MODELS_PATHS = ['live/hangar/etc/local-models.tsv', 'projects/hangar/etc/local-models.tsv'];
const GATEWAY_STATUS_PATH = '/status?format=json';
// Extra map sources beyond --gateway-map / <state>/local-gateway-map.json: a repeatable env var naming http(s)
// URLs, comma- or whitespace-separated. Fetched with the same 5 s timeout; an unreadable source is skipped and
// recorded in --json gateway.map_errors[].
const GATEWAY_MAP_URL_ENV = 'LOCAL_GATEWAY_MAP_URL';
const GATEWAY_ID_PREFIX = 'local-llm-gateway/status/v1';
const GATEWAY_TIMEOUT_MS = 5000;
const GATEWAY_CAP = 92;
// Backend name -> lane group, by substring (case-insensitive): the first group whose token matches wins, so a
// name carrying two tokens lands in the earlier one (glm first, then 27b/quasar, then a3b/qwen4).
const BACKEND_GROUPS = [
  { label: 'glm', cap: 14, tokens: ['glm'] },
  { label: '27b', cap: 14, tokens: ['27b', 'quasar', 'qwen-local'] },
  { label: 'Qwen4 A3B', cap: 64, tokens: ['a3b', 'qwen4'] },
];
// The window the published numbers were measured over: the board counts a day, the put says 600 s (the task's
// contract with scripts/dispatch-board-publish.js); readers treat anything older than max(3*window, 90 s) as stale.

const str = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
const epoch = (v) => (Number.isInteger(v) ? v : null);

// ---- arguments ---------------------------------------------------------------------------------------------
function usage() {
  process.stderr.write(
    'usage: node scripts/local-dispatch-board.js [--state-dir DIR]... [--file F]... [--date YYYY-MM-DD]\n' +
    '                                              [--stale-mins N] [--refill-secs N] [--fleet] [--gateway-map FILE]... [--json]\n');
}

function parseArgs(argv) {
  const o = { dirs: [], files: [], date: null, staleMins: DEFAULT_STALE_MINS, refillSecs: DEFAULT_REFILL_SECS, json: false, fleet: false, gatewayMapFiles: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new RangeError(`${a} needs a value`);
      i += 1;
      return v;
    };
    if (a === '--state-dir') o.dirs.push(next());
    else if (a === '--file') o.files.push(next());
    else if (a === '--date') o.date = next();
    else if (a === '--stale-mins') o.staleMins = next();
    else if (a === '--refill-secs') o.refillSecs = next();
    else if (a === '--gateway-map') o.gatewayMapFiles.push(next());
    else if (a === '--json') o.json = true;
    else if (a === '--fleet') o.fleet = true;
    else if (a === '--help' || a === '-h') { usage(); process.exit(0); }
    else throw new RangeError(`unknown argument ${a}`);
  }
  const nonNegInt = (v, name) => {
    if (!/^\d{1,6}$/.test(String(v))) throw new RangeError(`${name} must be an integer 0..999999`);
    return Number(v);
  };
  o.staleMins = nonNegInt(o.staleMins, '--stale-mins');
  o.refillSecs = nonNegInt(o.refillSecs, '--refill-secs');
  if (o.date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new RangeError('--date must be YYYY-MM-DD');
  return o;
}

// ---- the one local-engine predicate -----------------------------------------------------------------------
// A row is a local-engine run when the runner is `local`, the named endpoint ends in `_local`, or the model starts
// with `qwen`. This is the single definition; nothing else in this file decides what "local" means.
function isLocalRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (str(row.runner) === 'local') return true;
  const endpoint = str(row.endpoint);
  if (endpoint && endpoint.endsWith('_local')) return true;
  const model = str(row.model);
  return !!model && model.toLowerCase().startsWith('qwen');
}

// ---- reading ---------------------------------------------------------------------------------------------
function ledgerName(epochSecs) {
  const d = new Date(epochSecs * 1000);
  return `dispatch-usage-${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}.jsonl`;
}

// Files to read, in order: each --state-dir's ledger for --date's month first, then the dir's other month files (so a
// run that started before midnight still contributes its predecessor), then each --file. A dir that does not exist
// contributes nothing and says nothing; a dir that exists but cannot be listed is left to the read step to report.
function planFiles(o, dateStart) {
  const files = [];
  const dirs = o.dirs.length ? o.dirs : [stateDir(process.env)];
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir).filter((n) => /^dispatch-usage-\d{6}\.jsonl$/.test(n)).sort();
    } catch (e) {
      if (!e || e.code !== 'ENOENT') files.push(path.join(dir, ledgerName(dateStart)));
      continue;
    }
    const want = ledgerName(dateStart);
    for (const n of (names.includes(want) ? [want, ...names.filter((x) => x !== want)] : names)) files.push(path.join(dir, n));
  }
  for (const f of o.files) files.push(f);
  return files;
}

// Rows in read order. { rows, skippedLines, skippedFiles } — a file that cannot be read names itself on stderr once.
function readRows(files, warn) {
  const rows = [];
  let skippedLines = 0;
  const skippedFiles = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      skippedFiles.push(file);
      warn(`cannot read ${file}: ${(e && e.code) || (e && e.message) || e}`);
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let r;
      try { r = JSON.parse(line); } catch (_) { skippedLines += 1; continue; }
      if (!r || typeof r !== 'object' || Array.isArray(r) || r.schema !== LEDGER_SCHEMA || !str(r.run_id)) { skippedLines += 1; continue; }
      rows.push(r);
    }
  }
  return { rows, skippedLines, skippedFiles };
}

// ---- grouping --------------------------------------------------------------------------------------------
const seatOf = (r) => str(r.seat) || str(r.requester && r.requester.member) || (str(r.host) ? `host:${r.host}` : '(unknown)');

// Last row wins per run_id, in read order. Returns [row] sorted by started_at (null last), then run_id.
function lastWins(rows) {
  const byRun = new Map();
  for (const r of rows) {
    const prev = byRun.get(r.run_id);
    // A finished row (ended_at set) replaces a running start row; two finished rows keep the later one.
    if (!prev || epoch(r.ended_at) !== null || epoch(prev.ended_at) === null) byRun.set(r.run_id, r);
  }
  return [...byRun.values()].sort((a, b) => {
    const sa = epoch(a.started_at), sb = epoch(b.started_at);
    if (sa === null && sb === null) return cmpId(a, b);
    if (sa === null) return 1;
    if (sb === null) return -1;
    if (sa !== sb) return sa - sb;
    return cmpId(a, b);
  });
}

const cmpId = (a, b) => (String(a.run_id) < String(b.run_id) ? -1 : String(a.run_id) > String(b.run_id) ? 1 : 0);

const onDate = (epochSecs, dateStart) => epochSecs !== null && epochSecs >= dateStart && epochSecs < dateStart + DAY_SECS;

// ---- the board --------------------------------------------------------------------------------------------
function buildBoard(o, now, dateStart, rows) {
  const staleCutoff = now - o.staleMins * 60;
  const bySeat = new Map();
  for (const r of lastWins(rows)) {
    const seat = seatOf(r);
    if (!bySeat.has(seat)) bySeat.set(seat, []);
    bySeat.get(seat).push(r);
  }
  const seats = [];
  for (const seat of [...bySeat.keys()].sort()) {
    const all = bySeat.get(seat);
    const local = all.filter(isLocalRow);
    let runningLocal = 0;
    let handedInToday = 0;
    let refillsToday = 0;
    let prevEnd = null; // end of this seat's previous local run, for the refill gap
    for (const r of local) {
      const started = epoch(r.started_at);
      const ended = epoch(r.ended_at);
      const stillRunning = ended === null && str(r.status) === 'running';
      // Refill is judged on the start, so a run still in flight counts too (grok g1 refill-skips-open-run).
      if (started !== null && onDate(started, dateStart) && prevEnd !== null) {
        // A negative gap means the run started before its predecessor ended, i.e. it overlapped that run rather
        // than refilling it, so it does not count. `started - prevEnd <= refillSecs` alone would count it.
        const gap = started - prevEnd;
        if (gap >= 0 && gap <= o.refillSecs) refillsToday += 1;
      }
      if (stillRunning) {
        // A live run has no end, so it is not a predecessor for a later refill.
        if (started !== null && started >= staleCutoff && started <= now) runningLocal += 1;
        continue;
      }
      if (onDate(ended, dateStart) && str(r.status) === 'committed') handedInToday += 1;
      if (ended !== null && (prevEnd === null || ended > prevEnd)) prevEnd = ended;
    }
    seats.push({ seat, running_local: runningLocal, handed_in_today: handedInToday, refills_today: refillsToday });
  }
  const total = {
    seat: 'TOTAL',
    running_local: seats.reduce((n, s) => n + s.running_local, 0),
    handed_in_today: seats.reduce((n, s) => n + s.handed_in_today, 0),
    refills_today: seats.reduce((n, s) => n + s.refills_today, 0),
  };
  return { seats, total };
}

// ---- the fleet read (--fleet) ------------------------------------------------------------------------------
// One row per seat that published seat.local_dispatch (scripts/dispatch-board-publish.js, once per ledger write,
// 5 s throttled per seat). The reader side is `fleet metrics fleet seat.local_dispatch --json`: the CLI prints
// {"name":"seat.local_dispatch","seats":[...]} (courier/crates/cli/src/seat_metrics.rs execute_fleet). Each seats[]
// row is the `metrics get` object plus namespace/courier:
//   {seat, name, values, window_s, at_ms, age_s, stale, namespace, courier}
// Older readers also accepted a bare array or {rows:[...]}; those shapes stay. Empty seats is a successful read
// (JSON --json still exits 0); the board then prints `fleet 上尚無席位發佈 seat.local_dispatch`.
// Row shapes parsed leniently (numbers only, never a row body):
//   {"seat": <addr>, "name": "seat.local_dispatch", "values": {running, done_today, refills_today}, ...}
//     (the `metrics get` row; `metrics fleet` is every seat's latest of that shape)
//   {"seat": <addr>, "values": {running, done_today, refills_today}}
//   {"labels": {seat, ...}, "value": n} / {"labels": {...}, "values": {...}} / {"seat", "value"} / bare number
// `metrics fleet` rows carry the seat's SHORT name plus separate namespace/courier fields. The merge key is the
// full address `${namespace}/${courier}/${seat}` whenever all three are present — that is how a fleet row of
// the same seat as a local one lands on the SAME key instead of printing two rows (01MA91JM51PJ51RS3W2TGGZ36E).
// A seat that already carries `/` is used as-is (a full address from an older publisher); one of the three
// fields missing keeps the bare seat name.
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
const METRIC_KEYS = ['running', 'done_today', 'refills_today'];

// The merge key for a `metrics fleet` row: namespace/courier/seat when all three fields are present (a short
// seat name becomes the SAME full address the local board keys on, so the two sides merge into one row); a seat
// that already carries `/` stays as-is; a missing seat field keeps the bare '(unknown)' name.
const fullSeat = (seat, r) => {
  if (seat === null) return '(unknown)';
  const ns = str(r && r.namespace);
  const cour = str(r && r.courier);
  if (ns && cour && !seat.includes('/')) return `${ns}/${cour}/${seat}`;
  return seat;
};

// One decoded row -> { seat, running, done_today, refills_today } with nulls for anything absent, or null.
function decodeFleetRow(r) {
  if (r === null || r === undefined) return null;
  if (typeof r === 'number' || typeof r === 'string') {
    const n = num(typeof r === 'string' ? Number(r) : r);
    return n === null ? null : { seat: '(unknown)', running: n, done_today: null, refills_today: null };
  }
  if (typeof r !== 'object' || Array.isArray(r)) return null;
  const seat = str(r.seat) || (r.labels && typeof r.labels === 'object' ? str(r.labels.seat) : null);
  const out = { seat: fullSeat(seat, r), running: null, done_today: null, refills_today: null };
  const pick = (v, key) => {
    const n = num(v);
    if (n !== null && out[key] === null) out[key] = n;
  };
  if (r.values && typeof r.values === 'object') for (const k of METRIC_KEYS) pick(r.values[k], k);
  if (r.labels && typeof r.labels === 'object' && typeof r.labels.values === 'object') {
    for (const k of METRIC_KEYS) pick(r.labels.values[k], k);
  }
  pick(r.value, 'running');
  for (const k of METRIC_KEYS) if (r[k] !== undefined) pick(r[k], k);
  return out;
}

// Fleet binary resolution, one order for reader and publisher so a single env points both at the same fleet:
// AUTOPILOT_FLEET_BIN first (seat-tps.js convention), then FLEET_BIN (the fleet-task.js resolver), then `fleet`
// on PATH. scripts/dispatch-board-publish.js carries its own copy of this order — the two are separate entry
// points shipped as bit-identical codex mirrors — and hooks/tests/dispatch-board-fleet.test.sh (a1) pins that
// reader and publisher resolve identically.
function fleetBin(env) {
  return (env && (env.AUTOPILOT_FLEET_BIN || env.FLEET_BIN)) || 'fleet';
}

// `fleet metrics fleet seat.local_dispatch --json` -> { ok: true, rows } | { ok: false, notConfigured, message }.
// notConfigured: the CLI's own `metrics not configured` line is relayed verbatim (caller exits 3 with it).
// Seat metrics live on the courier path (`metrics fleet` / `metrics get`); `metrics current` is the hub TSDB
// query set (m1_probe, llmgw_*) and answers 404 unknown_query for seat.*.
function readFleet(env) {
  const bin = fleetBin(env);
  let r;
  try {
    r = spawnSync(bin, ['metrics', 'fleet', FLEET_METRIC, '--json'],
      { encoding: 'utf8', timeout: 20_000, env: env || process.env });
  } catch (e) {
    return { ok: false, notConfigured: false, message: `fleet metrics fleet failed to start: ${e && e.message ? e.message : e}` };
  }
  const errText = String((r && r.stderr) || '').trim();
  const notCfg = /metrics not configured/i;
  if (r && r.status !== 0) {
    const line = errText.split('\n').pop() || `fleet metrics fleet exited ${r.status}`;
    return { ok: false, notConfigured: notCfg.test(line) || notCfg.test(String((r && r.stdout) || '')), message: line };
  }
  const text = String((r && r.stdout) || '').trim();
  if (!text) return { ok: true, rows: [] };
  let doc;
  try { doc = JSON.parse(text); } catch (_) { return { ok: false, notConfigured: false, message: 'fleet metrics fleet did not answer JSON' }; }
  if (Array.isArray(doc)) return { ok: true, rows: doc };
  if (doc && typeof doc === 'object' && Array.isArray(doc.rows)) return { ok: true, rows: doc.rows };
  // Live `fleet metrics fleet <name> --json` shape: {name, seats:[...]}.
  if (doc && typeof doc === 'object' && Array.isArray(doc.seats)) return { ok: true, rows: doc.seats };
  if (doc && typeof doc === 'object' && doc.seat !== undefined) return { ok: true, rows: [doc] };
  return { ok: false, notConfigured: false, message: 'fleet metrics fleet answered an unexpected JSON shape' };
}

// Local rows win on a seat present in both (this host just counted them); remote-only seats join, sorted after.
// Returns { seats, total, fleetUsed }: seats carry source "local"|"remote", total re-sums the MERGED rows (the
// pre-merge total would disagree with the table — grok g2 fleet-total-stale), fleetUsed is the running sum.
function mergeFleet(localSeats, fleetRows) {
  const bySeat = new Map();
  for (const s of localSeats) bySeat.set(s.seat, { ...s, source: 'local' });
  for (const row of fleetRows) {
    if (!row || !row.seat) continue;
    const prev = bySeat.get(row.seat);
    const merged = {
      seat: row.seat,
      running_local: prev ? prev.running_local : (row.running !== null ? row.running : 0),
      handed_in_today: prev ? prev.handed_in_today : (row.done_today !== null ? row.done_today : 0),
      refills_today: prev ? prev.refills_today : (row.refills_today !== null ? row.refills_today : 0),
      source: prev ? 'local' : 'remote',
    };
    bySeat.set(row.seat, merged);
  }
  const seats = [...bySeat.values()].sort((a, b) => (a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0));
  const total = {
    seat: 'TOTAL',
    running_local: seats.reduce((n, s) => n + s.running_local, 0),
    handed_in_today: seats.reduce((n, s) => n + s.handed_in_today, 0),
    refills_today: seats.reduce((n, s) => n + s.refills_today, 0),
  };
  return { seats, total, fleetUsed: seats.reduce((n, s) => n + (s.running_local || 0), 0) };
}

const usedLine = (used) => `本機路數 已用 ${used} / ${FLEET_LANES_MAX}`;

// ---- the gateway read ------------------------------------------------------------------------------------
// The local model gateway's live status, merged by seat name. Three steps, all fail-soft: resolve the URL, fetch
// the JSON (built-in http/https, 5 s timeout), then map identities onto seats. Any failure at any step yields
// { ok: false, ... } and the board prints unchanged under one `閘道讀不到：<原因>` line — exit stays 0.
// Gateway JSON shape (parsed leniently, numbers only, never a body):
//   { backends: [{name, in_use, state}],
//     identities: [{id (16-char hash), label, in_flight, queued,
//                   window_1h: {requests, output_tokens, http_429}, window_24h: {...}, window_15m?: {...}}] }
// Hash -> seat, first hit wins: the merged map sources (each --gateway-map FILE, then
// <state>/local-gateway-map.json, then every LOCAL_GATEWAY_MAP_URL, `{"<hash>": "<seat member>"}`); then an
// identity whose own label is a non-empty string; then the id-formula fallback — the gateway's id is
// SHA256("local-llm-gateway/status/v1" + \0 + user_id) first 8 bytes hex, and a board seat matches when
// "lane:<member>" hashes to the id; what maps to none of these rides as its own seat named by the
// hash. An identity that maps onto an existing board seat keeps that seat; a gateway-only name joins.

// The state dir the gateway files live in: --state-dir (first) when given, else the state-dir lib default.
function gatewayStateDir(o, env) {
  return o.dirs.length ? o.dirs[0] : stateDir(env);
}

// URL resolution, in order: LOCAL_GATEWAY_STATUS_URL (env), then {"status_url": ...} in
// <state>/local-gateway.json, then the hangar inventory (etc/local-endpoints.tsv, hangarGatewayUrl below).
// None -> { url: null, source: null }. A broken config file is not an error here: it just does not
// contribute a URL, and the fetch step reports "no URL" when nothing resolved.
function resolveGatewayUrl(o, env) {
  const fromEnv = str(env && env[GATEWAY_ENV_URL]);
  if (fromEnv) return { url: fromEnv, source: 'env' };
  const file = path.join(gatewayStateDir(o, env), GATEWAY_CONFIG_NAME);
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { doc = null; }
  const url = doc && typeof doc === 'object' ? str(doc.status_url) : null;
  if (url) return { url, source: 'config' };
  const fromModels = hangarModelsGatewayUrl(env);
  if (fromModels) return { url: fromModels, source: 'hangar_models' };
  const fromHangar = hangarGatewayUrl(env);
  if (fromHangar) return { url: fromHangar, source: 'hangar_endpoints' };
  return { url: null, source: null };
}

// The local-endpoints.tsv to read: HANGAR_LOCAL_ENDPOINTS outright when set — an explicit override is not
// silently rerouted, so a missing file contributes no URL — else the first existing default under $HOME.
function hangarEndpointsFile(env) {
  const explicit = str(env && env[HANGAR_ENDPOINTS_ENV]);
  if (explicit) return explicit;
  const home = str(env && env.HOME);
  if (!home) return null;
  for (const rel of HANGAR_ENDPOINTS_PATHS) {
    const f = path.join(home, rel);
    try { if (fs.statSync(f).isFile()) return f; } catch (_) { /* keep looking */ }
  }
  return null;
}

// One data row -> { scope, endpoint, field, value }, or null when the row is too short to carry one.
// Cells are tab-separated; surrounding whitespace (incl. a trailing \r) is trimmed off each cell.
function parseEndpointRow(line) {
  const cells = line.split('\t').map((c) => c.trim());
  if (cells.length < 4 || !cells[1] || !cells[3]) return null;
  return { scope: cells[0], endpoint: cells[1], field: cells[2], value: cells[3] };
}

// The local-models.tsv to read: HANGAR_LOCAL_MODELS outright when set (a missing explicit file contributes
// nothing here — the caller falls back to the endpoints table), else the first existing default under $HOME.
function hangarModelsFile(env) {
  const explicit = str(env && env[HANGAR_MODELS_ENV]);
  if (explicit) return explicit;
  const home = str(env && env.HOME);
  if (!home) return null;
  for (const rel of HANGAR_MODELS_PATHS) {
    const f = path.join(home, rel);
    try { if (fs.statSync(f).isFile()) return f; } catch (_) { /* keep looking */ }
  }
  return null;
}

// The gateway status URL from the new hangar models table, or null: read the file, find a row by endpoint
// (qwen_local by default, LOCAL_GATEWAY_ENDPOINT overrides, then qwen4_35b_local) whose url is http(s) and not
// `-` and whose status is not `closed`, and append /status?format=json to its url. A leading header row
// (endpoint/url column names) locates the columns instead of the fixed positions; the header itself never
// counts as a data row. No file, no matching row, an unreadable file: none of it is an error — the caller
// falls back to the endpoints table.
function hangarModelsGatewayUrl(env) {
  const file = hangarModelsFile(env);
  if (!file) return null;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  const lines = text.split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split('\t').map((c) => c.trim()));
  let endpointIdx = 1, urlIdx = 5, statusIdx = 10;
  if (lines.length && lines[0].includes('endpoint') && lines[0].includes('url')) {
    const header = lines.shift();
    endpointIdx = header.indexOf('endpoint');
    urlIdx = header.indexOf('url');
    statusIdx = header.indexOf('status');
  }
  const names = str(env && env[GATEWAY_ENDPOINT_ENV]) || HANGAR_ENDPOINTS_DEFAULT;
  const names2 = names === HANGAR_ENDPOINTS_FALLBACK ? [names] : [names, HANGAR_ENDPOINTS_FALLBACK];
  for (const name of names2) {
    const hit = lines.find((cells) => cells[endpointIdx] === name && /^https?:\/\//.test(cells[urlIdx] || '')
      && cells[urlIdx] !== '-' && (statusIdx < 0 || cells[statusIdx] !== 'closed'));
    if (hit) return hit[urlIdx].replace(/\/+$/, '') + GATEWAY_STATUS_PATH;
  }
  return null;
}

// The gateway status URL from hangar inventory, or null: read the file (hangarEndpointsFile above), keep
// rows whose scope is this host's short hostname or `*`. Search both scopes for the chosen endpoint name
// (qwen_local by default, LOCAL_GATEWAY_ENDPOINT overrides) before trying qwen4_35b_local; within each
// endpoint, host rows beat `*` rows and the first URL row wins. Append /status?format=json to its value.
// No file, no matching row, an unreadable file: none of it is an error — this source just does not
// contribute a URL, and the fetch step reports "no URL" when nothing resolved.
function hangarGatewayUrl(env) {
  const fromModels = hangarModelsGatewayUrl(env);
  if (fromModels) return fromModels;
  const file = hangarEndpointsFile(env);
  if (!file) return null;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  const host = os.hostname().split('.')[0];
  const rows = text.split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map(parseEndpointRow)
    .filter(Boolean)
    .filter((r) => r.scope === host || r.scope === '*');
  const names = str(env && env[GATEWAY_ENDPOINT_ENV]) || HANGAR_ENDPOINTS_DEFAULT;
  const names2 = names === HANGAR_ENDPOINTS_FALLBACK ? [names] : [names, HANGAR_ENDPOINTS_FALLBACK];
  for (const name of names2) {
    for (const scope of [host, '*']) {
      const hit = rows.find((r) => r.scope === scope && r.endpoint === name && r.field === 'URL' && /^https?:\/\//.test(r.value));
      if (hit) return hit.value.replace(/\/+$/, '') + GATEWAY_STATUS_PATH;
    }
  }
  return null;
}

// One http(s) GET, whole body, 5 s timeout, max 1 MiB. Resolves the parsed JSON or rejects with a short reason.
// main() awaits this: the gateway read is the one async step, and --json still prints exactly one line.
function fetchGatewayJson(url) {
  return new Promise((resolve, reject) => {
    let mod;
    try { mod = url.startsWith('https:') ? https : http; } catch (_) { return reject(new Error(`unsupported URL scheme in gateway status_url`)); }
    const req = mod.get(url, { timeout: GATEWAY_TIMEOUT_MS }, (res) => {
      const status = res.statusCode || 0;
      if (status < 200 || status >= 300) {
        res.destroy();
        return reject(new Error(`gateway answered HTTP ${status}`));
      }
      // A mid-body socket reset lands here, not on req: reject once, fail soft, never throw unhandled.
      res.on('error', (e) => reject(new Error(`gateway read failed: ${(e && e.message) || e}`)));
      let body = '';
      let overflow = false;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        // Overflow rejects IMMEDIATELY, then destroys: a bare res.destroy() (the old code) suppressed 'end' and
        // the promise never settled, so the CLI hung with empty stdout instead of degrading to 閘道讀不到：.
        // Rejecting first means the later destroy/error events hit an already-settled promise — harmless — and
        // the socket is freed at once instead of lingering until the request timeout.
        if (body.length > 1024 * 1024 && !overflow) { overflow = true; reject(new Error('gateway body exceeded 1 MiB')); res.destroy(); }
      });
      res.on('end', () => {
        if (overflow) return; // already rejected above
        try {
          resolve(JSON.parse(body));
        } catch (_) {
          reject(new Error('gateway did not answer valid JSON'));
        }
      });
    });
    req.on('timeout', () => { req.destroy(new Error(`gateway read timed out after ${GATEWAY_TIMEOUT_MS} ms`)); });
    req.on('error', (e) => reject(new Error(`gateway read failed: ${(e && e.message) || e}`)));
  });
}

// The hash -> seat map: every source merged in precedence order — each --gateway-map FILE (repeat the flag for
// more), then <state>/local-gateway-map.json, then every LOCAL_GATEWAY_MAP_URL. The first source to set a key
// wins. A source that was asked for but cannot be read (absent --gateway-map file, broken JSON, dead URL) is
// skipped and named in map_errors[]; the one exception is the default state file, which is optional: hosts
// without a map file are the normal case, so its absence is silent while a present-but-broken file is reported.
async function readGatewayMaps(o, env, mapErrors) {
  const stateFile = path.join(gatewayStateDir(o, env), GATEWAY_MAP_NAME);
  const sources = [];
  for (const f of o.gatewayMapFiles) sources.push({ name: f, read: () => JSON.parse(fs.readFileSync(f, 'utf8')) });
  sources.push({ name: stateFile, optional: true, read: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')) });
  for (const url of gatewayMapUrls(env)) {
    sources.push({ name: url, read: () => fetchGatewayJson(url) });
  }
  const map = {};
  for (const src of sources) {
    let doc;
    try {
      doc = await src.read();
    } catch (e) {
      if (src.optional && e && e.code === 'ENOENT') continue; // the default file is absent: the normal case
      mapErrors.push(`${src.name}: ${(e && e.message) || String(e)}`);
      continue;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      mapErrors.push(`${src.name}: not a JSON object`);
      continue;
    }
    for (const [k, v] of Object.entries(doc)) if (str(k) && str(v) && !(k in map)) map[k] = v; // first source wins
  }
  return map;
}

// LOCAL_GATEWAY_MAP_URL: one or more http(s) URLs, comma- or whitespace-separated. Empty/blank -> [].
function gatewayMapUrls(env) {
  const raw = str(env && env[GATEWAY_MAP_URL_ENV]);
  if (!raw) return [];
  return raw.split(/[,\s]+/).filter(Boolean);
}

// The gateway identity id: SHA256("local-llm-gateway/status/v1" + one \0 byte + UTF8(user_id)), first 8 bytes as
// lowercase hex (16 chars). src/status.rs:268,357-362 of the gateway; verified against three real vectors
// (lane:fleet--claude -> 3790e9e147ab5005, lane:autopilot--claude -> f34762a19251cbe2, lane:updater--claude ->
// 1a66d003b1655ae1).
function gatewayIdentityId(userId) {
  return crypto.createHash('sha256')
    .update(Buffer.concat([Buffer.from(GATEWAY_ID_PREFIX, 'utf8'), Buffer.from([0]), Buffer.from(String(userId), 'utf8')]))
    .digest()
    .subarray(0, 8)
    .toString('hex');
}

// The member part of a seat name: the last `/` segment (the fleet-address convention every seat matcher here uses:
// dispatch-board-publish.js ownSeatNames, seat-tps.js seatNames). A seat with no `/` is its own member.
const memberOf = (seat) => {
  const s = String(seat);
  return s.includes('/') ? s.split('/').pop() : s;
};

// The id candidates a board seat could carry at the gateway: "lane:<member>" — the X-Lane identity the local
// dispatch rail sends (the gateway's user_id for an X-Lane identity is "lane:<seat name>"). Seats that are not
// fleet members (`host:<host>`, `(unknown)`, an empty member) contribute no candidates. Bearer identities carry
// the account name as user_id; the id-formula fallback is the lane form only, so a Bearer id matches no seat by
// name and rides on its hash like any unmapped identity.
function laneIdCandidates(seat) {
  const member = memberOf(seat);
  if (!member || seat.startsWith('host:') || seat === '(unknown)') return [];
  return [`lane:${member}`];
}

// One decoded identity -> { seat, gw_* fields, _15m: {present, requests} }. Seat precedence: the merged map, then
// a non-empty label, then the id-formula fallback (laneById: the hash of a board seat's "lane:<member>" -> seat),
// then the hash itself as the seat name. A window absent entirely reads as zero requests; a
// window present keeps whatever numbers it carries (a missing key inside it reads as 0).
function decodeIdentity(id, map, laneById) {
  const w = (name) => {
    const x = id[name];
    return x && typeof x === 'object' ? x : null;
  };
  const w1h = w('window_1h');
  const w15m = w('window_15m');
  const n = (win, k) => (win && num(win[k]) !== null ? num(win[k]) : 0);
  const inflight = num(id.in_flight);
  const idStr = str(id.id);
  const matched = str(map[idStr]) || str(id.label) || (idStr && laneById ? laneById.get(idStr) : null);
  const seat = matched || `未登記身分 ${idStr ? idStr.slice(0, 8) : '(無 id)'}`;
  return {
    seat,
    ...(!matched ? { _unregistered: true } : {}),
    gw_req_1h: n(w1h, 'requests'),
    gw_out_tok_1h: n(w1h, 'output_tokens'),
    gw_in_flight: inflight === null ? 0 : inflight,
    ...(w15m ? { gw_req_15m: n(w15m, 'requests') } : {}),
    _has15m: !!w15m,
    _req15m: w15m ? n(w15m, 'requests') : 0,
  };
}

// The candidate hash -> seat index over the board seats, in seat order (first seat wins on a clash). Built once
// per merge; decodeIdentity then resolves a gateway id in O(1).
function laneIndex(seatSeats) {
  const laneById = new Map();
  for (const seat of seatSeats) {
    for (const cand of laneIdCandidates(seat)) {
      const h = gatewayIdentityId(cand);
      if (!laneById.has(h)) laneById.set(h, seat);
    }
  }
  return laneById;
}

// Board seats + gateway identities -> merged rows with gw_* fields, plus the mismatch list.
// A board seat with no gateway identity gets zeroes (the gateway saw no traffic for it); a gateway-only seat
// joins with running_local 0. Mismatch: a seat with running_local > 0 whose gateway 15m window — or the 1h
// window when the gateway reports no 15m — shows 0 requests.
function mergeGateway(boardSeats, identities, map, laneById) {
  const bySeat = new Map();
  for (const s of boardSeats) bySeat.set(s.seat, { ...s });
  const gw = new Map();
  const unregistered = new Map();
  // A map or label names a lane as `lane:<member>`; the board keys seats by full address. Join them on member.
  const byMember = new Map();
  for (const s of boardSeats) { const m = /\/([^/]+)$/.exec(s.seat); if (m) byMember.set(m[1], s.seat); }
  for (const id of identities) {
    const d = decodeIdentity(id, map, laneById);
    if (d._unregistered) {
      const prev = unregistered.get(d.seat) || { label: d.seat, gw_req_1h: 0, gw_out_tok_1h: 0, gw_in_flight: 0 };
      prev.gw_req_1h += d.gw_req_1h;
      prev.gw_out_tok_1h += d.gw_out_tok_1h;
      prev.gw_in_flight += d.gw_in_flight;
      unregistered.set(d.seat, prev);
      continue;
    }
    const lane = /^lane:(.+)$/.exec(d.seat);
    if (lane && byMember.has(lane[1])) d.seat = byMember.get(lane[1]);
    // Several identities can resolve to one seat (an X-Lane identity plus a mapped Bearer key, or two mapped
    // keys for one seat). Overwriting would drop the earlier identity's counts and can fabricate a 不一致
    // mismatch; accumulate instead.
    const prev = gw.get(d.seat);
    if (prev) {
      prev.gw_req_1h += d.gw_req_1h;
      prev.gw_out_tok_1h += d.gw_out_tok_1h;
      prev.gw_in_flight += d.gw_in_flight;
      if (d._has15m) {
        if (!prev._has15m) { prev._has15m = true; prev.gw_req_15m = 0; prev._req15m = 0; }
        prev.gw_req_15m += d.gw_req_15m;
        prev._req15m += d._req15m;
      }
    } else {
      gw.set(d.seat, d);
    }
    if (!bySeat.has(d.seat)) {
      bySeat.set(d.seat, { seat: d.seat, running_local: 0, handed_in_today: 0, refills_today: 0 });
    }
  }
  for (const s of bySeat.values()) {
    const d = gw.get(s.seat);
    s.gw_req_1h = d ? d.gw_req_1h : 0;
    s.gw_out_tok_1h = d ? d.gw_out_tok_1h : 0;
    s.gw_in_flight = d ? d.gw_in_flight : 0;
    if (d && d._has15m) s.gw_req_15m = d.gw_req_15m;
  }
  const seats = [...bySeat.values()].sort((a, b) => (a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0));
  const mismatches = [];
  for (const s of seats) {
    if (!(s.running_local > 0)) continue;
    const d = gw.get(s.seat);
    if (!d) continue; // no gateway identity for this seat: nothing to contradict the board
    const window = d._has15m ? '15m' : '1h';
    const requests = d._has15m ? d._req15m : d.gw_req_1h;
    if (requests === 0) mismatches.push({ seat: s.seat, running_local: s.running_local, gw_requests: 0, window });
  }
  return { seats, mismatches, unregistered: [...unregistered.values()] };
}

// backends[] -> { totalInUse, groups: [{label, used, cap}], other: [{name, used}] } by name token.
function groupBackends(backends) {
  const groups = BACKEND_GROUPS.map((g) => ({ label: g.label, cap: g.cap, used: 0 }));
  const other = [];
  let totalInUse = 0;
  for (const b of backends) {
    const used = num(b.in_use);
    if (used === null) continue;
    totalInUse += used;
    // The live gateway names a backend by id (and model); fixtures and older builds use name.
    const label = str(b.name) || str(b.id) || '(unknown)';
    const key = `${label} ${str(b.model) || ''}`.toLowerCase();
    const gi = BACKEND_GROUPS.findIndex((g) => g.tokens.some((t) => key.includes(t)));
    if (gi === -1) other.push({ name: label, used });
    else groups[gi].used += used;
  }
  return { totalInUse, groups, other };
}

// The gateway line above the table: `本機引擎在途 X / 92（glm X/14、27b X/14、Qwen4 A3B X/64）`, uncategorisable
// backends appended as `其他 N（name N、…）`. X is the sum of every backend's in_use, categorized or not.
function gatewayLine(grouped) {
  const parts = grouped.groups.map((g) => `${g.label} ${g.used}/${g.cap}`);
  if (grouped.other.length) {
    const n = grouped.other.reduce((a, b) => a + b.used, 0);
    parts.push(`其他 ${n}（${grouped.other.map((o) => `${o.name} ${o.used}`).join('、')}）`);
  }
  return `本機引擎在途 ${grouped.totalInUse} / ${GATEWAY_CAP}（${parts.join('、')}）`;
}

const mismatchLine = (m) => `⚠ 不一致：${m.seat} 看板 ${m.running_local} 路、閘道 ${m.gw_requests} 請求`;

// Full gateway read: resolve URL -> fetch+parse -> decode. Never throws; every failure is { ok: false, error }.
async function readGateway(o, env) {
  const { url, source } = resolveGatewayUrl(o, env);
  if (!url) return { ok: false, url_source: null, error: 'no status URL: LOCAL_GATEWAY_STATUS_URL unset, no status_url in local-gateway.json, no hangar local-endpoints.tsv' };
  let doc;
  try {
    doc = await fetchGatewayJson(url);
  } catch (e) {
    return { ok: false, url_source: source, error: (e && e.message) || String(e) };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, url_source: source, error: 'gateway JSON is not an object' };
  const backends = (Array.isArray(doc.backends) ? doc.backends : []).filter((b) => b && typeof b === 'object');
  const identities = (Array.isArray(doc.identities) ? doc.identities : []).filter((x) => x && typeof x === 'object' && str(x.id));
  const mapErrors = [];
  const map = await readGatewayMaps(o, env, mapErrors);
  const grouped = groupBackends(backends);
  return {
    ok: true, url_source: source, backends, identities, map, map_errors: mapErrors, grouped,
    total_in_use: grouped.totalInUse, cap: GATEWAY_CAP,
  };
}

// ---- output ----------------------------------------------------------------------------------------------
const COLS = [
  ['seat', (s) => s.seat],
  ['running_local', (s) => String(s.running_local)],
  ['handed_in_today', (s) => String(s.handed_in_today)],
  ['refills_today', (s) => String(s.refills_today)],
];
// Added columns, in order, only while at least one row carries the field (gw_req_15m exists only when the
// gateway reported window_15m). Missing fields render as '-', never as a renamed or dropped old column.
const GW_COLS = [
  ['gw_req_1h', (s) => (s.gw_req_1h === undefined ? '-' : String(s.gw_req_1h))],
  ['gw_out_tok_1h', (s) => (s.gw_out_tok_1h === undefined ? '-' : String(s.gw_out_tok_1h))],
  ['gw_in_flight', (s) => (s.gw_in_flight === undefined ? '-' : String(s.gw_in_flight))],
  ['gw_req_15m', (s) => (s.gw_req_15m === undefined ? '-' : String(s.gw_req_15m))],
];

// A fixed-width table: the seat column left-aligned, the counts right-aligned, the fleet-used line as the
// LAST line when --fleet is on (otherwise TOTAL is the last row). `head` is the array of pre-table blocks:
// each entry is one line or a multi-line block (mismatch + gateway lines), printed in order, then a blank
// line, then the table — so the summary stays the first line of the old layout and the mismatch/gateway
// block sits above it. The last line stays the last line.
function renderTable(board, head, used, cols) {
  const columns = cols || COLS;
  const all = [...board.seats, board.total];
  const widths = columns.map(([name], i) => Math.max(name.length, ...all.map((s) => String(columns[i][1](s)).length)));
  const line = (cells) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ').trimEnd();
  const rows = [line(columns.map(([n]) => n)), line(widths.map((w) => '-'.repeat(w))),
    ...board.seats.map((s) => line(columns.map(([, f]) => f(s)))), line(columns.map(([, f]) => f(board.total)))];
  const pre = [];
  for (const block of head || []) {
    if (block === null || block === undefined) continue;
    pre.push(...String(block).split('\n'));
  }
  if (pre.length) pre.push('');
  return pre.concat(rows).concat(used !== undefined ? [usedLine(used)] : []).join('\n') + '\n';
}

// Columns to print: the fixed four, plus the gw_* columns any row actually carries (gateway read ok).
function activeCols(seats) {
  const cols = COLS.slice();
  for (const c of GW_COLS) if (seats.some((s) => s[c[0]] !== undefined)) cols.push(c);
  return cols;
}

async function main(argv, env) {
  let o;
  try { o = parseArgs(argv); } catch (e) { usage(); process.stderr.write(`local-dispatch-board: ${e.message}\n`); return 2; }
  const pinned = env.LOCAL_BOARD_NOW !== undefined && /^\d+$/.test(String(env.LOCAL_BOARD_NOW)) ? Number(env.LOCAL_BOARD_NOW) : null;
  const now = pinned !== null ? pinned : Math.floor(Date.now() / 1000);
  const dateStart = o.date !== null
    ? Math.floor(Date.parse(`${o.date}T00:00:00Z`) / 1000)
    : Math.floor(now / DAY_SECS) * DAY_SECS;
  if (!Number.isFinite(dateStart)) { usage(); process.stderr.write('local-dispatch-board: --date is not a real date\n'); return 2; }
  const warn = (msg) => { try { fs.writeSync(2, `local-dispatch-board: warn: ${msg}\n`); } catch (_) { /* nothing left */ } };
  const { rows, skippedLines, skippedFiles } = readRows(planFiles(o, dateStart), warn);
  const { seats, total } = buildBoard(o, now, dateStart, rows);
  const date = o.date !== null ? o.date : new Date(dateStart * 1000).toISOString().slice(0, 10);
  // Gateway read: always attempted, never fatal. On failure the board prints unchanged under one reason line.
  // When the read fails, seats pass through untouched. `total` stays the PRE-merge sum (it is what the fleet
  // mutants below flip to), so the merged total is recomputed separately.
  const gw = await readGateway(o, env);
  let merged = null;
  if (o.fleet) {
    const read = readFleet(env);
    if (!read.ok && read.notConfigured) {
      // Never a silently empty board: relay the CLI's own line and exit 3.
      try { fs.writeSync(2, `${read.message}\n`); } catch (_) { /* nothing left */ }
      return 3;
    }
    if (!read.ok) warn(read.message);
    else {
      const fleetRows = read.rows.map(decodeFleetRow).filter((r) => r !== null);
      if (fleetRows.length === 0) {
        try { fs.writeSync(2, 'fleet 上尚無席位發佈 seat.local_dispatch\n'); } catch (_) { /* nothing left */ }
      }
      merged = mergeFleet(seats, fleetRows);
    }
  }
  // The gateway merge runs AFTER the fleet merge (fleet-gateway-merge-order): a remote fleet seat is already a
  // board row when the gateway merge looks at it, so its lane:<member> identity resolves through laneIndex
  // instead of riding on as an orphaned hash row, and mergeGateway never inserts a zero-count copy of a remote
  // seat whose real fleet counts mergeFleet would then drop (local rows win over prev only when prev is absent).
  let outSeats = merged ? merged.seats : seats;
  let mismatches = [];
  let unregistered = [];
  let gwLine = null;
  if (gw.ok) {
    const mergedGw = mergeGateway(outSeats, gw.identities, gw.map, laneIndex(outSeats.map((s) => s.seat)));
    outSeats = mergedGw.seats;
    mismatches = mergedGw.mismatches;
    unregistered = mergedGw.unregistered;
    gwLine = gatewayLine(gw.grouped);
  }
  // The printed rows: after both merges.
  const tableSeats = outSeats;
  // `total` stays the PRE-merge sum from buildBoard — `total: merged ? merged.total : total` is the anchor
  // hooks/tests/dispatch-board-fleet.test.sh mutates for its negative controls (a pre-merge total must
  // disagree with the rows on screen), and the gateway columns are summed onto it in place below.
  if (gw.ok) {
    const sumSeat = (key) => tableSeats.reduce((n, s) => n + (s[key] || 0), 0);
    total.gw_req_1h = sumSeat('gw_req_1h');
    total.gw_out_tok_1h = sumSeat('gw_out_tok_1h');
    total.gw_in_flight = sumSeat('gw_in_flight');
    if (tableSeats.some((s) => s.gw_req_15m !== undefined)) total.gw_req_15m = sumSeat('gw_req_15m');
    // fleet-gateway-total-missing: with --fleet the printed rows are merged.seats, so merged.total must carry
    // the same gw_* sums — `total` keeps its pre-merge-anchor role for the fleet negative controls.
    if (merged) {
      merged.total.gw_req_1h = total.gw_req_1h;
      merged.total.gw_out_tok_1h = total.gw_out_tok_1h;
      merged.total.gw_in_flight = total.gw_in_flight;
      if (total.gw_req_15m !== undefined) merged.total.gw_req_15m = total.gw_req_15m;
    }
  }
  if (o.json) {
    // --fleet prints the merged rows, so the TOTAL row and the JSON total must be the merged sums too
    // (grok g2 fleet-total-stale: the pre-merge total disagreed with the rows on screen).
    const outTotal = merged ? merged.total : total;
    const gatewayOut = gw.ok
      ? { ok: true, url_source: gw.url_source, backends: gw.backends, total_in_use: gw.total_in_use, cap: gw.cap, map_errors: gw.map_errors }
      : { ok: false, url_source: gw.url_source, error: gw.error };
    process.stdout.write(`${JSON.stringify({
      schema: SCHEMA, date, generated_at: new Date(now * 1000).toISOString(), now,
      stale_mins: o.staleMins, refill_secs: o.refillSecs, sources: rows.length, seats: tableSeats, total: outTotal,
      skipped_lines: skippedLines, skipped_files: skippedFiles,
      ...(merged ? { fleet_local_used: merged.fleetUsed, fleet_lanes_max: FLEET_LANES_MAX } : {}),
      gateway: gatewayOut,
      mismatches, unregistered,
    })}\n`);
    return 0;
  }
  const summary = `# ${tableSeats.length} seat(s); ${rows.length} row(s) read; ${skippedLines} line(s) skipped`;
  // Plain output. The old layout is unchanged: summary line first, blank line, table, (fleet line last when
  // --fleet). Above it, only when there is something to say: mismatch lines first (the very first line of the
  // output when any), then the gateway line (read ok) or the reason line (read failed).
  const head = [];
  if (mismatches.length) head.push(...mismatches.map(mismatchLine));
  head.push(gw.ok ? gwLine : `閘道讀不到：${gw.error}`);
  // Map-source problems are recorded in --json gateway.map_errors[] and surface in plain output as one warn
  // line on stderr — never a stdout line, so the layout contract (reason/gateway line first, table last) holds.
  if (gw.ok && gw.map_errors.length) warn(`gateway map source(s) unreadable: ${gw.map_errors.join('; ')}`);
  process.stdout.write(renderTable({ seats: tableSeats, total: merged ? merged.total : total },
    [head.join('\n'), summary], merged ? merged.fleetUsed : undefined, activeCols(tableSeats)));
  if (unregistered.length) {
    process.stdout.write(`未登記身分 ${unregistered.length} 列（對照表缺列）：\n`);
    for (const u of unregistered) process.stdout.write(`  ${u.label}  gw_req_1h ${u.gw_req_1h}  gw_out_tok_1h ${u.gw_out_tok_1h}  gw_in_flight ${u.gw_in_flight}\n`);
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2), process.env).then((code) => { process.exitCode = code; }, (e) => {
    process.stderr.write(`local-dispatch-board: ${((e && e.message) || e)}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  SCHEMA, isLocalRow, lastWins, buildBoard, seatOf, ledgerName, main, planFiles, readRows, decodeFleetRow, mergeFleet,
  usedLine, readFleet, fleetBin, FLEET_METRIC, FLEET_LANES_MAX, DEFAULT_STALE_MINS, DEFAULT_REFILL_SECS,
  resolveGatewayUrl, readGatewayMaps, gatewayMapUrls, decodeIdentity, mergeGateway, groupBackends, gatewayLine, readGateway,
  hangarGatewayUrl, hangarEndpointsFile, parseEndpointRow, hangarModelsGatewayUrl, hangarModelsFile,
  fetchGatewayJson, mismatchLine, activeCols, gatewayIdentityId, memberOf, laneIdCandidates, laneIndex,
  GATEWAY_ENV_URL, GATEWAY_CONFIG_NAME, GATEWAY_MAP_NAME, GATEWAY_MAP_URL_ENV, GATEWAY_ID_PREFIX,
  HANGAR_ENDPOINTS_ENV, GATEWAY_ENDPOINT_ENV, HANGAR_MODELS_ENV,
  GATEWAY_TIMEOUT_MS, GATEWAY_CAP, BACKEND_GROUPS,
};