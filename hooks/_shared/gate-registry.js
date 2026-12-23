'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { recordGate } = require('./hook-log.js');

const COLS = ['id', 'owner_repo', 'incident', 'added_at', 'expires', 'enabled', 'hard_exempt', 'repo', 'kind', 'source'];
function localDay(now) {
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
function plusDays(day, days) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function parseHeader(line) {
  const header = line.split('\t');
  if (new Set(header).size !== header.length || COLS.some(name => !header.includes(name))) throw Error('header');
  return header;
}

// Serialize the read/check/append under flock. A missing lock utility or any write failure skips.
function register(dir, id, today = localDay(new Date()), env = process.env) {
  try {
    const file = path.join(dir, 'gates-registry.tsv');
    const result = spawnSync('flock', ['-x', file, process.execPath, __filename, 'register-locked', dir, id, today],
      { env, stdio: 'ignore', timeout: 2000 });
    if (result.status === 2) return true;
    if (result.status !== 0) return false;
    if (env.AUTOPILOT_GATE_EVENTS !== 'off') recordGate(id, 'auto_registered', 0, '', env);
    return true;
  } catch { return false; }
}

function registerLocked(dir, id, today) {
  const file = path.join(dir, 'gates-registry.tsv');
  const current = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  const header = parseHeader(current.shift());
  const at = name => header.indexOf(name);
  // Another process may have registered this gate while we waited for the lock.
  if (current.some(line => line.split('\t')[at('id')] === id)) return 'duplicate';
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || !validDay(today)) return false;
  const values = { id, owner_repo: 'autopilot', incident: '', added_at: today,
    expires: plusDays(today, 14), enabled: '1', hard_exempt: '0', repo: 'autopilot',
    kind: 'hook', source: `hooks/${id}.js` };
  fs.appendFileSync(file, `${header.map(name => values[name] ?? '').join('\t')}\n`);
  return true;
}

// Read once for the entire chain. A partial or corrupt table must not retire every guard.
// env defaults to process.env at call time (not at definition time), so a caller that passes
// env=undefined still records gate events under the real environment.
function registry(dir = path.dirname(__dirname), today = localDay(new Date()), env = process.env) {
  const lines = file => {
    const target = path.join(dir, file);
    if (!fs.statSync(target).isFile()) throw Error('not a file');
    return fs.readFileSync(target, 'utf8').split(/\r?\n/).filter(Boolean);
  };
  let observers;
  try { observers = new Set(lines('gates-nongate.txt')); } catch { /* unknown members must run */ }
  // The three depth0 rule classes honour gate-renewals.tsv (written by scripts/gate-prune.js on a
  // true-block expiry day): their row expires at the later of `expires` and the renewal date.
  const renewals = readRenewals(env);
  const rows = new Map();
  try {
    const data = lines('gates-registry.tsv');
    const header = parseHeader(data.shift());
    const at = name => header.indexOf(name);
    for (const line of data) {
      const fields = line.split('\t');
      const [id, owner, incident, added, expires, enabled, hard] =
        ['id', 'owner_repo', 'incident', 'added_at', 'expires', 'enabled', 'hard_exempt'].map(name => fields[at(name)]);
      // incident: a 26-char task id, empty, or 無 (checked, no ticket exists). Any other string is a bad row.
      if (fields.length !== header.length || !id || !owner || rows.has(id)
          || (incident && incident !== '無' && incident.length !== 26)
          || !validDay(added) || !validDay(expires) || !/^[01]$/.test(enabled) || !/^[01]$/.test(hard)) {
        throw Error('row');
      }
      const expiresEff = CLASS_EXPIRY_IDS.has(id) ? effectiveExpiry(expires, id, renewals) : expires;
      rows.set(id, enabled === '0' ? 'skipped_disabled'
        : hard === '0' && today > expiresEff ? 'skipped_expired' : 'run');
    }
    return id => {
      if (rows.has(id)) return rows.get(id);
      if (observers && observers.has(id)) return 'observer';
      return 'skipped_unregistered';
    };
  } catch {
    return id => observers?.has(id) ? 'observer' : 'run';
  }
}

function validDay(day) {
  return /^\d{4}-\d\d-\d\d$/.test(day) && new Date(day).toISOString().slice(0, 10) === day;
}

// --- class-gate renewals (gate-renewals.tsv) ---
// The three depth0-delegate-gate rule classes (hooks/depth0-delegate-gate.js) expire independently;
// a renewal row `<class-id>\t<YYYY-MM-DD>` extends that class's registry expires. The file lives
// beside the class event file: dirname(AUTOPILOT_GATE_EVENTS) when set ('off' falls back to the
// default state dir), else the autopilot state dir — the same resolution both the hook and
// scripts/gate-prune.js use, so the writer and the judges always meet at one path.
const CLASS_EXPIRY_IDS = new Set(['depth0-secret-print', 'depth0-tmux-server', 'depth0-recursive-delete']);

function renewalsFile(env = process.env) {
  const override = env.AUTOPILOT_GATE_EVENTS;
  if (override && override !== 'off') return path.join(path.dirname(override), 'gate-renewals.tsv');
  const state = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state');
  return path.join(state, 'autopilot', 'gate-renewals.tsv');
}

// id → day. Last row wins for the same id; a missing/unreadable file or a bad row counts as no renewal.
function readRenewals(env = process.env) {
  const map = new Map();
  try {
    const text = fs.readFileSync(renewalsFile(env), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const cols = line.split('\t');
      if (cols.length !== 2 || !validDay(cols[1])) continue;
      map.set(cols[0], cols[1]);
    }
  } catch { /* missing or unreadable: no renewal */ }
  return map;
}

// Effective expiry = the later of the registry row's expires and the class's renewal date.
function effectiveExpiry(expires, id, renewals) {
  const renewed = renewals instanceof Map ? renewals.get(id) : undefined;
  return renewed && renewed > expires ? renewed : expires;
}

module.exports = { registry, register, renewalsFile, readRenewals, effectiveExpiry, localDay, plusDays, CLASS_EXPIRY_IDS };

// The shell owns stdin until a skip is certain. Only the terminal native stage logs.
if (require.main === module) {
  if (process.argv[2] === 'register-locked') {
    try {
      const result = registerLocked(...process.argv.slice(3));
      process.exit(result === 'duplicate' ? 2 : result ? 0 : 1);
    } catch { process.exit(1); }
  }
  const { gateResult } = require('./hook-log.js');
  const [cmd, gate, code, output, marker, start] = process.argv.slice(2);
  try {
    const result = cmd === 'record'
      ? gateResult(Number(code), fs.readFileSync(output, 'utf8'), marker) : cmd;
    recordGate(gate, result, Number(start) ? Date.now() - Number(start) : 0, fs.readFileSync(0));
  } catch { /* telemetry cannot override a native exit */ }
}
