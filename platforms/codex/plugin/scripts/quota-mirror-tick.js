#!/usr/bin/env node
'use strict';

// scripts/quota-mirror-tick.js — one pass of the fleet.quota/1 mirror producer (PM 01M7876Z, PM 01M788HW).
// Autopilot owns the mirror; codeforge only reads it. A systemd --user timer calls this.
// Nothing here is a resident process.
//
//   node scripts/quota-mirror-tick.js [--steps id,id] [--out-dir DIR]
//
// Steps, in order, each with its own timeout. One failure never stops the others.
// --steps runs only the named step ids, still in this order. An unknown id exits 2 and runs nothing.
// Exit 0 when at least one producer exited 0. Exit 2 on usage.
// A step that exits 2 and whose filtered stderr reason contains registry_not_configured
// or mode_off is a skip. A step that exits 1 or 2 and whose filtered stderr reason
// contains token_missing is a skip. A skip is not ok and not a failed producer.
// When every step is a skip (no ok, no real fail), print
// quota-mirror-tick: nothing_applicable after the per-step lines, print one warning
// line on stderr — no quota source is available, so the status line gets no quota
// data, with each skipped step's reason and the docs/guide/accounts.md sections that
// fix it — and exit 3, so systemd lists the timer run as failed.
// When at least one step really failed and none is ok, exit 1.
// Producers are usage-probe, sync-statusline, sync-provider minimax, sync-provider glm and fleet-seats
// (fleet seats --quota --by-pool --all --json, written as fleet.quota/1 rows; fleet missing is a skip).
// --out-dir is an already-existing shared directory (not a tmpfs live dir). Provider steps
// write fleet.quota/1 rows under <dir>/quota.
// usage-probe and sync-statusline keep writing the live dir.
// After the producers, appends one idle line per Claude alias per transition into idle (BL-0372 task 4): the
// merged mirror shows rolling_5h absent or its resets_at already in the past, and accounts-audit.jsonl
// has no attempt for that alias in the last 5.5 h. The same label is not repeated unless activity
// happened after that line (an audit attempt with ts after the line's observed_at, or rolling_5h
// resets_at after it). The line is <live_dir>/quota/idle-alias.jsonl.
// A pass with at least one ok producer, and an all-skip pass, write <live_dir>/quota/tick-last.json
// atomically (temp file plus rename), with state "ok" or "nothing_applicable" (every step skipped,
// no data source). Readers treat nothing_applicable as no data source, never as fresh.
// A pass whose non-skipped producers all failed (exit 1) leaves any existing heartbeat unchanged.
// A pass that throws writes no heartbeat.
// One summary line per step. Child stdout is discarded. Child stderr is read only to attach
// one reason on failure: the last non-empty line, chars outside [A-Za-z0-9_ .:=()/-] removed,
// capped at 120. A credential a child printed cannot pass that filter as a token blob.
// This process opens no credential file.
//
// QUOTA_MIRROR_BIN (tests only) is a directory of executables named after each step id.
// They receive the same argv the real command would, after the script path.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolveLiveDir } = require('./lib/live-state-dir');
const { ensurePrivateDir } = require('./lib/runtime-paths');
const audit = require('./lib/account-audit');
const mirrors = require('./lib/quota-mirror-dirs');
const observation = require('./lib/account-observation');

const STEP_TIMEOUT_MS = Object.freeze({
  'usage-probe': 90000,
  'sync-statusline': 20000,
  'sync-provider-minimax': 25000,
  // HTTP 10s plus the glm first-used watch, which sends with a 30s timeout per recipient.
  'sync-provider-glm': 90000,
  'fleet-seats': 30000,
});

const STEPS = Object.freeze([
  'usage-probe',
  'sync-statusline',
  'sync-provider-minimax',
  'sync-provider-glm',
  'fleet-seats',
]);

const IDLE_MS = 5.5 * 3600 * 1000;

function usage() {
  process.stdout.write(
    'usage: node scripts/quota-mirror-tick.js [--steps id,id] [--out-dir DIR]\n' +
    'One pass: usage-probe --due, sync-statusline, sync-provider minimax, sync-provider glm, fleet-seats.\n' +
    'Exit 1 only when every producer failed. Every step skipped exits 3, with one stderr\n' +
    'warning naming the fix (docs/guide/accounts.md).\n' +
    '--steps runs only those step ids (an unknown id exits 2). --out-dir writes provider rows\n' +
    'under <dir>/quota.\n'
  );
}

function producer(id, outDir) {
  const node = process.execPath;
  const account = path.join(__dirname, 'claude-account.js');
  const sync = path.join(__dirname, 'quota-provider-sync.js');
  switch (id) {
    case 'usage-probe':
      return { file: node, args: [account, 'usage-probe', '--due'] };
    case 'sync-statusline':
      return { file: node, args: [account, 'sync-statusline'] };
    case 'sync-provider-minimax': {
      const args = [sync, 'sync-provider', '--provider', 'minimax'];
      if (outDir) args.push('--out-dir', outDir);
      return { file: node, args };
    }
    case 'sync-provider-glm': {
      const args = [sync, 'sync-provider', '--provider', 'glm'];
      if (outDir) args.push('--out-dir', outDir);
      return { file: node, args };
    }
    case 'fleet-seats':
      return null; // handled by runFleetSeatsStep (real fleet binary, not a node producer)
    default:
      return null;
  }
}

function stubArgs(id, outDir) {
  switch (id) {
    case 'usage-probe':
      return ['--due'];
    case 'sync-statusline':
      return [];
    case 'sync-provider-minimax':
      return outDir ? ['--provider', 'minimax', '--out-dir', outDir] : ['--provider', 'minimax'];
    case 'sync-provider-glm':
      return outDir ? ['--provider', 'glm', '--out-dir', outDir] : ['--provider', 'glm'];
    case 'fleet-seats':
      return ['seats', '--quota', '--by-pool', '--all', '--json'];
    default:
      return [];
  }
}

function reasonText(stderr) {
  const text = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : (typeof stderr === 'string' ? stderr : '');
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) return '';
  return lines[lines.length - 1].replace(/[^A-Za-z0-9_ .:=()/-]/g, '').slice(0, 120);
}

function classify(spawned) {
  if (spawned.error && spawned.error.code === 'ENOENT') return { ok: false, detail: 'missing' };
  if (spawned.error && spawned.error.code === 'ETIMEDOUT') return { ok: false, detail: 'timeout' };
  if (spawned.status === 0) return { ok: true, detail: '' };
  if (typeof spawned.status === 'number') {
    const reason = reasonText(spawned.stderr);
    const tokenMissing = reason.includes('token_missing') && (spawned.status === 1 || spawned.status === 2);
    const configSkip = spawned.status === 2 && (reason.includes('registry_not_configured') || reason.includes('mode_off'));
    if (!reason.startsWith('probe_failed') && (tokenMissing || configSkip)) {
      return { ok: false, skip: true, detail: reason };
    }
    const detail = reason ? `exit=${spawned.status} reason=${reason}` : `exit=${spawned.status}`;
    return { ok: false, detail };
  }
  if (spawned.signal) return { ok: false, detail: 'timeout' };
  return { ok: false, detail: 'fail' };
}

function spawnStep(file, args, timeoutMs) {
  return spawnSync(file, args, {
    timeout: timeoutMs,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: process.env,
  });
}

// --- fleet-seats: mirror the fleet's own quota table (one read, written to every host's mirror) ----
// Runs `fleet seats --quota --by-pool --all --json`, keeps only kind=="pool" rows, and writes
// fleet.quota/1 rows through observation.writeLocalRow, the same shape the provider producers write.
// Only the first alias (or the pool name), the two percentages, the seven-day reset and the read
// time are carried over. Emails, account ids, org ids and seat lists never enter a record: the
// record is built field-by-field from the whitelisted inputs below, never by copying a row.
// A null percentage means no window for that kind (never 0); both null means no data, no write.
// Stale rows keep their original read_at_ms as observed_at so readers can see the age.

const FLEET_VENDORS = new Set(['anthropic', 'openai', 'google', 'zhipu', 'xai', 'cursor', 'moonshot', 'unknown']);
const FLEET_ALIAS_RE = /^[a-z0-9-]{1,24}$/;
// Account-id-like: a bare number, a long hex string, or a UUID-ish token — never a safe alias.
const FLEET_ID_LIKE_RE = /^(?:\d+|[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f-]{8,})$/i;
// Prefixed account identifiers: a sensitive prefix (acct/account/org/user/seat/...) carrying a
// digit or a long alphanumeric/hex body, e.g. acct-123456789, user-987654321, acct-deadbeef1234.
// Ordinary names like team-1 or main stay usable.
const FLEET_ACCOUNT_PREFIX_RE = /^(?:acct|account|acc|org|organisation|organization|user|seat|member|uid|user-id|account-id|org-id)[-_]?(.+)$/i;

function fleetSensitiveValues(row) {
  const values = new Set();
  const add = (v) => {
    if (typeof v === 'string' && v !== '') { values.add(v); values.add(v.toLowerCase()); }
    else if (typeof v === 'number' && Number.isFinite(v)) values.add(String(v));
  };
  if (!row || typeof row !== 'object') return values;
  for (const key of ['account', 'canonical_account', 'account_id', 'org', 'org_id', 'organization', 'organisation']) add(row[key]);
  for (const key of ['seat_refs', 'merged_accounts', 'accounts']) {
    if (Array.isArray(row[key])) for (const v of row[key]) add(v);
  }
  return values;
}

function fleetNameUsable(name, sensitive) {
  if (typeof name !== 'string' || name === '' || name.includes('@')) return false;
  if (!FLEET_ALIAS_RE.test(name)) return false;
  if (FLEET_ID_LIKE_RE.test(name)) return false;
  if (sensitive && (sensitive.has(name) || sensitive.has(name.toLowerCase()))) return false;
  if (/\d{4,}/.test(name)) return false; // a run of 4+ digits is an account number, not a label
  if (/-[0-9a-f]{8,}$/i.test(name)) return false; // prefixed long hex id
  const prefixed = FLEET_ACCOUNT_PREFIX_RE.exec(name);
  if (prefixed && (/^\d/.test(prefixed[1]) || /\d/.test(prefixed[1]) || prefixed[1].length >= 6)) return false;
  return true;
}

// First alias when usable; otherwise the pool name when usable; otherwise null (skip the row).
// A candidate that appears in a sensitive account/org/seat field is never usable, even if it
// looks like an ordinary label, and the check runs before the alias or the pool name is chosen.
function fleetAliasForRow(row) {
  if (!row || typeof row !== 'object') return null;
  const sensitive = fleetSensitiveValues(row);
  const aliases = Array.isArray(row.aliases) ? row.aliases : [];
  if (aliases.length > 0 && fleetNameUsable(aliases[0], sensitive)) return aliases[0];
  if (fleetNameUsable(row.pool, sensitive)) return row.pool;
  return null;
}

function fleetPct(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// One pool row -> one fleet.quota/1 record, or null when the row carries no writable data.
// o: { nowMs } fallback read time when read_at_ms is absent/invalid.
function fleetSeatRecord(row, o) {
  const opts = o || {};
  if (!row || typeof row !== 'object' || row.kind !== 'pool') return null;
  if (!FLEET_VENDORS.has(row.vendor)) return null;
  const alias = fleetAliasForRow(row);
  if (!alias) return null;
  const five = fleetPct(row.five_hour_pct);
  const seven = fleetPct(row.seven_day_pct);
  if (five === null && seven === null) return null; // no data: never write 0 for null
  const observedMs = typeof row.read_at_ms === 'number' && Number.isFinite(row.read_at_ms) && row.read_at_ms > 0
    ? row.read_at_ms
    : (Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now());
  const observedAt = Math.floor(observedMs / 1000);
  const windows = [];
  if (five !== null) {
    const c = observation.clampUtilization(five / 100);
    if (!c.ok) return null;
    const win = { kind: 'rolling_5h', utilization: c.value, resets_at: null, source: 'probe', observed_at: observedAt };
    if (c.clamped) win.clamped = true;
    windows.push(win);
  }
  if (seven !== null) {
    const c = observation.clampUtilization(seven / 100);
    if (!c.ok) return null;
    const resetsAt = typeof row.seven_day_resets_at_ms === 'number' && Number.isFinite(row.seven_day_resets_at_ms) && row.seven_day_resets_at_ms > 0
      ? Math.floor(row.seven_day_resets_at_ms / 1000) : null;
    const win = { kind: 'weekly', utilization: c.value, resets_at: resetsAt, source: 'probe', observed_at: observedAt };
    if (c.clamped) win.clamped = true;
    windows.push(win);
  }
  if (windows.length === 0) return null;
  const record = {
    schema: observation.SCHEMA, provider: row.vendor, alias, visibility: 'L3',
    windows, refusal: null, token_state: 'ok', token_state_at: observedAt,
  };
  const v = observation.validateRecord(record, { provider: row.vendor, alias });
  return v.ok ? record : null;
}

function parseFleetSeatsOutput(text) {
  let j;
  try { j = JSON.parse(text); } catch (_) { return null; }
  if (Array.isArray(j)) return j;
  if (j && typeof j === 'object' && Array.isArray(j.rows)) return j.rows;
  return null;
}

function fleetSeatsRecords(rows, o) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    const record = fleetSeatRecord(row, o);
    if (record) out.push(record);
  }
  return out;
}

function runFleetSeatsStep(outDir) {
  const bin = process.env.FLEET_BIN || process.env.AUTOPILOT_FLEET_BIN || 'fleet';
  const spawned = spawnSync(bin, ['seats', '--quota', '--by-pool', '--all', '--json'], {
    timeout: STEP_TIMEOUT_MS['fleet-seats'],
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    env: process.env,
  });
  if (spawned.error && spawned.error.code === 'ENOENT') {
    return { id: 'fleet-seats', ok: false, skip: true, detail: 'fleet_missing' };
  }
  if (spawned.error && spawned.error.code === 'ETIMEDOUT') {
    return { id: 'fleet-seats', ok: false, detail: 'timeout' };
  }
  if (spawned.status !== 0) {
    const reason = reasonText(spawned.stderr);
    return { id: 'fleet-seats', ok: false, detail: reason ? `exit=${spawned.status} reason=${reason}` : `exit=${spawned.status}` };
  }
  const rows = parseFleetSeatsOutput(spawned.stdout);
  if (rows === null) return { id: 'fleet-seats', ok: false, detail: 'fleet_output_invalid' };
  const records = fleetSeatsRecords(rows, { nowMs: Date.now() });
  if (records.length === 0) return { id: 'fleet-seats', ok: false, skip: true, detail: 'no_data' };
  let base;
  const shared = Boolean(outDir);
  if (outDir) base = path.resolve(outDir);
  else {
    try { base = resolveLiveDir({ env: process.env, warn: () => {} }).base; } catch (_) {
      return { id: 'fleet-seats', ok: false, detail: 'live_dir_refused' };
    }
  }
  let written = 0;
  let failed = 0;
  for (const record of records) {
    const w = observation.writeLocalRow(base, record, { shared });
    if (w.ok === true) written += 1;
    else failed += 1;
  }
  // Partial write is a failure: some records are missing from the mirror, and reporting
  // ok would let the next pass (and the status line) treat the run as complete.
  if (failed > 0 || written === 0) return { id: 'fleet-seats', ok: false, detail: 'write_failed' };
  return { id: 'fleet-seats', ok: true, detail: '' };
}

function runStep(id, outDir) {
  const timeoutMs = STEP_TIMEOUT_MS[id];
  const bin = process.env.QUOTA_MIRROR_BIN;
  if (bin) return { id, ...classify(spawnStep(path.join(bin, id), stubArgs(id, outDir), timeoutMs)) };
  if (id === 'fleet-seats') return runFleetSeatsStep(outDir);
  const cmd = producer(id, outDir);
  return { id, ...classify(spawnStep(cmd.file, cmd.args, timeoutMs)) };
}

function summary(result) {
  if (result.ok) return `quota-mirror-tick: ${result.id} ok`;
  if (result.skip) return `quota-mirror-tick: ${result.id} skip ${result.detail}`;
  return `quota-mirror-tick: ${result.id} fail ${result.detail}`;
}

// Same file claude-account.js writes: AUTOPILOT_STATE_DIR, else auditPath (XDG_STATE_HOME or ~/.local/state).
function auditFileOf(env, home) {
  const e = env || process.env;
  if (typeof e.AUTOPILOT_STATE_DIR === 'string' && e.AUTOPILOT_STATE_DIR !== '') {
    return path.join(e.AUTOPILOT_STATE_DIR, 'accounts-audit.jsonl');
  }
  return audit.auditPath(e, home || os.homedir());
}

function fiveHourState(record, nowS) {
  const windows = record && Array.isArray(record.windows) ? record.windows : [];
  const w = windows.find((x) => x && x.kind === 'rolling_5h');
  if (!w) return 'absent';
  if (typeof w.resets_at === 'number' && w.resets_at < nowS) return 'reset';
  return null;
}

function lastIdleLabels(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { labels: new Map() };
    return { error: true };
  }
  const labels = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let j;
    try { j = JSON.parse(line); } catch (_) { continue; }
    if (!j || typeof j.alias !== 'string') continue;
    if (j.five_hour !== 'absent' && j.five_hour !== 'reset') continue;
    labels.set(j.alias, {
      five_hour: j.five_hour,
      observed_at: typeof j.observed_at === 'number' ? j.observed_at : null,
    });
  }
  return { labels };
}

// Activity after the previous idle line: a later audit attempt, or a rolling_5h window whose
// resets_at is newer than that line. Either one means this idle spell is a new transition.
function activityAfterIdle(prior, record, attempts) {
  if (!prior || typeof prior.observed_at !== 'number') return false;
  const at = prior.observed_at;
  if (attempts.some((r) => r && r.alias === record.alias && r.attempt >= 1 && typeof r.ts === 'number' && r.ts > at * 1000)) return true;
  const windows = Array.isArray(record.windows) ? record.windows : [];
  const w = windows.find((x) => x && x.kind === 'rolling_5h');
  return !!(w && typeof w.resets_at === 'number' && w.resets_at > at);
}

// One line per alias per transition into absent or reset. The same label is appended again when
// activity happened after the previous line. opts: { liveDir, env, home, auditFile, nowMs }.
// Never throws. Does not read a token.
function appendIdleAliases(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  const nowMs = Number.isFinite(o.nowMs) ? o.nowMs : Date.now();
  const nowS = Math.floor(nowMs / 1000);
  let liveDir = o.liveDir;
  if (typeof liveDir !== 'string' || liveDir === '') {
    try { liveDir = resolveLiveDir({ env, warn: () => {} }).base; } catch (_) { return { appended: [] }; }
  }
  const home = o.home || os.homedir();
  const auditFile = o.auditFile || auditFileOf(env, home);
  let auditRes;
  try { auditRes = audit.readAudit(auditFile); } catch (_) { return { appended: [] }; }
  if (!auditRes || auditRes.refused) return { appended: [] };
  const attempts = Array.isArray(auditRes.records) ? auditRes.records : [];
  let merged;
  try { merged = mirrors.readMerged({ liveDir, env, home, provider: 'claude' }); } catch (_) { return { appended: [] }; }
  const idleFile = path.join(liveDir, 'quota', 'idle-alias.jsonl');
  const prior = lastIdleLabels(idleFile);
  if (prior.error) return { appended: [] };
  const cutoff = nowMs - IDLE_MS;
  const appended = [];
  for (const item of merged.records) {
    const record = item && item.record;
    if (!record || record.provider !== 'claude') continue;
    const state = fiveHourState(record, nowS);
    if (state === null) continue;
    const recent = attempts.some((r) => r && r.alias === record.alias && r.attempt >= 1 && typeof r.ts === 'number' && r.ts >= cutoff);
    if (recent) continue;
    const prev = prior.labels.get(record.alias);
    if (prev && prev.five_hour === state && !activityAfterIdle(prev, record, attempts)) continue;
    appended.push({ alias: record.alias, observed_at: nowS, five_hour: state });
  }
  if (appended.length === 0) return { appended };
  const made = ensurePrivateDir(path.join(liveDir, 'quota'));
  if (!made.ok) return { appended: [] };
  const body = appended.map((row) => `${JSON.stringify(row)}\n`).join('');
  let fd;
  try {
    fd = fs.openSync(idleFile, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
    if (!fs.fstatSync(fd).isFile()) return { appended: [] };
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, body);
  } catch (_) {
    return { appended: [] };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
  }
  return { appended };
}

function writeTickHeartbeat(results, state) {
  const liveDir = resolveLiveDir({ env: process.env, warn: () => {} }).base;
  const dir = path.join(liveDir, 'quota');
  const made = ensurePrivateDir(dir);
  if (!made.ok) throw new Error(made.reason || 'quota dir');
  const body = `${JSON.stringify({
    schema: 'autopilot.quota-mirror-tick/1',
    ts: Math.floor(Date.now() / 1000),
    ok: results.filter((result) => result.ok).length,
    total: results.length,
    skipped: results.filter((result) => result.skip).map((result) => result.id),
    state,
  })}\n`;
  const dest = path.join(dir, 'tick-last.json');
  const tmp = path.join(dir, `.tick-last.${process.pid}.tmp`);
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  try {
    fs.renameSync(tmp, dest);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch (_) { /* the rename error is the one that matters */ }
    throw error;
  }
}

// The one stderr line of an all-skip pass: no data source, each skipped step with its
// already-filtered reason, and the documented fix. Skip details are reason strings from
// classify(), never credential text.
function noSourceWarning(results) {
  const reasons = results.map((result) => `${result.id}: ${result.detail || 'skip'}`).join('; ');
  return 'quota-mirror-tick: warning: no quota source is available, the status line will have no quota data ' +
    `(${reasons}). Next step: write the account registry and tokens, see docs/guide/accounts.md ` +
    'sections "O2. Write the registry (no secret)" and "O3. Create each token, one account at a time"\n';
}

function run(opts) {
  const o = opts || {};
  const steps = Array.isArray(o.steps) ? STEPS.filter((id) => o.steps.includes(id)) : STEPS;
  const outDir = o.outDir || null;
  const results = [];
  for (const step of steps) {
    results.push(runStep(step, outDir));
  }
  let ok = 0;
  let producers = 0;
  for (const result of results) {
    process.stdout.write(`${summary(result)}\n`);
    if (result.skip) continue;
    producers += 1;
    if (result.ok) ok += 1;
  }
  const allSkip = results.length > 0 && results.every((result) => result.skip);
  if (!allSkip) process.stdout.write(`quota-mirror-tick: ${ok}/${producers} ok\n`);
  if (allSkip) {
    process.stdout.write('quota-mirror-tick: nothing_applicable\n');
    process.stderr.write(noSourceWarning(results));
  }
  try { appendIdleAliases({ env: process.env, nowMs: o.nowMs }); } catch (_) { /* idle never changes the producer exit */ }
  const exitCode = allSkip ? 3 : ok > 0 || results.length === 0 ? 0 : 1;
  // A failed pass must not look fresh to --inventory. An all-skip pass is exit 3 and
  // still writes its heartbeat, marked state nothing_applicable so --inventory reports
  // no data source instead of fresh.
  if (exitCode !== 1) writeTickHeartbeat(results, ok > 0 ? 'ok' : 'nothing_applicable');
  return exitCode;
}

function parseArgs(argv) {
  const out = { steps: null, outDir: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--steps') {
      const v = argv[i + 1];
      if (v === undefined || v === '' || v.startsWith('--')) return { error: 'steps' };
      i += 1;
      const ids = v.split(',').map((s) => s.trim()).filter((s) => s !== '');
      if (ids.length === 0) return { error: 'steps' };
      for (const id of ids) if (!STEPS.includes(id)) return { error: 'unknown_step', id };
      out.steps = ids;
      continue;
    }
    if (a === '--out-dir') {
      const v = argv[i + 1];
      if (v === undefined || v === '' || v.startsWith('--')) return { error: 'out_dir' };
      i += 1;
      out.outDir = v;
      continue;
    }
    return { error: 'unknown' };
  }
  return out;
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    usage();
    return 0;
  }
  if (parsed.error) {
    if (parsed.error === 'unknown_step') process.stderr.write(`quota-mirror-tick: unknown step ${parsed.id}\n`);
    else if (parsed.error === 'steps') process.stderr.write('quota-mirror-tick: --steps needs a comma-separated list of step ids\n');
    else if (parsed.error === 'out_dir') process.stderr.write('quota-mirror-tick: --out-dir needs a directory\n');
    else process.stderr.write('quota-mirror-tick: unknown argument\n');
    return 2;
  }
  let outDir = null;
  if (parsed.outDir) {
    const problem = mirrors.sharedOutDirProblem(parsed.outDir);
    if (problem) {
      process.stderr.write(`quota-mirror-tick: out_dir_refused:${problem}\n`);
      return 2;
    }
    outDir = path.resolve(parsed.outDir);
  }
  return run({ steps: parsed.steps, outDir });
}

module.exports = { appendIdleAliases, STEPS, fleetAliasForRow, fleetSeatRecord, fleetSeatsRecords, parseFleetSeatsOutput, runFleetSeatsStep };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
