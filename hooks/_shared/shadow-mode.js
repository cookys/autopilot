'use strict';
/**
 * shadow-mode.js — shared shadow/enforce/off mode switch for guard hooks.
 *
 * Default: `shadow` (compute normally, record `would_block` to hook-log.jsonl,
 * emit no deny / exit 0).
 *
 * Restore to blocking in one line:
 *   - ~/.autopilot/config.json: {"<stem>": {"mode": "enforce"}}
 *     (also accepts snake_case "<stem_snake>": {"mode": "enforce"} and mode "block")
 *   - env: AUTOPILOT_HOOK_MODE_<STEM_UPPER>=enforce  (or block | shadow | off)
 *
 * Fail-safe: unreadable config falls back to defaultMode ('shadow').
 * Never passes bare process.env (G37 N11).
 */
const fs = require('fs');
const { configPath } = require('../../scripts/lib/config-path.js');
const hookLog = require('./hook-log.js');

function envKeyFor(stem) {
  return 'AUTOPILOT_HOOK_MODE_' + String(stem).toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

function normalizeMode(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'shadow' || v === 'enforce' || v === 'off') return v;
  if (v === 'block') return 'enforce';
  return null;
}

function readConfig(env) {
  try {
    const file = env
      ? configPath({ env, home: env.HOME || undefined })
      : configPath();
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function resolveMode(stem, env, defaultMode = 'shadow') {
  const key = envKeyFor(stem);
  const envVal = env ? env[key] : process.env[key];
  const fromEnv = normalizeMode(envVal);
  if (fromEnv) return fromEnv;

  const cfg = readConfig(env);
  const snake = String(stem).replace(/-/g, '_');
  const section = (cfg[stem] && typeof cfg[stem] === 'object' ? cfg[stem] : null)
    || (cfg[snake] && typeof cfg[snake] === 'object' ? cfg[snake] : null);
  const fromCfg = normalizeMode(section && section.mode);
  if (fromCfg) return fromCfg;

  return defaultMode;
}

function recordWouldBlock(hook, rule, payload, reason, env) {
  try {
    const target = hookLog.logTarget(env);
    if (!target) return;
    hookLog.logDecision(
      {
        hook,
        rule,
        decision: 'would_block',
        intercepted: false,
        ...hookLog.callFields(payload),
        ...(reason ? { reason: String(reason) } : {}),
      },
      env ? { env } : {},
    );
  } catch (err) {
    process.stderr.write(`${hook}: shadow log failed: ${err && err.message}\n`);
  }
}

module.exports = {
  envKeyFor,
  normalizeMode,
  resolveMode,
  recordWouldBlock,
};
