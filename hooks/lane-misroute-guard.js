#!/usr/bin/env node
/**
 * lane-misroute-guard — UserPromptSubmit (default-on, advisory)
 *
 * A fleet dispatch arrives as a `<channel ... kind="dispatch">` block in the
 * prompt. When references/lane-ownership.json says the task belongs to another
 * lane (scripts/lane-ownership.js, the same table the PM dispatch hook reads),
 * inject one line telling the seat to reply `misroute` with the owner and not
 * start. The seat's own lane is AUTOPILOT_LANE, else the basename of the
 * git toplevel of cwd without a `-dev` suffix.
 *
 * Off: AUTOPILOT_LANE_MISROUTE_GUARD=off. Fail-open: any error exits 0, no stdout.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { load, check } = require('../scripts/lane-ownership.js');

const BLOCK_RE = /<channel\b[^>]*\bkind="dispatch"[^>]*>([\s\S]*?)<\/channel>/g;

function ownLane(cwd) {
  if (process.env.AUTOPILOT_LANE) return process.env.AUTOPILOT_LANE;
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return path.basename(r.stdout.trim()).replace(/-dev$/, '');
}

function misroutes(prompt, lane, table) {
  const out = [];
  for (const m of prompt.matchAll(BLOCK_RE)) {
    const r = check(table, lane, m[1]);
    if (r.verdict === 'misroute') out.push(r);
  }
  return out;
}

function main() {
  if (process.env.AUTOPILOT_LANE_MISROUTE_GUARD === 'off') return;
  const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  if (!prompt.includes('kind="dispatch"')) return;
  const lane = ownLane(input.cwd || process.cwd());
  const table = load();
  if (!lane || !table.lanes.some((l) => l.lane === lane)) return;
  const bad = misroutes(prompt, lane, table);
  if (bad.length === 0) return;
  const line = `所有權表（references/lane-ownership.json）判定這張派單歸 ${bad[0].owner}（${bad[0].member}），不歸 ${lane}：不要動手，回 misroute 並說明該給誰。`;
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: line } })}\n`);
}

if (require.main === module) {
  try { main(); } catch { /* fail-open */ }
}
module.exports = { misroutes, ownLane };
