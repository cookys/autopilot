'use strict';

// engine-table.js — the engine dispatch table (引擎派工表).
//
// Fleet-Task 01MB00Q4N1XYQC8Z3HES2QKA5Y: pace-select.js used to carry the
// engine ordering and availability knowledge as hardcoded lists and maps in
// the script itself, so the order could not be adjusted from one table.
// This module is that table now — the single source pace-select reads:
//
//   RUNNER_FAMILY            the runner -> engine key classification map
//   normRunner()             runner-name normalization (codex-cli -> codex)
//   isClaudeModel()          Claude-family model test
//   engineFamilyOf()         runner-level engine classification for a row
//                            (shared with the offline replay: replay-route.js
//                            requires it through pace-select.js)
//   REVIEWER_FAMILY_EXCLUDE  the reviewer family-exclusion map
//   buildEngineTable()       the ordered engine table from the merged pool
//                            entries: one row per eligible pool entry in
//                            first-seen order, `order` the de-duplicated
//                            engine-key order. Entries whose `model` is not
//                            a string are dropped — a non-string model never
//                            takes part in the ordering (second-round review
//                            rule).
//   engineOrderRank()        ordering decision: rank of an engine key under
//                            a table order list (listed keys by position,
//                            unknown keys last)
//   isEngineAvailable()      availability decision: the key sits in the
//                            role's allowlist and is not excluded
//
// Node >= 20.10, built-ins only. Contract: this header; test
// scripts/lib/engine-table.test.js.

const { sameEngine } = require('./engine-spelling.js');

function normRunner(r) {
  if (typeof r !== 'string') return '';
  const trimmed = r.trim();
  return trimmed === 'codex-cli' ? 'codex' : trimmed;
}

// Runner-level engine classification (route5b point 9, task 01MASSMV6GZ231ZP3GB69SF3RZ).
// The same runner's models are ONE engine: codex's astra/sol/terra are all codex, every
// cursor or kimi model is cursor/kimi, agy's non-Claude models are agy. The pool tables
// are consulted first — one runner can serve several engines (the opencode runner runs
// both deepseek-flash and glm-go; the model names which) — and a model the tables never
// heard of falls back to the runner, so unknown counts of a known runner are no longer
// dropped. unknown_engine is left for runners nothing recognizes. Local seats (the
// `local` runner, cc-shim over a local endpoint) classify as local; cc-shim over the
// cloud endpoint is the MiniMax account. Shared by the offline replay and the live
// routing (lib/quota-table.js engineKeyOfManifest) — one judgment, not two.
const RUNNER_FAMILY = Object.freeze({
  codex: 'codex',
  grok: 'grok',
  kimi: 'kimi',
  minimax: 'minimax',
  cursor: 'cursor',
  opencode: 'opencode-go',
  qoder: 'qoder-cn',
  pi: 'minimax', // the pi runner drives the MiniMax account
});

function isClaudeModel(model) {
  return /^claude\b|^claude[-_]/i.test(String(model || ''));
}

function engineFamilyOf(row, pools = null) {
  if (!row || typeof row !== 'object') return 'unknown_engine';
  const runner = normRunner(row.runner);
  if (!runner) return 'unknown_engine';
  if (runner === 'local') return 'local';
  if (runner === 'claude' || runner.startsWith('claude')) return 'claude';
  const model = typeof row.model === 'string' ? row.model.trim() : '';
  const endpoint = typeof row.endpoint === 'string' ? row.endpoint.trim() : '';
  // The shim fronts several seats; a named endpoint decides. `minimax` is the cloud
  // account, `glm` the local GLM seat (its own key), and every other named endpoint a
  // local seat (qwen_local, qwen4_35b_local, …). Without an endpoint the model matches
  // the pool tables below.
  if (runner === 'cc-shim' && endpoint !== '') {
    if (endpoint === 'minimax') return 'minimax';
    if (endpoint === 'glm') return 'glm';
    return 'local';
  }
  // Exact pool match next: it names the engine key when the tables know the model —
  // one runner can serve several engines (the opencode runner runs both deepseek-flash
  // and glm-go; the model names which).
  if (pools && typeof pools === 'object' && !Array.isArray(pools)) {
    for (const entry of Object.values(pools)) {
      if (!entry || typeof entry !== 'object') continue;
      if (normRunner(entry.runner) !== runner) continue;
      if (typeof entry.model === 'string' && entry.model
        && (sameEngine(entry.model, model) || entry.model.trim() === model)) {
        if (typeof entry.key === 'string' && entry.key) return entry.key;
      }
    }
  }
  if (runner === 'cc-shim') return 'unknown_engine';
  if (runner === 'agy') return isClaudeModel(model) ? 'agyclaude' : 'agy';
  return RUNNER_FAMILY[runner] ?? 'unknown_engine';
}

// agy and agyclaude share the "agy" runner but are different model families
// (google vs anthropic): excluding one never excludes the other.
const REVIEWER_FAMILY_EXCLUDE = { agy: ['agy'], glm: ['glm'], agyclaude: ['agyclaude'] };

// buildEngineTable — the ordered engine table from the merged pool entries.
// Rows keep first-seen order (alias pools are rows too; the caller de-duplicates
// by key); `order` de-duplicates the engine keys the same first-seen way and
// `byKey` maps each key to its first row.
// Drop rules (second-round review rule, Fleet-Task 01MB00Q4N1XYQC8Z3HES2QKA5Y):
//   - entries that are not plain objects are skipped;
//   - entries without a non-empty string `key` are skipped;
//   - entries whose `model` is not a string are dropped: a non-string model
//     never takes part in the ordering.
function buildEngineTable(pools) {
  const rows = [];
  const order = [];
  const byKey = new Map();
  const seen = new Set();
  if (!pools || typeof pools !== 'object' || Array.isArray(pools)) {
    return { rows, order, byKey };
  }
  for (const [name, entry] of Object.entries(pools)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.key !== 'string' || entry.key === '') continue;
    if (typeof entry.model !== 'string') continue; // dropped: never ordered
    const row = { name, key: entry.key, runner: entry.runner, model: entry.model, entry };
    rows.push(row);
    if (!seen.has(entry.key)) {
      seen.add(entry.key);
      order.push(entry.key);
    }
    if (!byKey.has(entry.key)) byKey.set(entry.key, row);
  }
  return { rows, order, byKey };
}

// engineOrderRank — ordering decision for one engine key under a table order:
// listed keys rank by their position in the list, keys the list never heard of
// rank last (Infinity) so they tie-break after every listed engine.
function engineOrderRank(key, orderList) {
  const list = Array.isArray(orderList) ? orderList : [];
  const i = list.indexOf(key);
  return i < 0 ? Infinity : i;
}

// isEngineAvailable — availability decision for one engine key: the key must be
// a non-empty string sitting in the role's allowlist, and must not be excluded
// (excluded carries _disabled, filters, stops and the broker/observation gates
// the caller has already applied).
function isEngineAvailable(key, { roles, role, excluded } = {}) {
  if (typeof key !== 'string' || key === '') return false;
  const roleKeys = roles && Array.isArray(roles[role]) ? roles[role] : [];
  if (!roleKeys.includes(key)) return false;
  if (excluded && typeof excluded.has === 'function' && excluded.has(key)) return false;
  return true;
}

module.exports = {
  RUNNER_FAMILY,
  REVIEWER_FAMILY_EXCLUDE,
  normRunner,
  isClaudeModel,
  engineFamilyOf,
  buildEngineTable,
  engineOrderRank,
  isEngineAvailable,
};