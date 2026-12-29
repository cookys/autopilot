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

function newestAccounts(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.alias || '';
    const group = groups.get(key) || [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map(newestWithReading);
}

function ownCourier(env) {
  const addr = String((env && env.FLEET_ADDRESS) || '').split('@')[0].trim();
  const parts = addr.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  return { courier: parts[1], prefix: parts.slice(0, 2).join('/') };
}

function hasReading(row) {
  if (!row || typeof row !== 'object') return false;
  if (finiteOrNull(row.seven_day_pct) !== null || finiteOrNull(row.used_7d) !== null
    || finiteOrNull(row.five_hour_pct) !== null || finiteOrNull(row.used_5h) !== null) return true;
  return (Array.isArray(row.windows) ? row.windows : [])
    .some((w) => w && typeof w === 'object' && finiteOrNull(w.used_pct) !== null);
}

// Prefer the newest row that actually carries a reading (top level or
// windows[]); a newer reading-less row must not mask an older 100% row.
// All reading-less: fall back to the newest row.
function newestWithReading(rows) {
  const readable = rows.filter(hasReading);
  return newestSeen(readable.length ? readable : rows);
}

function selectQuotaRow(opts, data) {
  const rows = fleetRows(data).filter((r) => r.harness === opts.runner);
  if (opts.runner === 'agy') {
    const model = String(opts.model || '').trim();
    if (!model) return null; // no model: cannot tell which pool applies — unreadable
    const pool = /^(claude|gpt)/i.test(model) ? 'claude_gpt' : 'gemini';
    return newestWithReading(rows.filter((r) => r.pool === pool));
  }
  // codex: only this host's courier. A row names the courier either bare
  // (second FLEET_ADDRESS segment) or as the ns/courier prefix.
  const own = ownCourier(process.env);
  if (!own) return null;
  return newestWithReading(rows.filter((r) => r.courier === own.courier || r.courier === own.prefix));
}

// Mirror of engine-quota.js isSevenDayLabel (not exported there): a window
// label naming the 7-day window.
function isSevenDayLabel(v) {
  if (typeof v !== 'string' || v === '') return false;
  const s = v.toLowerCase().replace(/[\s_-]+/g, '');
  return s === '7d' || s === '7day' || s === '7days' || s === 'week' || s === 'weekly' || s.includes('sevenday');
}

function isSevenDayWindow(w) {
  return isSevenDayLabel(w.name) || isSevenDayLabel(w.kind) || isSevenDayLabel(w.window);
}

// Derive used_7d / used_5h from windows[] when the top level is missing them.
// A 7-day-labelled window wins; with no 7-day label, the window with the latest
// resets_at_ms is the 7-day window (engine-quota.js sevenDayWindow); every
// other readable window is the 5-hour window.
function windowsDerived(row) {
  const allWins = (Array.isArray(row.windows) ? row.windows : [])
    .filter((w) => w && typeof w === 'object');
  const wins = allWins.filter((w) => finiteOrNull(w.used_pct) !== null);
  if (!wins.length) return { used7: null, used5: null };
  const hasLabel = (w) => typeof w.name === 'string' && w.name !== ''
    || typeof w.kind === 'string' && w.kind !== '' || typeof w.window === 'string' && w.window !== '';
  // Classification uses ALL windows' labels: a 7-day-labelled window without a
  // reading still marks which window is the 7-day one, so other readable
  // windows are never promoted to it. Derived values still come only from
  // windows carrying used_pct.
  const seven = wins.find(isSevenDayWindow) || null;
  let sevenWin = seven;
  if (!sevenWin && !allWins.some(isSevenDayWindow) && !allWins.some(hasLabel)) {
    // No labels at all: the latest-resetting window (among ALL windows,
    // including reading-less ones) is the 7-day one; a reading-less winner
    // yields used7=null and the remaining readable windows are 5-hour.
    let bestMs = -Infinity;
    for (const w of allWins) {
      const ms = typeof w.resets_at_ms === 'number' && Number.isFinite(w.resets_at_ms) ? w.resets_at_ms : -Infinity;
      if (ms > bestMs) { bestMs = ms; sevenWin = w; }
    }
    if (bestMs === -Infinity) sevenWin = null; // no reset info: cannot tell the windows apart
  }
  const five = wins.find((w) => w !== sevenWin && !isSevenDayWindow(w)) || null;
  return { used7: sevenWin ? finiteOrNull(sevenWin.used_pct) : null, used5: five ? finiteOrNull(five.used_pct) : null };
}

function windowResets(row) {
  return (Array.isArray(row.windows) ? row.windows : [])
    .filter((w) => w && typeof w === 'object' && typeof w.resets_at_ms === 'number' && Number.isFinite(w.resets_at_ms));
}

function resetMsFor(row, used, isSevenDay) {
  const wins = windowResets(row);
  // Labelled windows: never borrow a reset across identities. If a window
  // labelled for the other identity carries this exact used_pct and a reset
  // while every window labelled for the queried identity with this used_pct
  // lacks resets_at_ms, fall through to the top-level reset instead.
  const allWins = (Array.isArray(row.windows) ? row.windows : [])
    .filter((w) => w && typeof w === 'object');
  const labelled = allWins.filter((w) => typeof w.name === 'string' && w.name !== ''
    || typeof w.kind === 'string' && w.kind !== '' || typeof w.window === 'string' && w.window !== '');
  if (labelled.length) {
    const hasReset = (w) => typeof w.resets_at_ms === 'number' && Number.isFinite(w.resets_at_ms);
    const matches = labelled.filter((w) => finiteOrNull(w.used_pct) === used);
    const ownIdentity = matches.filter((w) => isSevenDayWindow(w) === isSevenDay);
    const otherIdentity = matches.filter((w) => isSevenDayWindow(w) !== isSevenDay);
    if (ownIdentity.length && !ownIdentity.some(hasReset) && otherIdentity.some(hasReset)) {
      return parseResetMs(row.reset_at) ?? parseResetMs(row.resets_at);
    }
  }
  if (wins.length) {
    const exact = wins.filter((w) => finiteOrNull(w.used_pct) === used);
    if (exact.length) return isSevenDay ? Math.max(...exact.map((w) => w.resets_at_ms)) : Math.min(...exact.map((w) => w.resets_at_ms));
  }
  // No window carries this exact reading: never borrow another window's reset
  // time. Fall back to the top-level reset (possibly null; the caller then
  // consults the capability record).
  return parseResetMs(row.reset_at) ?? parseResetMs(row.resets_at);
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
  const used = Math.max(...readings);
  if (used < 100) {
    if (row.stale === true) {
      // Stale below 100% is unreadable (only a stale 100% with a reset still ahead
      // counts), so it falls back to an unexpired capability record like every
      // other unreadable case above.
      const hit = capabilityExhausted(opts.runner, nowMs);
      return hit ? `${opts.runner} 額度用完（engine-capability-state exhausted 紀錄）` : null;
    }
    return null; // readable and not exhausted — capability record does not apply
  }
  const isSeven = used7 !== null && (used5 === null || used7 >= used5);
  const resetMs = resetMsFor(row, isSeven ? used7 : used5, isSeven);
  if (row.stale === true) {
    // Stale only counts at 100% with a reset still ahead; other stale rows are unreadable.
    if (resetMs === null || resetMs <= nowMs) {
      const hit = capabilityExhausted(opts.runner, nowMs);
      return hit ? `${opts.runner} 額度用完（engine-capability-state exhausted 紀錄）` : null;
    }
  } else if (resetMs === null) {
    const hit = capabilityExhausted(opts.runner, nowMs);
    if (!hit) return null;
    return `${opts.runner} ${isSeven ? '7 日' : '5 小時'}額度 ${used}%（重置時間未知，capability 紀錄確認未過期）`;
  } else if (resetMs <= nowMs) {
    return null; // window already reset — usable
  }
  const stamp = localResetStamp(new Date(resetMs).toISOString());
  return `${opts.runner} ${isSeven ? '7 日額度' : '5 小時額度'} ${used}%，${stamp} 重置`;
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
    const accounts = newestAccounts(rows);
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
    const accounts = newestAccounts(rows);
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
