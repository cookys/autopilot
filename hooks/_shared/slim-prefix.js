'use strict';

// Canary switch for a byte-stable SessionStart prefix (Fleet-Task 01M95KRS7CPA5ZCNX0QA25M59E).
// Off by default. On (AUTOPILOT_SLIM_PREFIX=1, or slim_prefix:true in ~/.autopilot/config.json) it applies to
// MEMBER seats only: resolveFleetSeat gives 'other' for a seat that is neither pm nor lead; '' (unknown) stays off.
// The volatile SessionStart blocks are parked in a one-shot file and delivered by advisory-relay on the first prompt.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { configPath } = require('../../scripts/lib/config-path.js');
const { userRuntimeBase, ensurePrivateDir } = require('../../scripts/lib/runtime-paths.js');

function switchOn(homeDir) {
  const env = process.env.AUTOPILOT_SLIM_PREFIX;
  if (env === '1') return true;
  if (env === '0') return false;
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath({ home: homeDir || os.homedir() }), 'utf8'));
    return !!cfg && cfg.slim_prefix === true;
  } catch {
    return false;
  }
}

function slimPrefixActive(payload, homeDir) {
  if (!switchOn(homeDir)) return false;
  try { return require('./fleet-seat.js').resolveFleetSeat(payload || {}) === 'other'; } catch { return false; }
}

function parkFile(sessionId) {
  const ensured = ensurePrivateDir(path.join(userRuntimeBase(process.env), 'slim-prefix'));
  if (!ensured.ok) return null;
  return path.join(ensured.path, `${String(sessionId || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_')}.txt`);
}

// SessionStart side: park the moved blocks (replaces any earlier unread parking of this session).
function parkVolatile(sessionId, text) {
  const f = parkFile(sessionId);
  if (!f) return false;
  try {
    if (text) fs.writeFileSync(f, text, { mode: 0o600 });
    else fs.rmSync(f, { force: true });
    return true;
  } catch { return false; }
}

// UserPromptSubmit side: deliver once. The file is removed before the text is returned.
function takeVolatile(sessionId) {
  const f = parkFile(sessionId);
  if (!f) return '';
  try {
    const t = fs.readFileSync(f, 'utf8');
    fs.rmSync(f, { force: true });
    return t.replace(/^\s+/, '');
  } catch { return ''; }
}

module.exports = { slimPrefixActive, parkVolatile, takeVolatile };
