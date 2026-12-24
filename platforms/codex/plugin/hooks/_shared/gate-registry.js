'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { recordGate } = require('./hook-log.js');
const { INCOMPLETE_DENIES, INCOMPLETE_COVERS } = require('./guard-progress.js');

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

// --- note: record one gate decision from a bash script with no hook of its own ---
// `node hooks/_shared/gate-registry.js note <id> <block|allow> [--reason <text>]`
// Writes exactly the same gate-events.jsonl row a hook writes (via recordGate):
// block -> result 'deny' (what gate-prune counts as a block), allow -> 'allow'.
// The reason is masked with the shared maskSecrets and truncated before it is
// hashed into the row's digest; it is never stored in plaintext. stdin is
// never read and no marker file is involved.
const NOTE_RESULTS = { block: 'deny', allow: 'allow' };
const NOTE_REASON_MAX = 200;

function registryIds(dir = path.dirname(__dirname)) {
  const file = path.join(dir, 'gates-registry.tsv');
  const data = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  const header = parseHeader(data.shift());
  const at = header.indexOf('id');
  const ids = new Set();
  for (const line of data) {
    const id = line.split('\t')[at];
    if (id) ids.add(id);
  }
  return ids;
}

function noteEnvStr(env, key) {
  const v = env ? env[key] : process.env[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

// Same target resolution as recordGate's (hook-log.js), so a write check here
// looks at the file recordGate actually appends to.
function gateEventsTarget(env = process.env) {
  const override = noteEnvStr(env, 'AUTOPILOT_GATE_EVENTS');
  if (override && override.toLowerCase() === 'off') return null;
  if (override) return override;
  const state = noteEnvStr(env, 'XDG_STATE_HOME') || path.join(noteEnvStr(env, 'HOME') || os.homedir(), '.local', 'state');
  return path.join(state, 'autopilot', 'gate-events.jsonl');
}

function fileSize(file) {
  try { return fs.statSync(file).isFile() ? fs.statSync(file).size : 0; } catch { return 0; }
}

function lastLineMatches(file, gate, result) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const last = JSON.parse(lines[lines.length - 1]);
    return last && last.gate === gate && last.result === result;
  } catch { return false; }
}

function note(id, result, reason, env = process.env) {
  if (!id) { process.stderr.write('note: missing gate id\n'); return 2; }
  if (!Object.prototype.hasOwnProperty.call(NOTE_RESULTS, result)) {
    process.stderr.write(`note: result must be block or allow, got "${result}"\n`); return 2;
  }
  let ids;
  try { ids = registryIds(); } catch (e) {
    process.stderr.write(`note: cannot read gates-registry.tsv: ${e && e.message}\n`); return 2;
  }
  if (!ids.has(id)) {
    process.stderr.write(`note: gate "${id}" is not in gates-registry.tsv\n`); return 2;
  }
  let raw = '';
  if (reason) {
    let maskSecrets;
    // ../../scripts from hooks/_shared in the real repo; ../scripts when a
    // sandbox keeps the scripts tree one level below the copied _shared.
    for (const rel of ['../../scripts/lib/mask-secrets', '../scripts/lib/mask-secrets']) {
      try { maskSecrets = require(rel).maskSecrets; break; } catch { /* try next location */ }
    }
    if (!maskSecrets) { process.stderr.write('note: masking helper unavailable, not recording\n'); return 1; }
    raw = JSON.stringify({ tool_input: maskSecrets(reason).slice(0, NOTE_REASON_MAX) });
  }
  const target = gateEventsTarget(env);
  if (!target) { process.stderr.write('note: AUTOPILOT_GATE_EVENTS is off, not recording\n'); return 1; }
  const before = fileSize(target);
  recordGate(id, NOTE_RESULTS[result], 0, raw, env);
  // recordGate swallows write errors; verify the row landed (size grew, or the
  // file rotated and our row is the new last line) before claiming success.
  if (fileSize(target) > before || lastLineMatches(target, id, NOTE_RESULTS[result])) return 0;
  process.stderr.write(`note: warning: could not write gate event for "${id}"\n`);
  return 1;
}

function noteHelp() {
  return [
    'usage: node hooks/_shared/gate-registry.js note <gate-id> <block|allow> [--reason <text>]',
    '',
    'Record one gate decision into gate-events.jsonl for gates with no hook of',
    'their own (bash scripts in other repos). block counts as a true block in',
    'gate-prune; allow does not. The id must be listed in hooks/gates-registry.tsv.',
    '',
    'bash example:',
    '  if ! check_something; then',
    '    node "$PLUGIN_ROOT/hooks/_shared/gate-registry.js" note my-gate block --reason "blocked by policy" || true',
    '    exit 1',
    '  fi',
    '  node "$PLUGIN_ROOT/hooks/_shared/gate-registry.js" note my-gate allow || true',
    '',
  ].join('\n');
}

function noteCli(argv) {
  if (argv[0] === '--help' || argv[0] === '-h') { process.stdout.write(noteHelp()); return 0; }
  const [id, result, ...rest] = argv;
  let reason = '';
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--reason') {
      if (i + 1 >= rest.length) { process.stderr.write('note: --reason needs a value\n'); return 2; }
      reason = rest[++i];
    } else if (rest[i] === '--help' || rest[i] === '-h') { process.stdout.write(noteHelp()); return 0; }
    else { process.stderr.write(`note: unknown argument: ${rest[i]}\n`); return 2; }
  }
  return note(id, result, reason);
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
  if (process.argv[2] === 'note') process.exit(noteCli(process.argv.slice(3)));
  if (process.argv[2] === 'register-locked') {
    try {
      const result = registerLocked(...process.argv.slice(3));
      process.exit(result === 'duplicate' ? 2 : result ? 0 : 1);
    } catch { process.exit(1); }
  }
  if (process.argv[2] === 'inner_timeout') {
    // inner_timeout <gate> <stage> <ms> [<stage> <ms>]...: fleet-hook-run.sh cut these stages. One row each.
    // The result is neither allow nor deny, so gate-prune counts it as neither.
    const [gate, ...cuts] = process.argv.slice(3);
    let raw;
    try { raw = fs.readFileSync(0); } catch { /* no payload */ }
    for (let i = 0; i + 1 < cuts.length; i += 2) {
      recordGate(gate, 'inner_timeout', Number(cuts[i + 1]), raw, process.env, { stage: cuts[i] });
    }
    return;
  }
  if (process.argv[2] === 'chain_abort') {
    // chain_abort <gate> <stage> <exit code | signal> <ms> [<guard> <class>]: the hook chain ended without finishing. One
    // row; of the payload only the tool name is used. The guard is given when the call was blocked because of it.
    const [gate, stage, how, ms, guard, cls] = process.argv.slice(3);
    let payload;
    try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { /* no payload */ }
    const tool = payload?.tool_name;
    const rc = /^\d+$/.test(how) ? Number(how) : null;
    const signal = rc === null ? how
      : Object.keys(os.constants.signals).find(name => rc === 128 + os.constants.signals[name]) || null;
    recordGate(gate, 'chain_abort', Number(ms), JSON.stringify({ tool_name: tool }), process.env,
      { stage, code: signal ? null : rc, signal, ...(guard ? { guard, path_class: cls } : {}) });
    // The guard was stopped before it could remember the command itself (guard-resend.js). Every member that blocks a
    // call it did not finish to judge is remembered the same way, so the unchanged resend is stopped without judging.
    if (INCOMPLETE_DENIES.has(guard) || guard === INCOMPLETE_COVERS) {
      try { require('../claude-home-read-guard.js').rememberBlocked(payload); } catch { /* judged as usual next time */ }
    }
    return;
  }
  const { gateResult } = require('./hook-log.js');
  const [cmd, gate, code, output, marker, start] = process.argv.slice(2);
  try {
    const result = cmd === 'record'
      ? gateResult(Number(code), fs.readFileSync(output, 'utf8'), marker) : cmd;
    recordGate(gate, result, Number(start) ? Date.now() - Number(start) : 0, fs.readFileSync(0));
  } catch { /* telemetry cannot override a native exit */ }
}
