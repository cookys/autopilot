#!/usr/bin/env node
'use strict';
// engine-quota.js — one read of implementer concurrency and quota before a seat dispatches.
//   node scripts/engine-quota.js [--json] [--dir DIR] [--fleet-json FILE] [--fleet-cmd EXE]
// Ledger: the dispatch-runs directory dispatch-status.js reads (manifestDir / --dir).
// RUNNING matches dispatch-status.js probeAlive: lock held, else scope active or pid alive.
// Lock free is GONE even if the pid still answers (pid reuse). ended_at is GONE.
// Unknown probes are not running. Unreadable numbers stay null, never 0.
//
// Local caps are the team-wide limit 14 for glm_local and qwen_local (PM 01M9D5B5).
// grok and kimi quota: `fleet seats --quota --json` (15s). minimax (runner pi) has no quota source.
//
// Env: AUTOPILOT_DISPATCH_RUNS_DIR, AUTOPILOT_FLEET_QUOTA_JSON_FILE, AUTOPILOT_FLEET_QUOTA_CMD.
// Does not read ~/.claude.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { manifestDir } = require('./dispatch-status');
const { engineReadings } = require('./lib/quota-table');

// Team-wide parallel cap for each local implementer engine. PM ruling 01M9D5B5.
const LOCAL_CAP = 14;
const FLEET_TIMEOUT_MS = 15000;
const FLEET_SOURCE = 'fleet seats --quota --json';

const ENGINES = ['glm_local', 'qwen_local', 'grok', 'kimi', 'minimax'];

function probeLock(lockPath) {
  if (!lockPath) return 'n/a';
  if (!fs.existsSync(lockPath)) return 'n/a';
  const r = spawnSync('flock', ['-n', lockPath, 'true'], { stdio: 'ignore', timeout: 5000 });
  if (r.error || typeof r.status !== 'number') return 'unsupported';
  if (r.status === 0) return 'free';
  return 'held';
}

function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'n/a';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    if (err && err.code === 'EPERM') return 'alive';
    return 'dead';
  }
}

function probeScope(unit) {
  if (!unit) return 'n/a';
  const r = spawnSync('systemctl', ['--user', 'is-active', unit], { stdio: 'ignore', timeout: 5000 });
  if (r.error || typeof r.status !== 'number') return 'n/a';
  return r.status === 0 ? 'active' : 'inactive';
}

// Same verdict as scripts/dispatch-status.js probeAlive.
function probeAlive(manifest) {
  const liveness = {
    lock: probeLock(manifest ? manifest.lock_path : null),
    pid: probePid(manifest ? manifest.pid : null),
    scope: probeScope(manifest ? manifest.scope_unit : null),
  };
  let alive;
  if (liveness.lock === 'held') alive = true;
  else if (liveness.lock === 'free') alive = false;
  else if (liveness.scope === 'active' || liveness.pid === 'alive') alive = true;
  else if (liveness.pid === 'n/a' && liveness.scope === 'n/a') alive = null;
  else alive = false;
  return alive;
}

function isImplementer(m) {
  const role = m.role == null || m.role === '' ? 'implementer' : String(m.role);
  return role === 'implementer';
}

function engineOf(m) {
  if (!m || typeof m !== 'object' || !isImplementer(m)) return null;
  if (m.runner === 'local') {
    if (m.endpoint === 'glm_local' || m.endpoint === 'qwen_local') return m.endpoint;
    if (m.endpoint === 'qwen27b_local') return 'qwen_local';
    return null;
  }
  if (m.runner === 'grok') return 'grok';
  if (m.runner === 'kimi') return 'kimi';
  if (m.runner === 'pi') return 'minimax';
  return null;
}

function isRunning(m) {
  if (m.ended_at) return false;
  return probeAlive(m) === true;
}

function countRunning(dir) {
  const counts = Object.fromEntries(ENGINES.map((e) => [e, 0]));
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return { counts: null, error: err.message };
  }
  for (const name of names) {
    if (!name.endsWith('.manifest.json')) continue;
    let m;
    try {
      m = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    const engine = engineOf(m);
    if (!engine || !isRunning(m)) continue;
    counts[engine] += 1;
  }
  return { counts, error: null };
}

function finiteOrNull(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function resetOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  return null;
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function isSevenDayLabel(v) {
  if (!nonEmptyString(v)) return false;
  const s = v.toLowerCase().replace(/[\s_-]+/g, '');
  return s === '7d' || s === '7day' || s === '7days' || s === 'week' || s === 'weekly' || s.includes('sevenday');
}

// Live `fleet seats --quota --json` puts the 7-day reset on windows[].
// A name/kind/window label picks that window; with none of those fields, the
// latest resets_at_ms is the 7-day window (the 5h window resets sooner).
function sevenDayWindow(windows) {
  if (!Array.isArray(windows)) return null;
  const rows = windows.filter((w) => w && typeof w === 'object');
  if (!rows.length) return null;
  const labeled = rows.filter((w) => (
    nonEmptyString(w.name) || nonEmptyString(w.kind) || nonEmptyString(w.window)
  ));
  if (!labeled.length) {
    let best = null;
    let bestMs = -Infinity;
    for (const w of rows) {
      const ms = typeof w.resets_at_ms === 'number' && Number.isFinite(w.resets_at_ms) ? w.resets_at_ms : -Infinity;
      if (ms >= bestMs) {
        bestMs = ms;
        best = w;
      }
    }
    return best;
  }
  return labeled.find((w) => isSevenDayLabel(w.name) || isSevenDayLabel(w.kind) || isSevenDayLabel(w.window)) || null;
}

function isoFromMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function quotaFromEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return { used_7d: null, used_5h: null, reset_at: null };
  }
  const win = sevenDayWindow(entry.windows);
  // Null or missing schema fields fall through. finiteOrNull(0) / resetOrNull(0) stay.
  const used7 = finiteOrNull(entry.used_7d)
    ?? finiteOrNull(entry.seven_day_pct)
    ?? (win ? finiteOrNull(win.used_pct) : null);
  let used5 = null;
  if (entry.five_hour_na !== true) {
    used5 = finiteOrNull(entry.used_5h) ?? finiteOrNull(entry.five_hour_pct);
  }
  const reset = resetOrNull(entry.reset_at)
    ?? (win ? isoFromMs(win.resets_at_ms) : null)
    ?? resetOrNull(entry.resets_at);
  return {
    used_7d: finiteOrNull(used7),
    used_5h: finiteOrNull(used5),
    reset_at: reset,
    observed_at: isoFromMs(entry.seen_at_ms),
  };
}

function entryFor(data, engine) {
  if (Array.isArray(data)) {
    const rows = data.filter((r) => r && (r.harness === engine || r.engine === engine));
    if (!rows.length) return null;
    rows.sort((a, b) => {
      const am = typeof a.quota_written_at_ms === 'number' ? a.quota_written_at_ms : -Infinity;
      const bm = typeof b.quota_written_at_ms === 'number' ? b.quota_written_at_ms : -Infinity;
      return bm - am;
    });
    return rows[0];
  }
  if (!data || typeof data !== 'object') return null;
  if (data.harness && typeof data.harness === 'object' && !Array.isArray(data.harness) && data.harness[engine]) {
    return data.harness[engine];
  }
  if (data[engine] && typeof data[engine] === 'object') return data[engine];
  return null;
}

// A live table carries one `kind: "harness"` row per courier and account; take the reading
// lib/quota-table.js takes, not whichever row happens to come first. Null when the table has no
// such row for the engine (seat rows or the object form: entryFor/quotaFromEntry answer).
function quotaFromReading(reading) {
  if (!reading) return null;
  return {
    used_7d: reading.used_pct,
    used_5h: reading.five_hour ? reading.five_hour.used_pct : null,
    reset_at: isoFromMs(reading.reset_ms),
    observed_at: isoFromMs(reading.last_read_ms),
    stale: reading.stale,
  };
}

function readFleet(opts) {
  if (opts.fleetJson) {
    try {
      const raw = fs.readFileSync(opts.fleetJson, 'utf8');
      return { ok: true, data: JSON.parse(raw) };
    } catch (err) {
      return { ok: false, error: `fleet quota file: ${err.message}` };
    }
  }
  const cmd = opts.fleetCmd;
  if (!cmd) {
    return { ok: false, error: 'fleet seats --quota --json: command not set' };
  }
  const r = spawnSync(cmd, ['seats', '--quota', '--json'], {
    encoding: 'utf8',
    timeout: FLEET_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error) {
    const why = r.error.code === 'ETIMEDOUT' ? 'timeout 15s' : r.error.message;
    return { ok: false, error: `fleet seats --quota --json: ${why}` };
  }
  if (r.status !== 0) {
    const tail = String(r.stderr || '').trim().split('\n').filter(Boolean).pop() || '';
    const bit = tail ? `: ${tail}` : '';
    return { ok: false, error: `fleet seats --quota --json exit ${r.status}${bit}` };
  }
  try {
    return { ok: true, data: JSON.parse(r.stdout) };
  } catch (err) {
    return { ok: false, error: `fleet seats --quota --json: invalid JSON (${err.message})` };
  }
}

function blank(engine) {
  return {
    engine,
    running: null,
    cap: null,
    used_7d: null,
    used_5h: null,
    reset_at: null,
    source: null,
    observed_at: null,
    note: null,
  };
}

function buildRows(opts) {
  const dir = opts.dir || manifestDir();
  const counted = countRunning(dir);
  const fleet = readFleet(opts);
  const readings = fleet.ok && Array.isArray(fleet.data) ? engineReadings(fleet.data) : new Map();
  const rows = ENGINES.map((engine) => {
    const row = blank(engine);
    if (counted.counts) row.running = counted.counts[engine];
    if (engine === 'glm_local' || engine === 'qwen_local') {
      row.cap = LOCAL_CAP;
      row.source = 'PM 01M9D5B5';
      row.note = 'team cap 14 (PM 01M9D5B5)';
    } else if (engine === 'minimax') {
      row.note = 'no quota source (fleet has none)';
    } else if (!fleet.ok) {
      row.note = fleet.error;
    } else {
      const q = quotaFromReading(readings.get(engine)) || quotaFromEntry(entryFor(fleet.data, engine));
      row.used_7d = q.used_7d;
      row.used_5h = q.used_5h;
      row.reset_at = q.reset_at;
      row.observed_at = q.observed_at;
      row.source = FLEET_SOURCE;
      if (q.stale) row.note = 'stale reading';
      else if (q.used_7d === null && q.used_5h === null) row.note = 'no reading in the fleet table';
    }
    if (counted.error && (engine === 'glm_local' || engine === 'qwen_local' || engine === 'minimax')) {
      row.note = `ledger unreadable: ${counted.error}`;
    } else if (counted.error && fleet.ok) {
      row.note = `ledger unreadable: ${counted.error}`;
    } else if (counted.error && !fleet.ok && (engine === 'grok' || engine === 'kimi')) {
      row.note = `${fleet.error}; ledger unreadable: ${counted.error}`;
    }
    return row;
  });
  return rows;
}

function cell(v) {
  if (v === null || v === undefined) return '-';
  return String(v);
}

function formatTable(rows) {
  const cols = ['engine', 'running', 'cap', 'used_7d', 'used_5h', 'reset_at', 'source', 'observed_at', 'note'];
  const width = {};
  for (const c of cols) width[c] = c.length;
  for (const row of rows) {
    for (const c of cols) width[c] = Math.max(width[c], cell(row[c]).length);
  }
  const line = (row) => cols.map((c) => cell(row[c]).padEnd(width[c])).join('  ');
  const header = Object.fromEntries(cols.map((c) => [c, c]));
  return [line(header), ...rows.map(line)].join('\n') + '\n';
}

function parseArgs(argv) {
  const out = { json: false, dir: null, fleetJson: null, fleetCmd: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--dir') out.dir = argv[++i];
    else if (a === '--fleet-json') out.fleetJson = argv[++i];
    else if (a === '--fleet-cmd') out.fleetCmd = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!out.fleetJson && process.env.AUTOPILOT_FLEET_QUOTA_JSON_FILE) {
    out.fleetJson = process.env.AUTOPILOT_FLEET_QUOTA_JSON_FILE;
  }
  if (!out.fleetCmd) out.fleetCmd = process.env.AUTOPILOT_FLEET_QUOTA_CMD || 'fleet';
  if (out.fleetJson) out.fleetCmd = null;
  return out;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(
      'Usage: node scripts/engine-quota.js [--json] [--dir DIR] [--fleet-json FILE] [--fleet-cmd EXE]\n',
    );
    return 0;
  }
  const rows = buildRows(opts);
  if (opts.json) process.stdout.write(`${JSON.stringify(rows)}\n`);
  else process.stdout.write(formatTable(rows));
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

// entryFor/quotaFromEntry exported for scripts/lib/quota-skip.js (same normalization,
// no behavior change — quota-skip only re-reads the same fleet quota payload).
module.exports = { buildRows, probeAlive, engineOf, isRunning, LOCAL_CAP, entryFor, quotaFromEntry };
