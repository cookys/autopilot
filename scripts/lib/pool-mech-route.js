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
 *       same output with source:"load-route": any pool, when the Claude 5H usage read from
 *       `fleet seats --quota --json` is above the threshold (pool_mech_route.load_route; default 70).
 *       Seat rows of harness claude carry five_hour_pct (the HARNESS table has no Claude rows). Own pool's
 *       seats when any has a reading, else the highest over all seats; null is unknown, never 0.
 *       Unreadable usage (no fleet, 5 s timeout, bad JSON) -> exit 1. Test seam: AUTOPILOT_QUOTA_JSON_FILE.
 *       Threshold: env AUTOPILOT_CLAUDE_LOAD_THRESHOLD, else config.json pool_mech_route.threshold_pct.
 *   node pool-mech-route.js private-model-ok --model <model> [--lane <lane>]
 *       exit 1 when <lane> is a private lane and <model> names a Chinese-model engine; else 0.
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
const { configPath } = require('./config-path');
const { poolMechRoute } = require('./routing-table');
const { privateNameOk } = require('./data-class-policy');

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

function isPrivateLane(cfg, lane) {
  return !!lane && cfg.private_lanes.includes(lane);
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
  try {
    const c = pct(JSON.parse(fs.readFileSync(configPath({ env }), 'utf8')).pool_mech_route?.threshold_pct);
    if (c !== null) return c;
  } catch (_) { /* absent or unreadable config: table default */ }
  const t = pct(lr.threshold_pct);
  return t !== null ? t : 70;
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

// Claude 5H used percent, or null when no seat has a numeric reading.
function claudeFiveHour(rows, pool) {
  const seats = rows.filter((r) => r && r.kind === 'seat' && r.harness === 'claude'
    && typeof r.five_hour_pct === 'number' && Number.isFinite(r.five_hour_pct));
  if (!seats.length) return null;
  const own = pool ? seats.filter((r) => r.pool === pool) : [];
  return Math.max(...(own.length ? own : seats).map((r) => r.five_hour_pct));
}

function loadRoute(cfg, env, role, lane, rows) {
  const lr = cfg.load_route;
  if (!lr || env.AUTOPILOT_POOL_MECH_ROUTE === '0' || cfg.enabled === false || lr.enabled === false) return null;
  if (!lr.roles.includes(role) || !rows) return null;
  const used = claudeFiveHour(rows, seatPool(env));
  if (used === null || !(used > loadThreshold(lr, env))) return null;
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
    const bad = isPrivateLane(cfg, lane) && new RegExp(cfg.private_barred_model_pattern, 'i').test(m) && !privateNameOk(m);
    process.exit(bad ? 1 : 0);
  } else {
    process.stderr.write('usage: pool-mech-route.js route|private-model-ok ...\n');
    process.exit(2);
  }
}

if (require.main === module) main();
module.exports = { route, loadRoute, claudeFiveHour, seatPool, isPrivateLane };
