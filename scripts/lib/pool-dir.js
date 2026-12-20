'use strict';

// scripts/lib/pool-dir.js — the ONE place that decides where the seat pool credential directories live.
//
//   poolsDir({ env?, home? }) -> $AUTOPILOT_CLAUDE_POOLS_DIR when set (non-empty), else config.json
//   claude_pools_dir when it is a non-empty string, else <home>/.claude-pools
//
// The env name is the seam the repo's directory resolvers use (config-path.js: an AUTOPILOT_*_FILE /
// AUTOPILOT_*_DIR override beats the config value, which beats the default).
//
// `home` defaults to env.HOME else os.homedir() — never the passwd home when HOME is set, so a
// fixture HOME cannot pick up the real pools. The config file is the repo's ONE config resolver
// (lib/config-path.js configPath: $AUTOPILOT_CONFIG_FILE else <home>/.autopilot/config.json).
// A missing, unreadable or malformed config falls back to the default; a non-string or empty
// claude_pools_dir is ignored. No pool NAME is validated here — callers join an already-validated
// name onto the root. Node >= 20.10, built-ins only.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { configPath } = require('./config-path');

function poolsDir(opts = {}) {
  const o = opts || {};
  const env = o.env || process.env;
  const home = o.home || env.HOME || os.homedir();
  if (typeof env.AUTOPILOT_CLAUDE_POOLS_DIR === 'string' && env.AUTOPILOT_CLAUDE_POOLS_DIR !== '') {
    return env.AUTOPILOT_CLAUDE_POOLS_DIR;
  }
  try {
    const text = fs.readFileSync(configPath({ env, home }), 'utf8');
    const user = JSON.parse(text);
    const raw = user && typeof user === 'object' && !Array.isArray(user) ? user.claude_pools_dir : undefined;
    if (typeof raw === 'string' && raw !== '') return raw;
  } catch { /* absent/corrupt config -> default */ }
  return path.join(home, '.claude-pools');
}

module.exports = { poolsDir };