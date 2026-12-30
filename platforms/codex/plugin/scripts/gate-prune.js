#!/usr/bin/env node
'use strict';
// gate-prune.js — 14-day gate readout with automatic prune: disable, and open one delete-code ticket per hit gate.
//
// Usage: node scripts/gate-prune.js [--dry-run] [--registry <file>] [--events <file>] [--tp-file <file>]
//                                    [--now <ISO>] [--fleet-bin <bin>] [--state-dir <dir>] [--import-repo <path>]...
//   --dry-run    compute and report everything, but never rewrite the registry, open a ticket or write the opened ledger
//   --registry   gates-registry.tsv; default <repo>/hooks/gates-registry.tsv (lane greg-a1 format)
//   --events     gate event log; default ${XDG_STATE_HOME:-~/.local/state}/autopilot/gate-events.jsonl
//   --tp-file    verified-block record <gate>TAB<incident>TAB<at>; default <state-dir>/gate-prune-tp.tsv (missing -> tp=0)
//   --now        ISO instant the 14-day window ends at (tests pin it); default now
//   --fleet-bin  fleet binary name/path for ticket creation (tests point it at a fake)
//   --state-dir  directory for the opened ledger, the default tp file and the daily log
//   --import-repo  append new IDs from <path>/docs/gates-registry.md (repeatable)
//
// Registry: tab-separated, header row id<TAB>owner_repo<TAB>incident<TAB>added_at<TAB>expires<TAB>enabled<TAB>hard_exempt.
// Events: one JSON object per line {"at","gate","seat","result","ms","tool","digest"}; result allow|deny|warn|skipped_*|inner_timeout|chain_abort
// (a wrapper stage was cut; "stage" names it, counted as neither a block nor an allow).
// Only rows inside the 14-day window ending at --now count.
//
// The three depth0-delegate-gate rule classes (hooks/depth0-delegate-gate.js) write their deny/warn/allow
// rows to gate-class-events.jsonl beside the main event file (plus its rotated .1); this script reads the
// three classes from THERE, every other gate from the main file. Their `rewritten` also differs: split by
// seat first (other seats' rows never consume the lookahead) and the allow must land within 10 minutes of
// the deny. Every other gate keeps the plain next-5-rows algorithm unchanged.
//
// Expiry-day renewal (depth0-tmux-server and depth0-recursive-delete only): the general tp/friction/cbr
// prune does not apply. Once today (local date) reaches the class's EFFECTIVE expiry — the later of the
// registry `expires` and the class's renewal date in <state-dir>/gate-renewals.tsv (hooks/_shared/
// gate-registry.js owns that computation) — past-14-day true_blocks > 0 appends a renewal row
// `<id>\t<today+14>` to gate-renewals.tsv (the hook picks it up; the registry file itself is never touched),
// while true_blocks = 0 opens ONE delete ticket per the already-opened ledger and leaves the registry row as
// is (expiry alone retires the class). Before the effective expiry nothing happens; --dry-run reports the
// would-be renewal date without writing.
//
// Per gate (from its events):
//   blocks        count of result=deny.
//   rewritten     denies that are rewrites-and-resend: within the next 5 event rows of the SAME
//                 seat, one with the same tool and result=allow (the same count as friction).
//   true_blocks   blocks - rewritten: denies that were not a rewrite-and-resend.
//   friction      same count as rewritten; friction_rate = friction / blocks (blocks=0 -> 0).
//   tp            verified blocks: the gate's registry incident (non-empty) has a row in the --tp-file inside the window.
//                 No file -> 0.
//   cost_min      sum(ms)/60000 + friction × RESEND_MIN (resend-time折算).
//   cbr           cost_min / (tp × BLOCK_MIN); tp=0 -> Infinity.
//
// Prune after 14 days from the later of added_at and the first event (missing either means observing); never hard_exempt: tp=0 OR friction_rate > FRICTION_MAX OR cbr > CBR_MAX disables the gate
// (enabled -> 0, other columns and the header preserved; a .bak.<epoch> copy is written before the first rewrite of a
// run) and opens one delete-code ticket per gate at its configured owner_repo seat. The two renewable depth0
// classes are exempt from this prune (expiry-day renewal above). Resolve the seat from
// AUTOPILOT_GATE_OWNER_SEATS (JSON object mapping owner repositories to full seat addresses), else from
// ~/.autopilot/config.json gate_prune.owner_seats; if neither maps the owner, report owner_unresolved. The ticket is `fleet task create "<title>" --to "<seat>"` with the
// readings body on stdin; --dry-run prints the command instead of running it. A gate already recorded in
// <state-dir>/gate-prune-opened.tsv is never re-ticketed: the ledger's ticket id IS the gate's original task, and
// PM ruling 01MB00HT0CS4ETQY28QCA86QNG (stopgap B) records a repeat run on it with ONE
// `fleet task progress <id> running "[run-record] ..."` record instead of opening a child task (a failed
// progress write surfaces as an error, never falling back to createTicket). Only a gate with no prior ticket
// in the ledger gets a fresh ticket, with one reason line on stderr.
//
// Output: one JSON object on stdout {window_days, now, per_gate[], disabled[], opened[], errors[]} plus one PM-readout
// line appended to <state-dir>/gate-prune-daily.log:
//   gate-daily <YYYY-MM-DD> seat=<各席彙總>：耗時 <分> 分 / 真攔截 <n>；停用 <k> 支：<id,...>；開單 <單號,...>
//   各席彙總 groups in-window events by seat: seat=<events>,<ms-sum>（gate=<g>,<ms-sum>; …）, comma-joined, in file order.
//   耗時 sums the MAIN event file's rows only: the class files never rotate, so their rows stay out of
//   the total (they remain in each class's own cost_min and in the seat= breakdown).
//
// Exit: 0 = ok (nothing to disable is not an error); 2 = usage / unreadable or malformed registry or events;
//       3 = registry or daily-log write failed, or ticket creation failed (dry-run prints, never fails on it).
// Contract: this header; test scripts/gate-prune.test.js. Timer: scripts/gate-prune-install.sh (systemd user, 00:15 UTC).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
// Walk up from this file so a mutated copy for negative controls (written into a test sandbox one
// level below scripts/) still resolves the shared module in the repo it belongs to.
const GATE_REGISTRY_LIB = (() => {
  for (let dir = __dirname; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'hooks', '_shared', 'gate-registry.js');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return '../hooks/_shared/gate-registry.js';
  }
})();
const { readRenewals, effectiveExpiry, renewalsFile, localDay, plusDays } = require(GATE_REGISTRY_LIB);

// --- constants (tuning knobs live here, not in code) ---
const WINDOW_DAYS = 14;          // readout window
const FRICTION_LOOKAHEAD = 5;    // events after a deny in which a rewrite-and-resend allow must appear
const RESEND_MIN = 1;            // minutes折算 per friction event
const BLOCK_MIN = 30;            // minutes one verified block saves, the cbr denominator
const FRICTION_MAX = 0.5;        // disable above this friction_rate
const CBR_MAX = 1;               // disable above this cbr
const DEFAULT_FLEET_BIN = 'fleet';
// The depth0-delegate-gate rule categories (hooks/depth0-delegate-gate.js): each expires and is
// pruned independently; the depth0-delegate-gate row itself is only a hard_exempt carrier.
const DEPTH0_CATEGORIES = ['depth0-secret-print', 'depth0-tmux-server', 'depth0-recursive-delete'];
// The three classes read their deny/warn/allow rows from their own event file beside the main one
// (hooks/depth0-delegate-gate.js writes it), plus that file's rotated .1.
const CLASS_EVENTS_BASENAME = 'gate-class-events.jsonl';
// Rewritten for the three classes: the allow must follow the deny within 10 minutes ...
const CLASS_REWRITE_WINDOW_MS = 10 * 60 * 1000;
// ... and (mutation anchor for the negative control) the 5-row lookahead runs PER SEAT: other
// seats' rows never consume a deny's window. false falls back to the plain global-row lookahead.
const CLASS_REWRITE_BY_SEAT = true;
// Expiry-day renewal applies to exactly these two classes (secret-print never expires).
const RENEWABLE_CATEGORIES = new Set(['depth0-tmux-server', 'depth0-recursive-delete']);
const RENEWAL_DAYS = 14;        // a renewal day pushes the effective expiry this many days ahead

// XDG_STATE_HOME is already the state root; the autopilot files live in autopilot/ under it (same resolution as
// claude-account.js), and an absolute XDG_STATE_HOME points at the autopilot dir's parent directly.
function stateDir(opts) {
  if (opts.stateDir) return opts.stateDir;
  const xdg = process.env.XDG_STATE_HOME;
  const root = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.local', 'state');
  return path.join(root, 'autopilot');
}

function fmtNum(n) {
  if (!Number.isFinite(n)) return n === Infinity ? 'Infinity' : String(n);
  const r = Math.round(n * 100) / 100;
  return String(r);
}

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    registry: path.join(__dirname, '..', 'hooks', 'gates-registry.tsv'),
    events: null,
    tpFile: null,
    now: null,
    fleetBin: DEFAULT_FLEET_BIN,
    stateDir: null,
    importRepos: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) { process.stderr.write(`gate-prune: ${a} needs a value\n`); process.exit(2); }
      return argv[++i];
    };
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--registry') opts.registry = need();
    else if (a === '--events') opts.events = need();
    else if (a === '--tp-file') opts.tpFile = need();
    else if (a === '--now') opts.now = need();
    else if (a === '--fleet-bin') opts.fleetBin = need();
    else if (a === '--state-dir') opts.stateDir = need();
    else if (a === '--import-repo') opts.importRepos.push(need());
    else { process.stderr.write(`gate-prune: unknown arg: ${a}\n`); process.exit(2); }
  }
  return opts;
}

// --- registry ---
// Returns { header: [cols], entries: [{ cols, id, ownerRepo, incident, enabled, hardExempt, lineNo }] }.
function readRegistry(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { process.stderr.write(`gate-prune: cannot read registry ${file}: ${e.message}\n`); process.exit(2); }
  const lines = text.split('\n');
  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) {
    process.stderr.write(`gate-prune: registry ${file} is empty (expected a header row)\n`); process.exit(2);
  }
  const header = lines[0].split('\t');
  const idx = { id: header.indexOf('id'), owner_repo: header.indexOf('owner_repo'), incident: header.indexOf('incident'), enabled: header.indexOf('enabled'), hard_exempt: header.indexOf('hard_exempt') };
  for (const [k, v] of Object.entries(idx)) {
    if (v < 0) { process.stderr.write(`gate-prune: registry ${file} header lacks column ${k}: ${lines[0]}\n`); process.exit(2); }
  }
  // Keep the file's exact lines (including any trailing empty one): a rewrite joins with '\n' and must be byte-stable
  // for rows nobody touched.
  const entries = [];
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '') continue;
    const cols = lines[i].split('\t');
    const id = cols[idx.id] || '';
    if (!id) { process.stderr.write(`gate-prune: registry ${file} line ${i + 1} has no id\n`); process.exit(2); }
    entries.push({
      cols,
      id,
      ownerRepo: cols[idx.owner_repo] || '',
      incident: cols[idx.incident] || '',
      addedAt: cols[header.indexOf('added_at')] || '',
      expires: cols[header.indexOf('expires')] || '',
      enabled: cols[idx.enabled] || '',
      hardExempt: cols[idx.hard_exempt] === '1',
      lineNo: i, // 0-based index into `lines`
    });
  }
  return { header, entries, lines };
}

// Import by column name so Markdown and central registry column order can differ.
function importRows(registry, repos) {
  const ids = new Set(registry.entries.map((entry) => entry.id));
  const imported = [];
  for (const repo of repos) {
    const file = path.join(repo, 'docs', 'gates-registry.md');
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (e) { process.stderr.write(`gate-prune: cannot read import ${file}: ${e.message}\n`); process.exit(2); }
    const rows = text.split(/\r?\n/).filter((line) => /^\s*\|/.test(line)).map((line) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()));
    let header = null;
    for (const row of rows) {
      if (row.includes('id') && row.includes('incident')) { header = row; continue; }
      if (!header || row.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
      const id = row[header.indexOf('id')];
      if (!id || ids.has(id)) continue;
      const cols = registry.header.map((name) => {
        const index = header.indexOf(name);
        return index < 0 ? '' : (row[index] || '');
      });
      const ownerIndex = registry.header.indexOf('owner_repo');
      if (!cols[ownerIndex]) cols[ownerIndex] = path.basename(path.resolve(repo));
      imported.push(cols.join('\t'));
      ids.add(id);
    }
  }
  return imported;
}

// --- events ---
// Returns { rows: [{at, gate, seat, result, ms, tool, lineNo}], skipped } — only rows with a parseable ISO `at`
// inside the window count; anything malformed is counted in `skipped` and dropped (a corrupt line never fails the run).
function readEvents(file, cutoffMs, nowMs) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch { return { rows: [], skipped: 0, earliest: null }; } // missing log = quiet window, like gate-deny-summary
  const rows = [];
  let skipped = 0;
  let earliest = null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { skipped++; continue; }
    if (!e || typeof e !== 'object') { skipped++; continue; }
    const t = Date.parse(e.at);
    if (!Number.isFinite(t)) { skipped++; continue; }
    if (t <= nowMs && (earliest === null || t < earliest)) earliest = t;
    if (t < cutoffMs || t > nowMs) continue; // outside the window
    rows.push({ at: e.at, gate: e.gate || '', seat: e.seat || '', result: e.result || '', ms: Number(e.ms) || 0, tool: e.tool || '', lineNo: i });
  }
  rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.lineNo - b.lineNo);
  return { rows, skipped, earliest };
}

// --- tp file ---
// gate TAB incident TAB at; count matching gate and incident within the window.
function readTp(file, cutoffMs, nowMs) {
  const counts = new Map(); // gate -> count of in-window rows whose incident matches that gate
  if (!file) return counts;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch { return counts; } // no file -> tp=0, per contract
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length < 3) continue;
    const [gate, incident, at] = cols;
    const t = Date.parse(at);
    if (!Number.isFinite(t)) continue;
    if (t < cutoffMs || t > nowMs) continue;
    if (!counts.has(gate)) counts.set(gate, new Map());
    const incidents = counts.get(gate);
    incidents.set(incident, (incidents.get(incident) || 0) + 1);
  }
  return counts;
}

// --- per-gate readings ---
function analyzeGate(ev, gate, perSeat = false) {
  const rows = ev.filter((e) => e.gate === gate);
  // Plain gates: "deny 之後同 seat、同 tool 在 5 筆事件內出現 allow" counts the next 5 EVENT rows of
  // the same gate regardless of result (warn / skipped rows consume the window); an allow 6+ rows
  // after the deny never counts.
  // The three depth0 classes (perSeat): split by seat FIRST — other seats' rows never consume a
  // deny's window — and the allow must also land within 10 minutes of the deny.
  const blocks = rows.filter((e) => e.result === 'deny').length;
  let friction = 0;
  const lists = perSeat && CLASS_REWRITE_BY_SEAT
    ? (() => {
      const bySeat = new Map();
      for (const e of rows) {
        if (!bySeat.has(e.seat)) bySeat.set(e.seat, []);
        bySeat.get(e.seat).push(e);
      }
      return [...bySeat.values()];
    })()
    : [rows];
  for (const list of lists) {
    list.forEach((e, i) => {
      if (e.result !== 'deny') return;
      for (let j = i + 1; j < Math.min(i + 1 + FRICTION_LOOKAHEAD, list.length); j++) {
        const n = list[j];
        if (n.seat === e.seat && n.tool === e.tool && n.result === 'allow') {
          if (!perSeat || Date.parse(n.at) - Date.parse(e.at) <= CLASS_REWRITE_WINDOW_MS) friction++;
          break;
        }
      }
    });
  }
  const msSum = rows.reduce((s, e) => s + e.ms, 0);
  const frictionRate = blocks === 0 ? 0 : friction / blocks;
  return { rows, blocks, friction, frictionRate, msSum };
}

function lookupOwnerSeat(seats, ownerRepo, fullSeat) {
  return seats && typeof seats === 'object' && !Array.isArray(seats) && Object.hasOwn(seats, ownerRepo)
    ? fullSeat(seats[ownerRepo]) : null;
}

function ownerSeat(ownerRepo, fleetBin) {
  if (!ownerRepo) return null;
  const fullSeat = (value) => typeof value === 'string' && /^[^/\s]+\/[^/\s]+\/[^/\s]+$/.test(value) ? value : null;
  if (process.env.AUTOPILOT_GATE_OWNER_SEATS) {
    try {
      const envSeat = lookupOwnerSeat(JSON.parse(process.env.AUTOPILOT_GATE_OWNER_SEATS), ownerRepo, fullSeat);
      if (envSeat) return envSeat;
    } catch { /* malformed env mapping falls through to config */ }
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.autopilot', 'config.json'), 'utf8'));
    const seats = cfg && typeof cfg === 'object' && cfg.gate_prune && cfg.gate_prune.owner_seats;
    return lookupOwnerSeat(seats, ownerRepo, fullSeat);
  } catch { return null; }
}

function ticketTitle(g, r) {
  return `刪除 gate ${g.id}（14 天 tp=${r.tp} friction=${fmtNum(r.frictionRate)} cbr=${fmtNum(r.cbr)}）`;
}

function ticketBody(g, r) {
  const why = [];
  if (r.tp === 0) why.push('tp=0（14 天無已驗證攔截）');
  if (r.frictionRate > FRICTION_MAX) why.push(`friction=${fmtNum(r.frictionRate)} > ${FRICTION_MAX}`);
  if (r.cbr > CBR_MAX) why.push(`cbr=${fmtNum(r.cbr)} > ${CBR_MAX}`);
  return [
    `自動刪碼單（gate-prune 每日排程，${new Date(r.nowMs).toISOString().slice(0, 10)}）。`,
    `讀數（14 天窗）：blocks=${r.blocks} friction=${r.friction}（rate ${fmtNum(r.frictionRate)}） tp=${r.tp} cost_min=${fmtNum(r.costMin)} cbr=${fmtNum(r.cbr)}`,
    `條件：${why.join('；')}`,
    `註冊表：${g.ownerRepo}；incident：${g.incident || '（無）'}；enabled 已改 0。`,
    '請做：刪掛點及程式、跑既有回歸。',
  ].join('\n');
}

// Expiry-day ticket for a renewable depth0 class whose 14 days held no true block: the registry row
// stays untouched (the expiry alone retires the class), so the ask is narrower than a code delete.
function expiryTicketTitle(g) {
  return `gate ${g.id} 到期：14 天無真攔截，已停判（只刪這一類）`;
}

function expiryTicketBody(g, nowMs) {
  return [
    `自動刪碼單（gate-prune 每日排程，${new Date(nowMs).toISOString().slice(0, 10)}）。`,
    `這台主機過去 14 天沒有真攔截，${g.id} 已到期停判（登記表未動，到期即不判）。`,
    '刪之前先查其他主機的次數；只刪這一類的判斷，整支 hook 和另外兩類要留著。',
  ].join('\n');
}

// Runs `fleet task create "<title>" --to "<seat>"` with the body on stdin; returns the new task id, or null on failure.
function createTicket(opts, title, body, seat) {
  const r = spawnSync(opts.fleetBin, ['task', 'create', title, '--to', seat], { input: body, encoding: 'utf8', timeout: 20000 });
  if (r.error || r.status !== 0) return { ok: false, detail: r.error ? r.error.message : `fleet exited ${r.status}: ${(r.stderr || '').trim().slice(0, 200)}` };
  const m = (r.stdout || '').match(/\b[0-9A-Z]{26}\b/) || (r.stdout || '').match(/\b[0-9A-Za-z]{20,}\b/);
  if (!m) return { ok: false, detail: `no task id in fleet output: ${(r.stdout || '').trim().slice(0, 120)}` };
  return { ok: true, id: m[0] };
}

// The opened ledger <state-dir>/gate-prune-opened.tsv: `<gate>\t<ticket id>\t<ISO>` per row. Returns a
// gate -> ticket-id Map so the ticket loop both sees already-opened gates and finds the gate's original
// task to record a repeat run on (PM ruling 01MB00HT0CS4ETQY28QCA86QNG). A row without a ticket id maps
// to '' (treated as no prior ticket).
function readOpened(file) {
  const byGate = new Map();
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return byGate; }
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (!cols[0]) continue;
    byGate.set(cols[0], (cols[1] || '').trim());
  }
  return byGate;
}

function appendDailyLog(file, line) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line + '\n');
    return true;
  } catch (e) {
    process.stderr.write(`gate-prune: cannot append daily log ${file}: ${e.message}\n`);
    return false;
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const nowMs = opts.now ? Date.parse(opts.now) : Date.now();
  if (!Number.isFinite(nowMs)) { process.stderr.write(`gate-prune: --now is not a parseable instant: ${opts.now}\n`); process.exit(2); }
  const sd = stateDir(opts);
  const eventsFile = opts.events || path.join(sd, 'gate-events.jsonl');
  const tpFile = opts.tpFile === null ? path.join(sd, 'gate-prune-tp.tsv') : opts.tpFile;
  const cutoffMs = nowMs - WINDOW_DAYS * 86400000;

  let registry = readRegistry(opts.registry);
  const imported = importRows(registry, opts.importRepos);
  if (imported.length && !opts.dryRun) {
    try {
      fs.writeFileSync(opts.registry + '.bak.' + Math.floor(Date.now() / 1000), registry.lines.join('\n'));
      const prefix = registry.lines.join('\n');
      fs.writeFileSync(opts.registry, prefix + (prefix.endsWith('\n') ? '' : '\n') + imported.join('\n') + '\n');
    } catch (e) { process.stderr.write(`gate-prune: cannot import registry rows: ${e.message}\n`); process.exit(3); }
  }
  if (imported.length && !opts.dryRun) registry = readRegistry(opts.registry);
  const ev = readEvents(eventsFile, cutoffMs, nowMs);
  // The daily 耗時 total counts the main file's rows only (see the merge note below).
  const mainTotalMs = ev.rows.reduce((s, e) => s + e.ms, 0);
  // The three depth0 classes read from their own event file (+ its rotated .1) beside the main one;
  // every other gate keeps reading the main file only. Merging rows is safe: each gate's rows come from
  // the file its hook writes, and analyzeGate filters by gate id before counting. The class files'
  // earliest stays out of ev.earliest on purpose: the main file rotates (~9.5 h) but the class files
  // never do, so folding their 14-day-old earliest in would end every other gate's observation period
  // in one scheduled run — and the classes' own expiry never looks at the observation period.
  const classEventsFile = path.join(path.dirname(eventsFile), CLASS_EVENTS_BASENAME);
  for (const file of [classEventsFile, `${classEventsFile}.1`]) {
    const part = readEvents(file, cutoffMs, nowMs);
    ev.rows.push(...part.rows);
    ev.skipped += part.skipped;
  }
  ev.rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.lineNo - b.lineNo);
  // Renewal state (hooks/_shared/gate-registry.js owns the computation; the hook resolves the same
  // file from its own AUTOPILOT_GATE_EVENTS). Missing/unreadable/bad rows ⇒ no renewal.
  const renewals = readRenewals({ ...process.env, AUTOPILOT_GATE_EVENTS: eventsFile });
  const renewFile = renewalsFile({ ...process.env, AUTOPILOT_GATE_EVENTS: eventsFile });
  const todayStr = localDay(new Date(nowMs));
  const renewalWrites = [];
  const expiryTickets = [];
  const tpByGate = readTp(tpFile, cutoffMs, nowMs);
  const openedFile = path.join(sd, 'gate-prune-opened.tsv');
  const openedByGate = readOpened(openedFile);

  const perGate = [];
  const toDisable = [];
  const seatAgg = new Map(); // seat -> { ms, gates: Map<gate, ms> } (file order preserved by insertion)
  for (const e of ev.rows) {
    if (!seatAgg.has(e.seat)) seatAgg.set(e.seat, { ms: 0, gates: new Map() });
    const a = seatAgg.get(e.seat);
    a.ms += e.ms;
    a.gates.set(e.gate, (a.gates.get(e.gate) || 0) + e.ms);
  }

  for (const g of registry.entries) {
    const a = analyzeGate(ev.rows, g.id, DEPTH0_CATEGORIES.includes(g.id));
    const tp = g.incident ? (tpByGate.get(g.id)?.get(g.incident) || 0) : 0;
    const costMin = a.msSum / 60000 + a.friction * RESEND_MIN;
    const cbr = tp === 0 ? Infinity : costMin / (tp * BLOCK_MIN);
    const added = Date.parse(g.addedAt);
    const start = Number.isFinite(added) && ev.earliest !== null ? Math.max(added, ev.earliest) : null;
    const remainingDays = start === null ? WINDOW_DAYS : Math.max(0, Math.ceil((start + WINDOW_DAYS * 86400000 - nowMs) / 86400000));
    const observing = remainingDays === null || remainingDays > 0;
    // The JSON row (snake_case) is built separately from the ticket reading (camelCase): cbr is Infinity for the
    // hit test and the ticket text but not JSON-serializable, so the JSON row carries null there.
    const reading = {
      id: g.id, owner_repo: g.ownerRepo, incident: g.incident, enabled: g.enabled, hard_exempt: g.hardExempt ? 1 : 0,
      blocks: a.blocks, rewritten: a.friction, true_blocks: a.blocks - a.friction,
      friction: a.friction, friction_rate: a.frictionRate, tp,
      cost_min: Math.round(costMin * 1000) / 1000, cbr: Number.isFinite(cbr) ? Math.round(cbr * 1000) / 1000 : null,
      hit: false, observing, remaining_days: remainingDays,
    };
    let hit = false;
    if (RENEWABLE_CATEGORIES.has(g.id)) {
      // Expiry-day decision replaces the tp/friction/cbr prune entirely: before the effective expiry
      // nothing happens; on/after it, true_blocks > 0 renews and true_blocks = 0 opens one ticket.
      // The registry row is never rewritten here.
      const effective = effectiveExpiry(g.expires, g.id, renewals);
      reading.effective_expires = effective;
      if (g.enabled !== '0' && todayStr >= effective) {
        if (reading.true_blocks > 0) {
          reading.renew_until = plusDays(todayStr, RENEWAL_DAYS);
          renewalWrites.push({ id: g.id, until: reading.renew_until });
        } else {
          expiryTickets.push({ g, reading, nowMs });
        }
      }
    } else {
      hit = !observing && !g.hardExempt && (tp === 0 || a.frictionRate > FRICTION_MAX || cbr > CBR_MAX);
    }
    reading.hit = hit;
    perGate.push(reading);
    if (hit) toDisable.push({ g, reading: { ...reading, frictionRate: a.frictionRate, cbr, costMin, nowMs }, nowMs });
  }

  // Disable: rewrite enabled -> 0 in place; one .bak.<epoch> per run, written before the first rewrite.
  const disabled = [];
  if (toDisable.length && !opts.dryRun) {
    let backedUp = false;
    const lines = registry.lines.slice();
    for (const d of toDisable) {
      if (d.g.cols[registry.header.indexOf('enabled')] === '0') continue; // already disabled, nothing to rewrite
      if (!backedUp && !imported.length) {
        try { fs.writeFileSync(opts.registry + '.bak.' + Math.floor(Date.now() / 1000), registry.lines.join('\n')); }
        catch (e) { process.stderr.write(`gate-prune: cannot write registry backup: ${e.message}\n`); process.exit(3); }
        backedUp = true;
      }
      d.g.cols[registry.header.indexOf('enabled')] = '0';
      lines[d.g.lineNo] = d.g.cols.join('\t');
      d.reading.enabled_before = '1';
      d.reading.enabled_after = '0';
      disabled.push(d.reading.id);
    }
    if (disabled.length) {
      try { fs.writeFileSync(opts.registry, lines.join('\n')); }
      catch (e) { process.stderr.write(`gate-prune: cannot rewrite registry ${opts.registry}: ${e.message}\n`); process.exit(3); }
    }
  } else if (toDisable.length) {
    for (const d of toDisable) disabled.push(d.reading.id); // dry-run: report what WOULD be disabled
  }

  // Renewals: one `<id>\t<today+14>` row per renewed class, appended so the last row wins. Dry-run
  // reports the would-be date (per_gate[].renew_until and `renewed` below) without writing.
  const renewed = [];
  let renewalWriteError = null;
  if (renewalWrites.length && !opts.dryRun) {
    try {
      fs.mkdirSync(path.dirname(renewFile), { recursive: true, mode: 0o700 });
      fs.appendFileSync(renewFile, renewalWrites.map((w) => `${w.id}\t${w.until}`).join('\n') + '\n', { mode: 0o600 });
    } catch (e) {
      renewalWriteError = e.message;
      process.stderr.write(`gate-prune: cannot append ${renewFile}: ${e.message}\n`);
    }
  }
  for (const w of renewalWrites) renewed.push({ gate: w.id, until: w.until, wrote: !opts.dryRun && !renewalWriteError });

  // Run records (PM ruling 01MB00HT0CS4ETQY28QCA86QNG, stopgap B): a gate's original task is the
  // ticket id already recorded for it in gate-prune-opened.tsv. When one exists the run is recorded
  // on it — ONE task_progress, never a child task; a failed progress write surfaces as an error and
  // never falls back to createTicket. Only a gate with no prior ticket in the ledger gets a fresh
  // ticket, with one reason line on stderr.
  const dateStr = new Date(nowMs).toISOString().slice(0, 10);
  const opened = [];
  const errors = [];
  const newLedgerRows = [];
  if (renewalWriteError) errors.push({ gate: null, kind: 'renewal_write_failed', detail: renewalWriteError });
  const ticketables = [
    ...toDisable.map((d) => ({ ...d, kind: 'general' })),
    ...expiryTickets.map((d) => ({ ...d, kind: 'expiry' })),
  ];
  for (const d of ticketables) {
    const g = d.g;
    const priorId = openedByGate.get(g.id) || '';
    if (priorId) {
      const note = `[run-record] engine=gate-prune run=${dateStr} result=${d.kind}_recorded commit=- gate=${g.id}`;
      if (opts.dryRun) {
        const cmd = `${JSON.stringify(opts.fleetBin)} task progress ${JSON.stringify(priorId)} running ${JSON.stringify(note)}`;
        opened.push({ gate: g.id, seat: null, title: null, ticket_id: priorId, recorded: true, command: cmd });
        continue;
      }
      const r = spawnSync(opts.fleetBin, ['task', 'progress', priorId, 'running', note], { input: '', encoding: 'utf8', timeout: 20000 });
      if (r.error || r.status !== 0) {
        errors.push({ gate: g.id, kind: 'progress_failed', detail: r.error ? r.error.message : `fleet exited ${r.status}: ${(r.stderr || '').trim().slice(0, 200)}` });
        continue;
      }
      process.stderr.write(`run-record: wrote task_progress on original task ${priorId}; no child task opened\n`);
      opened.push({ gate: g.id, seat: null, title: null, ticket_id: priorId, recorded: true });
      continue;
    }
    const seat = ownerSeat(g.ownerRepo, opts.fleetBin);
    if (!seat) {
      const detail = d.kind === 'expiry'
        ? `owner_repo ${g.ownerRepo} has no resolved seat; expired class retired, no ticket opened`
        : `owner_repo ${g.ownerRepo} has no resolved seat; gate disabled, no ticket opened`;
      errors.push({ gate: g.id, kind: 'owner_unresolved', detail });
      continue;
    }
    const title = d.kind === 'expiry' ? expiryTicketTitle(g) : ticketTitle(g, d.reading);
    const body = d.kind === 'expiry' ? expiryTicketBody(g, d.nowMs) : ticketBody(g, d.reading);
    process.stderr.write(`run-record: no original task found (no prior ticket in gate-prune-opened.tsv for gate ${g.id}); opening a new task\n`);
    if (opts.dryRun) {
      const cmd = `${JSON.stringify(opts.fleetBin)} task create ${JSON.stringify(title)} --to ${JSON.stringify(seat)}   # body on stdin`;
      opened.push({ gate: g.id, seat, title, ticket_id: null, command: cmd });
      continue;
    }
    const r = createTicket(opts, title, body, seat);
    if (!r.ok) { errors.push({ gate: g.id, kind: 'create_failed', detail: r.detail }); continue; }
    opened.push({ gate: g.id, seat, title, ticket_id: r.id });
    newLedgerRows.push(`${g.id}\t${r.id}\t${new Date(d.nowMs).toISOString()}`);
  }
  if (newLedgerRows.length && !opts.dryRun) {
    try {
      fs.mkdirSync(path.dirname(openedFile), { recursive: true });
      fs.appendFileSync(openedFile, newLedgerRows.join('\n') + '\n');
    } catch (e) {
      errors.push({ gate: null, kind: 'ledger_write_failed', detail: e.message });
      process.stderr.write(`gate-prune: cannot append ${openedFile}: ${e.message}\n`);
    }
  }

  // PM readout line.
  const seatParts = [...seatAgg.entries()].map(([seat, a]) => {
    const gates = [...a.gates.entries()].map(([gname, ms]) => `gate=${gname},${fmtNum(ms / 60000)}`).join('、');
    return `${seat}=${fmtNum(a.ms / 60000)}（${gates}）`;
  });
  const totalMs = mainTotalMs; // class rows are per-gate cost only; the readout total stays the main file's
  const tpTotal = perGate.reduce((s, g) => s + g.tp, 0);
  // true_blocks/rewritten for each depth0 category present in the registry (true_blocks/rewritten).
  const depth0Part = (() => {
    const parts = perGate.filter((g) => DEPTH0_CATEGORIES.includes(g.id))
      .map((g) => `${g.id}=${g.true_blocks}/${g.rewritten}`);
    return parts.length ? `；depth0 攔/改寫 ${parts.join('，')}` : '';
  })();
  // The two renewable classes' EFFECTIVE expiry (registry expires vs renewal file, later wins).
  const expiryPart = (() => {
    const parts = perGate.filter((g) => RENEWABLE_CATEGORIES.has(g.id) && g.effective_expires)
      .map((g) => `${g.id}=${g.effective_expires}`);
    return parts.length ? `；到期 ${parts.join('，')}` : '';
  })();
  const disableList = disabled.length ? disabled.join(',') : '無';
  const openList = opened.map((o) => o.ticket_id || '(dry-run)').join(',');
  const dailyLine = `gate-daily ${dateStr} seat=${seatParts.join('，') || '無'}：耗時 ${fmtNum(totalMs / 60000)} 分 / 真攔截 ${tpTotal}${depth0Part}${expiryPart}；觀察中 ${perGate.filter((g) => g.observing).length} 支；停用 ${disabled.length} 支：${disableList}；開單 ${openList || '無'}`;
  if (!opts.dryRun && !appendDailyLog(path.join(sd, 'gate-prune-daily.log'), dailyLine)) process.exit(3);

  process.stdout.write(JSON.stringify({
    window_days: WINDOW_DAYS,
    now: new Date(nowMs).toISOString(),
    events_skipped: ev.skipped,
    per_gate: perGate,
    disabled,
    renewed,
    imported,
    opened,
    errors,
    daily_line: dailyLine,
  }, null, 2) + '\n');

  const hardFailure = errors.some((e) => e.kind === 'create_failed' || e.kind === 'ledger_write_failed' || e.kind === 'renewal_write_failed' || e.kind === 'progress_failed');
  process.exit(hardFailure ? 3 : 0);
}

main();