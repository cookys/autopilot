'use strict';

// scripts/lib/route-table.js — reads the hub engine-reroute cache that the courier writes atomically.
//
// The file is READ-ONLY: this module never writes it, never touches the network, and never runs any command
// (except the single optional `fleet whoami` inside ownSeat, which callers can replace by injecting `whoami`).
//
//   cachePath(env)                       — the cache file path for an env
//   lookup(role, {env, now, seat, whoami}) — { engines, source, id, until, reason, note }; never throws
//   ownSeat({env, seat, whoami})         — this seat's address, '' when it cannot be established
//   describe(result)                     — one ledger line "模型來源=…" for a lookup result
//   implRole(size)                       — S_compile→impl-S-build, M→impl-M, L/XL→impl-L, anything else→impl-S
//
// Cache file: <XDG_STATE_HOME>/fleet/route-table.json, else <HOME or os.homedir()>/.local/state/fleet/route-table.json.
// Content: { schema: "route.v1", fetched_at, rev, defaults: { role: [engine] }, overrides: [
//   { id, role, seats, engines, reason, from, until, at, by } ] }. Times are integer milliseconds; seats is an
// array of "*" or full addresses "ns/courier/member"; an engine is { runner, model, class } or
// { any: [engine…], pick: "quota" }.
//
// lookup resolution:
//   1. override — a row with row.role===role, from <= now < until, whose seats hold "*" or this seat. Several
//      rows: a row naming this seat beats a "*" row, and within the same tier the larger at wins. Returns
//      source 'override' with id/until/reason taken from the row.
//   2. default — defaults[role] non-empty (after engine validation), source 'default'.
//   3. fallback — engines []; note begins with one fixed word: 讀不到 (file missing, over 256KB, bad JSON,
//      schema not route.v1, any exception), 過期 (for this role and this seat only overrides whose until has
//      passed; carries the most recently expired row's id/until/reason), 沒設定 (anything else).
//
// Engine validation (both override and default lists): { any: […] } flattens in order (nested any too); an engine
// whose runner or model is not a non-empty string, holds a character outside [A-Za-z0-9._/:@-], or starts with "-"
// is dropped; a row whose engines all drop out is treated as absent. Runner normalization: claude→claude-native,
// codex-cli→codex.
//
// ownSeat, in order: the `seat` argument; env.AUTOPILOT_FLEET_ADDRESS; env.FLEET_ADDRESS (a full address must hold
// two "/"); else the member name env.FLEET_MEMBER || env.FLEET_SEAT — only when some override row's seats array
// holds an element whose last "/" segment equals that member name is whoami(env) called (at most once per lookup;
// the default runs `fleet whoami --json` with a 2 s timeout and composes the "ns/courier" prefix from its
// namespace and courier fields, '' on any failure), and the member name is appended as the third segment so the
// result is a full "ns/courier/member" address that seats entries can match. When no address is established only
// "*" rows can match.
//
// CLI: node scripts/lib/route-table.js lookup <role> — prints one JSON line (the lookup result plus
// `line: describe(result)`) and exits 0; a missing role exits 2.
//
// Node >= 20, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MAX_BYTES = 256 * 1024; // a cache bigger than 256KB is 讀不到
const ENG_CHARS = /^[A-Za-z0-9._/:@-]+$/;
const RUNNER_ALIAS = { claude: 'claude-native', 'codex-cli': 'codex' };
const isStr = (v) => (typeof v === 'string' && v.length > 0 ? v : null);

function cachePath(env) {
  const e = env || process.env;
  const xdg = isStr(e.XDG_STATE_HOME);
  if (xdg) return path.join(xdg, 'fleet', 'route-table.json');
  const home = isStr(e.HOME) || os.homedir();
  return path.join(home, '.local', 'state', 'fleet', 'route-table.json');
}

// Reads and validates the cache file. Returns { data } or { note } (a 讀不到 note). Never throws.
function loadTable(env) {
  const p = cachePath(env);
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return { note: '讀不到' };
    if (st.size > MAX_BYTES) return { note: '讀不到（超過 256KB）' };
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== 'route.v1') {
      return { note: '讀不到（schema 不是 route.v1）' };
    }
    return { data: parsed };
  } catch {
    return { note: '讀不到' };
  }
}

function seatsMatch(row, own) {
  const seats = row && Array.isArray(row.seats) ? row.seats : null;
  if (!seats) return false;
  for (const s of seats) {
    if (s === '*' || (own && s === own)) return true;
  }
  return false;
}

function windowActive(row, now) {
  return Number.isFinite(row.from) && Number.isFinite(row.until) && row.from <= now && now < row.until;
}

// { any: […] } flattens in order (nested any too); anything else is a leaf engine.
function flattenEngines(v, out) {
  if (!Array.isArray(v)) return;
  for (const e of v) {
    if (e && typeof e === 'object' && !Array.isArray(e) && Array.isArray(e.any)) flattenEngines(e.any, out);
    else out.push(e);
  }
}

// A usable engine, or null: runner and model must be non-empty strings inside [A-Za-z0-9._/:@-] and not start
// with "-". Runner aliases normalize to the fleet names.
function cleanEngine(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  if (!isStr(e.runner) || !ENG_CHARS.test(e.runner) || e.runner.startsWith('-')) return null;
  if (!isStr(e.model) || !ENG_CHARS.test(e.model) || e.model.startsWith('-')) return null;
  const out = { runner: RUNNER_ALIAS[e.runner] || e.runner, model: e.model };
  if (typeof e.class === 'string') out.class = e.class;
  return out;
}

function normalizeEngines(v) {
  const flat = [];
  flattenEngines(v, flat);
  const out = [];
  for (const e of flat) {
    const c = cleanEngine(e);
    if (c) out.push(c);
  }
  return out;
}

// Vendors the PM can stop dispatching to: an engine on one of these is used only while the hub roster (the local
// model-pool cache, read-only) lists that exact runner+model in some role pool. Stopping = the roster drops it.
const GATED_RUNNERS = new Set(['kimi', 'opencode', 'qoderclicn', 'cc-shim', 'anthropic-compatible']);
const GATED_MODELS = /kimi|moonshot|qoder|opencode/i;

// '' when the engine may be dispatched, else why not. An unreadable roster stops every gated engine.
function stopReason(engine, env) {
  if (!GATED_RUNNERS.has(engine.runner) && !GATED_MODELS.test(engine.model)) return '';
  try {
    const cache = require('./model-pool').loadCache(env);
    if (!cache.ok) return '停派判斷讀不到中樞名單';
    const listed = Object.values(cache.doc.role_pools || {}).some((pool) =>
      [...(pool.cloud || []), ...(pool.local || [])].some((s) => s && s.runner === engine.runner && s.model === engine.model));
    return listed ? '' : `停派（中樞名單 ${cache.doc.version} 版未列）`;
  } catch {
    return '停派判斷讀不到中樞名單';
  }
}

// The injected whoami(env) must answer the "ns/courier" prefix (two segments), or '' on failure — the member
// name comes from env and is appended by ownSeat.
function defaultWhoami(env) {
  try {
    const res = spawnSync('fleet', ['whoami', '--json'], { timeout: 2000, env, encoding: 'utf8' });
    if (!res || res.status !== 0 || typeof res.stdout !== 'string') return '';
    const j = JSON.parse(res.stdout);
    const ns = isStr(j && j.namespace);
    const courier = isStr(j && j.courier);
    return ns && courier ? `${ns}/${courier}` : '';
  } catch {
    return '';
  }
}

function ownSeat({ env = process.env, seat, whoami } = {}) {
  try {
    const e = env || process.env;
    if (isStr(seat)) return seat;
    for (const key of ['AUTOPILOT_FLEET_ADDRESS', 'FLEET_ADDRESS']) {
      const a = isStr(e[key]);
      if (a && (a.match(/\//g) || []).length >= 2) return a;
    }
    const member = isStr(e.FLEET_MEMBER) || isStr(e.FLEET_SEAT);
    if (!member) return '';
    // Only worth a whoami call when this member name actually occurs as a seat's last segment in the cache.
    const loaded = loadTable(e);
    if (!loaded.data) return '';
    const rows = Array.isArray(loaded.data.overrides) ? loaded.data.overrides : [];
    const mentioned = rows.some((r) => {
      if (!r || !Array.isArray(r.seats)) return false;
      return r.seats.some((s) => typeof s === 'string' && s.length > 0 && s.split('/').pop() === member);
    });
    if (!mentioned) return '';
    const base = (typeof whoami === 'function' ? whoami : defaultWhoami)(e);
    return isStr(base) ? `${base}/${member}` : '';
  } catch {
    return '';
  }
}

function lookup(role, { env = process.env, now = Date.now(), seat, whoami } = {}) {
  try {
    const loaded = loadTable(env);
    if (!loaded.data) {
      return { engines: [], source: 'fallback', id: null, until: null, reason: null, note: loaded.note };
    }
    const own = ownSeat({ env, seat, whoami });
    const rows = Array.isArray(loaded.data.overrides) ? loaded.data.overrides : [];
    const mine = rows.filter((r) => r && r.role === role && seatsMatch(r, own));
    // Rank the active rows: a row naming this seat beats a "*" row, then the larger at wins, then file order.
    const ranked = [];
    mine.forEach((r, i) => {
      if (!windowActive(r, now)) return;
      const specific = Array.isArray(r.seats) && !r.seats.includes('*');
      ranked.push({ r, i, specific, at: Number.isFinite(r.at) ? r.at : 0 });
    });
    ranked.sort((a, b) => (Number(b.specific) - Number(a.specific)) || (b.at - a.at) || (a.i - b.i));
    const skipped = [];
    const allowed = (list) => list.filter((e) => {
      const why = stopReason(e, env);
      if (why) skipped.push({ runner: e.runner, model: e.model, why });
      return !why;
    });
    // Every engine of the table stopped: the built-in choice applies and the ledger says why.
    const stopped = () => ({ engines: [], source: 'fallback', id: null, until: null, reason: null, skipped,
      note: `改派全被擋：${skipped.map((k) => `${k.runner}:${k.model} ${k.why}`).join('；')}` });
    for (const { r } of ranked) {
      const listed = normalizeEngines(r.engines);
      // every engine of the row is malformed: treat the row as absent and keep going
      if (listed.length === 0) continue;
      const engines = allowed(listed);
      if (engines.length === 0) return stopped();
      return { engines, source: 'override', id: r.id ?? null, until: r.until ?? null, reason: r.reason ?? null, note: null, skipped };
    }
    const defaults = loaded.data.defaults && typeof loaded.data.defaults === 'object' && !Array.isArray(loaded.data.defaults) ? loaded.data.defaults : null;
    const listed = defaults ? normalizeEngines(defaults[role]) : [];
    if (listed.length > 0) {
      const engines = allowed(listed);
      if (engines.length === 0) return stopped();
      return { engines, source: 'default', id: null, until: null, reason: null, note: null, skipped };
    }
    const allExpired = mine.length > 0 && mine.every((r) => Number.isFinite(r.until) && r.until <= now);
    if (allExpired) {
      // The most recently expired row (largest until, then largest at) names the
      // override that lapsed, so describe() can print the same id/until/reason
      // shape as an in-window override instead of a bare 過期.
      const latest = mine.reduce((best, r) => {
        if (!best) return r;
        const at = Number.isFinite(r.at) ? r.at : 0;
        const bestAt = Number.isFinite(best.at) ? best.at : 0;
        return r.until > best.until || (r.until === best.until && at > bestAt) ? r : best;
      }, null);
      return { engines: [], source: 'fallback', id: latest.id ?? null, until: latest.until ?? null, reason: latest.reason ?? null, note: '過期' };
    }
    return { engines: [], source: 'fallback', id: null, until: null, reason: null, note: '沒設定' };
  } catch {
    return { engines: [], source: 'fallback', id: null, until: null, reason: null, note: '讀不到' };
  }
}

// Reason text for the ledger line: newlines and control characters become spaces, capped at 120 chars.
function cleanReason(v) {
  const s = typeof v === 'string' ? v : v == null ? '' : String(v);
  const flat = s.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ');
  return Array.from(flat).slice(0, 120).join('');
}

function describe(result) {
  const r = result || {};
  const skip = r.source !== 'fallback' && Array.isArray(r.skipped) && r.skipped.length
    ? `；跳過 ${r.skipped.map((k) => `${k.runner}:${k.model} ${k.why}`).join('、')}` : '';
  if (r.source === 'override') {
    const id = r.id == null ? '' : String(r.id);
    const until = Number.isFinite(r.until) ? new Date(r.until).toISOString() : '';
    return `模型來源=表（暫時改派 ${id}，到 ${until}，${cleanReason(r.reason)}）${skip}`;
  }
  if (r.source === 'default') return `模型來源=表（預設）${skip}`;
  if (r.note === '過期' && r.id != null && Number.isFinite(r.until)) {
    return `模型來源=備援（改派 ${r.id} 已過期，到 ${new Date(r.until).toISOString()}，${cleanReason(r.reason)}）`;
  }
  return `模型來源=備援（${isStr(r.note) || '沒設定'}）`;
}

function implRole(size) {
  if (size === 'S_compile') return 'impl-S-build';
  if (size === 'M') return 'impl-M';
  if (size === 'L' || size === 'XL') return 'impl-L';
  return 'impl-S';
}

if (require.main === module) {
  const [, , cmd, role] = process.argv;
  if (cmd !== 'lookup' || !isStr(role)) {
    process.stderr.write('usage: node scripts/lib/route-table.js lookup <role>\n');
    process.exitCode = 2;
  } else {
    const r = lookup(role);
    process.stdout.write(`${JSON.stringify({ ...r, line: describe(r) })}\n`);
  }
}

module.exports = { cachePath, lookup, ownSeat, describe, implRole };
