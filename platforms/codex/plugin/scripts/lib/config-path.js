'use strict';
// config-path.js — the ONE place that decides which operator config file to read.
//   configPath({ env?, home? }) -> $AUTOPILOT_CONFIG_FILE when set (non-empty), else <home>/.autopilot/config.json
// `home` defaults to os.homedir(). The path decision is the only shared rule for most callers, which keep their own parsing; context_budget is the exception (below). BL-0181.
// Shell callers inline the same rule: "${AUTOPILOT_CONFIG_FILE:-$HOME/.autopilot/config.json}".
//
// readContextBudget({ env?, home? }) is the one parse of the context_budget block (config file + env), shared by
// hooks/context-budget.js (the nudges) and scripts/lib/compaction-handoff.js (the SessionStart budget warning), so
// the two cannot disagree on t2, gap or whether the feature is off. hooks/foreman-guard.js (the subagent context
// ceiling) reads it too, so context_budget.mode=off switches that off as well.
// A tier <= 0 means "that tier is off" from BOTH config and env (the decision code tests `t > 0`); a non-numeric
// or empty value is ignored. `cfg.warnings` lists one-line config problems (unknown mode) for the caller to print.
//
// Per-model tiers (BL-0205): context_budget.per_model = { "<glob>": { t1, t2 } }. The model id (the statusline live
// file's model.id) is matched against each glob (`*` any run, `?` one char); the pattern with the most literal
// characters wins; no match or no model id keeps the top-level tiers. Env T1/T2 still beat everything. A per_model
// value counts as explicit (never scaled with the window). Only t1 and t2 are accepted, as positive integers; anything
// else is dropped with a warning. readContextBudget({ model }) applies it directly; applyPerModel(cfg, modelId) applies
// it later, once the caller learns the model id.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Cost metrics follow the active Claude profile; empty CLAUDE_CONFIG_DIR means the default profile.
function metricsDirOf(opts = {}) {
  const env = opts.env || process.env;
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(opts.home || os.homedir(), '.claude'), 'metrics');
}

// State root shared by the ledger list and the default ledgers: <XDG_STATE_HOME or HOME/.local/state>/autopilot (outside the Claude config dir).
function stateDirOf(opts = {}) {
  const env = opts.env || process.env;
  const state = env.XDG_STATE_HOME || path.join(opts.home || env.HOME || os.homedir(), '.local', 'state');
  return path.join(state, 'autopilot');
}

// One ledger per Claude profile: `default` when CLAUDE_CONFIG_DIR is empty, else `p-` + first 12 hex of sha256(resolved config dir).
function costsProfileOf(opts = {}) {
  const env = opts.env || process.env;
  if (!env.CLAUDE_CONFIG_DIR) return 'default';
  return 'p-' + crypto.createHash('sha256').update(path.resolve(env.CLAUDE_CONFIG_DIR)).digest('hex').slice(0, 12);
}

// Ledger path: the writer (hooks/cost-tracker.js) and every reader share this override. The default lives outside the Claude
// config dir, so cost.turn rows can be read without touching it: <state>/autopilot/costs/<profile>.jsonl.
function costsFileOf(opts = {}) {
  const env = opts.env || process.env;
  return env.AUTOPILOT_COSTS_FILE || path.join(stateDirOf(opts), 'costs', `${costsProfileOf(opts)}.jsonl`);
}

// The pre-migration ledger (<config dir>/metrics/costs.jsonl). No longer written; readers reach it only through costsFilesOf.
function legacyCostsFileOf(opts = {}) {
  return path.join(metricsDirOf(opts), 'costs.jsonl');
}

// Every ledger a reader merges for this profile: the current one, plus the legacy one only when the old writer registered it in the
// ledger list (so no config-dir path is read that was not read before). AUTOPILOT_COSTS_FILE names exactly one file.
function costsFilesOf(opts = {}) {
  const env = opts.env || process.env;
  const primary = costsFileOf(opts);
  if (env.AUTOPILOT_COSTS_FILE) return [primary];
  const legacy = path.resolve(legacyCostsFileOf(opts));
  return legacy !== path.resolve(primary) && readLedgerList(opts).includes(legacy) ? [primary, legacy] : [primary];
}

// Shared list of every account's ledger on this OS user (outside the Claude config dir): the writer registers, readers merge.
function ledgerListFile(opts = {}) {
  return path.join(stateDirOf(opts), 'cost-ledgers.list');
}

function readLedgerList(opts = {}) {
  try {
    return fs.readFileSync(ledgerListFile(opts), 'utf8').split('\n').filter((l) => path.isAbsolute(l));
  } catch (_) { return []; }
}

// Idempotent, append-only (O_APPEND), never throws.
function registerLedger(file, opts = {}) {
  try {
    if (readLedgerList(opts).includes(file)) return;
    const list = ledgerListFile(opts);
    fs.mkdirSync(path.dirname(list), { recursive: true });
    fs.appendFileSync(list, `${file}\n`, { flag: 'a' });
  } catch (_) { /* accounting must not depend on it */ }
}

function configPath(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  if (env.AUTOPILOT_CONFIG_FILE) return env.AUTOPILOT_CONFIG_FILE;
  return path.join(o.home || os.homedir(), '.autopilot', 'config.json');
}

// explicitT1/T2 track whether the value came from the USER (config/env) or is still the absolute default.
function normMode(raw, where, warnings) {
  if (raw === undefined || raw === null || raw === '') return null;
  const m = String(raw).trim().toLowerCase();
  if (m === 'off' || m === 'warn' || m === 'once') return m;
  warnings.push(`context_budget mode "${raw}" (${where}) is not off|warn|once, so it is ignored and the hook stays on`);
  return null;
}

// Validate context_budget.per_model into [{ pattern, t1?, t2? }]; problems go to `warnings`.
function normPerModel(raw, warnings) {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('context_budget per_model is not an object of "<model glob>": { t1, t2, window, autoCompactWindow }, so it is ignored');
    return [];
  }
  const out = [];
  for (const [pattern, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      warnings.push(`context_budget per_model "${pattern}" is not an object with t1/t2, so it is ignored`);
      continue;
    }
    const e = { pattern };
    for (const [k, v] of Object.entries(entry)) {
      if (k !== 't1' && k !== 't2' && k !== 'window' && k !== 'autoCompactWindow') {
        warnings.push(`context_budget per_model "${pattern}" key "${k}" is not t1|t2|window|autoCompactWindow, so it is ignored`);
      } else if (!Number.isInteger(v) || v <= 0) {
        warnings.push(`context_budget per_model "${pattern}" ${k} ${JSON.stringify(v)} is not a positive integer, so it is ignored`);
      } else {
        e[k] = v;
      }
    }
    if (e.window !== undefined && e.autoCompactWindow !== undefined && e.autoCompactWindow > e.window) {
      warnings.push(`context_budget per_model "${pattern}" autoCompactWindow ${e.autoCompactWindow} exceeds window ${e.window}, so autoCompactWindow is ignored`);
      delete e.autoCompactWindow;
    }
    if (e.t1 !== undefined || e.t2 !== undefined || e.window !== undefined || e.autoCompactWindow !== undefined) out.push(e);
  }
  return out;
}

function globToRegExp(glob) {
  const body = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`);
}

// The entry whose glob matches modelId with the most literal characters (ties: longer pattern, then config order).
function matchPerModel(perModel, modelId) {
  if (typeof modelId !== 'string' || !modelId || !Array.isArray(perModel)) return null;
  let best = null;
  let bestKey = null;
  for (const e of perModel) {
    if (!globToRegExp(e.pattern).test(modelId)) continue;
    const key = [e.pattern.replace(/[*?]/g, '').length, e.pattern.length];
    if (!best || key[0] > bestKey[0] || (key[0] === bestKey[0] && key[1] > bestKey[1])) { best = e; bestKey = key; }
  }
  return best;
}

// Returns cfg with the matching per_model tiers applied (a new object; cfg itself is untouched). Env-set tiers win.
function applyPerModel(cfg, modelId) {
  const m = matchPerModel(cfg.perModel, modelId);
  if (!m) return cfg;
  const out = { ...cfg, warnings: [...(cfg.warnings || [])] };
  if (m.t1 !== undefined && !cfg.envT1) { out.t1 = m.t1; out.explicitT1 = true; }
  if (m.t2 !== undefined && !cfg.envT2) { out.t2 = m.t2; out.explicitT2 = true; }
  out.perModelMatch = m.pattern;
  return out;
}

// The matching per_model entry's window/autoCompactWindow (same longest-literal glob match as
// applyPerModel), or null when no entry matches or carries either key. autoCompactWindow above
// window is dropped defensively (normPerModel already warns and drops it at parse time).
function perModelWindow(cfg, modelId) {
  const m = cfg ? matchPerModel(cfg.perModel, modelId) : null;
  if (!m || (m.window === undefined && m.autoCompactWindow === undefined)) return null;
  const out = {};
  if (Number.isInteger(m.window) && m.window > 0) out.window = m.window;
  if (Number.isInteger(m.autoCompactWindow) && m.autoCompactWindow > 0
    && !(out.window !== undefined && m.autoCompactWindow > out.window)) out.autoCompactWindow = m.autoCompactWindow;
  return Object.keys(out).length ? out : null;
}

// Positive integer token count, else null (junk, 0, negatives, fractions are ignored). The one
// parse of the context_budget.window / AUTOPILOT_CONTEXT_WINDOW override: hooks/context-budget.js
// (the judgment's known window) and the SessionStart budget warning must read it the same way.
function normWindowOverride(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && !/^\s*\d+\s*$/.test(raw)) return null;
  const n = typeof raw === 'number' ? raw : Number(raw.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

function readContextBudget(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  const cfg = { t1: 100_000, t2: 150_000, t3: 0, explicitT3: false, gap: 17_000, mode: 'warn', explicitT1: false, explicitT2: false, envT1: false, envT2: false, perModel: [], t2PctBySeat: { pm: 23 }, t2Ratio: 0.85, t2HardBlock: false, liveWrite: true, autoRestart: false, autoRestartExclude: ['llm-playground--claude-2'], autoRestartInclude: [], boundaryClearMin: 100_000, freshGraceGrowth: 50_000, autoAction: 'clear', fingerprintFiles: [], softTrigger: 200_000, hardTrigger: 260_000, step: 50_000, warnings: [] };
  try {
    const user = JSON.parse(fs.readFileSync(configPath({ env, home: o.home }), 'utf8'));
    const cb = user && user.context_budget;
    // Hand the parsed section to the caller so it does not read and parse the file again.
    if (o.parsedOut) o.parsedOut.contextBudget = cb;
    if (cb && typeof cb === 'object') {
      if (Number.isFinite(cb.t1)) { cfg.t1 = cb.t1; cfg.explicitT1 = true; }
      if (Number.isFinite(cb.t2)) { cfg.t2 = cb.t2; cfg.explicitT2 = true; }
      if (Number.isFinite(cb.t3) && cb.t3 > 0) { cfg.t3 = cb.t3; cfg.explicitT3 = true; }
      if (Number.isFinite(cb.step) && cb.step >= 0) cfg.step = cb.step;
      if (Number.isFinite(cb.gap) && cb.gap >= 0) cfg.gap = cb.gap;
      const cm = normMode(cb.mode, 'config', cfg.warnings);
      if (cm) cfg.mode = cm;
      cfg.perModel = normPerModel(cb.per_model, cfg.warnings);
      if (cb.t2_pct_by_seat && typeof cb.t2_pct_by_seat === 'object' && !Array.isArray(cb.t2_pct_by_seat)) {
        for (const [k, v] of Object.entries(cb.t2_pct_by_seat)) {
          if (Number.isFinite(v) && v > 0 && v <= 100) {
            cfg.t2PctBySeat[String(k).trim().toLowerCase()] = v;
          } else {
            cfg.warnings.push(`context_budget t2_pct_by_seat "${k}" ${JSON.stringify(v)} is not a number in (0, 100], so it is ignored`);
          }
        }
      }
      if (cb.t2_ratio !== undefined) {
        if (Number.isFinite(cb.t2_ratio) && cb.t2_ratio > 0 && cb.t2_ratio <= 1) cfg.t2Ratio = cb.t2_ratio;
        else cfg.warnings.push(`context_budget t2_ratio ${JSON.stringify(cb.t2_ratio)} is not a number in (0, 1], so it is ignored`);
      }
      if (typeof cb.t2_hard_block === 'boolean') cfg.t2HardBlock = cb.t2_hard_block;
      else if (cb.t2_hard_block !== undefined && typeof cb.t2_hard_block !== 'boolean') {
        cfg.warnings.push(`context_budget t2_hard_block ${JSON.stringify(cb.t2_hard_block)} is not boolean, so it is ignored`);
      }
      if (cb.live_write === false) cfg.liveWrite = false;
      if (typeof cb.auto_restart === 'boolean') cfg.autoRestart = cb.auto_restart;
      if (Array.isArray(cb.auto_restart_exclude)) cfg.autoRestartExclude = cb.auto_restart_exclude.filter((x) => typeof x === 'string');
      if (Array.isArray(cb.auto_restart_include)) cfg.autoRestartInclude = cb.auto_restart_include.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
      if (cb.boundary_clear_min !== undefined) {
        if (Number.isFinite(cb.boundary_clear_min) && cb.boundary_clear_min >= 0) cfg.boundaryClearMin = cb.boundary_clear_min;
        else cfg.warnings.push(`context_budget boundary_clear_min ${JSON.stringify(cb.boundary_clear_min)} is not a number >= 0, so it is ignored`);
      }
      if (cb.fresh_grace_growth !== undefined) {
        if (Number.isFinite(cb.fresh_grace_growth) && cb.fresh_grace_growth >= 0) cfg.freshGraceGrowth = cb.fresh_grace_growth;
        else cfg.warnings.push(`context_budget fresh_grace_growth ${JSON.stringify(cb.fresh_grace_growth)} is not a number >= 0, so it is ignored`);
      }
      if (cb.auto_action === 'clear' || cb.auto_action === 'restart') cfg.autoAction = cb.auto_action;
      if (Array.isArray(cb.fingerprint_files)) cfg.fingerprintFiles = cb.fingerprint_files.filter((x) => typeof x === 'string');
      if (cb.soft_trigger !== undefined) {
        if (Number.isFinite(cb.soft_trigger) && cb.soft_trigger >= 0) cfg.softTrigger = cb.soft_trigger;
        else cfg.warnings.push(`context_budget soft_trigger ${JSON.stringify(cb.soft_trigger)} is not a number >= 0, so it is ignored`);
      }
      if (cb.hard_trigger !== undefined) {
        if (Number.isFinite(cb.hard_trigger) && cb.hard_trigger >= 0) cfg.hardTrigger = cb.hard_trigger;
        else cfg.warnings.push(`context_budget hard_trigger ${JSON.stringify(cb.hard_trigger)} is not a number >= 0, so it is ignored`);
      }
    }
  } catch { /* absent/corrupt config -> defaults */ }
  const envTier = (raw) => (raw === undefined || String(raw).trim() === '' ? NaN : Number(raw)); // '' is unset, not 0
  const envT1 = envTier(env.AUTOPILOT_CONTEXT_BUDGET_T1);
  const envT2 = envTier(env.AUTOPILOT_CONTEXT_BUDGET_T2);
  if (Number.isFinite(envT1)) { cfg.t1 = envT1; cfg.explicitT1 = true; cfg.envT1 = true; }
  if (Number.isFinite(envT2)) { cfg.t2 = envT2; cfg.explicitT2 = true; cfg.envT2 = true; }
  const envT3 = envTier(env.AUTOPILOT_CONTEXT_BUDGET_T3);
  if (Number.isFinite(envT3) && envT3 > 0) { cfg.t3 = envT3; cfg.explicitT3 = true; }
  const envStepRaw = env.AUTOPILOT_CONTEXT_BUDGET_STEP;
  const envStep = envStepRaw === undefined || envStepRaw === '' ? NaN : Number(envStepRaw);
  if (Number.isFinite(envStep) && envStep >= 0) cfg.step = envStep; // env beats config; 0 = remind on every call
  const envGapRaw = env.AUTOPILOT_CONTEXT_BUDGET_GAP;
  const envGap = envGapRaw === undefined || envGapRaw === '' ? NaN : Number(envGapRaw);
  if (Number.isFinite(envGap) && envGap >= 0) cfg.gap = envGap;
  const em = normMode(env.AUTOPILOT_CONTEXT_BUDGET_MODE, 'env AUTOPILOT_CONTEXT_BUDGET_MODE', cfg.warnings);
  if (em) cfg.mode = em;
  // Opt-out for the live-context-file writer only (the hook keeps nudging).
  if (env.AUTOPILOT_AUTO_RESTART === '1') cfg.autoRestart = true;
  else if (env.AUTOPILOT_AUTO_RESTART === '0') cfg.autoRestart = false;
  const lw = env.AUTOPILOT_CONTEXT_BUDGET_LIVE_WRITE;
  if (lw === 'off' || lw === '0' || lw === 'false') cfg.liveWrite = false;
  return o.model ? applyPerModel(cfg, o.model) : cfg;
}

module.exports = { configPath, metricsDirOf, costsFileOf, costsFilesOf, legacyCostsFileOf, costsProfileOf, stateDirOf, ledgerListFile, readLedgerList, registerLedger, readContextBudget, applyPerModel, matchPerModel, perModelWindow, globToRegExp, normWindowOverride };
