#!/usr/bin/env node
'use strict';

/**
 * pool-mech-route.js — pool-aware mechanical routing for scripts/resolve-dispatch.sh
 * (fleet 01M883AEHTJWZH95JSY1MSKEFX).
 *
 *   node pool-mech-route.js route --role <role> [--lane <lane>]
 *       stdout: one JSON line {model,mode,agent,engine,runner,pool,source:"pool-route"}, exit 0,
 *       when the switch is on, the seat's pool is listed, and the role is mechanical;
 *       exit 1 (no output) otherwise — the caller then uses its normal table.
 *   node pool-mech-route.js route --load --role <role>
 *       same output with source:"load-route": any pool, when the own pool's Claude usage read from
 *       `fleet seats --quota --json` is above the threshold (pool_mech_route.load_route).
 *       Seat rows of harness claude carry five_hour_pct / seven_day_pct. Own pool's seats only: 5H when any
 *       has a number (threshold 70), else 7D (threshold 80); the newest reading (quota_written_at_ms) wins.
 *       Other pools' numbers are never used; unknown own pool or no number -> exit 1; null is unknown, never 0.
 *       Unreadable usage (no fleet, 5 s timeout, bad JSON) -> exit 1. Test seam: AUTOPILOT_QUOTA_JSON_FILE.
 *       Threshold: env AUTOPILOT_CLAUDE_LOAD_THRESHOLD, else routing-table.json load_route.threshold_pct (70);
 *       7D: env AUTOPILOT_CLAUDE_LOAD_THRESHOLD_7D, else load_route.threshold_7d_pct (80).
 *   node pool-mech-route.js private-model-ok --model <model> [--lane <lane>]
 *       exit 1 when <lane> is a private lane (data-class-policy: registered private or unregistered) and <model> names a Chinese-model engine; else 0.
 *
 * Seat pool: AUTOPILOT_ACCOUNT when it matches ^[a-z0-9-]{1,24}$, else the <name> of
 * CLAUDE_CONFIG_DIR=<...>/.claude-profiles/<name>. Lane: --lane, else AUTOPILOT_LANE.
 * Switch off: AUTOPILOT_POOL_MECH_ROUTE=0, or "enabled": false in scripts/lib/routing-table.json
 * (pool_mech_route; AUTOPILOT_POOL_MECH_ROUTE_CONFIG overrides the file path). AUTOPILOT_MECH_ROUTE_EXCLUDE=a,b
 * skips engines/pools by name (e.g. a pool that hit its cap).
 * Reads only that config file; never ~/.claude or credentials.
 */

const fs = require('fs');
const { spawnSync } = require('child_process');
const { poolMechRoute } = require('./routing-table');
const { privateNameOk, laneEntry, loadLanes } = require('./data-class-policy');

const NAME = /^[a-z0-9-]{1,24}$/;

function loadConfig(env) {
  if (env.AUTOPILOT_POOL_MECH_ROUTE_CONFIG) {
    return JSON.parse(fs.readFileSync(env.AUTOPILOT_POOL_MECH_ROUTE_CONFIG, 'utf8'));
  }
  return poolMechRoute();
}

function seatPool(env) {
  if (env.AUTOPILOT_ACCOUNT && NAME.test(env.AUTOPILOT_ACCOUNT)) return env.AUTOPILOT_ACCOUNT;
  const m = /(?:^|\/)\.claude-profiles\/([a-z0-9-]{1,24})\/?$/.exec(env.CLAUDE_CONFIG_DIR || '');
  return m ? m[1] : null;
}

// A named lane is private when data-class-policy says so: registered private, or unregistered (the private
// default). Internal/infra lanes stay non-private; an empty lane keeps the old behaviour (not private).
// The routing-table config no longer carries a private-lane list. Unreadable registry -> not private, so
// private-model-ok stays permissive the way the old missing-list behaviour was; the callers' 2>/dev/null
// wrappers only ever see exit 0/1 here.
function isPrivateLane(cfg, lane) {
  const key = String(lane || '').trim().toLowerCase();
  if (!key) return false;
  let lanes;
  try { lanes = loadLanes(); } catch { return false; }
  const entry = laneEntry(key, lanes);
  return !entry.registered || entry.data_class === 'private';
}

function route(cfg, env, role, lane) {
  if (env.AUTOPILOT_POOL_MECH_ROUTE === '0' || cfg.enabled === false) return null;
  const pool = seatPool(env);
  if (!pool || !cfg.pools.includes(pool) || !cfg.roles.includes(role)) return null;
  const skip = new Set((env.AUTOPILOT_MECH_ROUTE_EXCLUDE || '').split(',').map((s) => s.trim()).filter(Boolean));
  const priv = isPrivateLane(cfg, lane);
  const pick = cfg.engines.find((e) => !skip.has(e.engine) && !skip.has(e.pool)
    && (!priv || cfg.private_allowed_engines.includes(e.engine)));
  if (!pick) return null;
  return { model: pick.model, mode: 'default', agent: '', engine: pick.engine, runner: pick.runner,
    pool: pick.pool, source: 'pool-route' };
}

function pct(v) {
  const n = Number(v);
  return v !== undefined && v !== null && v !== '' && Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

function loadThreshold(lr, env) {
  const e = pct(env.AUTOPILOT_CLAUDE_LOAD_THRESHOLD);
  if (e !== null) return e;
  const t = pct(lr.threshold_pct);
  return t !== null ? t : 70;
}

function loadThreshold7d(lr, env) {
  const e = pct(env.AUTOPILOT_CLAUDE_LOAD_THRESHOLD_7D);
  if (e !== null) return e;
  const t = pct(lr.threshold_7d_pct);
  return t !== null ? t : 80;
}

function readQuotaRows(env) {
  let text;
  if (env.AUTOPILOT_QUOTA_JSON_FILE) {
    text = fs.readFileSync(env.AUTOPILOT_QUOTA_JSON_FILE, 'utf8');
  } else {
    const r = spawnSync('fleet', ['seats', '--quota', '--json'], { encoding: 'utf8', timeout: 5000, maxBuffer: 32 * 1024 * 1024 });
    if (r.error || r.status !== 0) return null;
    text = r.stdout;
  }
  const rows = JSON.parse(text);
  return Array.isArray(rows) ? rows : null;
}

// Newest reading of `field` among the own pool's Claude seats (ordered by quota_written_at_ms, the
// time that seat's quota numbers were written; missing = oldest; ties and all-missing take the larger
// value). null when the pool name is unknown or no own-pool seat has a numeric reading.
function poolReading(rows, pool, field) {
  if (!pool) return null;
  const seats = rows.filter((r) => r && r.kind === 'seat' && r.harness === 'claude' && r.pool === pool
    && typeof r[field] === 'number' && Number.isFinite(r[field]));
  if (!seats.length) return null;
  const at = (r) => (typeof r.quota_written_at_ms === 'number' ? r.quota_written_at_ms : -Infinity);
  const best = seats.reduce((a, r) => (at(r) > at(a) || (at(r) === at(a) && r[field] > a[field]) ? r : a));
  return best[field];
}

function claudeFiveHour(rows, pool) { return poolReading(rows, pool, 'five_hour_pct'); }
function claudeSevenDay(rows, pool) { return poolReading(rows, pool, 'seven_day_pct'); }

// Own pool's 5H when it has any number (threshold_pct, 70), else own pool's 7D (threshold_7d_pct, 80).
function overLoad(lr, env, rows, pool) {
  const h5 = claudeFiveHour(rows, pool);
  if (h5 !== null) return h5 > loadThreshold(lr, env);
  const d7 = claudeSevenDay(rows, pool);
  return d7 !== null && d7 > loadThreshold7d(lr, env);
}

function loadRoute(cfg, env, role, lane, rows) {
  const lr = cfg.load_route;
  if (!lr || env.AUTOPILOT_POOL_MECH_ROUTE === '0' || cfg.enabled === false || lr.enabled === false) return null;
  if (!lr.roles.includes(role) || !rows) return null;
  if (!overLoad(lr, env, rows, seatPool(env))) return null;
  const skip = new Set((env.AUTOPILOT_MECH_ROUTE_EXCLUDE || '').split(',').map((s) => s.trim()).filter(Boolean));
  const priv = isPrivateLane(cfg, lane);
  const pick = lr.engines.find((e) => !skip.has(e.engine) && !skip.has(e.pool)
    && (!priv || cfg.private_allowed_engines.includes(e.engine)));
  if (!pick) return null;
  return { model: pick.model, mode: 'default', agent: '', engine: pick.engine, runner: pick.runner,
    pool: pick.pool, source: 'load-route' };
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  const env = process.env;
  const cfg = loadConfig(env);
  const lane = arg('--lane') || env.AUTOPILOT_LANE || '';
  if (cmd === 'route') {
    let r = null;
    if (rest.includes('--load')) {
      const role = arg('--role');
      const lr = cfg.load_route;
      // Read usage only for a listed role with the switch on: no fleet call for other roles.
      if (lr && lr.enabled !== false && lr.roles.includes(role) && env.AUTOPILOT_POOL_MECH_ROUTE !== '0') {
        try { r = loadRoute(cfg, env, role, lane, readQuotaRows(env)); } catch (_) { r = null; }
      }
    } else {
      r = route(cfg, env, arg('--role'), lane);
    }
    if (!r) process.exit(1);
    process.stdout.write(JSON.stringify(r) + '\n');
  } else if (cmd === 'private-model-ok') {
    const m = arg('--model') || '';
    const ep = arg('--endpoint') || '';
    const bad = isPrivateLane(cfg, lane) && new RegExp(cfg.private_barred_model_pattern, 'i').test(m) && !privateNameOk(m, ep);
    process.exit(bad ? 1 : 0);
  } else {
    process.stderr.write('usage: pool-mech-route.js route|private-model-ok ...\n');
    process.exit(2);
  }
}

if (require.main === module) main();
module.exports = { route, loadRoute, claudeFiveHour, claudeSevenDay, seatPool, isPrivateLane };
