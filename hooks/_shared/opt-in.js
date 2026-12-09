'use strict';
/**
 * opt-in.js — single runtime gate for autopilot's opt-in hooks.
 *
 * Why this exists: ${CLAUDE_PLUGIN_ROOT} expands ONLY inside the plugin's own
 * hooks.json, never in a user's settings.json. So an opt-in hook that references a
 * bundled script CANNOT be enabled by the old "copy the entry into settings.json"
 * route (the path stays literal). The fix is to wire every opt-in hook in hooks.json
 * (token resolves + auto-tracks the install path on update) and have it SELF-GATE
 * here: default-off, so wiring it for everyone does not change anyone's behaviour
 * until they opt in.
 *
 * Enable a hook by either:
 *   - ~/.autopilot/config.json  →  {"hooks": {"<stem>": true}}
 *   - env  AUTOPILOT_HOOK_<STEM_UPPER>  (e.g. AUTOPILOT_HOOK_BRANCH_PROTECTION=1)
 *
 * FAIL-SAFE: any error (missing/corrupt config, fs failure) → returns false. A
 * disabled hook MUST be inert — for a PreToolUse hook a false here means it exits
 * without ever emitting a block decision, so the gate can never wedge a tool call.
 */
const fs = require('fs');
const path = require('path');
const { configPath } = require('../../scripts/lib/config-path.js');

const DEFAULT_MANIFEST = path.join(__dirname, '..', 'opt-in-manifest.json');

// Affirmative iff a clearly-on value. Accepts boolean true, number 1, and the
// string forms "true"/"1"/"yes"/"on" (case/space-insensitive) so a user who writes
// {"branch-protection": "true"} in JSON (a reasonable mistake) isn't silently left
// disabled. Anything else — false, "false", 0, "", garbage, absent — stays OFF, so
// the fail-safe (a gated-off PreToolUse hook never blocks) is preserved.
function isAffirmative(v) {
  if (v === true || v === 1) return true;
  if (typeof v === 'string') {
    return ['true', '1', 'yes', 'on'].includes(v.trim().toLowerCase());
  }
  return false;
}

function envKeyFor(name) {
  return 'AUTOPILOT_HOOK_' + String(name).toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

function envFlag(name, env) {
  const key = envKeyFor(name);
  const raw = env ? env[key] : process.env[key];
  return isAffirmative(raw);
}

function readUserConfig(opts) {
  try {
    const env = opts && opts.env;
    const configFile = env
      ? configPath({ env, home: env.HOME || undefined })
      : configPath();
    if (!fs.existsSync(configFile)) return {};
    const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  } catch {
    return {};
  }
}

function configFlag(name, opts) {
  try {
    const cfg = opts && Object.prototype.hasOwnProperty.call(opts, 'config')
      ? opts.config
      : readUserConfig(opts);
    return !!(cfg && cfg.hooks && isAffirmative(cfg.hooks[name]));
  } catch {
    return false;
  }
}

function isEnabled(name, opts) {
  try {
    const env = opts && opts.env;
    return envFlag(name, env) || configFlag(name, opts);
  } catch {
    return false;
  }
}

function loadOptInSet(manifestPath) {
  try {
    const p = manifestPath || DEFAULT_MANIFEST;
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return new Set(Array.isArray(data && data.opt_in) ? data.opt_in : []);
  } catch {
    return new Set();
  }
}

function isOptInStem(name, manifestPath) {
  return loadOptInSet(manifestPath).has(name);
}

function shouldSkipOptIn(name, opts) {
  const set = opts && opts.optInSet ? opts.optInSet : loadOptInSet(opts && opts.manifestPath);
  if (!set.has(name)) return false;
  return !isEnabled(name, opts);
}

module.exports = {
  isEnabled,
  isAffirmative,
  readUserConfig,
  loadOptInSet,
  isOptInStem,
  shouldSkipOptIn,
};

if (require.main === module) {
  const stem = process.argv[2];
  process.exit(stem && isEnabled(stem) ? 0 : 1);
}
