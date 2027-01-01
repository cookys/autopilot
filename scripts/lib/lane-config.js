'use strict';
/**
 * lane-config.js — lane-launch config schema validation (plan
 * 2026-12-18-lane-launch.md §介面：lane-launch 與資料檔, Fleet-Task
 * 01MA41SAV97XMER5KTQ3ZQJZXB).
 *
 * One versioned JSON schema ("schema": 1) for the generic lane launcher:
 * paths, base ref, templates, timeouts (global → engine → profile), env,
 * dispatch_flags, after_run/lifecycle_adapter hooks, and the engines map.
 * Validation is fail-closed: unknown fields, relative paths, missing values,
 * malformed durations, unknown engine refs, and flag entries outside the
 * allowlist all reject the config with one machine-readable reason.
 *
 * Rules the plan names explicitly:
 *   - seat/session are OPTIONAL; `seat` becomes required only when
 *     `lifecycle_adapter` is set (item 8 of the plan's open details).
 *   - env is string→string only; no shell, no secrets in logs.
 *   - dispatch_flags is an allowlist array (no-campaign, allow-umbrella,
 *     allow-merged); free-form shell strings are refused.
 *   - engines.<key>.fallback is an ordered array of engine keys that exist
 *     in the same config; self-fallback and duplicates refuse.
 *   - model_by_size sizes are XS|S|M|L|XL; a config that uses it demands a
 *     caller size, and an unknown size stops the run.
 *   - every duration is a positive N|Ns|Nm|Nh string; timeouts resolve
 *     global → engine override → profile override, and the resolved value
 *     is written to the receipt by the launcher.
 *
 * CLI:
 *   lane-config.js validate --file <json> [--engine <key>] [--size <XS..>]
 *     [--profile <key>] [--seat <id>] [--session <id>]
 *   exit 0 prints the resolved normalized config JSON on stdout; exit 2
 *   prints {"ok":false,"errors":[...]} on stdout (machine-readable) and a
 *   one-line reason on stderr.
 *
 * Node >= 20.10, built-ins only.
 */
const fs = require('fs');

const SCHEMA = 1;
const SIZES = ['XS', 'S', 'S_compile', 'M', 'L', 'XL'];
const DISPATCH_FLAG_ALLOWLIST = new Set(['no-campaign', 'allow-umbrella', 'allow-merged']);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;
// Placeholder set for templates: {short} {task} {run_id} {engine} {prefix}
const TEMPLATE_RE = /^[A-Za-z0-9._\/{}-]+$/;
const TEMPLATE_ALLOWED = new Set(['{short}', '{task}', '{run_id}', '{engine}', '{prefix}']);

function isAbs(p) {
  return typeof p === 'string' && p.startsWith('/') && !p.includes('\0');
}

// Positive duration: N | Ns | Nm | Nh. Returns seconds or null.
function parseDuration(v) {
  if (typeof v !== 'string') return null;
  const m = /^([1-9][0-9]*)(s|m|h)?$/.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2] || 's';
  const mult = unit === 's' ? 1 : unit === 'm' ? 60 : 3600;
  const secs = n * mult;
  return secs > 0 && secs <= 86400 * 7 ? secs : null;
}

function validateTemplate(t, field, errors) {
  if (typeof t !== 'string' || !TEMPLATE_RE.test(t)) {
    errors.push(`${field}: template charset invalid`);
    return;
  }
  const ph = t.match(/\{[^}]*\}/g) || [];
  for (const p of ph) {
    if (!TEMPLATE_ALLOWED.has(p)) errors.push(`${field}: unknown placeholder ${p}`);
  }
  // Every placeholder may appear at most twice (branch fallback uses {prefix} etc.)
}

function validateConfig(raw) {
  const errors = [];
  let result_profiles = null; // profile → engine → resolved timeout seconds (set below)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['config: not a JSON object'], normalized: null };
  }
  if (raw.schema !== SCHEMA) errors.push(`schema: expected ${SCHEMA}, got ${JSON.stringify(raw.schema ?? null)}`);

  // Unknown top-level field rejection.
  const TOP = new Set([
    'schema', 'seat', 'session', 'paths', 'base', 'branch_template', 'child_template',
    'timeouts', 'env', 'dispatch_flags', 'after_run', 'lifecycle_adapter', 'engines',
    'size', 'profile', 'profiles',
  ]);
  for (const k of Object.keys(raw)) if (!TOP.has(k)) errors.push(`unknown_field:${k}`);

  // seat / session: optional strings; seat required only with lifecycle_adapter (item 8).
  for (const k of ['seat', 'session']) {
    if (k in raw && (typeof raw[k] !== 'string' || !ID_RE.test(raw[k]))) errors.push(`${k}: invalid id`);
  }
  if ('lifecycle_adapter' in raw && !('seat' in raw)) {
    errors.push('seat: required when lifecycle_adapter is set');
  }
  for (const k of ['after_run', 'lifecycle_adapter']) {
    if (k in raw) {
      // Existence is checked by the launcher at launch time (the config file is
      // data and must validate on its own); only the shape is schema-checked.
      if (!isAbs(raw[k])) errors.push(`${k}: must be an absolute executable path`);
    }
  }

  // paths
  const P = raw.paths;
  if (!P || typeof P !== 'object' || Array.isArray(P)) {
    errors.push('paths: required object');
  } else {
    const reqPaths = ['repo', 'hetero_clone', 'worktree_parent', 'state', 'runs', 'briefs', 'dispatch', 'ticket_run', 'lane_log'];
    for (const k of reqPaths) {
      if (!isAbs(P[k])) errors.push(`paths.${k}: required absolute path`);
    }
    const PALLOW = new Set([...reqPaths, 'sandbox_note', 'engine_stats']);
    for (const k of Object.keys(P)) if (!PALLOW.has(k)) errors.push(`paths: unknown field ${k}`);
    if ('sandbox_note' in P) {
      // Shape only: readability is checked by the launcher when it assembles
      // the brief (the config file is data and must validate on its own).
      if (!isAbs(P.sandbox_note)) errors.push('paths.sandbox_note: must be absolute');
    }
    if ('engine_stats' in P) {
      // Shape only: the launcher appends one JSON line per finished run; an
      // unset key keeps the launcher silent (no stats file is created).
      if (!isAbs(P.engine_stats)) errors.push('paths.engine_stats: must be absolute');
    }
  }

  // base ref: must be a git-ref-shaped string (resolution against the clone is the launcher's job)
  if (typeof raw.base !== 'string' || !REF_RE.test(raw.base)) errors.push('base: required valid ref');

  // templates
  if ('branch_template' in raw) validateTemplate(raw.branch_template, 'branch_template', errors);
  else errors.push('branch_template: required');
  if ('child_template' in raw) validateTemplate(raw.child_template, 'child_template', errors);
  else errors.push('child_template: required');

  // size: optional caller default; validated when present
  if ('size' in raw && !SIZES.includes(raw.size)) errors.push(`size: unknown size ${raw.size}`);

  // timeouts (global)
  const TALLOW = new Set(['wall', 'idle', 'hard', 'closeout']);
  let timeouts = null;
  if ('timeouts' in raw) {
    const T = raw.timeouts;
    if (!T || typeof T !== 'object' || Array.isArray(T)) errors.push('timeouts: required object');
    else {
      timeouts = {};
      for (const [k, v] of Object.entries(T)) {
        if (!TALLOW.has(k)) { errors.push(`timeouts: unknown field ${k}`); continue; }
        const secs = parseDuration(v);
        if (secs === null) errors.push(`timeouts.${k}: invalid duration ${JSON.stringify(v)}`);
        else timeouts[k] = secs;
      }
    }
  }

  // env: string→string only
  if ('env' in raw) {
    const E = raw.env;
    if (!E || typeof E !== 'object' || Array.isArray(E)) errors.push('env: must be an object');
    else {
      for (const [k, v] of Object.entries(E)) {
        if (!ID_RE.test(k)) errors.push(`env: invalid key ${k}`);
        if (typeof v !== 'string') errors.push(`env.${k}: values must be strings`);
      }
    }
  }

  // dispatch_flags: allowlist array
  if ('dispatch_flags' in raw) {
    const F = raw.dispatch_flags;
    if (!Array.isArray(F)) errors.push('dispatch_flags: must be an array');
    else {
      for (const f of F) {
        if (!DISPATCH_FLAG_ALLOWLIST.has(f)) errors.push(`dispatch_flags: not allowlisted (${f})`);
      }
      if (new Set(F).size !== F.length) errors.push('dispatch_flags: duplicates');
    }
  }

  // engines
  const E = raw.engines;
  let engineKeys = [];
  // Effective timeouts per engine: global → engine override → profile override
  // (plan: 全域預設，engines.<key>.timeouts 可逐欄覆蓋，profiles.<key> 可覆蓋全域及各 engine 欄位).
  // The launcher writes the resolved value to the receipt; `normalized` carries
  // global+engine resolution, and profile resolution is exposed for it too.
  const effectiveTimeouts = {};
  if (!E || typeof E !== 'object' || Array.isArray(E) || !Object.keys(E).length) {
    errors.push('engines: required non-empty object');
  } else {
    engineKeys = Object.keys(E);
    const EK = new Set(['runner', 'model', 'endpoint', 'effort', 'sandbox', 'binary', 'pin_reason', 'env', 'max_parallel', 'stagger_ms', 'fallback', 'timeouts', 'model_by_size', 'prefix']);
    for (const key of engineKeys) {
      if (!ID_RE.test(key)) { errors.push(`engines.${key}: invalid engine key`); continue; }
      const eng = E[key];
      if (!eng || typeof eng !== 'object' || Array.isArray(eng)) { errors.push(`engines.${key}: must be an object`); continue; }
      if (typeof eng.runner !== 'string' || !eng.runner) errors.push(`engines.${key}.runner: required`);
      for (const k of Object.keys(eng)) if (!EK.has(k)) errors.push(`engines.${key}: unknown field ${k}`);
      for (const k of ['model', 'endpoint', 'effort', 'sandbox', 'binary', 'pin_reason']) {
        if (k in eng && typeof eng[k] !== 'string') errors.push(`engines.${key}.${k}: must be a string`);
      }
      // `binary` (a runner-kimi engine's local CLI) must be an absolute path: a
      // relative path would resolve against the dispatcher's cwd, not this config.
      if ('binary' in eng && typeof eng.binary === 'string' && eng.binary && !eng.binary.startsWith('/')) {
        errors.push(`engines.${key}.binary: must be an absolute path`);
      }
      if ('max_parallel' in eng && (!Number.isSafeInteger(eng.max_parallel) || eng.max_parallel < 1)) errors.push(`engines.${key}.max_parallel: positive integer required`);
      if ('stagger_ms' in eng && (!Number.isSafeInteger(eng.stagger_ms) || eng.stagger_ms < 0)) errors.push(`engines.${key}.stagger_ms: non-negative integer required`);
      if ('prefix' in eng && typeof eng.prefix !== 'string') errors.push(`engines.${key}.prefix: must be a string`);
      if ('env' in eng) {
        const EE = eng.env;
        if (!EE || typeof EE !== 'object' || Array.isArray(EE)) errors.push(`engines.${key}.env: must be an object`);
        else {
          for (const [k, v] of Object.entries(EE)) {
            if (typeof v !== 'string') errors.push(`engines.${key}.env.${k}: values must be strings`);
          }
        }
      }
      if ('timeouts' in eng) {
        const ET = eng.timeouts;
        if (!ET || typeof ET !== 'object' || Array.isArray(ET)) errors.push(`engines.${key}.timeouts: must be an object`);
        else {
          for (const [k, v] of Object.entries(ET)) {
            if (!TALLOW.has(k)) { errors.push(`engines.${key}.timeouts: unknown field ${k}`); continue; }
            if (parseDuration(v) === null) errors.push(`engines.${key}.timeouts.${k}: invalid duration`);
          }
        }
      }
      effectiveTimeouts[key] = { ...(timeouts || { wall: 1200, idle: 300, hard: 14400, closeout: 10800 }) };
      if (eng.timeouts) {
        for (const [k, v] of Object.entries(eng.timeouts)) {
          if (TALLOW.has(k)) effectiveTimeouts[key][k] = parseDuration(v);
        }
      }
      if ('fallback' in eng) {
        const FB = eng.fallback;
        if (!Array.isArray(FB)) errors.push(`engines.${key}.fallback: must be an ordered array`);
        else {
          for (const f of FB) {
            if (typeof f !== 'string' || !engineKeys.includes(f)) errors.push(`engines.${key}.fallback: unknown engine ${f}`);
            if (f === key) errors.push(`engines.${key}.fallback: cannot fall back to itself`);
          }
          if (new Set(FB).size !== FB.length) errors.push(`engines.${key}.fallback: duplicates`);
        }
      }
      if ('model_by_size' in eng) {
        const M = eng.model_by_size;
        if (!M || typeof M !== 'object' || Array.isArray(M)) errors.push(`engines.${key}.model_by_size: must be an object`);
        else {
          for (const [sz, mdl] of Object.entries(M)) {
            if (!SIZES.includes(sz)) errors.push(`engines.${key}.model_by_size: unknown size ${sz}`);
            if (typeof mdl !== 'string' || !mdl) errors.push(`engines.${key}.model_by_size.${sz}: model string required`);
          }
        }
      }
    }
  }

  // profiles: each profile may override global and per-engine timeout fields
  if ('profiles' in raw) {
    const PR = raw.profiles;
    if (!PR || typeof PR !== 'object' || Array.isArray(PR)) errors.push('profiles: must be an object');
    else {
      // Profile-scoped effective timeouts: profiles[<key>][<field>] overrides
      // the global field, profiles[<key>].engines[<ek>][<field>] overrides that
      // engine's field. Stored per engine key; the launcher merges by the
      // --profile it was given.
      const profEff = {};
      for (const [pk, pv] of Object.entries(PR)) {
        if (!ID_RE.test(pk)) { errors.push(`profiles: invalid key ${pk}`); continue; }
        if (!pv || typeof pv !== 'object' || Array.isArray(pv)) { errors.push(`profiles.${pk}: must be an object`); continue; }
        profEff[pk] = {};
        for (const ek of engineKeys) profEff[pk][ek] = { ...(effectiveTimeouts[ek] || {}) };
        for (const [k, v] of Object.entries(pv)) {
          if (k === 'engines') {
            const PE = v;
            if (!PE || typeof PE !== 'object' || Array.isArray(PE)) { errors.push(`profiles.${pk}.engines: must be an object`); continue; }
            for (const [ek, ev] of Object.entries(PE)) {
              if (!engineKeys.includes(ek)) { errors.push(`profiles.${pk}.engines: unknown engine ${ek}`); continue; }
              if (!ev || typeof ev !== 'object' || Array.isArray(ev)) { errors.push(`profiles.${pk}.engines.${ek}: must be an object`); continue; }
              for (const [tk, tv] of Object.entries(ev)) {
                if (!TALLOW.has(tk)) errors.push(`profiles.${pk}.engines.${ek}: unknown timeout ${tk}`);
                else if (parseDuration(tv) === null) errors.push(`profiles.${pk}.engines.${ek}.${tk}: invalid duration`);
                else profEff[pk][ek][tk] = parseDuration(tv);
              }
            }
            continue;
          }
          if (!TALLOW.has(k)) { errors.push(`profiles.${pk}: unknown timeout ${k}`); continue; }
          if (parseDuration(v) === null) errors.push(`profiles.${pk}.${k}: invalid duration`);
          else for (const ek of engineKeys) profEff[pk][ek][k] = parseDuration(v);
        }
      }
      result_profiles = profEff;
    }
  }

  if (errors.length) return { ok: false, errors, normalized: null, profiles: result_profiles };

  // Normalized output: resolved defaults + effective per-engine values.
  const norm = {
    schema: SCHEMA,
    seat: raw.seat ?? null,
    session: raw.session ?? null,
    paths: { ...P },
    base: raw.base,
    branch_template: raw.branch_template,
    child_template: raw.child_template,
    size: raw.size ?? null,
    env: { ...(raw.env || {}) },
    dispatch_flags: raw.dispatch_flags ? [...raw.dispatch_flags] : [],
    after_run: raw.after_run ?? null,
    lifecycle_adapter: raw.lifecycle_adapter ?? null,
    timeouts: {
      wall: (timeouts && timeouts.wall) || 1200,
      idle: (timeouts && timeouts.idle) || 300,
      hard: (timeouts && timeouts.hard) || 14400,
      closeout: (timeouts && timeouts.closeout) || 10800,
    },
    engines: {},
  };
  for (const key of engineKeys) {
    const eng = E[key];
    norm.engines[key] = {
      runner: eng.runner,
      model: eng.model ?? null,
      endpoint: eng.endpoint ?? null,
      effort: eng.effort ?? null,
      sandbox: eng.sandbox ?? null,
      binary: eng.binary ?? null,
      pin_reason: eng.pin_reason ?? null,
      prefix: eng.prefix ?? null,
      env: { ...(eng.env || {}) },
      max_parallel: eng.max_parallel ?? 1,
      stagger_ms: eng.stagger_ms ?? 0,
      fallback: eng.fallback ? [...eng.fallback] : [],
      // `fallback: []` is the seat's "no fallback"; an absent key lets the launcher
      // add its one default swap for a dead engine.
      fallback_set: 'fallback' in eng,
      model_by_size: eng.model_by_size ? { ...eng.model_by_size } : null,
      // Global + engine override resolution; a --profile overlay is merged on
      // top by resolveEngineTimeouts().
      timeouts: { ...(effectiveTimeouts[key] || norm.timeouts) },
    };
  }
  return { ok: true, errors: [], normalized: norm, profiles: result_profiles };
}

// Final timeout resolution for one engine under an optional profile key:
// global → engine override → profile override. Returns {wall,idle,hard,closeout}
// in seconds. The launcher writes this resolved set to the run receipt.
function resolveEngineTimeouts(result, profileKey, engineKey) {
  const base = result.normalized.engines[engineKey].timeouts;
  if (!profileKey) return { ...base };
  const prof = result.profiles && result.profiles[profileKey];
  if (!prof || !prof[engineKey]) return { ...base };
  return { ...prof[engineKey] };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd !== 'validate') {
    process.stderr.write('usage: lane-config.js validate --file <json> [--engine <key>] [--size <XS|S|M|L|XL>] [--profile <key>]\n');
    return 2;
  }
  let file = '';
  let engine = '';
  let size = '';
  let profile = '';
  while (rest.length) {
    const a = rest.shift();
    if (a === '--file') { file = rest.shift() || ''; continue; }
    if (a === '--engine') { engine = rest.shift() || ''; continue; }
    if (a === '--size') { size = rest.shift() || ''; continue; }
    if (a === '--profile') { profile = rest.shift() || ''; continue; }
    process.stderr.write(`lane-config: unknown argument ${a}\n`);
    return 2;
  }
  if (!file) {
    process.stderr.write('lane-config: --file required\n');
    return 2;
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    const out = { ok: false, errors: [`config: unreadable (${err.message})`] };
    process.stdout.write(JSON.stringify(out) + '\n');
    process.stderr.write(`lane-config: ${out.errors[0]}\n`);
    return 2;
  }
  const result = validateConfig(raw);
  if (!result.ok) {
    const out = { ok: false, errors: result.errors };
    process.stdout.write(JSON.stringify(out) + '\n');
    process.stderr.write(`lane-config: ${result.errors.length} error(s): ${result.errors[0]}\n`);
    return 2;
  }
  if (profile && !(result.profiles && result.profiles[profile])) {
    const out = { ok: false, errors: [`profile: unknown profile ${profile}`] };
    process.stdout.write(JSON.stringify(out) + '\n');
    process.stderr.write(`lane-config: ${out.errors[0]}\n`);
    return 2;
  }
  if (engine && !result.normalized.engines[engine]) {
    const out = { ok: false, errors: [`engine: unknown engine ${engine}`] };
    process.stdout.write(JSON.stringify(out) + '\n');
    process.stderr.write(`lane-config: ${out.errors[0]}\n`);
    return 2;
  }
  if (size && !SIZES.includes(size)) {
    const out = { ok: false, errors: [`size: unknown size ${size}`] };
    process.stdout.write(JSON.stringify(out) + '\n');
    process.stderr.write(`lane-config: ${out.errors[0]}\n`);
    return 2;
  }
  // model_by_size requires a caller size (plan: 使用 model_by_size 時缺少或未知 size 即拒絕)
  if (engine) {
    const eng = result.normalized.engines[engine];
    if (eng.model_by_size) {
      const effSize = size || result.normalized.size;
      if (!effSize) {
        const out = { ok: false, errors: [`size: required when engine ${engine} uses model_by_size`] };
        process.stdout.write(JSON.stringify(out) + '\n');
        process.stderr.write(`lane-config: ${out.errors[0]}\n`);
        return 2;
      }
      if (!eng.model_by_size[effSize] && !(effSize === 'S_compile' && eng.model_by_size.S)) {
        const out = { ok: false, errors: [`size: unknown size ${effSize} for engine ${engine}`] };
        process.stdout.write(JSON.stringify(out) + '\n');
        process.stderr.write(`lane-config: ${out.errors[0]}\n`);
        return 2;
      }
    }
  }
  // `profiles` rides the stdout JSON too: resolveEngineTimeouts() consumes it, and a
  // consumer that only got `normalized` silently kept the engine base timeouts and
  // ignored --profile. (MUST-FIX profile-timeouts-dropped.)
  process.stdout.write(JSON.stringify({ ok: true, errors: [], normalized: result.normalized, profiles: result.profiles ?? null }) + '\n');
  return 0;
}

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`lane-config: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(2);
  }
}

module.exports = { SCHEMA, SIZES, DISPATCH_FLAG_ALLOWLIST, parseDuration, validateConfig, resolveEngineTimeouts };