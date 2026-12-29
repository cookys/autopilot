'use strict';

// Picks the implementer engine for the default route (hooks/lib/implementer-route.js).
// Nothing here is a new reading or format: quota and qualification come from
// scripts/pace-select.js (capacity pace.v1.json; ~/.autopilot/qualified.v1.json, else
// routing-table.json#pace), the data class from scripts/lib/data-class-policy.js.
// No network: no endpoint probe and no grok live probe. Only a measured reading counts as headroom.
const fs = require('fs');
const paceSelect = require('../../scripts/pace-select.js');
const { checkLane, loadPolicy, loadLanes } = require('../../scripts/lib/data-class-policy.js');
const { BARRED_FAMILIES, familyOf } = require('../../scripts/lib/cn-model-dispatch-gate.js');

const PREFERENCE = require('../../scripts/lib/implementer-order').readOrder().flatMap(tier => tier.seats.map(seat => seat.key));
// Runners scripts/dispatch-author.sh can run from a plain command (endpoint seats are not offered here).
const RAIL_RUNNERS = new Set(['grok', 'codex', 'agy', 'cursor', 'kimi']);
// capacity itself treats a reading older than 60 minutes as unknown.
const PACE_MAX_AGE_MS = 60 * 60 * 1000;

// effort to pass for a runner; null = pass no --effort.
function effortFor(runner, model) {
  if (runner === 'cursor') return null;
  if (runner === 'agy') {
    const m = /-(low|medium|high|xhigh)$/.exec(model);
    return m ? m[1] : null;
  }
  return 'low';
}

// The qualified file as pace-select reads it: absent -> null (routing-table lists), unusable -> throws.
function readQualified(env) {
  const file = paceSelect.defaultQualifiedPath(env);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { qualified: null };
    throw new Error(`qualified file unreadable (${err.code})`);
  }
  return { qualified: JSON.parse(raw), qualifiedSource: file };
}

function readPace(env, now) {
  const read = paceSelect.readPaceFile(null, env);
  if (!read.ok) throw new Error(`pace reading ${read.status}`);
  const pace = read.pace;
  const at = pace && pace.generated_at;
  if (pace.stale === true || !(now - Date.parse(at) <= PACE_MAX_AGE_MS)) {
    throw new Error(`pace reading stale (generated_at ${at || 'none'})`);
  }
  return pace;
}

function describe(candidate) {
  if (!candidate) return 'not qualified for implementer';
  if (candidate.reason === 'over_ceiling') return `over ceiling, used ${candidate.used_pct}%`;
  return candidate.reason || 'no measured reading';
}

// Returns {engine, reason}; engine = {runner, model, effort} or null (sonnet fallback). Never throws.
function pickImplementer({ lane, env = process.env, now = new Date() }) {
  const skipped = [];
  try {
    const pace = readPace(env, now.getTime());
    const { qualified, qualifiedSource } = readQualified(env);
    const pools = paceSelect.loadPools(env.AUTOPILOT_NONCQ_POOLS || paceSelect.POOLS_PATH);
    const roles = paceSelect.loadRoles(env.AUTOPILOT_PACE_ROLES || paceSelect.ROLES_PATH);
    const entries = Object.values(paceSelect.mergePools(pools, roles)).filter((e) => e && e.key);
    const allKeys = [...new Set(entries.map((e) => e.key))];
    // Without a qualified file the routing-table role list is the qualification table.
    const keys = qualified ? allKeys : allKeys.filter((k) => roles.implementer.includes(k));
    const rank = (key) => {
      const i = PREFERENCE.indexOf(key);
      return i < 0 ? PREFERENCE.length : i;
    };
    keys.sort((a, b) => rank(a) - rank(b) || roles.implementer.indexOf(a) - roles.implementer.indexOf(b));
    const policy = loadPolicy();
    const lanes = loadLanes();

    for (const key of keys) {
      const entry = entries.find((e) => e.key === key);
      const model = roles.role_models?.implementer?.[key] || entry.model;
      // Data class first: a seat the lane may not use is never read or offered.
      if (!checkLane({ lane, engine: model }, policy, lanes).ok) {
        skipped.push(`${key}: data-class refuses ${model} on lane ${lane || '(none)'}`);
        continue;
      }
      if (!RAIL_RUNNERS.has(entry.runner) || entry.endpoint) {
        skipped.push(`${key}: runner ${entry.runner} not offered by this route`);
        continue;
      }
      // The foreman's prompt file does not exist yet, so the CN brief gate cannot pass here.
      if (BARRED_FAMILIES.includes(familyOf(entry.runner, model))) {
        skipped.push(`${key}: needs the CN brief gate, not offered by this route`);
        continue;
      }
      const result = paceSelect.selectEngine({
        pace,
        pools,
        roles,
        role: 'implementer',
        qualified,
        qualifiedSource,
        exclude: allKeys.filter((k) => k !== key),
        checkEndpoint: () => false,
        env: { ...env, AUTOPILOT_GROK_PROBE: 'off' },
        now,
      });
      const row = (pace.rows || []).find((r) => r && r.pool === result.pool);
      const shortUsed = row?.five_hour?.used_pct;
      if (result.engine === key && shortUsed >= (roles.PACE_CEILING_PCT ?? 85)) {
        skipped.push(`${key}: 5-hour window used ${shortUsed}%`);
        continue;
      }
      if (result.engine === key && result.status === 'fresh' && Number.isFinite(result.used_pct)) {
        const reading = `${key}: pool ${result.pool} used ${result.used_pct}% (expected ${result.expected_pct ?? 'unknown'}%, `
          + `resets ${result.reset_at ?? 'unknown'}, ${result.status} reading, pace ${pace.generated_at ?? 'undated'}); `
          + `qualified by ${result.qualified_source}`;
        return {
          engine: { runner: entry.runner, model, effort: effortFor(entry.runner, model) },
          reason: [reading, ...skipped].join('; '),
        };
      }
      skipped.push(`${key}: ${describe(result.candidates.find((c) => c.engine === key))}`);
    }
    return { engine: null, reason: skipped.join('; ') || 'no qualified implementer pool' };
  } catch (err) {
    return { engine: null, reason: [`pool not read: ${err.message}`, ...skipped].join('; ') };
  }
}

module.exports = { pickImplementer };
