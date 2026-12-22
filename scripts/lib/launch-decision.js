#!/usr/bin/env node
'use strict';

/**
 * launch-decision.js — turn resolve-dispatch.sh JSON into ONE launch decision
 * (fleet 01M883AEHTJWZH95JSY1MSKEFX). Called by scripts/resolve-launch.sh.
 *
 *   node launch-decision.js --json '<resolve-dispatch json>' [--branch <b>] [--prompt-file <f>]
 *   stdout (one line):
 *     {"launch":"claude","model":...,"mode":...,"agent":...,"source":...}      no engine/runner, or Claude
 *     {"launch":"hetero","runner":"agy","model":...,"pool":...,"argv":["scripts/dispatch-hetero.sh","--runner",...]}
 *   exit 2 invalid input (runner/model token outside [A-Za-z0-9._-]); exit 3 private lane + Chinese-model runner.
 * Lane: AUTOPILOT_LANE; a named lane is private per data-class-policy (registered private or unregistered,
 * unreadable registry fails closed); the barred pattern comes from routing-table.json (pool_mech_route).
 * An empty lane keeps the old behaviour.
 */

const fs = require('fs');
const { poolMechRoute } = require('./routing-table');
const { privateNameOk, laneIsPrivate } = require('./data-class-policy');

const TOKEN = /^[A-Za-z0-9._-]+$/;

function decide(resolved, opts, env) {
  const engine = resolved.engine || '';
  const runner = resolved.runner || '';
  if (!engine || !runner || runner === 'claude' || engine === 'claude') {
    return { code: 0, out: { launch: 'claude', model: resolved.model, mode: resolved.mode,
      agent: resolved.agent || '', source: resolved.source } };
  }
  if (!TOKEN.test(runner) || !TOKEN.test(resolved.model || '')) return { code: 2, err: 'invalid runner/model token' };
  const cfg = env.AUTOPILOT_POOL_MECH_ROUTE_CONFIG
    ? JSON.parse(fs.readFileSync(env.AUTOPILOT_POOL_MECH_ROUTE_CONFIG, 'utf8'))
    : poolMechRoute();
  const lane = String(env.AUTOPILOT_LANE || '').trim().toLowerCase();
  // Shared with pool-mech-route.js: registered private or unregistered; an unreadable or corrupt
  // registry fails closed to private. An empty lane name keeps the old behaviour (not private).
  const isPrivate = laneIsPrivate(lane, undefined, env);
  if (isPrivate
    && new RegExp(cfg.private_barred_model_pattern, 'i').test(`${runner} ${engine} ${resolved.model}`)
    && !privateNameOk(resolved.model, resolved.endpoint)) {
    return { code: 3, err: `private lane ${lane} refuses runner ${runner}` };
  }
  const argv = ['scripts/dispatch-hetero.sh', '--runner', runner, '--model', resolved.model,
    '--no-campaign', '--pin-reason', `pool-route ${resolved.pool || engine}`]; // outside a sealed campaign dispatch-hetero refuses without it; campaign callers drop it
  // Operator ruling (fleet 01M9FH07YQ): no model/endpoint list-membership match. A local
  // cc-shim route (resolved.local) goes to its endpoint with the roster-registered model
  // as-is; the token check keeps the argv safe. A genuinely failed local engine fails
  // closed (engine_unavailable) unless the caller passes --allow-cloud-fallback.
  const ep = String(resolved.endpoint || '');
  if (runner === 'cc-shim' && resolved.local === true && TOKEN.test(ep)) {
    argv.push('--endpoint', ep, '--sandbox', 'bwrap');
  }
  if (opts.branch) argv.push('--branch', opts.branch);
  if (opts['prompt-file']) argv.push('--prompt-file', opts['prompt-file']);
  return { code: 0, out: { launch: 'hetero', runner, model: resolved.model, pool: resolved.pool || '', argv } };
}

function main() {
  const a = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < a.length; i += 2) opts[a[i].replace(/^--/, '')] = a[i + 1];
  let resolved;
  try { resolved = JSON.parse(opts.json); } catch (e) {
    process.stderr.write('launch-decision: --json is not valid JSON\n'); process.exit(2);
  }
  const r = decide(resolved, opts, process.env);
  if (r.err) process.stderr.write(`launch-decision: ${r.err}\n`);
  if (r.out) process.stdout.write(JSON.stringify(r.out) + '\n');
  process.exit(r.code);
}

if (require.main === module) main();
module.exports = { decide };
