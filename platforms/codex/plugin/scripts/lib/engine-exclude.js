#!/usr/bin/env node
'use strict';

/**
 * engine-exclude.js — operator engine exclusion list for scripts/resolve-dispatch.sh
 * (fleet 01M9ER5TETG3R0VNB13BFCKD5Q: a build host without a usable engine must not
 * waste a dispatch attempt on it — every resolve first tried kimi, failed, then moved
 * to the next candidate).
 *
 * Source: the operator config (scripts/lib/config-path.js: $AUTOPILOT_CONFIG_FILE when
 * set, else <home>/.autopilot/config.json), key `dispatch.engine_exclude` — an array of
 * engine entries. A missing file or missing key means NO exclusions: the default excludes
 * nothing. A file that exists but cannot be parsed, a `dispatch` of the wrong shape, or an
 * entry that is not a non-empty token (^[A-Za-z0-9._/-]+$) is a hard error (exit 2):
 * silently ignoring a broken list would revive the retired engine, which is the failure
 * this list exists to prevent (same rationale as topology.exclude_seats in
 * resolve-dispatch-topology.js).
 *
 * An entry matches a seat (all comparisons case-insensitive) when it equals the seat's
 * runner, engine or endpoint, or equals its model, or matches the model on a boundary:
 * the model's first `/`-segment equals the entry, or the model starts with the entry
 * followed by `-` or `/`. So `kimi` retires `kimi`, `kimi-for-coding`, `kimi-code/k3`,
 * `kimi-code-k3` and runner/engine `kimi`, while `qwen` never retires `qwen4-35b-a3b`
 * (the boundary is `-` or `/`, never a mid-token prefix). Only the seat's own fields are
 * matched; a seat's `fallback` sub-object is never filtered.
 *
 * resolve-dispatch.sh applies the list to its auto paths (project override rows, pool and
 * load routes, table and tree defaults). Explicit `--engine`, the local-first probe and
 * `--role trio` are NOT filtered. A host excludes engines by writing its own operator
 * config — never by editing this file or the repo table (the list is per-host, the code
 * is host-agnostic; no hostname is ever compared here).
 *
 * Usage:
 *   node scripts/lib/engine-exclude.js list
 *       one entry per line; empty output = no exclusions. Exit 0, or 2 on a bad list.
 *   node scripts/lib/engine-exclude.js check (--model <m> [--runner <r>] [--engine <e>]
 *       [--endpoint <ep>] | --json <seat-json>)
 *       exit 0 when the seat matches an exclusion, 1 when it does not, 2 on bad
 *       config/input. `--json` reads model/runner/engine/endpoint from the seat object.
 *
 * Node >= 20.10, built-ins only. Test: scripts/resolve-dispatch-engine-exclude.test.js.
 */

const fs = require('fs');
const { configPath } = require('./config-path.js');

const ENTRY_RE = /^[A-Za-z0-9._/-]+$/;

function die(msg) {
  process.stderr.write(`engine-exclude: ${msg}\n`);
  process.exit(2);
}

function loadExclusions() {
  const file = configPath();
  if (!fs.existsSync(file)) return [];
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    die(`operator config unreadable at ${file}: ${err.message}`);
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    die(`operator config at ${file} must be a JSON object`);
  }
  if (cfg.dispatch === undefined) return [];
  if (!cfg.dispatch || typeof cfg.dispatch !== 'object' || Array.isArray(cfg.dispatch)) {
    die(`operator config ${file}: "dispatch" must be an object`);
  }
  const list = cfg.dispatch.engine_exclude;
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || !ENTRY_RE.test(x))) {
    die(`operator config ${file}: "dispatch.engine_exclude" must be an array of non-empty tokens matching ${ENTRY_RE}`);
  }
  return list;
}

function matches(entryLower, seat) {
  const model = String(seat.model || '').toLowerCase();
  if (entryLower === String(seat.runner || '').toLowerCase()
    || entryLower === String(seat.engine || '').toLowerCase()
    || entryLower === String(seat.endpoint || '').toLowerCase()
    || entryLower === model) return true;
  if (!model) return false;
  const firstSegment = model.split('/')[0];
  if (entryLower === firstSegment) return true;
  return model.startsWith(`${entryLower}-`) || model.startsWith(`${entryLower}/`);
}

function seatFromArgs(rest) {
  const arg = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  if (rest[0] === '--json') {
    const raw = arg('--json');
    if (raw === undefined) die('check --json requires a seat JSON argument');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      die(`check --json: unreadable seat JSON: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      die('check --json: seat must be a JSON object');
    }
    return parsed;
  }
  const seat = {
    model: arg('--model') || '',
    runner: arg('--runner') || '',
    engine: arg('--engine') || '',
    endpoint: arg('--endpoint') || '',
  };
  if (!seat.model && !seat.runner && !seat.engine && !seat.endpoint) {
    die('check requires --model <m> / --runner <r> / --engine <e> / --endpoint <ep> or --json <seat-json>');
  }
  return seat;
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const exclusions = loadExclusions();
  if (cmd === 'list') {
    if (exclusions.length) process.stdout.write(exclusions.join('\n') + '\n');
    process.exit(0);
  }
  if (cmd === 'check') {
    const seat = seatFromArgs(rest);
    const hit = exclusions.some((e) => matches(e.toLowerCase(), seat));
    process.exit(hit ? 0 : 1);
  }
  die('usage: engine-exclude.js list | check (--model <m> [--runner <r>] [--engine <e>] [--endpoint <ep>] | --json <seat-json>)');
}

if (require.main === module) main();
module.exports = { loadExclusions, matches, ENTRY_RE };