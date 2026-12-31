'use strict';
/**
 * handoff-store: one immutable file per handoff, per seat.
 * Dir: <root>/<seat>/ with root = $AUTOPILOT_HANDOFF_ROOT or ~/.local/state/autopilot/handoff (dir 0700, files 0600).
 * File: <seq6>-<UTC yyyymmddThhmmssZ>-<trigger>.md. Pointers LATEST and LATEST_WITH_NOTE hold one file name;
 * index.jsonl has one row per live file. All writes happen inside a per-seat lock (O_EXCL lockfile, 3 s wait,
 * a lock older than 30 s is stale and may be taken). Plan: docs/plans/2026-12-01-seat-handoff-files.md (P1).
 * Node built-ins only; no shell.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 12 * 1024;
const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 30000;
const KEEP_NOTE_COUNT = 30;
const KEEP_NOTE_MS = 14 * 24 * 3600 * 1000;
const KEEP_AUTO_COUNT = 10;
const SEAT_RE = /^[A-Za-z0-9._-]+$/;
const TRIGGERS = new Set(['precompact', 'stop', 'seat-close', 'manual']);

function root(env = process.env) {
  return env.AUTOPILOT_HANDOFF_ROOT || path.join(os.homedir(), '.local', 'state', 'autopilot', 'handoff');
}

function validSeat(seat) {
  return typeof seat === 'string' && SEAT_RE.test(seat) && !seat.includes('..') && seat !== '.';
}

function seatDir(seat, env = process.env) {
  if (!validSeat(seat)) throw new Error(`invalid seat name: ${JSON.stringify(seat)}`);
  return path.join(root(env), seat);
}

// v2 key (plan fleet-views-resume §1.2): <root>/v2/<base64url(UTF-8 full address)>, no padding. The legacy dir
// <root>/<member> stays readable: the reader asks v2 first and falls back to it only when v2 holds no handoff file.
function normAddress(v) {
  const a = String(v || '').trim().replace(/@.*$/, '');
  return /^[^/\s@]+\/[^/\s@]+\/[^/\s@]+$/.test(a) ? a : '';
}

// The key hashes the NORMALISED address (no @host suffix, ns/courier/member), so migrate and every reader agree.
function v2Key(address) {
  const a = normAddress(address);
  if (!a) throw new Error(`invalid full address: ${JSON.stringify(address)}`);
  return Buffer.from(a, 'utf8').toString('base64url');
}

function v2Dir(address, env = process.env) {
  return path.join(root(env), 'v2', v2Key(address));
}

const FILE_RE = /^\d{6}-\d{8}T\d{6}Z-[a-z-]+\.md$/;

// "No file" means no file matching the handoff rule in the dir, not a missing dir (an empty v2 dir falls back).
function handoffFiles(dir) {
  try { return fs.readdirSync(dir).filter((n) => FILE_RE.test(n)).sort(); } catch { return []; }
}

// Marker <root>/v2/.members/<member> (written by migrate --apply) holds the full address the member moved to, so a
// caller without an address still lands in v2. The leading dot keeps it clear of the base64url v2 keys.
function markerFile(seat, env = process.env) {
  return path.join(root(env), 'v2', '.members', seat);
}

function writeMigratedMarker(seat, address, env = process.env) {
  const f = markerFile(seat, env);
  mkdir0700(path.dirname(f));
  writeAtomic(f, String(address).trim() + '\n');
}

function readMigratedAddress(seat, env = process.env) {
  try { return fs.readFileSync(markerFile(seat, env), 'utf8').trim() || null; } catch { return null; }
}

// The one rule for where a seat's handoffs live, shared by commit and every reader: with an address, v2 only once it
// holds a handoff file; without one, v2 when the migrate marker names it; else the legacy member dir.
function resolveDir(seat, address, env = process.env) {
  if (address) {
    try { const d = v2Dir(address, env); if (handoffFiles(d).length) return d; } catch { /* bad address: legacy */ }
  } else if (validSeat(seat)) {
    const marked = readMigratedAddress(seat, env);
    if (marked) { try { return v2Dir(marked, env); } catch { /* bad marker: legacy */ } }
  }
  return seatDir(seat, env);
}

const sha16 = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function mkdir0700(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

function writeAtomic(file, data) {
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function withLock(dir, fn) {
  const lock = path.join(dir, '.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lock); continue; }
      } catch { continue; }
      if (Date.now() > deadline) return { ok: false, error: 'lock_timeout' };
      sleep(20);
    }
  }
  try { return fn(); } finally { try { fs.unlinkSync(lock); } catch { /* already gone */ } }
}

function readIndex(dir) {
  try {
    return fs.readFileSync(path.join(dir, 'index.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

function readPointer(dir, name) {
  try { return fs.readFileSync(path.join(dir, name), 'utf8').trim() || null; } catch { return null; }
}

function writeIndex(dir, rows) {
  writeAtomic(path.join(dir, 'index.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}

// Move files past retention to archive/<YYYYMM>/. Notes: newest 30 OR younger than 14 days. Auto-only: newest 10.
// The files LATEST and LATEST_WITH_NOTE point at never move.
function rotate(dir, rows, nowMs) {
  const pinned = new Set([readPointer(dir, 'LATEST'), readPointer(dir, 'LATEST_WITH_NOTE')].filter(Boolean));
  const bySeqDesc = [...rows].sort((a, b) => b.seq - a.seq);
  const notes = bySeqDesc.filter((r) => r.has_model_note);
  const autos = bySeqDesc.filter((r) => !r.has_model_note);
  const drop = new Set();
  notes.forEach((r, i) => { if (i >= KEEP_NOTE_COUNT && nowMs - Date.parse(r.ts) > KEEP_NOTE_MS) drop.add(r.file); });
  autos.forEach((r, i) => { if (i >= KEEP_AUTO_COUNT) drop.add(r.file); });
  for (const f of pinned) drop.delete(f);
  if (!drop.size) return rows;
  for (const r of rows) {
    if (!drop.has(r.file)) continue;
    const ym = r.file.split('-')[1].slice(0, 6);
    const dest = path.join(dir, 'archive', ym);
    mkdir0700(dest);
    try { fs.renameSync(path.join(dir, r.file), path.join(dest, r.file)); } catch { /* already moved */ }
  }
  return rows.filter((r) => !drop.has(r.file));
}

/**
 * commit({ seat, trigger, session_id, expected_prev_seq, event_id, build, env, now })
 * build(ctx) runs inside the lock; ctx = { seq, ts, prev: {file, sha16, seq}|null, latestWithNote: {file, seq, text}|null }
 * and returns { text, has_model_note, open_ids, summary }.
 * Returns { ok:true, file, seq, sha16, bytes, duplicate? } or { ok:false, error } with error one of
 * stale_prev_seq | too_large | lock_timeout | build_failed.
 */
function commit(opts) {
  const { seat, trigger, build } = opts;
  const env = opts.env || process.env;
  if (!TRIGGERS.has(trigger)) return { ok: false, error: 'bad_trigger' };
  const dir = resolveDir(seat, opts.address, env);
  mkdir0700(root(env));
  mkdir0700(dir);
  return withLock(dir, () => {
    const rows = readIndex(dir);
    if (opts.event_id) {
      const dup = rows.find((r) => r.event_id === opts.event_id);
      if (dup) return { ok: true, duplicate: true, file: dup.file, seq: dup.seq, sha16: dup.sha16, bytes: dup.bytes };
    }
    const maxSeq = rows.reduce((m, r) => Math.max(m, r.seq), 0);
    if (opts.expected_prev_seq !== undefined && opts.expected_prev_seq !== null && Number(opts.expected_prev_seq) !== maxSeq) {
      return { ok: false, error: 'stale_prev_seq', current_seq: maxSeq };
    }
    const now = opts.now || new Date();
    const seq = maxSeq + 1;
    const prevRow = rows.find((r) => r.seq === maxSeq) || null;
    const noteName = readPointer(dir, 'LATEST_WITH_NOTE');
    let latestWithNote = null;
    if (noteName) {
      const nrow = rows.find((r) => r.file === noteName);
      try { latestWithNote = { file: noteName, seq: nrow ? nrow.seq : null, text: fs.readFileSync(path.join(dir, noteName), 'utf8') }; } catch { latestWithNote = null; }
    }
    let built;
    try {
      built = build({ seq, ts: now.toISOString(), prev: prevRow && { file: prevRow.file, sha16: prevRow.sha16, seq: prevRow.seq }, latestWithNote });
    } catch (e) { return { ok: false, error: 'build_failed', detail: String(e && e.message || e) }; }
    const buf = Buffer.from(built.text, 'utf8');
    if (buf.length > MAX_BYTES) return { ok: false, error: 'too_large', bytes: buf.length, limit: MAX_BYTES };
    const file = `${String(seq).padStart(6, '0')}-${stamp(now)}-${trigger}.md`;
    const row = {
      file, ts: now.toISOString(), seq, trigger, session_id: opts.session_id || null,
      seat_lease_id: opts.seat_lease_id || null, work_cursor: built.work_cursor || '',
      sha16: sha16(buf), bytes: buf.length,
      has_model_note: !!built.has_model_note, open_ids: built.open_ids || [], summary: built.summary || '',
    };
    if (opts.event_id) row.event_id = opts.event_id;
    if (built.compact_trigger) row.compact_trigger = built.compact_trigger;
    if (Array.isArray(built.missing) && built.missing.length) row.missing = built.missing;
    writeAtomic(path.join(dir, file), buf);
    let next = rows.concat(row);
    writeAtomic(path.join(dir, 'LATEST'), file + '\n');
    if (row.has_model_note) writeAtomic(path.join(dir, 'LATEST_WITH_NOTE'), file + '\n');
    writeIndex(dir, next);
    next = rotate(dir, next, now.getTime());
    if (next.length !== rows.length + 1) writeIndex(dir, next);
    return { ok: true, file, seq, sha16: row.sha16, bytes: row.bytes, seat_lease_id: row.seat_lease_id, work_cursor: row.work_cursor };
  });
}

// Background work still running when the seat was last cleared. A sidecar, not a handoff file: it must not change
// seq, pointers or open_ids. Written (or removed) by every clear trip; read by handoff-read on source=clear.
const BACKGROUND_FILE = 'BACKGROUND.json';
function writeBackground(seat, address, rows, session, env = process.env) {
  const dir = resolveDir(seat, address, env);
  const file = path.join(dir, BACKGROUND_FILE);
  if (!rows.length) { fs.rmSync(file, { force: true }); return; }
  mkdir0700(dir);
  writeAtomic(file, JSON.stringify({ at: Date.now(), session, rows }));
}
function readBackground(dir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, BACKGROUND_FILE), 'utf8'));
    return v && Number.isFinite(v.at) && Array.isArray(v.rows) ? v : null;
  } catch { return null; }
}

function writeBackgroundJson(seat, address, { sessionId, items }, env = process.env) {
  try {
    const dir = resolveDir(seat, address, env);
    mkdir0700(dir);
    writeAtomic(path.join(dir, 'background.json'), JSON.stringify({ schema_version: 1, seat, session_id: sessionId || null, written_at: new Date().toISOString(), items }));
    return true;
  } catch { return false; }
}
function readBackgroundJson(dir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'background.json'), 'utf8'));
    return v && v.schema_version === 1 && (v.items === null || Array.isArray(v.items)) && Number.isFinite(Date.parse(v.written_at)) ? v : null;
  } catch { return null; }
}

function writeResumeCache(seat, address, stdout, env = process.env) {
  try {
    const dir = resolveDir(seat, address, env);
    mkdir0700(dir);
    const at = Date.now();
    writeAtomic(path.join(dir, 'FLEET_RESUME_CACHE.json'), JSON.stringify({ at, observed_at: new Date(at).toISOString(), stdout }));
    return true;
  } catch { return false; }
}
function readResumeCache(seat, address, env = process.env) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(resolveDir(seat, address, env), 'FLEET_RESUME_CACHE.json'), 'utf8'));
    return v && Number.isFinite(v.at) && Number.isFinite(Date.parse(v.observed_at)) && typeof v.stdout === 'string' ? v : null;
  } catch { return null; }
}

module.exports = { writeResumeCache, readResumeCache, writeBackgroundJson, readBackgroundJson, writeBackground, readBackground, BACKGROUND_FILE, commit, root, seatDir, normAddress, v2Key, v2Dir, handoffFiles, resolveDir, writeMigratedMarker, readMigratedAddress, withLock, mkdir0700, validSeat, readIndex, readPointer, sha16, MAX_BYTES, TRIGGERS };
