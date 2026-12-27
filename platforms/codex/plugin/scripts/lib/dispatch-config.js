'use strict';
// dispatch-config.js — fleet dispatch_defaults + per-seat overrides (01MATMHQ9YV89W8Q315XTZCGCD).
// Precedence: explicit --runner/--model (caller, handled by dispatch-hetero) > seat override
// > dispatch_defaults (engine_by_repo before engine_by_size) > builtin routing-table.
// Only five item families are read. Invalid values fall through to the next layer with one
// stderr line; they never block a dispatch. Expired / corrupt overrides count as absent.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SIZES = Object.freeze(['XS', 'S', 'S_compile', 'M', 'L', 'XL']);
const SCALARS = Object.freeze(['max_attempts', 'max_parallel', 'disk_stop_gb']);
const MAX_REASON = 200;
const MAX_UNTIL_MS = 7 * 24 * 3600 * 1000;

function warn(line) { try { process.stderr.write(`${line}\n`); } catch {} }

function homeDir(env = process.env) {
  if (env.AUTOPILOT_HOME && env.AUTOPILOT_HOME !== '') return env.AUTOPILOT_HOME;
  return path.join(env.HOME || os.homedir(), '.autopilot');
}
function overrideDir(env = process.env) { return path.join(homeDir(env), 'dispatch-config'); }
function overridePath(seat, env = process.env) {
  const safe = String(seat || '').replace(/[^A-Za-z0-9_.-]/g, '_');
  return path.join(overrideDir(env), `${safe}.json`);
}
function statusPath(env = process.env) { return path.join(homeDir(env), 'dispatch-config-status.json'); }

// Single source for the repo name: AUTOPILOT_REPO, else the last segment of
// `git remote get-url origin` (trailing .git stripped), else the directory name.
function resolveRepo(env = process.env, cwd = process.cwd()) {
  if (env && env.AUTOPILOT_REPO && String(env.AUTOPILOT_REPO).trim()) return String(env.AUTOPILOT_REPO).trim();
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (url) {
      const seg = url.replace(/\/+$/, '').split(/[\\/]/).pop().replace(/\.git$/, '');
      if (seg) return seg;
    }
  } catch {}
  try { return path.basename(path.resolve(cwd)); } catch { return ''; }
}

function resolveSeat(env = process.env) {
  try {
    const hit = env.AUTOPILOT_FLEET_ADDRESS || env.FLEET_ADDRESS || env.FLEET_MEMBER || env.FLEET_SEAT;
    if (hit && String(hit).trim()) return String(hit).trim();
    const { resolveSeat: rs } = require('./agent-event-emit');
    const s = rs(env);
    return s && s !== 'unknown' ? s : null;
  } catch { return null; }
}

// Parse "engine_by_size.S" / "engine_by_repo.<repo>.<SIZE>" / scalar. Returns null when unknown.
function parseItem(key) {
  if (typeof key !== 'string') return null;
  if (SCALARS.includes(key)) return { kind: key, key };
  let m = /^engine_by_size\.([A-Za-z_]+)$/.exec(key);
  if (m && SIZES.includes(m[1])) return { kind: 'engine_by_size', size: m[1], key };
  // Repo names may contain dots (revival.3d): size is the last segment, repo is the rest.
  m = /^engine_by_repo\.(.+)\.([A-Za-z_]+)$/.exec(key);
  if (m && SIZES.includes(m[2])) return { kind: 'engine_by_repo', repo: m[1], size: m[2], key };
  return null;
}
function isItemKey(key) { return !!parseItem(key); }

function knownEngineNames(poolDoc) {
  const names = new Set();
  try {
    const rt = require('./routing-table');
    const table = rt.load && rt.load();
    const engines = (table && table.implementer_engines) || {};
    for (const [k, e] of Object.entries(engines)) {
      if (!e || typeof e !== 'object') continue;
      for (const v of [k, e.key, e.model, e.endpoint, ...(Array.isArray(e.aliases) ? e.aliases : [])]) if (typeof v === 'string' && v) names.add(v.toLowerCase());
    }
    const lf = table && table.local_first && table.local_first.size_model_order;
    if (lf) for (const v of Object.values(lf)) if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') names.add(x.toLowerCase());
  } catch {}
  if (poolDoc && typeof poolDoc === 'object') {
    for (const row of Array.isArray(poolDoc.local_engines) ? poolDoc.local_engines : []) {
      if (!row) continue;
      for (const v of [row.id, row.model, row.dispatch && row.dispatch.endpoint, ...((row.dispatch && row.dispatch.aliases) || [])]) if (typeof v === 'string' && v) names.add(v.toLowerCase());
    }
    for (const pool of Object.values(poolDoc.role_pools || {})) {
      for (const side of ['cloud', 'local']) for (const row of (pool && pool[side]) || []) if (row && typeof row.model === 'string') names.add(row.model.toLowerCase());
    }
  }
  return names;
}

// Returns '' when valid, else a reason. Lists must be non-empty arrays of known engine names.
function validateValue(key, value, poolDoc) {
  const item = parseItem(key);
  if (!item) return 'unknown_item';
  if (item.kind === 'engine_by_size' || item.kind === 'engine_by_repo') {
    if (!Array.isArray(value) || !value.length || !value.every((v) => typeof v === 'string' && v.trim())) return 'not_engine_list';
    const known = knownEngineNames(poolDoc);
    for (const v of value) if (!known.has(v.trim().toLowerCase())) return `unknown_engine:${v}`;
    return '';
  }
  if (key === 'max_parallel') return value === null || (Number.isSafeInteger(value) && value > 0) ? '' : 'not_positive_int_or_null';
  return Number.isSafeInteger(value) && value > 0 ? '' : 'not_positive_int';
}

// Only the {items: {...}} shape is recognised. Returns
// {status:'missing'|'ok'|'corrupt', items}; corrupt covers non-JSON and any
// JSON without a plain-object `items` (flat {item: value} shapes included).
function readOverrideChecked(seat, env = process.env) {
  if (!seat) return { status: 'missing', items: {} };
  let raw;
  try { raw = fs.readFileSync(overridePath(seat, env), 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return { status: 'missing', items: {} }; return { status: 'corrupt', items: {}, error: e && e.message }; }
  try {
    const doc = JSON.parse(raw);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !doc.items || typeof doc.items !== 'object' || Array.isArray(doc.items)) {
      return { status: 'corrupt', items: {}, error: 'override file has no items object' };
    }
    return { status: 'ok', items: doc.items };
  } catch (e) { return { status: 'corrupt', items: {}, error: e && e.message }; }
}
function readOverride(seat, env = process.env) {
  const r = readOverrideChecked(seat, env);
  if (r.status === 'corrupt') warn(`dispatch-config: warn seat override for ${seat} unreadable; ignoring`);
  return r.items;
}

function builtinOrderMap(env) {
  try { return require('./routing-table').load().local_first.size_model_order || {}; } catch { return {}; }
}

function defaultValue(key, { seat, repo, env = process.env, now = Date.now(), poolDoc } = {}) {
  const item = parseItem(key); if (!item) return null;
  const dd = poolDoc && poolDoc.dispatch_defaults && typeof poolDoc.dispatch_defaults === 'object' ? poolDoc.dispatch_defaults : null;
  if (!dd) return null;
  let dv;
  if (item.kind === 'engine_by_repo') dv = dd.engine_by_repo && dd.engine_by_repo[item.repo] && dd.engine_by_repo[item.repo][item.size];
  else if (item.kind === 'engine_by_size') dv = dd.engine_by_size && dd.engine_by_size[item.size];
  else dv = dd[item.kind];
  if (dv === undefined) return null;
  const why = validateValue(key, dv, poolDoc);
  if (why) { warn(`dispatch-config: warn dispatch_defaults ${key} invalid (${why}); falling through`); return null; }
  return { value: dv, source: 'default', reason: null, until: null, version: poolDoc && typeof poolDoc.version === 'number' ? poolDoc.version : null };
}
function builtinValue(key, { env = process.env, builtinMap, poolDoc } = {}) {
  const item = parseItem(key);
  if (!item || item.kind !== 'engine_by_size') return null;
  const map = builtinMap || builtinOrderMap(env);
  const v = map[item.size] ?? (item.size === 'S_compile' ? map.S : undefined);
  if (!Array.isArray(v)) return null;
  return { value: [...v], source: 'builtin', reason: null, until: null, version: poolDoc && typeof poolDoc.version === 'number' ? poolDoc.version : null };
}
// Valid, unexpired seat override for one key, or null (expired/invalid/absent).
function validOverride(key, { seat, env = process.env, now = Date.now(), poolDoc } = {}) {
  const s = seat || resolveSeat(env);
  if (!s) return null;
  const ov = readOverride(s, env)[key];
  if (!ov || typeof ov !== 'object') return null;
  const untilMs = Date.parse(String(ov.until || ov.expires_at || ''));
  if (!Number.isFinite(untilMs) || untilMs <= now) return null; // expired: absent, silent
  const why = validateValue(key, ov.value, poolDoc);
  if (why) { warn(`dispatch-config: warn override ${key} invalid (${why}); falling through`); return null; }
  return { value: ov.value, source: 'override', reason: ov.reason || null, until: new Date(untilMs).toISOString(), version: poolDoc && typeof poolDoc.version === 'number' ? poolDoc.version : null };
}
function effectiveItem(key, { seat, repo, env = process.env, now = Date.now(), poolDoc, builtinMap } = {}) {
  const item = parseItem(key);
  if (!item) return null;
  const version = poolDoc && typeof poolDoc.version === 'number' ? poolDoc.version : null;
  const ctx = { seat, repo: item.repo || repo, env, now, poolDoc, builtinMap };
  if (item.size) {
    const { entry, order } = orderForSize({ ...ctx, size: item.size });
    if (entry) return { ...entry, value: order };
  } else {
    const scalar = validOverride(key, ctx) || defaultValue(key, ctx);
    if (scalar) return scalar;
  }
  return { value: null, source: 'builtin', reason: null, until: null, version };
}

// All items for a seat/repo context, plus every still-valid override for the
// seat (any repo), so status/show never hide overrides for other repos.
function effective({ seat, repo, env = process.env, now = Date.now(), poolDoc, builtinMap } = {}) {
  const s = seat || resolveSeat(env);
  const out = {};
  const overrides = s ? readOverride(s, env) : {};
  for (const size of SIZES) {
    const e = effectiveItem(`engine_by_size.${size}`, { seat: s, repo, env, now, poolDoc, builtinMap });
    if (e) out[`engine_by_size.${size}`] = e;
    if (repo && (poolDoc?.dispatch_defaults?.engine_by_repo?.[repo]?.[size] || overrides[`engine_by_repo.${repo}.${size}`])) {
      const r = effectiveItem(`engine_by_repo.${repo}.${size}`, { seat: s, repo, env, now, poolDoc, builtinMap });
      if (r && r.value != null) out[`engine_by_repo.${repo}.${size}`] = r;
    }
  }
  for (const k of SCALARS) { const e = effectiveItem(k, { seat: s, repo, env, now, poolDoc, builtinMap }); if (e) out[k] = e; }
  if (s) {
    for (const k of Object.keys(overrides).sort()) {
      if (out[k]) continue;
      const e = effectiveItem(k, { seat: s, repo, env, now, poolDoc, builtinMap });
      if (e && e.source === 'override' && e.value != null) out[k] = e;
    }
  }
  return out;
}

// Precedence: explicit (caller) > seat override (repo then size) >
// dispatch_defaults (repo then size) > builtin. An override is completed with
// the list that would apply without it.
function orderForSize({ seat, repo, size, env = process.env, now = Date.now(), poolDoc, builtinMap } = {}) {
  const norm = SIZES.includes(size) ? size : undefined;
  if (!norm) return { order: null, entry: null };
  const s = seat || resolveSeat(env);
  const ctx = { seat: s, repo, env, now, poolDoc, builtinMap };
  const sizeKey = `engine_by_size.${norm}`;
  const repoKey = repo && `engine_by_repo.${repo}.${norm}`;
  const repoOverride = repoKey && validOverride(repoKey, ctx);
  const override = repoOverride || validOverride(sizeKey, ctx);
  const repoDefault = repoKey && defaultValue(repoKey, ctx);
  const sizeDefault = defaultValue(sizeKey, ctx);
  if (norm === 'S_compile' && !override && !repoDefault && !sizeDefault && !(builtinMap || builtinOrderMap(env)).S_compile) {
    return orderForSize({ ...ctx, size: 'S' });
  }
  const layers = [override, repoDefault, sizeDefault, builtinValue(sizeKey, ctx)].filter(Boolean);
  const entry = layers[0] || null;
  const key = entry && (entry === repoOverride || entry === repoDefault) ? repoKey : sizeKey;
  const order = entry ? [...new Set(layers.flatMap(layer => layer.value))] : null;
  return { order, entry, key };
}

// --- item_key / max_attempts ---------------------------------------------------
function itemKeyFromText(taskId, text) {
  if (!taskId) return null;
  const lines = String(text || '').split(/\r?\n/);
  let name = '';
  for (const line of lines) {
    const m = /^[ \t]*Item:[ \t]*(.+?)[ \t]*$/.exec(line);
    if (m) { name = m[1]; break; }
  }
  if (!name) {
    for (const line of lines) { if (line.trim()) { name = line; break; } }
  }
  name = name.replace(/^#+\s*/, '').trim().toLowerCase();
  if (!name) return null;
  return crypto.createHash('sha256').update(`${taskId}\0${name}`).digest('hex').slice(0, 16);
}
function itemKeyFor(taskId, promptFile, env = process.env) {
  if (!taskId) return null;
  let text = '';
  try { text = fs.readFileSync(promptFile, 'utf8'); } catch { return null; }
  return itemKeyFromText(taskId, text);
}
const REAL_FAILURE_STATUSES = new Set(['failed', 'failure', 'verify_failed', 'no_op', 'closeout_failed']);
const REVIEW_ROLES = new Set(['reviewer', 'plan-review', 'review']);
// A ledger row is a review dispatch (not an implementation attempt) when its
// recorded role is a review role, its branch is a review/ branch, or it was
// written with a readonly flag. Ledger rows already carry role (dispatch-usage
// --role) and branch, so no extra write-side field is needed.
function isReviewRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (REVIEW_ROLES.has(String(row.role || '').toLowerCase())) return true;
  if (typeof row.branch === 'string' && row.branch.startsWith('review/')) return true;
  return row.readonly === true || row.read_only === true || String(row.readonly || row.read_only || '').toLowerCase() === 'true';
}
function isRealFailure(row) {
  if (!row || !REAL_FAILURE_STATUSES.has(String(row.status || ''))) return false;
  if (isReviewRow(row)) return false;
  const ec = String(row.error_category || '').toLowerCase();
  return !/(busy|disk|precondition|environment|env_|cancel|stop|timeout)/.test(ec);
}
function ledgerDir(env = process.env) {
  if (env.AUTOPILOT_STATE_DIR) return env.AUTOPILOT_STATE_DIR;
  if (env.AUTOPILOT_LIVE_DIR) return env.AUTOPILOT_LIVE_DIR;
  return path.join(env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state'), 'autopilot');
}
// Only this month and last month's dispatch-usage files are ever read.
function ledgerFiles(env = process.env, now = Date.now()) {
  const d = new Date(now);
  const key = (y, m) => `dispatch-usage-${y}${String(m).padStart(2, '0')}.jsonl`;
  const files = [key(d.getUTCFullYear(), d.getUTCMonth() + 1)];
  const pm = d.getUTCMonth() === 0 ? { y: d.getUTCFullYear() - 1, m: 12 } : { y: d.getUTCFullYear(), m: d.getUTCMonth() };
  files.push(key(pm.y, pm.m));
  return files;
}
function readLedgerRows(env = process.env, now = Date.now()) {
  const rows = [];
  try {
    for (const name of ledgerFiles(env, now)) {
      let text; try { text = fs.readFileSync(path.join(ledgerDir(env), name), 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try { rows.push(JSON.parse(line)); } catch {}
      }
    }
  } catch {}
  return rows;
}
function countRealFailures(itemKey, env = process.env, now = Date.now()) {
  if (!itemKey) return 0;
  return readLedgerRows(env, now).filter((row) => row.item_key === itemKey && isRealFailure(row)).length;
}
function maxAttempts({ seat, repo, env = process.env, now = Date.now(), poolDoc } = {}) {
  const e = effectiveItem('max_attempts', { seat, repo, env, now, poolDoc });
  return e && Number.isSafeInteger(e.value) ? e.value : null;
}

// --- status file ---------------------------------------------------------------
function readStatus(env = process.env) {
  try { const d = JSON.parse(fs.readFileSync(statusPath(env), 'utf8')); return d && Array.isArray(d.seats) ? d : { schema: 'fleet.dispatch-config/1', generated_at: new Date().toISOString(), seats: [] }; }
  catch { return { schema: 'fleet.dispatch-config/1', generated_at: new Date().toISOString(), seats: [] }; }
}
// Lock via mkdir (atomic); wait with Atomics.wait (no busy spin). A lock dir
// untouched for >30s is treated as stale (owner died) and removed. Returns
// {acquired, result}; on timeout fn is NOT run (caller decides: skip write).
function acquireLock(lockPath, { timeoutMs = 3000, staleMs = 30000, pollMs = 10 } = {}) {
  try { fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 }); } catch {}
  const deadline = Date.now() + timeoutMs;
  const sab = new SharedArrayBuffer(4); const view = new Int32Array(sab);
  while (true) {
    try { fs.mkdirSync(lockPath); return true; } catch {}
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > staleMs) { fs.rmSync(lockPath, { recursive: true, force: true }); continue; }
    } catch { continue; }
    if (Date.now() >= deadline) return false;
    try { Atomics.wait(view, 0, 0, pollMs); } catch { const end = Date.now() + pollMs; while (Date.now() < end) {} }
  }
}
function releaseLock(lockPath) { try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch {} }
function withLockPath(lockPath, fn, opts) {
  if (!acquireLock(lockPath, opts)) return { acquired: false, result: undefined };
  try { return { acquired: true, result: fn() }; } finally { releaseLock(lockPath); }
}
function withLock(env, fn, opts) { return withLockPath(`${statusPath(env)}.lock`, fn, opts); }
function writeStatus(env, doc) {
  const file = statusPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function trimStatus(doc) {
  const raw = Buffer.byteLength(JSON.stringify(doc));
  if (raw <= 256 * 1024) return doc;
  // Drop the seat with the oldest last_dispatch_at first.
  const sorted = [...doc.seats].sort((a, b) => String(a.last_dispatch_at || '').localeCompare(String(b.last_dispatch_at || '')));
  while (Buffer.byteLength(JSON.stringify(doc)) > 256 * 1024 && doc.seats.length) {
    const drop = sorted.find((s) => doc.seats.includes(s));
    if (!drop) break;
    doc.seats = doc.seats.filter((s) => s !== drop);
  }
  return doc;
}
function statusItemsFor(seat, { repo, env = process.env, now = Date.now(), poolDoc, builtinMap } = {}) {
  const eff = effective({ seat, repo, env, now, poolDoc, builtinMap });
  return Object.entries(eff).map(([item, e]) => ({
    item, value: e.value === undefined ? null : e.value, source: e.source, reason: e.reason || null, expires_at: e.until || null,
  }));
}
// Refresh one seat's items in the status file after set/clear, preserving
// last_dispatch_at and both 24h counts (null last_dispatch_at for a new row).
// Returns false (and warns) when the lock is unavailable: no unlocked write.
function refreshSeatStatus({ seat, repo, env = process.env, now = Date.now(), poolDoc } = {}) {
  const s = seat || resolveSeat(env);
  if (!s) return false;
  const items = statusItemsFor(s, { repo: repo || resolveRepo(env), env, now, poolDoc });
  const r = withLock(env, () => {
    const doc = readStatus(env);
    doc.schema = 'fleet.dispatch-config/1';
    doc.generated_at = new Date(now).toISOString();
    const prev = doc.seats.find((x) => x.seat === s);
    const row = prev
      ? { ...prev, pool_version: poolDoc && typeof poolDoc.version === 'number' ? poolDoc.version : prev.pool_version, items }
      : { seat: s, pool_version: poolDoc && typeof poolDoc.version === 'number' ? poolDoc.version : null, last_dispatch_at: null, dispatches_24h: 0, explicit_24h: 0, items };
    doc.seats = [...doc.seats.filter((x) => x.seat !== s), row];
    writeStatus(env, trimStatus(doc));
  });
  if (!r.acquired) { warn('dispatch-config: warn status write skipped: lock unavailable'); return false; }
  return true;
}
function recordDispatch({ seat, repo, env = process.env, now = Date.now(), poolDoc, itemKey, explicit } = {}) {
  try {
    const s = seat || resolveSeat(env);
    if (!s) return;
    const items = statusItemsFor(s, { repo, env, now, poolDoc });
    let dispatches24h = 0, explicit24h = 0;
    const cutoff = Math.floor(now / 1000) - 86400;
    for (const r of readLedgerRows(env, now)) {
      if (r.seat === s && (r.started_at || r.ended_at || 0) >= cutoff) { dispatches24h += 1; if (r.engine_source === 'explicit') explicit24h += 1; }
    }
    const r = withLock(env, () => {
      const doc = readStatus(env);
      doc.schema = 'fleet.dispatch-config/1';
      doc.generated_at = new Date(now).toISOString();
      const row = {
        seat: s,
        pool_version: poolDoc && typeof poolDoc.version === 'number' ? poolDoc.version : null,
        last_dispatch_at: new Date(now).toISOString(),
        dispatches_24h: dispatches24h, explicit_24h: explicit24h,
        items,
      };
      doc.seats = [...doc.seats.filter((x) => x.seat !== s), row];
      writeStatus(env, trimStatus(doc));
    });
    if (!r.acquired) warn('dispatch-config: warn status write skipped: lock unavailable; dispatch continues');
  } catch (e) { warn(`dispatch-config: warn status write failed (${e && e.message || e}); dispatch continues`); }
}

module.exports = {
  SIZES, SCALARS, MAX_REASON, MAX_UNTIL_MS,
  homeDir, overrideDir, overridePath, statusPath, resolveSeat, resolveRepo,
  parseItem, isItemKey, knownEngineNames, validateValue,
  readOverride, readOverrideChecked, effectiveItem, effective, orderForSize,
  itemKeyFromText, itemKeyFor, isRealFailure, isReviewRow, ledgerDir, ledgerFiles, readLedgerRows, countRealFailures, maxAttempts,
  readStatus, recordDispatch, refreshSeatStatus, statusItemsFor, acquireLock, releaseLock, withLock, withLockPath, writeStatus, trimStatus,
};
