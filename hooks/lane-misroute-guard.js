#!/usr/bin/env node
/**
 * lane-misroute-guard — UserPromptSubmit (default-on, advisory)
 *
 * A fleet dispatch arrives as a `<channel ... kind="dispatch">` block in the
 * prompt. When references/lane-ownership.json says the task belongs to another
 * lane (scripts/lane-ownership.js, the same table the PM dispatch hook reads),
 * inject one line telling the seat to reply `misroute` with the owner and not
 * start. The seat's own lane is AUTOPILOT_LANE, else the basename of the
 * git toplevel of cwd without a `-dev` suffix. A pure factual question (ends
 * with ?/？ and has no work-request wording) is not a dispatch of work: skipped.
 *
 * Off: AUTOPILOT_LANE_MISROUTE_GUARD=off. Fail-open: any error exits 0, no stdout.
 */
'use strict';
require('./_shared/hook-log.js').armStats('lane-misroute-guard', module);

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { load, check } = require('../scripts/lane-ownership.js');
const optIn = require('./_shared/opt-in.js');

const BLOCK_RE = /<channel\b[^>]*\bkind="dispatch"[^>]*>([\s\S]*?)<\/channel>/g;

function ownLane(cwd) {
  if (process.env.AUTOPILOT_LANE) return process.env.AUTOPILOT_LANE;
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return path.basename(r.stdout.trim()).replace(/-dev$/, '');
}

// Both required: ends with ?/？, and no work-request wording. Unsure means flag.
function isPureFactualQuestion(body) {
  const text = String(body).trim();
  if (!/[?？]$/.test(text)) return false;
  if (/請|幫|麻煩/.test(text.replace(/請問|請回答|請告訴|請確認/g, ''))) return false;
  if (/能不能|能否|可不可以|可否|好嗎|好不好|行嗎/.test(text)) return false;
  if (/可以[^?？]{0,40}(?:修|改|實作|新增|處理|做|寫|加)[^?？]{0,12}[嗎吗]/.test(text)) return false;
  if (/修一下|改成|實作|新增|處理一下/.test(text)) return false;
  return !/\b(?:please|can you|could you|fix|implement|add)\b/i.test(text);
}

function misroutes(prompt, lane, table) {
  const out = [];
  for (const m of prompt.matchAll(BLOCK_RE)) {
    if (isPureFactualQuestion(m[1])) continue;
    const r = check(table, lane, m[1]);
    if (r.verdict === 'misroute') out.push(r);
  }
  return out;
}

function main() {
  if (process.env.AUTOPILOT_LANE_MISROUTE_GUARD === 'off') return;
  if (!optIn.isEnabled('lane-misroute-guard')) return;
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
