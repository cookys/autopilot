#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { mkdirp } = require('./lib/safe-mkdirp');

function resolveStateDir() {
  if (process.env.AUTOPILOT_STATE_DIR) {
    return process.env.AUTOPILOT_STATE_DIR;
  }
  if (process.env.XDG_STATE_HOME) {
    return path.join(process.env.XDG_STATE_HOME, 'autopilot');
  }
  return path.join(os.homedir(), '.local', 'state', 'autopilot');
}

function outboxPath(stateDir = resolveStateDir()) {
  return path.join(stateDir, 'native-msg-outbox.jsonl');
}

function isFleetAddress(to) {
  if (typeof to !== 'string') return false;
  const parts = to.split('/');
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

function readRows(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const rows = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // skip malformed line
    }
  }
  return rows;
}

// A lock whose holder died (killed at the hook timeout, OOM) is never released; without a steal every later
// caller spins out its whole deadline (the repeated 5 s hook timeouts seen on ctl, 2026-12-03). A lock is stale
// when its holder pid is gone. A live pid is never robbed, however old the lock. Age (STALE_LOCK_MS) only decides
// when no pid can be read (empty or half-written file, unparsable content).
const STALE_LOCK_MS = 3000;

function lockIsStale(lockPath, forUnlink = false) {
  try {
    const age = Date.now() - fs.statSync(lockPath).mtimeMs;
    const pid = parseInt(fs.readFileSync(lockPath, 'utf8'), 10);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        return err.code === 'ESRCH';
      }
    }
    return age > STALE_LOCK_MS;
  } catch {
    // vanished since the failed open: the retry takes it. Never a reason to unlink: a new holder may be there now.
    return !forUnlink;
  }
}

// Removing a stale lock happens under a short takeover mutex and re-checks staleness inside it, so a second
// contender that judged the same lock stale earlier cannot delete the fresh lock the first one just created.
function takeoverStale(lockPath) {
  const tk = `${lockPath}.takeover`;
  try {
    const fd = fs.openSync(tk, 'wx');
    fs.writeFileSync(fd, `${process.pid}\n`);
    fs.closeSync(fd);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (lockIsStale(tk, true)) { try { fs.unlinkSync(tk); } catch {} }
    return;
  }
  try {
    if (lockIsStale(lockPath, true)) { try { fs.unlinkSync(lockPath); } catch {} }
  } finally {
    try { fs.unlinkSync(tk); } catch {}
  }
}

function acquireLock(lockPath, deadlineMs = 5000) {
  const start = Date.now();
  const content = `${process.pid}:${crypto.randomBytes(8).toString('hex')}\n`;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, content);
      fs.closeSync(fd);
      return () => {
        try {
          if (fs.readFileSync(lockPath, 'utf8') === content) fs.unlinkSync(lockPath);
        } catch {}
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (lockIsStale(lockPath)) {
        takeoverStale(lockPath);
        continue;
      }
      if (Date.now() - start >= deadlineMs) {
        throw new Error(`Timed out waiting for outbox lock: ${lockPath}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function writeRowsAtomic(filePath, rows) {
  const dir = path.dirname(filePath);
  mkdirp(dir);
  const tmpPath = path.join(dir, `.native-msg-outbox.${process.pid}.${Date.now()}.tmp`);
  const content = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function spillPath(stateDir) {
  return path.join(stateDir, 'native-msg-outbox.spill.jsonl');
}

// Record a batch under ONE lock and ONE outbox read. A Stop hook sees every peer message of the whole transcript on
// each run (a PM seat: thousands); one lock + one read per message was O(N^2) and took 3 s at 3000 rows, 39 s at
// 10000 (2026-12-04 repro), past the 5 s member timeout. When the lock cannot be had in time the rows are not lost:
// they go to a lock-free spill file (one O_APPEND write) that flush() merges and that dedupe and status() read.
// Returns one entry per item, null for a duplicate.
function recordMany(items, stateDir = resolveStateDir()) {
  mkdirp(stateDir);
  const filePath = outboxPath(stateDir);
  const spill = spillPath(stateDir);
  const entries = items.map(({ from, to, summary, ts, dedupeKey, refusal }) => ({
    id: crypto.randomUUID(),
    ts: ts || new Date().toISOString(),
    from: from || 'unknown',
    to,
    summary: String(summary || '').slice(0, 120),
    authorization: 'none',
    ...(refusal ? { refusal: 'hub_required' } : {}),
    replayed: false,
    ...(dedupeKey ? { dedupe_key: dedupeKey } : {}),
  }));
  const commit = () => {
    const seen = new Set();
    if (entries.some((e) => e.dedupe_key)) {
      for (const f of [filePath, spill]) for (const row of readRows(f)) if (row.dedupe_key) seen.add(row.dedupe_key);
    }
    const fresh = entries.map((e) => {
      if (e.dedupe_key) {
        if (seen.has(e.dedupe_key)) return null;
        seen.add(e.dedupe_key);
      }
      return e;
    });
    return fresh;
  };
  let release;
  try {
    release = acquireLock(path.join(stateDir, 'native-msg-outbox.lock'), 1500);
  } catch {
    const fresh = commit();
    const lines = fresh.filter(Boolean).map((e) => JSON.stringify(e)).join('\n');
    if (lines) fs.appendFileSync(spill, lines + '\n', 'utf8');
    return fresh;
  }
  try {
    const fresh = commit();
    const lines = fresh.filter(Boolean).map((e) => JSON.stringify(e)).join('\n');
    if (lines) fs.appendFileSync(filePath, lines + '\n', 'utf8');
    return fresh;
  } finally { release(); }
}

function record(item, stateDir = resolveStateDir()) {
  return recordMany([item], stateDir)[0];
}

// Move spilled rows into the outbox. Caller holds the outbox lock.
function drainSpill(stateDir) {
  const spill = spillPath(stateDir);
  if (!fs.existsSync(spill)) return;
  const taken = `${spill}.${process.pid}.taking`;
  fs.renameSync(spill, taken);
  const have = new Set(readRows(outboxPath(stateDir)).map((r) => r.id));
  const rows = readRows(taken).filter((r) => !have.has(r.id));
  if (rows.length) fs.appendFileSync(outboxPath(stateDir), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  fs.unlinkSync(taken);
}

function flush({ fleetBin } = {}, stateDir = resolveStateDir()) {
  const bin = fleetBin || process.env.FLEET_BIN || 'fleet';
  mkdirp(stateDir);
  const filePath = outboxPath(stateDir);
  const lockPath = path.join(stateDir, 'native-msg-outbox.lock');
  // The flush lock serialises flushes; the outbox lock is held only to read and to merge back, never across the
  // slow `fleet send` calls, so record() is not blocked and its rows are kept.
  const releaseFlush = acquireLock(path.join(stateDir, 'native-msg-outbox.flush.lock'), 5000);
  try {
    const releaseRead = acquireLock(lockPath, 5000);
    let rows;
    try { drainSpill(stateDir); rows = readRows(filePath); } finally { releaseRead(); }

    const updates = new Map(); // id -> fields to merge
    let sent = 0;
    let failed = 0;
    let unreplayable = 0;

    for (const row of rows) {
      if (row.replayed === true || row.unreplayable === true) continue;
      if (!isFleetAddress(row.to)) {
        updates.set(row.id, { unreplayable: true });
        unreplayable++;
        continue;
      }
      const msg = `[native 補送] ${row.ts} ${row.from} → ${row.to}: ${row.summary}`;
      try {
        execFileSync(bin, ['send', row.to, msg], {
          timeout: 10000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        updates.set(row.id, { replayed: true, replayed_at: new Date().toISOString() });
        sent++;
      } catch {
        failed++;
      }
    }

    if (updates.size) {
      const release = acquireLock(lockPath, 5000);
      try {
        const fresh = readRows(filePath);
        for (const row of fresh) {
          const u = updates.get(row.id);
          if (u) Object.assign(row, u);
        }
        writeRowsAtomic(filePath, fresh);
      } finally { release(); }
    }
    return { sent, failed, unreplayable };
  } finally {
    releaseFlush();
  }
}

function status(stateDir = resolveStateDir()) {
  const rows = readRows(outboxPath(stateDir)).concat(readRows(spillPath(stateDir)));
  let pending = 0;
  let replayed = 0;
  let unreplayable = 0;
  for (const row of rows) {
    if (row.unreplayable === true) {
      unreplayable++;
    } else if (row.replayed === true) {
      replayed++;
    } else {
      pending++;
    }
  }
  return { pending, replayed, unreplayable };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      args[key] = val;
    }
  }
  return args;
}

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (cmd === 'record') {
    if (!args.to) {
      console.error('Usage: native-msg-outbox.js record --from <addr> --to <addr|session> --summary <text> [--ts ISO]');
      process.exit(2);
    }
    const entry = record({
      from: args.from || process.env.AUTOPILOT_FLEET_ADDRESS || 'unknown',
      to: args.to,
      summary: args.summary || '',
      ts: args.ts,
    });
    console.log(JSON.stringify(entry));
  } else if (cmd === 'flush') {
    const res = flush({ fleetBin: args['fleet-bin'] });
    console.log(JSON.stringify(res));
  } else if (cmd === 'status') {
    console.log(JSON.stringify(status()));
  } else {
    console.error('Usage: native-msg-outbox.js <record|flush|status> [options]');
    process.exit(2);
  }
}

module.exports = {
  resolveStateDir,
  outboxPath,
  isFleetAddress,
  readRows,
  record,
  recordMany,
  spillPath,
  acquireLock,
  flush,
  status,
};
