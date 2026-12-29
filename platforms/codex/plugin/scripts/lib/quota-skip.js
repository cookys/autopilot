#!/usr/bin/env node
'use strict';

// quota-skip.js — skip an engine whose quota is exhausted BEFORE the dispatch attempt
// (fleet 01MAHKD57QE2GQD5DT809D976X: grok 7-day usage read 100% and every seat still
// hit one 402 per position before falling through). `scripts/engine-quota.js --json`
// already carries the numbers; this module only consults them at selection time.
//
// Usage:
//   node scripts/lib/quota-skip.js check --runner <runner> [--model <model>]
//        [--fleet-json FILE | --fleet-cmd EXE]
//     Exit 0 AND one reason line on stdout when the runner's quota is exhausted
//     (the caller skips it); exit 1 when usable, unreadable or unknown — never blocks.
//
// "Exhausted" = used_7d or used_5h >= 100 with reset_at in the future. reset_at empty:
// only an unexpired quota.status=exhausted record for the SAME runner in
// scripts/engine-capability-state.js confirms it. Only the runner's own quota source
// counts: runner grok → engine grok, kimi → kimi, pi → minimax (fleet quota);
// cursor has no fleet quota and reads capability records only; opencode (including a
// model like opencode-go/grok-4.7 — the model name never implies the grok engine)
// always exits 1.
//
// Env seams are engine-quota.js's own: AUTOPILOT_FLEET_QUOTA_JSON_FILE /
// AUTOPILOT_FLEET_QUOTA_CMD (+ the same --fleet-json / --fleet-cmd flags) and
// ENGINE_CAPABILITY_FILE / ENGINE_CAPABILITY_DIR for the capability store.
// No new knobs. Whole run capped at 2s; any error reads as "unreadable" (exit 1).

const fs = require('fs');
const { spawnSync } = require('child_process');
const { entryFor, quotaFromEntry } = require('../engine-quota.js');

const BUDGET_MS = 2000;
const FLEET_PROBE_MS = 1500; // leaves headroom inside BUDGET_MS for the rest of the run

const FLEET_ENGINES_BY_RUNNER = { grok: 'grok', kimi: 'kimi', pi: 'minimax' };

// agy and codex read their quota from the same `fleet seats --quota --json` rows
// (harness / courier / pool / seven_day_pct / five_hour_pct / windows[].resets_at_ms
// / stale / seen_at_ms), but their rows need runner-specific selection before the
// shared exhausted judgement below. agy carries two pools for one account; codex
// numbers differ per host, so only this host's courier counts.
const DIRECT_QUOTA_RUNNERS = new Set(['agy', 'codex']);

function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function fleetRows(data) {
  if (Array.isArray(data)) return data.filter((r) => r && typeof r === 'object');
  if (data && typeof data === 'object') {
    // Object form keyed by harness (engine-quota.js entryFor): one entry per harness.
    return Object.entries(data)
      .filter(([, v]) => v && typeof v === 'object')
      .map(([harness, v]) => ({ harness, ...v }));
  }
  return [];
}

function newestSeen(rows) {
  let best = null;
  for (const r of rows) {
    const at = typeof r.seen_at_ms === 'number' && Number.isFinite(r.seen_at_ms) ? r.seen_at_ms : -Infinity;
    if (!best) {
      best = r;
      continue;
    }
    const bestAt = typeof best.seen_at_ms === 'number' && Number.isFinite(best.seen_at_ms) ? best.seen_at_ms : -Infinity;
    if (at >= bestAt) best = r;
  }
  return best;
}

function newestAccounts(rows, runner) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.alias || '';
    const group = groups.get(key) || [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => newestWithReading(group, runner));
}

function ownCourier(env) {
  const addr = String((env && env.FLEET_ADDRESS) || '').split('@')[0].trim();
  const parts = addr.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  return { courier: parts[1], prefix: parts.slice(0, 2).join('/') };
}

function hasReading(row, runner) {
  if (!row || typeof row !== 'object') return false;
  if (finiteOrNull(row.seven_day_pct) !== null || finiteOrNull(row.used_7d) !== null) return true;
  const wins = (Array.isArray(row.windows) ? row.windows : [])
    .filter((w) => w && typeof w === 'object' && finiteOrNull(w.used_pct) !== null);
  if (DIRECT_QUOTA_RUNNERS.has(runner)) {
    // five_hour_na: the 5-hour sources carry no reading; the 7-day sources above
    // still count. windowIdentity is a hoisted function declaration and does not
    // depend on hasReading, so calling it here is safe.
    if (row.five_hour_na !== true
      && (finiteOrNull(row.five_hour_pct) !== null || finiteOrNull(row.used_5h) !== null)) return true;
    return wins.some((w) => !(row.five_hour_na === true && windowIdentity(row, w) === 'five'));
  }
  // quotaFromEntry (grok/kimi/pi) only reads 7-day sources: top level above and
  // 'seven' windows; a 5-hour-only window is not a reading for these runners.
  return wins.some((w) => windowIdentity(row, w) === 'seven');
}

// Prefer the newest row that actually carries a reading (top level or
// windows[]); a newer reading-less row must not mask an older 100% row.
// All reading-less: fall back to the newest row.
function newestWithReading(rows, runner) {
  const readable = rows.filter((row) => hasReading(row, runner));
  return newestSeen(readable.length ? readable : rows);
}

function selectQuotaRow(opts, data) {
  const rows = fleetRows(data).filter((r) => r.harness === opts.runner);
  if (opts.runner === 'agy') {
    const model = String(opts.model || '').trim();
    if (!model) return null; // no model: cannot tell which pool applies — unreadable
    const pool = /^(claude|gpt)/i.test(model) ? 'claude_gpt' : 'gemini';
    return newestWithReading(rows.filter((r) => r.pool === pool), opts.runner);
  }
  // codex: only this host's courier. A row names the courier either bare
  // (second FLEET_ADDRESS segment) or as the ns/courier prefix.
  const own = ownCourier(process.env);
  if (!own) return null;
  return newestWithReading(rows.filter((r) => r.courier === own.courier || r.courier === own.prefix), opts.runner);
}

// Mirror of engine-quota.js isSevenDayLabel (not exported there): a window
// label naming the 7-day window.
function isSevenDayLabel(v) {
  if (typeof v !== 'string' || v === '') return false;
  const s = v.toLowerCase().replace(/[\s_-]+/g, '');
  return s === '7d' || s === '7day' || s === '7days' || s === 'week' || s === 'weekly' || s.includes('sevenday');
}

function isFiveHourLabel(v) {
  if (typeof v !== 'string' || v === '') return false;
  const s = v.toLowerCase().replace(/[\s_-]+/g, '');
  return s === '5h' || s === '5hour' || s === '5hours' || s === 'fivehour' || s === 'fivehours'
    || s === 'hourly' || s === 'short' || s === 'session' || s.includes('fivehour');
}

function isSevenDayWindow(w) {
  return isSevenDayLabel(w.name) || isSevenDayLabel(w.kind) || isSevenDayLabel(w.window);
}

function isFiveHourWindow(w) {
  return isFiveHourLabel(w.name) || isFiveHourLabel(w.kind) || isFiveHourLabel(w.window);
}

// Single window-identity rule shared by windowsDerived and resetMsFor: a window
// labelled 7-day is 'seven', a window labelled 5-hour is 'five'; when any window
// carries a 7-day label, every other window is 'five', and when any window carries
// a 5-hour label, every other window is 'seven'. With no label, the latest-resetting
// window among ALL windows (including reading-less ones) is 'seven' and the rest
// are 'five'; when every resets_at_ms is missing, the first window is 'seven'
// (no reset info to distinguish them).
function windowIdentity(row, w) {
  if (isSevenDayWindow(w)) return 'seven';
  if (isFiveHourWindow(w)) return 'five';
  const allWins = (Array.isArray(row.windows) ? row.windows : [])
    .filter((x) => x && typeof x === 'object');
  if (allWins.some(isSevenDayWindow)) return 'five';
  if (allWins.some(isFiveHourWindow)) return 'seven';
  let best = allWins[0] || null;
  let bestMs = -Infinity;
  for (const x of allWins) {
    const ms = typeof x.resets_at_ms === 'number' && Number.isFinite(x.resets_at_ms) ? x.resets_at_ms : -Infinity;
    if (ms > bestMs) { bestMs = ms; best = x; }
  }
  return w === best ? 'seven' : 'five';
}

// Derive used_7d / used_5h from windows[] when the top level is missing them.
// Identity comes only from windowIdentity (labels, else latest reset). Among
// windows of the same identity that carry a reading, the maximum used_pct wins;
// no readable window of an identity yields null for that identity.
function windowsDerived(row) {
  const allWins = (Array.isArray(row.windows) ? row.windows : [])
    .filter((w) => w && typeof w === 'object');
  if (!allWins.length) return { used7: null, used5: null };
  const maxFor = (identity) => {
    const values = allWins
      .filter((w) => windowIdentity(row, w) === identity)
      .map((w) => finiteOrNull(w.used_pct))
      .filter((v) => v !== null);
    return values.length ? Math.max(...values) : null;
  };
  return { used7: maxFor('seven'), used5: maxFor('five') };
}

function resetMsFor(row, used, isSevenDay) {
  const want = isSevenDay ? 'seven' : 'five';
  const sameIdentity = (Array.isArray(row.windows) ? row.windows : [])
    .filter((w) => w && typeof w === 'object' && windowIdentity(row, w) === want);
  // Only EXHAUSTED (>=100%) windows of this identity decide the recovery
  // time, and the LATEST reset among them wins: an already-passed reset on
  // one exhausted window must not mask a still-future reset on another.
  // An exhausted window with no readable reset makes the identity unknown
  // (unknown is never treated as already reset / usable).
  const exhausted = sameIdentity.filter((w) => {
    const v = finiteOrNull(w.used_pct);
    return v !== null && v >= 100;
  });
  if (exhausted.length) {
    const known = exhausted
      .map((w) => (typeof w.resets_at_ms === 'number' && Number.isFinite(w.resets_at_ms) ? w.resets_at_ms : null))
      .filter((ms) => ms !== null);
    return { ms: known.length ? Math.max(...known) : null, unknown: known.length < exhausted.length };
  }
  const exact = sameIdentity
    .filter((w) => finiteOrNull(w.used_pct) === used
      && typeof w.resets_at_ms === 'number' && Number.isFinite(w.resets_at_ms));
  if (exact.length) return { ms: Math.max(...exact.map((w) => w.resets_at_ms)), unknown: false };
  // No same-identity window carries this exact reading with a reset: never
  // borrow another window's reset time. Fall back to the top-level reset
  // (possibly null; the caller then consults the capability record).
  return { ms: parseResetMs(row.reset_at) ?? parseResetMs(row.resets_at), unknown: false };
}

// Shared exhausted judgement for agy/codex, on the selected row. Returns a reason
// string when exhausted, or null when usable / unreadable. Stale rows only count
// when they say 100% with a reset still ahead; anything else stale is unreadable,
// and unreadable falls back to an unexpired capability record (like grok's
// unknown-reset case). A readable row below 100% never consults that record.
function directQuotaExhausted(opts, fleet, nowMs) {
  const row = fleet.ok ? selectQuotaRow(opts, fleet.data) : null;
  if (!row) {
    const hit = capabilityExhausted(opts.runner, nowMs);
    return hit ? `${opts.runner} 額度用完（engine-capability-state exhausted 紀錄）` : null;
  }
  // windows[] only fills a value the top level lacks; it never overrides it.
  const derived = windowsDerived(row);
  const used7 = finiteOrNull(row.seven_day_pct) ?? finiteOrNull(row.used_7d) ?? derived.used7;
  const used5 = row.five_hour_na === true ? null : (finiteOrNull(row.five_hour_pct) ?? finiteOrNull(row.used_5h) ?? derived.used5);
  const readings = [used7, used5].filter((v) => v !== null);
  if (!readings.length) {
    const hit = capabilityExhausted(opts.runner, nowMs);
    return hit ? `${opts.runner} 額度用完（engine-capability-state exhausted 紀錄）` : null;
  }
  // Per-window judgement (7-day first, so a both-exhausted row still reports
  // the 7-day window): each window is decided on its own reset, never via a
  // max / tie-break between the two. A window below 100%, or at >=100% with a
  // reset already passed, is usable and the other window is still checked.
  // A >=100% window with an unknown reset, and any non-counting stale window,
  // is unreadable: an unexpired capability record confirms exhaustion, else
  // that window is skipped and the other window is still checked.
  for (const { value, isSeven } of [{ value: used7, isSeven: true }, { value: used5, isSeven: false }]) {
    if (value === null) continue;
    const { ms: resetMs, unknown } = resetMsFor(row, value, isSeven);
    const label = isSeven ? '7 日額度' : '5 小時額度';
    if (row.stale === true) {
      // Stale only counts at >=100% with a reset still ahead; other stale
      // windows are unreadable (capability record decides, as above).
      if (value >= 100 && resetMs !== null && resetMs > nowMs) {
        const stamp = localResetStamp(new Date(resetMs).toISOString());
        return `${opts.runner} ${label} ${value}%，${stamp} 重置`;
      }
      const hit = capabilityExhausted(opts.runner, nowMs);
      if (hit) return `${opts.runner} 額度用完（engine-capability-state exhausted 紀錄）`;
      continue;
    }
    if (value < 100) continue; // readable and not exhausted — no capability lookup
    if (unknown || resetMs === null) {
      // Unknown reset (some exhausted window has no reset time): a known
      // future reset still blocks; otherwise the capability record decides.
      if (resetMs !== null && resetMs > nowMs) {
        const stamp = localResetStamp(new Date(resetMs).toISOString());
        return `${opts.runner} ${label} ${value}%，${stamp} 重置`;
      }
      const hit = capabilityExhausted(opts.runner, nowMs);
      if (!hit) continue;
      return `${opts.runner} ${isSeven ? '7 日' : '5 小時'}額度 ${value}%（重置時間未知，capability 紀錄確認未過期）`;
    }
    if (resetMs <= nowMs) continue; // window already reset — usable
    const stamp = localResetStamp(new Date(resetMs).toISOString());
    return `${opts.runner} ${label} ${value}%，${stamp} 重置`;
  }
  return null;
}

function runnerToEngine(runner) {
  return Object.prototype.hasOwnProperty.call(FLEET_ENGINES_BY_RUNNER, runner)
    ? FLEET_ENGINES_BY_RUNNER[runner]
    : null;
}

function isOpencodeRunner(runner) {
  return runner === 'opencode' || runner.startsWith('opencode-');
}

// "MM-DD HH:MM" in the host's local timezone, from any parseable timestamp.
function localResetStamp(resetAt) {
  const d = new Date(resetAt);
  if (Number.isNaN(d.getTime())) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function parseResetMs(resetAt) {
  if (resetAt === null || resetAt === undefined || resetAt === '') return null;
  const ms = new Date(resetAt).getTime();
  return Number.isNaN(ms) ? null : ms;
}

// Fleet quota read, mirroring engine-quota.js readFleet but capped at FLEET_PROBE_MS
// so the whole check stays inside its 2s budget even on the --fleet-cmd path.
function readFleetQuota(opts, nowMs) {
  let raw;
  if (opts.fleetJson) {
    raw = fs.readFileSync(opts.fleetJson, 'utf8');
  } else {
    const cmd = opts.fleetCmd;
    if (!cmd) return { ok: false };
    const r = spawnSync(cmd, ['seats', '--quota', '--json'], {
      encoding: 'utf8',
      timeout: Math.max(0, Math.min(FLEET_PROBE_MS, BUDGET_MS - (Date.now() - nowMs))),
      maxBuffer: 8 * 1024 * 1024,
    });
    if (r.error || r.status !== 0 || typeof r.stdout !== 'string') return { ok: false };
    raw = r.stdout;
  }
  const data = JSON.parse(raw); // throws → caller treats as unreadable
  return { ok: true, data };
}

// The runner's LATEST quota record decides — max event_id, ties (or a missing id)
// broken by file order, matching how appends land in strictly increasing event_id
// order. A newer status=ok recovery record therefore supersedes an older unexpired
// exhausted one. Only after the record is picked is it judged: exhausted and not
// expired. Expiry mirrors mergeCurrentState: observed_at + ttl_seconds vs now; a
// missing ttl_seconds yields NaN <= now = false (never expires), exactly like the merge.
function capabilityExhausted(runner, nowMs) {
  const { resolveStoreConfig } = require('../engine-capability-state.js');
  const store = resolveStoreConfig({});
  const file = store && (store.storeFile || store.file);
  if (!file) return null;
  let rows;
  try {
    rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return null;
  }
  let best = null;
  for (const line of rows) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object' || row.runner !== runner) continue;
    const q = row.capability && row.capability.quota;
    if (!q) continue;
    if (!best || (row.event_id || 0) >= (best.event_id || 0)) best = row;
  }
  if (!best) return null;
  const q = best.capability.quota;
  if (q.status !== 'exhausted') return null;
  const observedMs = Date.parse(best.observed_at || '');
  const observed = Number.isNaN(observedMs) ? nowMs : observedMs;
  const ttlMs = (typeof q.ttl_seconds === 'number' ? q.ttl_seconds : NaN) * 1000;
  if (observed + ttlMs <= nowMs) return null; // expired
  return best;
}

function exhaustedReason(opts, nowMs) {
  if (DIRECT_QUOTA_RUNNERS.has(opts.runner)) {
    const fleet = readFleetQuota(opts, nowMs);
    if (opts.runner === 'codex') return directQuotaExhausted(opts, fleet, nowMs);
    const model = String(opts.model || '').trim();
    if (!model) return null;
    const pool = /^(claude|gpt)/i.test(model) ? 'claude_gpt' : 'gemini';
    const rows = fleet.ok ? fleetRows(fleet.data).filter((r) => r.harness === 'agy' && r.pool === pool) : [];
    const accounts = newestAccounts(rows, opts.runner);
    if (!accounts.length) return directQuotaExhausted(opts, fleet, nowMs);
    const reasons = accounts.map((row) => directQuotaExhausted(opts, { ok: true, data: [row] }, nowMs));
    return reasons.every(Boolean) ? reasons[0] : null;
  }
  const engine = runnerToEngine(opts.runner);
  if (!engine) {
    // No fleet quota source for this runner. cursor reads capability records only;
    // opencode (and unknown runners) never report exhausted here — exit 1, never block.
    if (isOpencodeRunner(opts.runner)) return null;
    const hit = capabilityExhausted(opts.runner, nowMs);
    if (!hit) return null;
    const at = (hit.capability.quota && hit.capability.quota.reset_at) || hit.observed_at || '';
    return `${opts.runner} 額度用完（engine-capability-state exhausted 紀錄${at ? `，重置/觀察 ${localResetStamp(at) || at}` : ''}）`;
  }
  const fleet = readFleetQuota(opts, nowMs);
  const rows = fleet.ok && Array.isArray(fleet.data) ? fleet.data.filter((r) => r && (r.harness === engine || r.engine === engine)) : [];
  if (rows.length) {
    const accounts = newestAccounts(rows, opts.runner);
    const reasons = accounts.map((row) => exhaustedReasonForQuota(opts, engine, quotaFromEntry(row), nowMs));
    return reasons.every(Boolean) ? reasons[0] : null;
  }
  const q = fleet.ok ? quotaFromEntry(entryFor(fleet.data, engine)) : null;
  return q ? exhaustedReasonForQuota(opts, engine, q, nowMs) : null;
}

function exhaustedReasonForQuota(opts, engine, q, nowMs) {
  // Whichever window carries a number decides (the larger one); only when BOTH read
  // as null is the quota unreadable. used_7d=null + used_5h=100 is an exhausted 5h
  // window, not a missing reading.
  const readings = [q.used_7d, q.used_5h].filter((v) => typeof v === 'number' && Number.isFinite(v));
  const used = readings.length ? Math.max(...readings) : null;
  if (used === null || used < 100) return null;
  const resetMs = parseResetMs(q.reset_at);
  if (resetMs === null) {
    // Usage is pinned but the reset time is empty: a stale store row could hold an
    // old exhausted mark, so only an unexpired capability record confirms.
    const hit = capabilityExhausted(opts.runner, nowMs);
    if (!hit) return null;
    return `${engine} 額度 ${used}%（重置時間未知，capability 紀錄確認未過期）`;
  }
  if (resetMs <= nowMs) return null; // window already reset — usable
  const stamp = localResetStamp(q.reset_at);
  const which = (q.used_5h !== null && (q.used_7d === null || q.used_5h > q.used_7d))
    ? '5 小時額度'
    : '7 日額度';
  return `${engine} ${which} ${used}%，${stamp} 重置`;
}

function parseArgs(argv) {
  const out = { runner: null, model: null, fleetJson: null, fleetCmd: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--runner') out.runner = argv[++i];
    else if (a === '--model') out.model = argv[++i];
    else if (a === '--fleet-json') out.fleetJson = argv[++i];
    else if (a === '--fleet-cmd') out.fleetCmd = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!out.fleetJson && process.env.AUTOPILOT_FLEET_QUOTA_JSON_FILE) {
    out.fleetJson = process.env.AUTOPILOT_FLEET_QUOTA_JSON_FILE;
  }
  if (!out.fleetCmd) out.fleetCmd = process.env.AUTOPILOT_FLEET_QUOTA_CMD || 'fleet';
  if (out.fleetJson) out.fleetCmd = null;
  if (!out.runner) throw new Error('missing --runner');
  return out;
}

function check(argv) {
  if (argv[0] === 'check') argv = argv.slice(1); // single subcommand: check
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`quota-skip: ${err.message}\n`);
    return 1;
  }
  const start = Date.now();
  try {
    if (Date.now() - start > BUDGET_MS) return 1;
    const reason = exhaustedReason(opts, start);
    if (!reason) return 1;
    process.stdout.write(`${reason}\n`);
    return 0;
  } catch {
    return 1; // any error reads as unreadable — never blocks dispatch
  }
}

if (require.main === module) process.exitCode = check(process.argv.slice(2));

module.exports = { check, runnerToEngine, exhaustedReason, localResetStamp };
