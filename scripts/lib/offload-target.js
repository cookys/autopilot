#!/usr/bin/env node
'use strict';

/**
 * offload-target.js — resolves the dispatch offload target seat
 * (plan project/plans/2026-12-20-ctl-dispatch-offload.md §4 P1): the full
 * build-host dispatch-lane seat address (`ns/courier/member`) a dispatch run
 * can be offloaded to. P2 wires it into dispatch-hetero.sh; P1 ships this
 * resolver with no caller.
 *
 * Source order (env-precedence pattern of gate_prune.owner_seats):
 *   1. env FLEET_TRAIN_BUILD_HOST, when set to a non-empty value
 *   2. the operator config (scripts/lib/config-path.js: $AUTOPILOT_CONFIG_FILE
 *      when set, else <home>/.autopilot/config.json), key dispatch.train_build_host
 *   3. neither set → null (no offload target; the dispatch stays local)
 *
 * A host declares the role in its own env / its own operator config — never in
 * the repo, and only the control host should set it. No hostname is read or
 * compared here (engine_exclude precedent: the declaration is per-host, the
 * code is host-agnostic).
 *
 * A set value must be a full seat address `ns/courier/member`: exactly three
 * segments, each in the seat-addr.js segment shape. A set-but-malformed value
 * is a HARD ERROR (resolveTarget throws OffloadTargetError; the CLI exits 2)
 * and is never treated as unset (engine_exclude precedent: malformed = hard
 * error, never silently ignored) — a typo must not silently keep dispatches
 * on a full disk. A missing file, a missing key, a null or an empty value
 * means "not set". A config file that exists but cannot be parsed, or a
 * `dispatch` of the wrong shape, is a hard error, as in engine-exclude.js.
 *
 * Usage:
 *   node scripts/lib/offload-target.js
 *       prints one JSON object to stdout:
 *         { "target": "ns/courier/member" | null, "source": "env" | "config" | null }
 *       Exit 0, or 2 on a set-but-malformed value (message on stderr).
 *
 * Node >= 20.10, built-ins only. Test: scripts/lib/offload-target.test.js.
 */

const fs = require('fs');
const { configPath } = require('./config-path.js');

const ENV_NAME = 'FLEET_TRAIN_BUILD_HOST';
const CFG_KEY = 'dispatch.train_build_host';
// Same segment shape as scripts/lib/seat-addr.js SEG_RE: a full ns/courier/member address.
const SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

class OffloadTargetError extends Error {
  constructor(msg) { super(msg); this.name = 'OffloadTargetError'; }
}

/** True when v is a full seat address: exactly three `ns/courier/member` segments. */
function isValidSeatAddress(v) {
  if (typeof v !== 'string') return false;
  const parts = v.split('/');
  return parts.length === 3 && parts.every((x) => SEG_RE.test(x));
}

function malformed(where, raw) {
  return new OffloadTargetError(
    `${where}=${JSON.stringify(raw)} is not a full seat address ns/courier/member (exactly three segments); `
    + 'fix it or unset it — a set-but-malformed target is a hard error, never treated as unset');
}

/** The dispatch.train_build_host value from the operator config; undefined when not set.
 *  Hard errors (throws) on an unreadable/corrupt file or a wrong `dispatch` shape. */
function readConfigValue(opts = {}) {
  const env = opts.env || process.env;
  const file = configPath({ env, home: opts.home });
  if (!fs.existsSync(file)) return undefined;
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new OffloadTargetError(`operator config unreadable at ${file}: ${err.message}`);
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new OffloadTargetError(`operator config at ${file} must be a JSON object`);
  }
  if (cfg.dispatch === undefined) return undefined;
  if (!cfg.dispatch || typeof cfg.dispatch !== 'object' || Array.isArray(cfg.dispatch)) {
    throw new OffloadTargetError(`operator config ${file}: "dispatch" must be an object`);
  }
  return cfg.dispatch.train_build_host;
}

/** { target: <address>|null, source: "env"|"config"|null } — env wins over config;
 *  neither set → { target: null, source: null }; set but malformed → throws. */
function resolveTarget(opts = {}) {
  const env = opts.env || process.env;
  const ev = env[ENV_NAME];
  if (ev !== undefined && String(ev).trim() !== '') {
    const v = String(ev).trim();
    if (!isValidSeatAddress(v)) throw malformed(ENV_NAME, ev);
    return { target: v, source: 'env' };
  }
  const cv = readConfigValue(opts);
  if (cv === undefined || cv === null || String(cv).trim() === '') return { target: null, source: null };
  const v = String(cv).trim();
  if (!isValidSeatAddress(v)) throw malformed(CFG_KEY, cv);
  return { target: v, source: 'config' };
}

function main() {
  try {
    process.stdout.write(`${JSON.stringify(resolveTarget())}\n`);
  } catch (err) {
    process.stderr.write(`offload-target: ${err.message}\n`);
    process.exit(2);
  }
}

if (require.main === module) main();
module.exports = { resolveTarget, isValidSeatAddress, OffloadTargetError, ENV_NAME, CFG_KEY };
