'use strict';
// residue-config — the one resolver for the `residue` knobs (worktree/branch auto-reap).
//
//   loadResidueConfig({ env?, home? }) -> { auto_reap, tmp_prune, delete_branches, lease_hours, scan_interval_s, archive_branch_days, archive_remind_days, branch_prefixes }
//   CLI:  node residue-config.js [--field <key>]     (prints JSON, or the raw value of one key)
//
// Chain, lowest to highest: built-in defaults, then `residue` in ~/.autopilot/config.json,
// then env (AUTOPILOT_RESIDUE_AUTO_REAP=0|1, AUTOPILOT_RESIDUE_TMP_PRUNE=0|1,
// AUTOPILOT_RESIDUE_DELETE_BRANCHES=0|1, AUTOPILOT_RESIDUE_LEASE_HOURS, AUTOPILOT_RESIDUE_SCAN_INTERVAL_S,
// AUTOPILOT_RESIDUE_ARCHIVE_BRANCH_DAYS, AUTOPILOT_RESIDUE_ARCHIVE_REMIND_DAYS). Machine-local on purpose: there is no
// version-controlled project JSON config in this repo, so there is no project tier.
// A malformed value never throws; it falls back to the lower tier's value.
//
// tmp_prune: opt-in author-log cap in scripts/dispatch-author.sh (keeps the newest 200 own-format log files).
// The sweep's daily host-wide temp-root prune was removed; this key no longer affects `reap --auto`.
// Default false: only residue.tmp_prune=true in config.json or AUTOPILOT_RESIDUE_TMP_PRUNE=1 turns it on; a
// missing/unreadable/malformed config or a non-boolean config value stays false. Env values other than
// 0/1 are ignored and fall back to the config value, so turning off an enabled config value requires
// AUTOPILOT_RESIDUE_TMP_PRUNE=0.
// auto_reap: opt-in removal of dead test-run temp directories (affected-suites.js). Default false: only
// residue.auto_reap=true in config.json or AUTOPILOT_RESIDUE_AUTO_REAP=1 turns it on; same fallback rules
// (env other than 0/1 is ignored and falls back to config; use AUTOPILOT_RESIDUE_AUTO_REAP=0 to turn off
// an enabled config value).
// delete_branches: opt in to deleting branches (reap --auto, reap --yes, close-session). Default false:
// the sweep still reaps worktrees and tmp, and lists the branches it would have deleted. Env other than
// 0/1 is ignored and falls back to config; use AUTOPILOT_RESIDUE_DELETE_BRANCHES=0 to turn off an enabled
// config value.
// Defaults: { auto_reap: false, tmp_prune: false, delete_branches: false, lease_hours: 72, scan_interval_s: 1800, archive_branch_days: 14, archive_remind_days: 90, branch_prefixes: [] }.
// scan_interval_s: how often a runs watcher may scan one repo for residue, and how long a partial or
// fingerprint-changed shared result may be reused by every watcher on that repo. Positive number; a bad
// config or env value falls back to the lower tier (default 1800). A failed or partial scan is retried after
// at most 300 s (src/status/residue.js RETRY_S), whatever this is set to above that.
// archive_remind_days: a refs/archive/<date>/... ref older than this is only LISTED in needs_human (never deleted).
//
// Consumers: scripts/repo-residue-sweep.js (auto mode), scripts/lib/worktree-reap.sh
// (_wt_residue_lease_hours, the rails' retention record), scripts/dispatch-hetero.sh (end-sweep).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { configPath } = require('./config-path.js');

const DEFAULTS = Object.freeze({ auto_reap: false, tmp_prune: false, delete_branches: false, lease_hours: 72, scan_interval_s: 1800, archive_branch_days: 14, archive_remind_days: 90, branch_prefixes: Object.freeze([]) });

function posNum(v) { return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null; }
function envNum(v) { if (v === undefined || v === '') return null; const n = Number(v); return posNum(n); }

function loadResidueConfig(opts = {}) {
  const env = opts.env || process.env;
  const home = opts.home || env.HOME || os.homedir();
  const cfg = { auto_reap: DEFAULTS.auto_reap, tmp_prune: DEFAULTS.tmp_prune, delete_branches: DEFAULTS.delete_branches, lease_hours: DEFAULTS.lease_hours, scan_interval_s: DEFAULTS.scan_interval_s, archive_branch_days: DEFAULTS.archive_branch_days, archive_remind_days: DEFAULTS.archive_remind_days, branch_prefixes: [] };
  try {
    const file = configPath({ env, home });
    if (fs.existsSync(file)) {
      const r = JSON.parse(fs.readFileSync(file, 'utf8')).residue;
      if (r && typeof r === 'object') {
        if (typeof r.auto_reap === 'boolean') cfg.auto_reap = r.auto_reap;
        if (typeof r.tmp_prune === 'boolean') cfg.tmp_prune = r.tmp_prune;
        if (typeof r.delete_branches === 'boolean') cfg.delete_branches = r.delete_branches;
        if (posNum(r.lease_hours) !== null) cfg.lease_hours = r.lease_hours;
        if (posNum(r.scan_interval_s) !== null) cfg.scan_interval_s = r.scan_interval_s;
        if (posNum(r.archive_branch_days) !== null) cfg.archive_branch_days = r.archive_branch_days;
        if (posNum(r.archive_remind_days) !== null) cfg.archive_remind_days = r.archive_remind_days;
        if (Array.isArray(r.branch_prefixes)) cfg.branch_prefixes = r.branch_prefixes.filter((p) => typeof p === 'string' && /^[A-Za-z0-9._-]+\/?$/.test(p) && p.length > 0);
      }
    }
  } catch { /* defaults */ }
  if (env.AUTOPILOT_RESIDUE_AUTO_REAP === '0') cfg.auto_reap = false;
  else if (env.AUTOPILOT_RESIDUE_AUTO_REAP === '1') cfg.auto_reap = true;
  if (env.AUTOPILOT_RESIDUE_TMP_PRUNE === '0') cfg.tmp_prune = false;
  else if (env.AUTOPILOT_RESIDUE_TMP_PRUNE === '1') cfg.tmp_prune = true;
  if (env.AUTOPILOT_RESIDUE_DELETE_BRANCHES === '0') cfg.delete_branches = false;
  else if (env.AUTOPILOT_RESIDUE_DELETE_BRANCHES === '1') cfg.delete_branches = true;
  const lh = envNum(env.AUTOPILOT_RESIDUE_LEASE_HOURS); if (lh !== null) cfg.lease_hours = lh;
  const si = envNum(env.AUTOPILOT_RESIDUE_SCAN_INTERVAL_S); if (si !== null) cfg.scan_interval_s = si;
  const ad = envNum(env.AUTOPILOT_RESIDUE_ARCHIVE_BRANCH_DAYS); if (ad !== null) cfg.archive_branch_days = ad;
  const ar = envNum(env.AUTOPILOT_RESIDUE_ARCHIVE_REMIND_DAYS); if (ar !== null) cfg.archive_remind_days = ar;
  return cfg;
}

module.exports = { loadResidueConfig, DEFAULTS };

if (require.main === module) {
  const cfg = loadResidueConfig();
  const i = process.argv.indexOf('--field');
  if (i > 0) {
    const v = cfg[process.argv[i + 1]];
    process.stdout.write(v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v)));
  } else process.stdout.write(`${JSON.stringify(cfg)}\n`);
}
