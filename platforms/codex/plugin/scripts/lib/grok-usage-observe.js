#!/usr/bin/env node
'use strict';
// grok-usage-observe.js - read-only weekly usage probe via `grok usage --json`.
//
// `grok usage` without a session ID asks Grok's background service for the plan's
// usage limit. On the shell route (no background service) it exits 1 with a message
// and no stdout; a team-metered deployment exits 0 with plain text. Both are
// unparseable observations, so this module returns null and never throws.
//
// Observed 1.0.92 billing payload:
//   { config: { creditUsagePercent: 1.0,
//               currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start, end },
//               billingPeriodEnd, ... },
//     on_demand_enabled: null, subscription_tier: "SuperGrok Heavy" }
// parseUsage() accepts that shape (and camelCase / nested envelopes) and returns
//   { used_pct, reset_at, period_start, tier }
// with ISO timestamps, or null on any failure or a non-weekly period.
// It runs only the read-only CLI call and writes nothing.
//   CLI: grok-usage-observe.js  (prints the observation JSON, exit 0 | exit 1 when null)

const { spawnSync } = require('child_process');

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_BUFFER = 1024 * 1024;
const MAX_DEPTH = 8;

const USAGE_KEYS = [
  'creditUsagePercent',
  'credit_usage_percent',
  'usedPct',
  'used_pct',
  'usagePercent',
  'usage_percent',
  'usedPercent',
  'used_percent',
  'seven_day_pct',
  'used_7d',
];
const PERIOD_KEYS = ['currentPeriod', 'current_period', 'period'];
const PERIOD_TYPE_KEYS = ['type', 'kind', 'periodType', 'period_type'];
const START_KEYS = ['start', 'startAt', 'start_at'];
const RESET_KEYS = ['end', 'endAt', 'end_at', 'resetsAt', 'resets_at', 'resetAt', 'reset_at'];
const FALLBACK_END_KEYS = ['billingPeriodEnd', 'billing_period_end', 'billingCycleEnd', 'billing_cycle_end', 'resetsAt', 'resets_at'];
const FALLBACK_START_KEYS = ['billingPeriodStart', 'billing_period_start'];
const TIER_KEYS = ['subscriptionTier', 'subscription_tier', 'tier'];

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  if (isObject(v) && Object.prototype.hasOwnProperty.call(v, 'val')) return toNumber(v.val);
  return null;
}

function pickNumber(obj, keys) {
  if (!isObject(obj)) return null;
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    const n = toNumber(obj[k]);
    if (n !== null) return n;
  }
  return null;
}

function pickString(obj, keys) {
  if (!isObject(obj)) return null;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return null;
}

function pickObject(obj, keys) {
  if (!isObject(obj)) return null;
  for (const k of keys) {
    if (isObject(obj[k])) return obj[k];
  }
  return null;
}

function pickValue(obj, keys) {
  if (!isObject(obj)) return null;
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null) return v;
  }
  return null;
}

function parseTimeMs(v) {
  if (typeof v === 'string' && v.trim() !== '') {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v >= 1e12 ? v : v * 1000;
  }
  return null;
}

function isWeeklyType(v) {
  if (typeof v !== 'string' || v.trim() === '') return false;
  return /week|7[ -]?d(?:ay)?s?/.test(v.toLowerCase());
}

function hasUsageNumber(obj) {
  return pickNumber(obj, USAGE_KEYS) !== null;
}

function findBilling(node, depth, seen) {
  if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return null;
  if (seen.has(node)) return null;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findBilling(item, depth + 1, seen);
      if (hit) return hit;
    }
    return null;
  }
  if (isObject(node.config) && hasUsageNumber(node.config)) {
    return { config: node.config, wrapper: node };
  }
  if (hasUsageNumber(node)) return { config: node, wrapper: node };
  for (const value of Object.values(node)) {
    if (!value || typeof value !== 'object') continue;
    const hit = findBilling(value, depth + 1, seen);
    if (hit) return hit;
  }
  return null;
}

// Accepts a `grok usage --json` stdout string or an already-parsed object.
// -> { used_pct, reset_at, period_start, tier } | null
function parseUsage(input) {
  let root = input;
  if (typeof input === 'string') {
    const text = input.trim();
    if (!text) return null;
    try {
      root = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!root || typeof root !== 'object') return null;
  const found = findBilling(root, 0, new WeakSet());
  if (!found) return null;
  const { config, wrapper } = found;
  const used = pickNumber(config, USAGE_KEYS);
  if (used === null || used < 0) return null;
  const period = pickObject(config, PERIOD_KEYS) || {};
  const type = pickString(period, PERIOD_TYPE_KEYS) ?? pickString(config, PERIOD_TYPE_KEYS);
  if (type !== null && !isWeeklyType(type)) return null;
  const endMs = parseTimeMs(pickValue(period, RESET_KEYS))
    ?? parseTimeMs(pickValue(config, FALLBACK_END_KEYS));
  if (endMs === null) return null;
  const startMs = parseTimeMs(pickValue(period, START_KEYS))
    ?? parseTimeMs(pickValue(config, FALLBACK_START_KEYS));
  const tier = pickString(wrapper, TIER_KEYS) ?? pickString(config, TIER_KEYS);
  return {
    used_pct: used,
    reset_at: new Date(endMs).toISOString(),
    period_start: startMs === null ? null : new Date(startMs).toISOString(),
    tier,
  };
}

function resolveBin(env, bin) {
  if (typeof bin === 'string' && bin !== '') return bin;
  if (env && typeof env.AUTOPILOT_GROK_USAGE_BIN === 'string' && env.AUTOPILOT_GROK_USAGE_BIN !== '') {
    return env.AUTOPILOT_GROK_USAGE_BIN;
  }
  return 'grok';
}

// Read-only: never throws and returns null on spawn error, timeout, non-zero exit,
// empty/non-JSON output, or an unparseable/non-weekly payload.
// -> { used_pct, reset_at, period_start, tier } | null
function observeGrokUsage({ env = process.env, bin, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const childEnv = env || process.env;
  const exe = resolveBin(childEnv, bin);
  const timeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_TIMEOUT_MS;
  let result;
  try {
    result = spawnSync(exe, ['usage', '--json'], {
      env: childEnv,
      encoding: 'utf8',
      timeout,
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    return null;
  }
  if (!result || result.error || result.status !== 0) return null;
  if (typeof result.stdout !== 'string' || result.stdout.trim() === '') return null;
  return parseUsage(result.stdout);
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stderr.write('usage: grok-usage-observe.js\n  Read-only `grok usage --json` probe; prints {used_pct,reset_at,period_start,tier} or exits 1.\n');
    return 0;
  }
  const observation = observeGrokUsage();
  if (!observation) return 1;
  process.stdout.write(JSON.stringify(observation) + '\n');
  return 0;
}

module.exports = { DEFAULT_TIMEOUT_MS, parseUsage, observeGrokUsage };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
