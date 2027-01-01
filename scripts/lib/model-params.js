'use strict';
// scripts/lib/model-params.js — the single home for model-specific parameters
// (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH): max_tokens / effort / timeout_ms for
// local engines, read from the fleet.model-pool table's local_engines[].dispatch
// rows. Callers apply their own defaults on top of paramsFor(); the BUILTIN_*
// fallbacks below are the last resort when the table cannot be read.
//
// Review path note (no code change needed): scripts/dispatch-review.sh does not
// read model-params / local_engines parameters. It selects via pace-select
// (size ordering) and routing-table's pace.fallback.reviewer; after the
// pace-select change the size order is indirectly table-driven, but
// review-specific model parameters (effort etc.) are out of scope for this task.
//
// CLI (bash callers; rc is always 0, empty line when unreadable / no value):
//   node scripts/lib/model-params.js effort --model M [--endpoint E]
//   node scripts/lib/model-params.js builtin-a3b
// Built-ins only. Never writes home-directory paths, never prints credentials.

const { localEngines, loadModelPool } = require('./model-pool');

const BUILTIN_MODEL_PARAMS = Object.freeze({
  'qwen-local': Object.freeze({ max_tokens: 8192, effort: 'medium', timeout_ms: 300000 }),
});

const BUILTIN_LOCAL_ENGINES = Object.freeze({
  qwen4: Object.freeze({ runner: 'cc-shim', model: 'qwen4-a3b', endpoint: 'qwen4_35b_local' }),
  '27b': Object.freeze({ runner: 'cc-shim', model: 'qwen-local', endpoint: 'qwen_local' }),
});

const BUILTIN_A3B_MODELS = Object.freeze(['qwen4-a3b', 'Qwen4-35B-A3B', 'qwen4-35b']);

const PARAM_KEYS = ['max_tokens', 'effort', 'timeout_ms'];

function tableReadable(opts = {}) {
  try {
    const loaded = loadModelPool(opts);
    return loaded.source !== 'builtin' && (loaded.section_sources || {}).local_engines !== 'builtin';
  } catch {
    return false;
  }
}

function rowMatches(row, name, endpoint) {
  if (name) {
    const needle = String(name).trim().toLowerCase();
    if (needle) {
      if ([row.id, row.model, ...(Array.isArray(row.aliases) ? row.aliases : [])]
        .some((v) => typeof v === 'string' && v.trim().toLowerCase() === needle)) return true;
    }
  }
  if (endpoint && typeof row.endpoint === 'string' && row.endpoint === endpoint) return true;
  return false;
}

function paramsFor(name, opts = {}) {
  try {
    if (!tableReadable(opts)) return { readable: false, params: {} };
    const { list } = localEngines('', opts);
    const hit = list.find((row) => rowMatches(row, name, opts.endpoint));
    if (!hit) return { readable: true, params: {} };
    // A readable row that omits a key falls back to the builtin for that key
    // only: the table is authoritative when it sets a value, never a blank.
    const builtin = builtinParams(name)
      || (opts.endpoint === 'qwen_local' ? builtinParams('qwen-local') : null);
    const params = {};
    for (const key of PARAM_KEYS) {
      if (hit[key] != null) params[key] = hit[key];
      else if (builtin && builtin[key] != null) params[key] = builtin[key];
    }
    return { readable: true, params };
  } catch {
    return { readable: false, params: {} };
  }
}

function builtinParams(name) {
  if (typeof name !== 'string') return null;
  const hit = BUILTIN_MODEL_PARAMS[name.trim().toLowerCase()];
  return hit ? { ...hit } : null;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  try {
    if (argv[0] === 'effort') {
      let model = '';
      let endpoint = '';
      for (let i = 1; i < argv.length; i += 1) {
        if (argv[i] === '--model') model = argv[++i] || '';
        else if (argv[i] === '--endpoint') endpoint = argv[++i] || '';
      }
      const { readable, params } = paramsFor(model, { endpoint });
      if (readable) {
        if (params.effort) process.stdout.write(`${params.effort}\n`);
      } else {
        const builtin = builtinParams(model) || (endpoint === 'qwen_local' ? builtinParams('qwen-local') : null);
        if (builtin && builtin.effort) process.stdout.write(`${builtin.effort}\n`);
      }
    } else if (argv[0] === 'builtin-a3b') {
      for (const m of BUILTIN_A3B_MODELS) process.stdout.write(`${m}\n`);
    }
  } catch {
    // rc is always 0: a caller that cannot read the table keeps its default.
  }
}

module.exports = { paramsFor, builtinParams, BUILTIN_MODEL_PARAMS, BUILTIN_LOCAL_ENGINES, BUILTIN_A3B_MODELS };
