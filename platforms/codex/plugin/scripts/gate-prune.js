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
// Events: one JSON object per line {"at","gate","seat","result","ms","tool","digest"}; result allow|deny|warn|skipped_*.
// Only rows inside the 14-day window ending at --now count.
//
// Per gate (from its events):
//   blocks        count of result=deny.
//   friction      denies that are rewrites-and-resend: within the next 5 event rows of the SAME seat, one with the same
//                 tool and result=allow. friction_rate = friction / blocks (blocks=0 -> 0).
//   tp            verified blocks: the gate's registry incident (non-empty) has a row in the --tp-file inside the window.
//                 No file -> 0.
//   cost_min      sum(ms)/60000 + friction × RESEND_MIN (resend-time折算).
//   cbr           cost_min / (tp × BLOCK_MIN); tp=0 -> Infinity.
//
// Prune after 14 days from the later of added_at and the first event (missing either means observing); never hard_exempt: tp=0 OR friction_rate > FRICTION_MAX OR cbr > CBR_MAX disables the gate
// (enabled -> 0, other columns and the header preserved; a .bak.<epoch> copy is written before the first rewrite of a
// run) and opens one delete-code ticket per gate at its configured owner_repo seat. Resolve the seat from
// AUTOPILOT_GATE_OWNER_SEATS (JSON object mapping owner repositories to full seat addresses), else from
// ~/.autopilot/config.json gate_prune.owner_seats; if neither maps the owner, report owner_unresolved. The ticket is `fleet task create "<title>" --to "<seat>"` with the
// readings body on stdin; --dry-run prints the command instead of running it. A gate already recorded in
// <state-dir>/gate-prune-opened.tsv is never re-ticketed.
//
// Output: one JSON object on stdout {window_days, now, per_gate[], disabled[], opened[], errors[]} plus one PM-readout
// line appended to <state-dir>/gate-prune-daily.log:
//   gate-daily <YYYY-MM-DD> seat=<各席彙總>：耗時 <分> 分 / 真攔截 <n>；停用 <k> 支：<id,...>；開單 <單號,...>
//   各席彙總 groups in-window events by seat: seat=<events>,<ms-sum>（gate=<g>,<ms-sum>; …）, comma-joined, in file order.
//
// Exit: 0 = ok (nothing to disable is not an error); 2 = usage / unreadable or malformed registry or events;
//       3 = registry or daily-log write failed, or ticket creation failed (dry-run prints, never fails on it).
// Contract: this header; test scripts/gate-prune.test.js. Timer: scripts/gate-prune-install.sh (systemd user, 00:15 UTC).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// --- constants (tuning knobs live here, not in code) ---
const WINDOW_DAYS = 14;          // readout window
const FRICTION_LOOKAHEAD = 5;    // events after a deny in which a rewrite-and-resend allow must appear
const RESEND_MIN = 1;            // minutes折算 per friction event
const BLOCK_MIN = 30;            // minutes one verified block saves, the cbr denominator
const FRICTION_MAX = 0.5;        // disable above this friction_rate
const CBR_MAX = 1;               // disable above this cbr
const DEFAULT_FLEET_BIN = 'fleet';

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
function analyzeGate(ev, gate) {
  const rows = ev.filter((e) => e.gate === gate);
  // "Deny 之後同 seat、同 tool 在 5 筆事件內出現 allow" counts the next 5 EVENT rows of the same gate regardless of
  // result (warn / skipped rows consume the window); an allow 6+ rows after the deny never counts.
  const blocks = rows.filter((e) => e.result === 'deny').length;
  let friction = 0;
  rows.forEach((e, i) => {
    if (e.result !== 'deny') return;
    for (let j = i + 1; j < Math.min(i + 1 + FRICTION_LOOKAHEAD, rows.length); j++) {
      const n = rows[j];
      if (n.seat === e.seat && n.tool === e.tool && n.result === 'allow') { friction++; break; }
    }
  });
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

// Runs `fleet task create "<title>" --to "<seat>"` with the body on stdin; returns the new task id, or null on failure.
function createTicket(opts, title, body, seat) {
  const r = spawnSync(opts.fleetBin, ['task', 'create', title, '--to', seat], { input: body, encoding: 'utf8', timeout: 20000 });
  if (r.error || r.status !== 0) return { ok: false, detail: r.error ? r.error.message : `fleet exited ${r.status}: ${(r.stderr || '').trim().slice(0, 200)}` };
  const m = (r.stdout || '').match(/\b[0-9A-Z]{26}\b/) || (r.stdout || '').match(/\b[0-9A-Za-z]{20,}\b/);
  if (!m) return { ok: false, detail: `no task id in fleet output: ${(r.stdout || '').trim().slice(0, 120)}` };
  return { ok: true, id: m[0] };
}

function readOpened(file) {
  const set = new Set();
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return set; }
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    set.add(line.split('\t')[0]);
  }
  return set;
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
  const tpByGate = readTp(tpFile, cutoffMs, nowMs);
  const openedFile = path.join(sd, 'gate-prune-opened.tsv');
  const openedAlready = readOpened(openedFile);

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
    const a = analyzeGate(ev.rows, g.id);
    const tp = g.incident ? (tpByGate.get(g.id)?.get(g.incident) || 0) : 0;
    const costMin = a.msSum / 60000 + a.friction * RESEND_MIN;
    const cbr = tp === 0 ? Infinity : costMin / (tp * BLOCK_MIN);
    const added = Date.parse(g.addedAt);
    const start = Number.isFinite(added) && ev.earliest !== null ? Math.max(added, ev.earliest) : null;
    const remainingDays = start === null ? WINDOW_DAYS : Math.max(0, Math.ceil((start + WINDOW_DAYS * 86400000 - nowMs) / 86400000));
    const observing = remainingDays === null || remainingDays > 0;
    const hit = !observing && !g.hardExempt && (tp === 0 || a.frictionRate > FRICTION_MAX || cbr > CBR_MAX);
    // The JSON row (snake_case) is built separately from the ticket reading (camelCase): cbr is Infinity for the
    // hit test and the ticket text but not JSON-serializable, so the JSON row carries null there.
    const reading = {
      id: g.id, owner_repo: g.ownerRepo, incident: g.incident, enabled: g.enabled, hard_exempt: g.hardExempt ? 1 : 0,
      blocks: a.blocks, friction: a.friction, friction_rate: a.frictionRate, tp,
      cost_min: Math.round(costMin * 1000) / 1000, cbr: Number.isFinite(cbr) ? Math.round(cbr * 1000) / 1000 : null,
      hit, observing, remaining_days: remainingDays,
    };
    perGate.push(reading);
    if (hit) toDisable.push({ g, reading: { ...reading, frictionRate: a.frictionRate, cbr, costMin, nowMs } });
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

  // Tickets: one per hit gate, unless gate-prune-opened.tsv already has it.
  const opened = [];
  const errors = [];
  const newLedgerRows = [];
  for (const d of toDisable) {
    const g = d.g;
    if (openedAlready.has(g.id)) { errors.push({ gate: g.id, kind: 'already_opened', detail: 'skipped: in gate-prune-opened.tsv' }); continue; }
    const seat = ownerSeat(g.ownerRepo, opts.fleetBin);
    if (!seat) {
      errors.push({ gate: g.id, kind: 'owner_unresolved', detail: `owner_repo ${g.ownerRepo} has no resolved seat; gate disabled, no ticket opened` });
      continue;
    }
    const title = ticketTitle(g, d.reading);
    const body = ticketBody(g, d.reading);
    if (opts.dryRun) {
      const cmd = `${JSON.stringify(opts.fleetBin)} task create ${JSON.stringify(title)} --to ${JSON.stringify(seat)}   # body on stdin`;
      opened.push({ gate: g.id, seat, title, ticket_id: null, command: cmd });
      continue;
    }
    const r = createTicket(opts, title, body, seat);
    if (!r.ok) { errors.push({ gate: g.id, kind: 'create_failed', detail: r.detail }); continue; }
    opened.push({ gate: g.id, seat, title, ticket_id: r.id });
    newLedgerRows.push(`${g.id}\t${r.id}\t${new Date(d.reading.nowMs).toISOString()}`);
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
  const dateStr = new Date(nowMs).toISOString().slice(0, 10);
  const seatParts = [...seatAgg.entries()].map(([seat, a]) => {
    const gates = [...a.gates.entries()].map(([gname, ms]) => `gate=${gname},${fmtNum(ms / 60000)}`).join('、');
    return `${seat}=${fmtNum(a.ms / 60000)}（${gates}）`;
  });
  const totalMs = ev.rows.reduce((s, e) => s + e.ms, 0);
  const tpTotal = perGate.reduce((s, g) => s + g.tp, 0);
  const disableList = disabled.length ? disabled.join(',') : '無';
  const openList = opened.map((o) => o.ticket_id || '(dry-run)').join(',');
  const dailyLine = `gate-daily ${dateStr} seat=${seatParts.join('，') || '無'}：耗時 ${fmtNum(totalMs / 60000)} 分 / 真攔截 ${tpTotal}；觀察中 ${perGate.filter((g) => g.observing).length} 支；停用 ${disabled.length} 支：${disableList}；開單 ${openList || '無'}`;
  if (!opts.dryRun && !appendDailyLog(path.join(sd, 'gate-prune-daily.log'), dailyLine)) process.exit(3);

  process.stdout.write(JSON.stringify({
    window_days: WINDOW_DAYS,
    now: new Date(nowMs).toISOString(),
    events_skipped: ev.skipped,
    per_gate: perGate,
    disabled,
    imported,
    opened,
    errors,
    daily_line: dailyLine,
  }, null, 2) + '\n');

  const hardFailure = errors.some((e) => e.kind === 'create_failed' || e.kind === 'ledger_write_failed');
  process.exit(hardFailure ? 3 : 0);
}

main();