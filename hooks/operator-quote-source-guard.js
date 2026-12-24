#!/usr/bin/env node
/**
 * operator-quote-source-guard — PreToolUse (mcp__fleet__send|reply|dispatch|task_comment). Default-on. Reminder only.
 *
 * A message that quotes or paraphrases the operator ("操作員原話", "操作員說", "operator said", or an operator
 * line inside quotation marks) should carry its source in the same message: a fleet message id (26-char id),
 * a decision answer id (d- + 8 hex), or the words "操作員在本席親口說 <UTC time>". Failure it used to prevent: a model
 * invents an operator quote, a peer relays it, and the operator is told something they never said
 * (gpu-lead 11-29, "對調好了，等會開機"). A bare mention of 操作員 without a quote does not trigger.
 * PreToolUse allows the send and adds one additionalContext line (the existing HOW) telling the sender to
 * attach a source on the next message. It never sets permissionDecision, so a sibling deny still wins when
 * post-tool-chain merges additionalContext. Stop has no allow-plus-reminder channel, so this hook emits
 * nothing on Stop and is not a stop-aggregator member.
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

function decide(input) {
  if (String(process.env.AUTOPILOT_OPERATOR_QUOTE_SOURCE_GUARD || '').toLowerCase() === 'off') return null;
  // Stop has no shared allow-and-remind output. Emit nothing; the aggregator no longer runs this hook.
  if (input.hook_event_name === 'Stop') return null;
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const text = [ti.content, ti.task, ti.text].filter((s) => typeof s === 'string').join('\n');
  if (!needsSource(text)) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: `這則訊息轉述操作員的話但沒附來源。下一則訊息補上來源。${HOW}`,
    },
  };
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
