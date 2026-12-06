#!/usr/bin/env node
/**
 * operator-quote-source-guard — PreToolUse (mcp__fleet__send|reply|dispatch|task_comment) and Stop (PM seat). Default-on.
 *
 * A message that quotes or paraphrases the operator ("操作員原話", "操作員說", "operator said", or an operator
 * line inside quotation marks) must carry its source in the same message: a fleet message id (26-char id),
 * a decision answer id (d- + 8 hex), or the words "操作員在本席親口說 <UTC time>". Failure it prevents: a model
 * invents an operator quote, a peer relays it, and the operator is told something they never said
 * (gpu-lead 11-29, "對調好了，等會開機"). A bare mention of 操作員 without a quote does not trigger.
 * PreToolUse denies with how to fix. Stop (only on the PM seat, hooks/_shared/pm-console.js) blocks the
 * last assistant reply the same way.
 *
 * Off: AUTOPILOT_OPERATOR_QUOTE_SOURCE_GUARD=off. Fail-open: any error exits 0, no stdout.
 */
'use strict';
require('./_shared/hook-log.js').armStats('operator-quote-source-guard', module);

const fs = require('fs');

const QUOTE_OPEN = '[「『"“]';
const TRIGGER_RE = new RegExp(
  '操作員(?:本人|本席)?(?:親口)?(?:原話|說|表示|回覆|答)|operator\\s+(?:said|says|replied|told)|操作員[^\\n「『"“]{0,12}[：:]\\s*' + QUOTE_OPEN,
  'i',
);
const SOURCE_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b|\bd-[0-9a-f]{8}\b|操作員在本席親口說\s*\S+/;

const HOW = '補法：同一則訊息附來源之一：fleet message id（26 碼）、決定卡 answer id（d-xxxxxxxx 或 01M…）、或寫「操作員在本席親口說 <UTC 時間>」。沒有來源就不要把話說成操作員說的。';

function needsSource(text) {
  return typeof text === 'string' && TRIGGER_RE.test(text) && !SOURCE_RE.test(text);
}

function lastAssistantText(transcriptPath) {
  let raw;
  try { raw = require('./transcript-reader-lib.js').readTranscriptTail(transcriptPath); } catch { return ''; }
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].trim()) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    const role = e && (e.type || (e.message && e.message.role));
    if (role === 'user') return '';
    if (role !== 'assistant') continue;
    const c = e.message && e.message.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  }
  return '';
}

function decide(input) {
  if (String(process.env.AUTOPILOT_OPERATOR_QUOTE_SOURCE_GUARD || '').toLowerCase() === 'off') return null;
  if (input.hook_event_name === 'Stop') {
    if (input.stop_hook_active) return null;
    if (!require('./_shared/pm-console').isPmConsole(input)) return null;
    const text = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : lastAssistantText(input.transcript_path);
    return needsSource(text) ? { decision: 'block', reason: `回覆轉述了操作員的話但沒附來源。${HOW}` } : null;
  }
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const text = [ti.content, ti.task, ti.text].filter((s) => typeof s === 'string').join('\n');
  if (!needsSource(text)) return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `這則訊息轉述操作員的話但沒附來源（模型自己編出的「操作員原話」曾害操作員被告知錯誤狀態）。${HOW}` } };
}

function main() {
  try {
    const out = decide(JSON.parse(fs.readFileSync(0, 'utf8')));
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    process.stderr.write(`operator-quote-source-guard: fail-open: ${err && err.message}\n`);
  }
}

if (require.main === module) main();
module.exports = { decide, needsSource };
