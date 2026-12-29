#!/usr/bin/env node
'use strict';

/**
 * wake-turns-report.js — count decision-free wake turns of one seat from its own hook logs
 * (never transcripts). Prints one JSON object.
 *
 *   stop_hook_turns   Stop turns a hook blocked: stop-aggregator-audit.jsonl verdict=block,
 *                     guard-stats.jsonl result=block of Stop-only hooks, wake-log.jsonl kind=stop_block.
 *   notice_turns      turns that carried an injected notice: guard-stats.jsonl result=warn of
 *                     UserPromptSubmit-only hooks, patrol-notices.jsonl rows, wake-log.jsonl kind=notice.
 *   digested_*        wake-log rows the digest absorbed (kind=digested_stop / digested_notice): the saving.
 *
 * Usage: wake-turns-report.js [--seat <label>] [--window <days>=7] [--state-dir <dir>] [--now <ISO>]
 * State dir default: ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot (same place hook-log.js writes).
 * Read-only; a missing log counts 0 and is listed under `missing`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

// Hooks registered on one event only (hooks/hooks.json), so a guard-stats row (no event field) maps to one event.
const STOP_ONLY = new Set(['decision-unbound-stop', 'unmerged-ship-advisory', 'dirty-protected-paths', 'pm-resume-stop', 'pm-backlog-stop-gate', 'pm-p0-stop-gate']);
const NOTICE_ONLY = new Set(['advisory-relay', 'past-reference-recall', 'session-mode-refresh', 'pm-intake-a']);

function parseArgs(argv, env) {
  const o = { seat: env.FLEET_SEAT || os.hostname(), windowDays: 7, stateDir: null, now: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seat') o.seat = argv[++i];
    else if (a === '--window') o.windowDays = Number(argv[++i]);
    else if (a === '--state-dir') o.stateDir = argv[++i];
    else if (a === '--now') o.now = argv[++i];
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!(o.windowDays > 0)) throw new Error('--window must be a positive number of days');
  if (!o.stateDir) {
    const state = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state');
    o.stateDir = path.join(state, 'autopilot');
  }
  return o;
}

async function eachRow(file, fn) {
  if (!fs.existsSync(file)) return false;
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; } // torn line
    if (r && typeof r === 'object') fn(r);
  }
  return true;
}

async function measure({ seat, windowDays, stateDir, now }) {
  const to = now ? new Date(now) : new Date();
  const from = new Date(to.getTime() - windowDays * 86400000);
  const inWin = (t) => { const ms = Date.parse(t); return ms >= from.getTime() && ms <= to.getTime(); };
  const out = {
    schema: 'autopilot.wake-turns/1', seat, window_days: windowDays, from: from.toISOString(), to: to.toISOString(),
    stop_hook_turns: 0, notice_turns: 0, digested_stop: 0, digested_notice: 0, sources: {}, missing: [],
  };
  const src = (name, key) => { out.sources[`${name}:${key}`] = (out.sources[`${name}:${key}`] || 0) + 1; };
  const run = async (name, fn) => {
    if (!(await eachRow(path.join(stateDir, name), fn))) out.missing.push(name);
  };
  await run('stop-aggregator-audit.jsonl', (r) => {
    if (r.verdict === 'block' && inWin(r.at)) { out.stop_hook_turns++; src('stop-aggregator-audit', 'block'); }
  });
  await run('guard-stats.jsonl', (r) => {
    if (r.kind === 'proc') return; // a process measurement, not a guard run
    if (!inWin(r.at)) return;
    if (r.result === 'block' && STOP_ONLY.has(r.hook)) { out.stop_hook_turns++; src('guard-stats', `${r.hook}:block`); }
    else if (r.result === 'warn' && NOTICE_ONLY.has(r.hook)) { out.notice_turns++; src('guard-stats', `${r.hook}:warn`); }
  });
  await run('patrol-notices.jsonl', (r) => {
    if (!inWin(r.ts || r.at)) return;
    if (r.seat && seat && r.seat !== seat) return;
    out.notice_turns++; src('patrol-notices', r.kind || 'notice');
  });
  await run('wake-log.jsonl', (r) => {
    if (!inWin(r.at)) return;
    if (r.kind === 'stop_block') { out.stop_hook_turns++; src('wake-log', 'stop_block'); }
    else if (r.kind === 'notice') { out.notice_turns++; src('wake-log', 'notice'); }
    else if (r.kind === 'digested_stop') out.digested_stop++;
    else if (r.kind === 'digested_notice') out.digested_notice++;
  });
  return out;
}

async function main() {
  const o = parseArgs(process.argv.slice(2), process.env);
  if (o.help) {
    process.stdout.write('Usage: wake-turns-report.js [--seat <label>] [--window <days>=7] [--state-dir <dir>] [--now <ISO>]\n');
    return;
  }
  process.stdout.write(`${JSON.stringify(await measure(o), null, 2)}\n`);
}

module.exports = { measure, parseArgs, STOP_ONLY, NOTICE_ONLY };

if (require.main === module) main().catch((e) => { process.stderr.write(`${e.message}\n`); process.exit(1); });
