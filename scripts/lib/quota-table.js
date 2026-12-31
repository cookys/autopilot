#!/usr/bin/env node
'use strict';

// quota-table.js — the pace-select usage source (Fleet-Task 01MASSMV6GZ231ZP3GB69SF3RZ).
//
// pace-select used to read capacity's pace.v1.json, whose feed had gone dark, so "no
// reading -> never chosen" left every cloud engine unpickable. The source is now the
// live quota table `fleet seats --quota --json`, read through lib/fleet-read-cache.js
// with a 60 s TTL. An unreadable table is ALL engines without a reading — never an
// exception, so the paid-subscription path below still answers.
//
// Row shape (kind === "harness" rows are the engine-account readings — the real
// live shape carries the reset inside `windows[]`, not in a top-level column):
//   harness (agy, codex, …), alias (e.g. codex-18bb7bbb), pool, seven_day_pct (used %),
//   five_hour_pct, last_read_ms (real read time), windows: [{ kind: "seven_day",
//   used_pct, resets_at_ms, seen_at_ms }, { kind: "five_hour", … }]. Legacy/seat rows
//   may instead carry resets_at / seven_day_resets_at (ms) — missing means "no reset
//   known". seat / probe_health / burn / excluded are ignored here.
//   New vs old is judged by last_read_ms, never read_at_ms.
//
// Account rules:
//   - One account keeps only its newest row (last_read_ms).
//   - codex polls nine aliases of one account. Rows whose reset times sit within
//     10 minutes of each other are one account; a group whose reset is earlier has
//     already reset, so its readings are void. Only the latest-reset cluster counts.
//   - agy pool=gemini is engine key "agy"; pool=claude_gpt is "agyclaude".
//
// Paid subscriptions without a reading still dispatch up to a concurrent cap
// (routing-table.json#pace.paid_subscriptions). Running counts come from the existing
// dispatch-state records (the dispatch-runs manifests dispatch-status.js reads); a
// dispatch that hit the provider's limit is recorded by lib/kimi-quota-observe.js and
// stops the engine until the reset named in that message, or 1 h when none was.
// A row with only a 5-hour window and no seven_day number is "no weekly reading": it
// rides along on the pace object as pace.five_hour (fiveHourOnlyMap) so pace-select's
// paid-subscription path can dispatch it — and can hold it back while that window sits
// at 100% unreset.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const { cachedFleetRead } = require('./fleet-read-cache');
const { sameEngine } = require('./engine-spelling');

const QUOTA_TTL_MS = 60000;
const CODEX_RESET_GROUP_MS = 10 * 60 * 1000;
const CYCLE_MS = 7 * 24 * 3600 * 1000;
const PROBE_TIMEOUT_MS = 5000;
// How long a percentage must have stayed the same, by observation time, before it is
// called a frozen gauge. The gauge is a whole percent and each courier re-observes the
// account minutes to hours apart (codex, 2026-12-31: about 2 points an hour fleet-wide,
// newest two observers 30 minutes apart with the same value), so two equal reads close
// together say nothing. Two hours is several points of normal use.
const FROZEN_GAUGE_SPAN_MS = 2 * 3600 * 1000;
const FLEET_ARGV = ['seats', '--quota', '--json'];

// harness (+pool for the two-pool agy account) -> pace-select engine key.
const HARNESS_KEYS = {
  codex: () => ['codex'],
  grok: () => ['grok'],
  kimi: () => ['kimi'],
  minimax: () => ['minimax'],
  agy: (row) => {
    if (row.pool === 'claude_gpt') return ['agyclaude'];
    if (row.pool === 'gemini' || row.pool == null || row.pool === '') return ['agy'];
    return [];
  },
};

function finiteNum(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// The reading time used for new-vs-old: last_read_ms when the row carries one, else
// read_at_ms, else -Infinity (an untimeed row loses every newest-row contest).
function recencyMs(row) {
  const last = finiteNum(row.last_read_ms);
  if (last !== null) return last;
  const poll = finiteNum(row.read_at_ms);
  return poll !== null ? poll : -Infinity;
}

// When the weekly number was actually observed: the seven_day window's seen_at_ms,
// else the row's seven_day_seen_at_ms, else the row's read time (recencyMs).
function observedAtMs(row) {
  let best = null;
  for (const w of Array.isArray(row.windows) ? row.windows : []) {
    if (!w || w.kind !== 'seven_day') continue;
    const v = finiteNum(w.seen_at_ms);
    if (v !== null && (best === null || v > best)) best = v;
  }
  return best ?? finiteNum(row.seven_day_seen_at_ms) ?? recencyMs(row);
}

// Later by `at`; an equal `at` falls to the later read.
function isNewer(row, other, at) {
  return at(row) > at(other) || (at(row) === at(other) && recencyMs(row) > recencyMs(other));
}

// Reset time of a harness row, in precedence order (task 01MASSMV6GZ231ZP3GB69SF3RZ):
// the `windows` entry whose kind is "seven_day" and its resets_at_ms first — the real
// live shape has no top-level reset column — then the legacy seven_day_resets_at and
// resets_at columns. Several seven_day windows: the latest reset is the cycle still
// running; null when nothing names one.
function resetMsOf(row) {
  if (!row || typeof row !== 'object') return null;
  let best = null;
  if (Array.isArray(row.windows)) {
    for (const w of row.windows) {
      if (!w || w.kind !== 'seven_day') continue;
      const v = finiteNum(w.resets_at_ms);
      if (v !== null && (best === null || v > best)) best = v;
    }
  }
  if (best !== null) return best;
  return finiteNum(row.seven_day_resets_at) ?? finiteNum(row.resets_at);
}

function engineKeysOf(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
  if (row.kind !== 'harness') return [];
  const harness = typeof row.harness === 'string' ? row.harness.trim().toLowerCase() : '';
  const fn = HARNESS_KEYS[harness];
  return fn ? fn(row) : [];
}

// The 5-hour window of a harness row: { used_pct, resets_at_ms } from the windows[]
// entry (the live shape), else the legacy top-level five_hour_pct column with no reset
// time. null when the row names no 5-hour usage at all.
function fiveHourOf(row) {
  if (!row || typeof row !== 'object') return null;
  let used = null;
  let reset = null;
  if (Array.isArray(row.windows)) {
    for (const w of row.windows) {
      if (!w || w.kind !== 'five_hour') continue;
      const u = finiteNum(w.used_pct);
      if (u !== null) used = u;
      const r = finiteNum(w.resets_at_ms);
      if (r !== null && (reset === null || r > reset)) reset = r;
    }
  }
  if (used === null) used = finiteNum(row.five_hour_pct);
  if (used === null) return null;
  return { used_pct: used, resets_at_ms: reset };
}

// rows -> one reading per engine key. Per key: rows without a seven_day number are
// not readings — when any row of the engine carries seven_day_pct, the newest such
// row is the evidence, and only an engine with no numbered row at all counts as "no
// reading" (task 01MASSMV6GZ231ZP3GB69SF3RZ) — then newest row per alias, then —
// codex — the old-cycle void over those per-alias rows, then the newest surviving row
// wins (the aliases are one account, so the freshest read describes it).
//
// `completed` (optional) is a Map engine key -> [epoch ms] of dispatch completion
// times supplied by the caller (the live path derives it from the dispatch-runs
// records, the offline replay from its own ledger — never a live read here, so the
// replay stays on its input files). It feeds the untrusted judgment: a percentage
// that did not move while the engine completed a dispatch since the previous reading
// of the same window is a frozen gauge, not a current value (route5b, point 7).
function engineReadings(rows, completed = null) {
  const byKey = new Map();
  for (const row of rows || []) {
    for (const key of engineKeysOf(row)) {
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(row);
    }
  }
  const readings = new Map();
  for (const [key, keyRows] of byKey.entries()) {
    // `at` orders rows: the weekly pick by when the number was observed (a courier can
    // poll later yet still carry an older cached number), the 5-hour pick by read time.
    const choose = (allRows, reading, reset, at = recencyMs) => {
      const numberedRows = allRows.filter((row) => reading(row) !== null);
      const known = latestByAccount(numberedRows, at);
      const knownAliases = new Set(known.map((row) => row.alias || ''));
      let rows = [...known, ...latestByAccount(allRows, at).filter((row) => !knownAliases.has(row.alias || ''))];
      if (key === 'codex') rows = voidOldCycleCodex(rows);
      // codex aliases are ONE account: the newest observer decides. An older observer's
      // lower number must not outvote a newer one that says the account is used up.
      const available = key === 'codex' ? rows : rows.filter((row) => {
        const value = reading(row);
        const until = reset(row);
        return value === null || value < 100 || (until !== null && until <= Date.now());
      });
      const candidates = available.length ? available : rows;
      const numbered = candidates.filter((row) => reading(row) !== null);
      const pool = numbered.length ? numbered : candidates;
      return pool.reduce((best, row) => isNewer(row, best, at) ? row : best);
    };
    const newest = choose(keyRows, (row) => finiteNum(row.seven_day_pct), resetMsOf, observedAtMs);
    const fiveSource = choose(keyRows, (row) => fiveHourOf(row)?.used_pct ?? null,
      (row) => fiveHourOf(row)?.resets_at_ms ?? null);
    readings.set(key, {
      engine: key,
      alias: typeof newest.alias === 'string' ? newest.alias : null,
      used_pct: finiteNum(newest.seven_day_pct),
      five_hour_pct: finiteNum(fiveSource.five_hour_pct),
      five_hour: fiveHourOf(fiveSource),
      reset_ms: resetMsOf(newest),
      last_read_ms: Number.isFinite(observedAtMs(newest)) ? observedAtMs(newest) : null,
      stale: newest.stale === true,
      untrusted: untrustedOf(key, keyRows, completed),
      source: typeof newest.source === 'string' ? newest.source : null,
      harness: String(newest.harness || '').toLowerCase(),
    });
  }
  return readings;
}

// Untrusted readings (route5b point 7) never enter the score as a current value —
// they count as "no reading", never as a full tank. Two independent conditions:
//   - frozen gauge: within the same window, the percentage has been observed exactly
//     the same for at least FROZEN_GAUGE_SPAN_MS up to the newest observation, and the
//     engine completed a dispatch inside that stretch (a dispatch finished after the
//     newest observation cannot show in it). The caller injects the completion times
//     — see engineReadings above;
//   - the row's status column is present and not 1 ("in use"). Absent column: the
//     rule is skipped.
function untrustedOf(key, keyRows, completed) {
  const numbered = keyRows.filter((row) => finiteNum(row.seven_day_pct) !== null);
  if (numbered.length === 0) return false;
  let newest = numbered[0];
  for (const row of numbered) if (isNewer(row, newest, observedAtMs)) newest = row;
  // The quota row names a status and it is not 1 (in use): the reading is untrusted.
  if (Object.prototype.hasOwnProperty.call(newest, 'status') && newest.status !== 1) return true;
  if (!completed || typeof completed.get !== 'function') return false;
  const newestAt = observedAtMs(newest);
  const reset = resetMsOf(newest);
  if (reset === null) return false;
  // Walk back from the newest over the SAME window while the number stays the same.
  const history = numbered
    .filter((row) => resetMsOf(row) !== null && Math.abs(resetMsOf(row) - reset) <= CODEX_RESET_GROUP_MS)
    .map((row) => ({ at: observedAtMs(row), used: row.seven_day_pct }))
    .filter((p) => p.at <= newestAt)
    .sort((a, b) => b.at - a.at);
  let since = newestAt;
  for (const p of history) {
    if (p.used !== newest.seven_day_pct) break; // the gauge moved
    since = p.at;
  }
  if (!(newestAt - since >= FROZEN_GAUGE_SPAN_MS)) return false;
  const done = completed.get(key) || [];
  return done.some((t) => typeof t === 'number' && t > since && t <= newestAt);
}

// codex only: rows whose reset times differ by more than 10 minutes are different
// cycles of the same account. The earlier-reset group has already reset — void it —
// and only the latest-reset cluster still describes the running window.
function voidOldCycleCodex(rows) {
  const withReset = rows.filter((r) => resetMsOf(r) !== null);
  if (withReset.length <= 1) return rows;
  const clusters = [];
  for (const row of withReset) {
    const reset = resetMsOf(row);
    const hit = clusters.find((c) => Math.abs(c.reset - reset) <= CODEX_RESET_GROUP_MS);
    if (hit) {
      hit.rows.push(row);
      if (reset > hit.reset) hit.reset = reset;
    } else {
      clusters.push({ reset, rows: [row] });
    }
  }
  if (clusters.length <= 1) return rows;
  clusters.sort((a, b) => b.reset - a.reset);
  return [...clusters[0].rows, ...rows.filter((r) => resetMsOf(r) === null)];
}

// One row per account (harness+alias): the newest by `at` (default: last_read_ms).
function latestByAccount(rows, at = recencyMs) {
  const best = new Map();
  for (const row of rows) {
    const harness = String(row.harness || '').toLowerCase();
    const alias = typeof row.alias === 'string' && row.alias.trim() !== '' ? row.alias.trim() : `${harness}#default`;
    const accountKey = `${harness}\u0000${alias}`;
    const prev = best.get(accountKey);
    if (!prev || !isNewer(prev, row, at)) best.set(accountKey, row);
  }
  return [...best.values()];
}

function isoOrNull(ms) {
  const n = finiteNum(ms);
  if (n === null) return null;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Quota rows -> a capacity.pace/1-shaped object selectEngine already speaks. The 7-day
// window is the score basis (remaining / hours-to-reset); the 5-hour window rides along
// unscored (used until the provider's own limit message, never pre-empted here).
//
// Only a CURRENT reading enters the score (route5b, task 01MASSMV6GZ231ZP3GB69SF3RZ).
// A reading that is marked stale, whose observation time sits past the existing 24 h
// freshness limit, whose window has already rolled over, or that is untrusted is "no
// current reading": the engine gets no row here and walks the no-reading rules — a
// paid subscription dispatches up to its concurrent cap, anything else simply has no
// reading. Nothing is fabricated: never a 0% for a passed reset, never 100% for an
// untrusted gauge.
const SEEN_AT_FRESH_MS = 24 * 3600 * 1000; // the shared freshness limit (lib/pace-reading.js)

function paceRowsFromReadings(readings, nowMs) {
  const rows = [];
  for (const [key, r] of readings.entries()) {
    if (r.untrusted === true) continue; // frozen gauge / status not "in use": no current reading
    if (r.stale === true) continue; // the source itself marked the reading stale
    const observedAt = finiteNum(r.last_read_ms);
    if (observedAt !== null && nowMs - observedAt > SEEN_AT_FRESH_MS) continue; // past the freshness limit
    const used = r.used_pct;
    let resetMs = r.reset_ms;
    // A reset time already past means the quota has reset since the reading: the stale
    // used percentage no longer describes the running window — "no current reading"
    // until the next reading lands (route5b). Never rank on the stale number and never
    // invent a 0%.
    if (resetMs !== null && resetMs <= nowMs) continue;
    if (used === null) continue; // no usable number: the engine simply has no reading
    const hours = resetMs > nowMs ? (resetMs - nowMs) / 3600000 : null;
    // Linear projection over the 7-day window: elapsed fraction f, used-at-reset = used / f.
    // The "more than 10% left at reset" filter is skipped in the first 10% of the cycle,
    // where the projection is noise (projected_remaining stays null then).
    let projectedRemaining = null;
    let cycleFraction = null;
    let expected = used;
    if (resetMs !== null) {
      const f = (nowMs - (resetMs - CYCLE_MS)) / CYCLE_MS;
      if (Number.isFinite(f) && f > 0) {
        cycleFraction = Math.min(f, 1);
        expected = Math.min(100, used / f);
        if (f >= 0.1) projectedRemaining = Math.max(0, Math.min(100, 100 - used / f));
      }
    }
    rows.push({
      pool: key,
      class: 'other',
      used_pct: used,
      five_hour_pct: r.five_hour_pct,
      expected_pct: expected,
      hours_to_reset: hours,
      reset_at: isoOrNull(resetMs),
      seen_at: isoOrNull(r.last_read_ms),
      stale: false,
      status: 'ok',
      projected_remaining: projectedRemaining,
      cycle_fraction: cycleFraction,
      source: r.source,
    });
  }
  return rows;
}

// Read the live table through the shared 60 s cache. ok:false carries empty rows —
// every engine counts as "no reading", the selector still answers.
function readQuotaRows({ env = process.env } = {}) {
  const bin = env.FLEET_BIN || env.AUTOPILOT_FLEET_BIN || 'fleet';
  const r = cachedFleetRead(FLEET_ARGV, { shortTtlMs: QUOTA_TTL_MS, env, bin, timeoutMs: PROBE_TIMEOUT_MS });
  if (!r || !r.ok || typeof r.stdout !== 'string') {
    return { ok: false, rows: [], why: r && r.why ? r.why : 'unreadable' };
  }
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { ok: false, rows: [], why: 'unparseable' };
  }
  if (!Array.isArray(parsed)) return { ok: false, rows: [], why: 'not_an_array' };
  return { ok: true, rows: parsed.filter((x) => x && typeof x === 'object' && !Array.isArray(x)), why: '' };
}

// selectEngine matches pace rows to pool entries by pool NAME, and one engine key can
// sit under several names (grok -> "grok-cli", codex -> "codex A"/"codex B"). Expand each
// reading to every registered name for its key, plus the key itself for name==key pools.
// The tables are require-cached statics, so the expansion is memoized per key (cleared if
// the table path override changes) — offline replay reads it once per session, not once
// per ledger row.
const poolNamesMemo = new Map();
let poolNamesMemoPath = process.env.AUTOPILOT_ROUTING_TABLE_PATH || '';

function poolNamesForKey(key) {
  const tablePath = process.env.AUTOPILOT_ROUTING_TABLE_PATH || '';
  if (tablePath !== poolNamesMemoPath) {
    poolNamesMemo.clear();
    poolNamesMemoPath = tablePath;
  }
  const hit = poolNamesMemo.get(key);
  if (hit) return hit;
  const names = new Set([key]);
  const docs = [];
  try { docs.push(require('./noncq-pools.json')); } catch { /* no noncq doc: routing-table only */ }
  try {
    const pace = require('./routing-table').load().pace;
    if (pace && typeof pace.pools === 'object' && pace.pools) docs.push(pace.pools);
  } catch { /* no table: the key itself is the only candidate name */ }
  for (const doc of docs) {
    for (const [name, entry] of Object.entries(doc || {})) {
      if (entry && typeof entry === 'object' && entry.key === key) names.add(name);
    }
  }
  const out = [...names];
  poolNamesMemo.set(key, out);
  return out;
}

// Engines whose newest reading carries a 5-hour window: keyed by engine key, riding
// along on the pace object. This is EVERY engine with a 5-hour reading — including
// engines that also have a weekly reading (route5b point 1: the 5-hour guard — 100%
// full and not yet reset -> not dispatched — is judged against every engine, not only
// the no-weekly-reading path).
function fiveHourOnlyMap(readings) {
  const out = {};
  for (const [key, r] of (readings || new Map()).entries()) {
    if (!r.five_hour) continue;
    out[key] = r.five_hour;
  }
  return out;
}

// Engines whose newest weekly reading sits at 100%: keyed by engine key, with the
// window's reset time (null when no row names one). This deliberately includes
// readings that are stale, past the freshness limit, or untrusted — those have no
// scoring row, yet the paid-subscription free slot must not admit a full tank whose
// reset is still ahead (task 01MASSMV6GZ231ZP3GB69SF3RZ). Only FULL tanks are listed —
// the stale percentage itself never re-enters the score; a passed or unknown reset
// stays in the map and the selector judges it against its own clock.
function weeklyFullMap(readings) {
  const out = {};
  for (const [key, r] of (readings || new Map()).entries()) {
    const used = finiteNum(r.used_pct);
    if (used === null || used < 100) continue;
    out[key] = { used_pct: used, resets_at_ms: Number.isFinite(r.reset_ms) ? r.reset_ms : null };
  }
  return out;
}

// The default pace input: the synthesized capacity.pace/1 object.
function paceFromQuota({ env = process.env, now = new Date(), rows = null } = {}) {
  const clock = now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now();
  const read = rows ? { ok: true, rows } : readQuotaRows({ env });
  // The untrusted judgment needs the dispatch completion times (route5b point 7). The
  // live path derives them from the dispatch-runs records; the offline replay calls
  // engineReadings itself with ledger-derived completions instead of coming through here.
  const readings = engineReadings(read.rows, readingCompletionsByEngine({ env }));
  const baseRows = paceRowsFromReadings(readings, clock);
  const expandedRows = baseRows.flatMap((row) => poolNamesForKey(row.pool).map((name) => ({ ...row, pool: name })));
  const untrusted = {};
  for (const [key, r] of readings.entries()) if (r.untrusted === true) untrusted[key] = true;
  return {
    ok: read.ok,
    source: 'fleet seats --quota --json',
    why: read.why || '',
    pace: {
      schema: 'capacity.pace/1',
      generated_at: isoOrNull(clock),
      rows: expandedRows,
      unknown: [...readings.keys()].filter((key) => !baseRows.some((row) => row.pool === key)),
      five_hour: fiveHourOnlyMap(readings),
      weekly_full: weeklyFullMap(readings),
      // Engines whose newest reading is untrusted (route5b point 7): the selector marks
      // a pick admitted through the no-reading path quota:"untrusted" for these.
      untrusted,
      // Fastest observed pace per engine (epoch-seconds history from the raw rows):
      // the codex cannot-exhaust-before-reset exception reads this (task 01MASSMV6GZ231ZP3GB69SF3RZ).
      reading_pace: readingPaceByEngine(read.rows),
    },
  };
}

// Dispatch completion times per engine key, from the dispatch-runs records — the same
// records threeDiscardStops reads, never written. A record counts as completed when it
// ended (an ended_at, or a final_status at all). Fed to engineReadings for the
// untrusted "frozen gauge" judgment (route5b point 7). pools is optional: without one
// the standard pool docs are loaded, so the live caller needs no wiring.
function readingCompletionsByEngine({ env = process.env, pools = null } = {}) {
  const out = new Map();
  let poolMap = pools;
  if (!poolMap || typeof poolMap !== 'object') {
    poolMap = {};
    try { Object.assign(poolMap, require('./noncq-pools.json')); } catch { /* no doc */ }
    try {
      const pace = require('./routing-table').load().pace;
      if (pace && typeof pace.pools === 'object' && pace.pools) Object.assign(poolMap, pace.pools);
    } catch { /* no table */ }
  }
  if (!poolMap || typeof poolMap !== 'object') return out;
  const dir = manifestDirOf(env);
  if (!dir) return out;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.manifest.json')) continue;
    let m;
    try {
      m = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!m || typeof m !== 'object' || m.artifact_type === 'plan_review_panel_manifest') continue;
    const ended = m.ended_at || (typeof m.final_status === 'string' && m.final_status.length > 0);
    if (!ended) continue;
    const key = engineKeyOfManifest(m, poolMap);
    if (!key) continue;
    const t = manifestTimeMs(m.ended_at);
    if (!Number.isFinite(t)) continue;
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(t);
  }
  return out;
}

// Picks per engine key inside the CURRENT epoch-aligned 5-hour window
// (floor(nowMs / 5 h) .. nowMs], from the dispatch-runs records — the per-window
// evidence for a subscription whose expiry_window is "five_hour" (route5b point 6:
// 3 picks per window, then it stops until the next window). Reading a record needs a
// started_at that parses; in-flight records count (a pick is a pick).
const FIVE_HOUR_WINDOW_MS = 5 * 3600 * 1000;

function fiveHourWindowPicks({ env = process.env, pools = null, now = new Date() } = {}) {
  const out = new Map();
  if (!pools || typeof pools !== 'object') return out;
  const dir = manifestDirOf(env);
  if (!dir) return out;
  const clock = now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now();
  const windowStart = Math.floor(clock / FIVE_HOUR_WINDOW_MS) * FIVE_HOUR_WINDOW_MS;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.manifest.json')) continue;
    let m;
    try {
      m = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!m || typeof m !== 'object' || m.artifact_type === 'plan_review_panel_manifest') continue;
    const started = typeof m.started_at === 'number' ? (m.started_at > 1e11 ? m.started_at : m.started_at * 1000) : Date.parse(String(m.started_at || ''));
    if (!Number.isFinite(started) || started < windowStart || started > clock) continue;
    const key = engineKeyOfManifest(m, pools);
    if (!key) continue;
    out.set(key, (out.get(key) || 0) + 1);
  }
  return out;
}

// --- paid subscriptions without a reading ------------------------------------

// The runs dir the caller's env names, else the ambient one. The env wins so tests and
// the offline replay stay hermetic; a live caller passes process.env and resolves to the
// same ambient directory dispatch-status uses.
function manifestDirOf(env = process.env) {
  const explicit = env && typeof env.AUTOPILOT_DISPATCH_RUNS_DIR === 'string' ? env.AUTOPILOT_DISPATCH_RUNS_DIR.trim() : '';
  if (explicit !== '') return explicit;
  try {
    return require('../dispatch-status').manifestDir(null);
  } catch {
    return null;
  }
}

// Running counts from the dispatch-state records (the dispatch-runs manifests).
// A subscription seat is busy in every role: its concurrency is a property of the
// provider account, not of the role that spent it.
function subOfManifest(m) {
  if (!m || typeof m !== 'object') return null;
  const runner = typeof m.runner === 'string' ? m.runner.trim() : '';
  const endpoint = typeof m.endpoint === 'string' ? m.endpoint.trim() : '';
  if (runner === 'kimi') return 'kimi';
  if (runner === 'opencode') return 'opencode-go';
  if (runner === 'qoder') return 'qoder-cn';
  if (runner === 'pi') return 'minimax';
  if (runner === 'cc-shim' && endpoint === 'minimax') return 'minimax';
  return null;
}

function runningBySub({ env = process.env } = {}) {
  let dir;
  try {
    dir = manifestDirOf(env);
  } catch {
    return {};
  }
  if (!dir) return {};
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return {}; // no records yet: nothing is running, never an error
  }
  const counts = {};
  for (const name of names) {
    if (!name.endsWith('.manifest.json')) continue;
    let m;
    try {
      m = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    const sub = subOfManifest(m);
    if (!sub) continue;
    let alive = null;
    try {
      alive = require('../dispatch-status').probeAlive(m);
    } catch {
      alive = null;
    }
    // probeAlive returns {liveness, alive} (or a boolean in older shapes): any positive
    // signal means the seat is running.
    const isAlive = alive === true || (alive && typeof alive === 'object' && alive.alive === true);
    if (!isAlive) continue;
    counts[sub] = (counts[sub] || 0) + 1;
  }
  return counts;
}

// caps/engines from routing-table.json#pace.paid_subscriptions:
//   { "<subscription>": { "cap": <concurrent>, "engines": ["<engine key>", …] } }
// A subscription with no engines yet (qoder-cn: no runner in this repo) keeps its
// place in the table and never contributes a candidate.
//
// windowResets ({five_hour, week, month} -> epoch seconds, per subscription) resolves a
// refusal whose message named its window but no reset time; absent mapping falls back to
// the 1 h TTL inside refusalFor.
function paidSubState({ env = process.env, now = new Date(), roles = null, windowResets = null } = {}) {
  const table = (roles && typeof roles === 'object' && roles.paid_subscriptions && typeof roles.paid_subscriptions === 'object')
    ? roles.paid_subscriptions
    : {};
  const caps = new Map();
  const engines = new Map();
  for (const [sub, cfg] of Object.entries(table)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const cap = Number(cfg.cap);
    if (Number.isFinite(cap) && cap >= 1) caps.set(sub, cap);
    for (const key of Array.isArray(cfg.engines) ? cfg.engines : []) {
      if (typeof key === 'string' && key) engines.set(key, sub);
    }
  }
  const refusals = new Map();
  // No table, no side reads: callers without paid subscriptions (test fixtures, other
  // tables) keep exactly the hermetic behaviour they had before this layer existed.
  if (caps.size > 0) {
    const observe = require('./kimi-quota-observe');
    const clock = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    for (const sub of caps.keys()) {
      const r = observe.refusalFor(sub, {
        env,
        now: clock,
        ...(windowResets ? { windowResets: windowResets(sub) } : {}),
      });
      if (r) refusals.set(sub, r);
    }
  }
  return { caps, engines, running: caps.size > 0 ? runningBySub({ env }) : {}, refusals };
}

// --- three consecutive discards (task 01MASSMV6GZ231ZP3GB69SF3RZ) --------------

// The failure classes dispatch-status.js judges manifests by. Kept literally in sync
// with SUCCESS_FINAL_STATUSES/FAILURE_FINAL_STATUSES there (not exported).
const FAILURE_FINAL_STATUSES = new Set(['failed', 'timeout', 'precondition_failed', 'verify_failed', 'failure', 'verify_timeout']);

// Finished work that never carries a commit: a review verdict, an authored text.
const NO_COMMIT_SUCCESS_STATUSES = new Set(['reviewed', 'authored']);
// A stopped engine gets no new records, so an old streak could never clear itself.
const DISCARD_STREAK_TTL_MS = 6 * 3600 * 1000;

// A manifest row's engine key, matched through the selector's own pool map
// (runner + model, plus the endpoint when the pool entry carries one — cc-shim serves
// both the local glm seat and the minimax account). null when no pool entry matches.
// This is the live-routing half of route5b point 9's classification: the family-level
// classifier the replay shares is engineFamilyOf in pace-select.js (same runner-family
// rules — one runner's models are one engine, unknown_engine only for unrecognized
// runners, local runners stay local); here only the concrete pool key is wanted.
function engineKeyOfManifest(m, pools) {
  if (!m || typeof m !== 'object' || !pools || typeof pools !== 'object') return null;
  const runner = typeof m.runner === 'string' ? m.runner.trim() : '';
  const model = typeof m.model === 'string' ? m.model.trim() : '';
  if (!runner || !model) return null;
  const manifestEndpoint = typeof m.endpoint === 'string' ? m.endpoint.trim() : '';
  let modelListed = false;
  for (const entry of Object.values(pools)) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.key !== 'string' || !entry.key) continue;
    if (entry.runner !== runner) continue;
    if (typeof entry.model === 'string' && sameEngine(entry.model, model)) modelListed = true;
    if (typeof entry.model !== 'string' || !sameEngine(entry.model, model)) continue;
    if (typeof entry.endpoint === 'string' && entry.endpoint.trim() !== ''
      && entry.endpoint.trim() !== manifestEndpoint) continue;
    return entry.key;
  }
  // No pool entry matched the endpoint rule above. Fall back only when NO pool entry
  // of this runner lists the model at all (the provider renamed or added one). A model
  // the runner DOES list sits on its own endpoint — a record naming it elsewhere
  // matched nothing, and booking it under another key of the same runner would credit
  // the wrong engine: null. When every runner-compatible entry that satisfies the
  // endpoint rule shares ONE key, that runner is one engine — fall back to it. Two or
  // more distinct keys stay ambiguous: null (task 01MASSMV6GZ231ZP3GB69SF3RZ).
  if (modelListed) return null;
  const keys = new Set();
  for (const entry of Object.values(pools)) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.key !== 'string' || !entry.key) continue;
    if (entry.runner !== runner) continue;
    if (typeof entry.endpoint === 'string' && entry.endpoint.trim() !== ''
      && entry.endpoint.trim() !== manifestEndpoint) continue;
    keys.add(entry.key);
  }
  return keys.size === 1 ? [...keys][0] : null;
}

// A manifest timestamp (ended_at / started_at: epoch ms or s, or an ISO string) -> ms;
// null when nothing parses.
function manifestTimeMs(v) {
  const t = typeof v === 'number' ? (v > 1e11 ? v : v * 1000) : Date.parse(String(v || ''));
  return Number.isFinite(t) ? t : null;
}

// Engines whose last three ENDED dispatches are all discards (final_status is a failure
// class, or the run ended with no commit). Reads the existing dispatch-runs manifests —
// never writes a record. In-flight runs are not judged and do not break a streak. The
// streak counts every role: three discarded dispatches say the engine is broken now.
// The streak is chronological by COMPLETION (route6 point 5): ended_at, falling back to
// started_at when the record names no end — overlapping runs sorted by started_at read
// in the wrong order (a success that started early but completed late would vanish
// between the discards it actually surrounds).
// A review or an authored text ends without a commit and is a success (01MASSMWFWAHW21FTJZ7X6772T).
// With `now`, a streak whose latest discard is older than DISCARD_STREAK_TTL_MS no longer stops.
function threeDiscardStops({ env = process.env, pools, now = null } = {}) {
  const stopped = new Map(); // key -> streak length (3)
  const dir = manifestDirOf(env);
  if (!dir || !pools || typeof pools !== 'object') return stopped;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return stopped; // no records yet: no streak, never an error
  }
  const byKey = new Map();
  for (const name of names) {
    if (!name.endsWith('.manifest.json')) continue;
    let m;
    try {
      m = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!m || typeof m !== 'object' || m.artifact_type === 'plan_review_panel_manifest') continue;
    const ended = m.ended_at || (typeof m.final_status === 'string' && m.final_status.length > 0);
    if (!ended) continue;
    const key = engineKeyOfManifest(m, pools);
    if (!key) continue;
    const commit = typeof m.commit === 'string' && m.commit.trim() !== '';
    byKey.set(key, (byKey.get(key) || []).concat([{
      ended: manifestTimeMs(m.ended_at) ?? manifestTimeMs(m.started_at) ?? 0,
      discard: FAILURE_FINAL_STATUSES.has(String(m.final_status || ''))
        || (!commit && !NO_COMMIT_SUCCESS_STATUSES.has(String(m.final_status || ''))),
    }]));
  }
  for (const [key, rows] of byKey.entries()) {
    rows.sort((a, b) => a.ended - b.ended);
    const last3 = rows.slice(-3);
    const stale = now !== null && Number(now) - rows[rows.length - 1].ended > DISCARD_STREAK_TTL_MS;
    if (last3.length === 3 && !stale && last3.every((r) => r.discard)) stopped.set(key, 3);
  }
  return stopped;
}

// --- reading history: fastest observed pace per engine (codex exception) -------

// Raw quota rows -> per engine key the fastest observed consumption pace
// ("每小時百分點"的最大值): the rows of the engine's still-running weekly window
// (latest-reset cluster) sorted by read time, the maximum pct-per-hour over
// consecutive pairs. Fewer than two points, or a span under 30 min, is not enough
// evidence -> the engine gets no entry and the cannot-exhaust exception does not apply.
function readingPaceByEngine(rows) {
  const byKey = new Map();
  for (const row of rows || []) {
    for (const key of engineKeysOf(row)) {
      const used = finiteNum(row.seven_day_pct);
      const at = recencyMs(row);
      if (used === null || at === -Infinity) continue;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push({ at, used, reset: resetMsOf(row) });
    }
  }
  const out = {};
  for (const [key, points] of byKey.entries()) {
    // Same weekly window: keep only the latest-reset cluster (the running cycle).
    let latestReset = null;
    for (const p of points) {
      if (p.reset !== null && (latestReset === null || p.reset > latestReset)) latestReset = p.reset;
    }
    const inWindow = latestReset === null
      ? points
      : points.filter((p) => p.reset !== null && Math.abs(p.reset - latestReset) <= CODEX_RESET_GROUP_MS);
    if (inWindow.length < 2) continue;
    inWindow.sort((a, b) => a.at - b.at);
    const first = inWindow[0];
    const last = inWindow[inWindow.length - 1];
    const spanMs = last.at - first.at;
    if (!(spanMs >= 30 * 60 * 1000)) continue;
    let maxRate = 0;
    for (let i = 1; i < inWindow.length; i += 1) {
      const hours = (inWindow[i].at - inWindow[i - 1].at) / 3600000;
      if (hours <= 0) continue;
      const rate = Math.max(0, inWindow[i].used - inWindow[i - 1].used) / hours;
      if (rate > maxRate) maxRate = rate;
    }
    out[key] = {
      pct_per_hour: maxRate,
      points: inWindow.length,
      span_ms: spanMs,
      delta_pct: Math.max(0, last.used - first.used),
      first_ms: first.at,
      last_ms: last.at,
    };
  }
  return out;
}

module.exports = {
  QUOTA_TTL_MS,
  CODEX_RESET_GROUP_MS,
  FIVE_HOUR_WINDOW_MS,
  FROZEN_GAUGE_SPAN_MS,
  engineKeysOf,
  engineKeyOfManifest,
  engineReadings,
  fiveHourOnlyMap,
  weeklyFullMap,
  fiveHourWindowPicks,
  latestByAccount,
  manifestDirOf,
  readingCompletionsByEngine,
  readingPaceByEngine,
  threeDiscardStops,
  voidOldCycleCodex,
  recencyMs,
  paceRowsFromReadings,
  paceFromQuota,
  poolNamesForKey,
  readQuotaRows,
  runningBySub,
  subOfManifest,
  paidSubState,
};
