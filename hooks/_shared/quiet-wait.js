'use strict';

/**
 * hooks/_shared/quiet-wait.js — shared decision for "a subagent stopped only because it is
 * waiting on its own background work".
 *
 * When a subagent halts while its own background work is still running, the harness delivers
 * the stop to the main line as a UserPromptSubmit whose `prompt` is exactly one (or more)
 * `<task-notification>` block of this shape, tag order fixed:
 *
 *   <task-notification>
 *   <task-id>aa46d10b7632f2f82</task-id>
 *   <tool-use-id>tu1</tool-use-id>            (may be absent)
 *   <output-file>/tmp/claude-<uid>/x/y/tasks/aa46d10b7632f2f82.output</output-file>
 *   <status>completed</status>
 *   <summary>Agent "kid job0" is waiting on its own background work</summary>
 *   <note>... fixed harness sentence ...</note>
 *   <result>[等待] 背景工作還在跑</result>     (may span lines)
 *   <usage><subagent_tokens>15</subagent_tokens><tool_uses>1</tool_uses><duration_ms>99</duration_ms></usage>
 *   (may be absent)
 *   </task-notification>
 *
 * parseWaitPrompt(prompt) returns [{taskId, agent, result}, ...] only when the ENTIRE trimmed
 * prompt is exactly such blocks (whitespace-only between blocks, nothing before, nothing after —
 * not even a user-typed suffix or a <channel ...> message), every block has status `completed`
 * and the pinned summary, and the trimmed <result> of every block (a) starts with `[等待]` or is
 * exactly a "no new news" sentence, (b) contains no `[要處理]` and no word naming trouble or a request, (c) contains none of the strings
 * `<task-notification`, `</task-notification`, `</result>` (smuggled tags would let a hostile or
 * mis-framed result break out of the block grammar), and (d) is at most 1500 characters. Any
 * violation returns null — matching only a prefix and letting trailing text through is a bug,
 * not a pass.
 *
 * willHold(payload) returns that array only when ALL of the following hold (any exception →
 * null, so a broken seat lookup can never hold the main line):
 *   1. the knob is not off:          process.env.AUTOPILOT_QUIET_WAIT !== 'off'
 *   2. interactive CLI only:         process.env.CLAUDE_CODE_ENTRYPOINT === 'cli'
 *      (a one-shot `claude -p` must never be blocked: the block would swallow its last answer)
 *   3. payload is an object, has no agent_id, and session_id is a non-empty string
 *   4. parseWaitPrompt(payload.prompt) is non-null
 *   5. the seat resolves to 'lead' or 'other'. 'pm' (the PM seat has its own hook) and ''
 *      (seat unknown) never hold. This step runs LAST because it may start a child process
 *      (`fleet whoami`): an ordinary prompt must never pay for it.
 */

const RESULT_MAX_CHARS = 1500;
// The whole trimmed result must be exactly a "no new news" sentence when it does not start with [等待].
const NO_NEWS_RE = /^(目前|暫時)?(沒有|無)(任何)?新(的)?(事|事項|進展|變化|內容)[。.]?$/;

// One block, anchored sticky at position 0. Lines are \n-separated (the harness writes \n);
// anything else — blank lines, \r, reordered or renamed tags, extra text — fails to match and
// the prompt is not a wait notification.
const BLOCK_RE = new RegExp(
  '<task-notification>\\n' +
  '<task-id>([^<\\n]+)</task-id>\\n' +
  '(?:<tool-use-id>[^<\\n]*</tool-use-id>\\n)?' +
  '<output-file>([^<\\n]*)</output-file>\\n' +
  '<status>completed</status>\\n' +
  '<summary>Agent "([^"\\n]*)" is waiting on its own background work</summary>\\n' +
  '<note>((?:(?!</note>)[\\s\\S])*)</note>\\n' +
  '<result>([\\s\\S]*?)</result>' +
  '(?:\\n<usage>(?:<[a-z0-9_-]+>[^<\\n]*</[a-z0-9_-]+>|\\s)*</usage>)?' +
  '\\n</task-notification>',
  'y'
);

// A wait report that also names trouble or asks for something is news: it goes through.
// Broad on purpose: a false match costs one extra wake-up, a miss delays news by up to 60 minutes.
const TROUBLE_RE = /失敗|錯誤|出錯|報錯|異常|中斷|麻煩|協助|逾時|卡住|擋住|被拒|請|需要|已完成|交件|審核|決定|確認|問題|\b(?:fail|error|blocked|denied|timed out)/i;

function resultAcceptable(raw) {
  const result = String(raw).trim();
  if (result.length === 0) return false;
  if (result.length > RESULT_MAX_CHARS) return false;
  if (result.includes('[要處理]') || TROUBLE_RE.test(result)) return false;
  if (result.includes('<task-notification') || result.includes('</task-notification') || result.includes('</result>')) return false;
  return result.startsWith('[等待]') || NO_NEWS_RE.test(result);
}

function parseWaitPrompt(prompt) {
  if (typeof prompt !== 'string') return null;
  const s = prompt.trim();
  if (s === '') return null;
  const blocks = [];
  let rest = s;
  for (;;) {
    BLOCK_RE.lastIndex = 0;
    const m = BLOCK_RE.exec(rest);
    if (!m) return null;
    const [, taskId, , agent, , result] = m;
    if (!resultAcceptable(result)) return null;
    blocks.push({ taskId, agent, result: result.trim() });
    rest = rest.slice(m[0].length);
    if (rest === '') break;
    // Between blocks: whitespace only. (s was trimmed, so the last block ends the string.)
    const ws = /^\s+/.exec(rest);
    if (!ws) return null;
    rest = rest.slice(ws[0].length);
    if (rest === '') return null;
  }
  return blocks;
}

function willHold(payload) {
  try {
    if (process.env.AUTOPILOT_QUIET_WAIT === 'off') return null;
    if (process.env.CLAUDE_CODE_ENTRYPOINT !== 'cli') return null;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (payload.agent_id) return null;
    if (typeof payload.session_id !== 'string' || payload.session_id === '') return null;
    const blocks = parseWaitPrompt(payload.prompt);
    if (!blocks) return null;
    const seat = require('./fleet-seat.js').resolveFleetSeat(payload);
    if (seat !== 'lead' && seat !== 'other') return null;
    return blocks;
  } catch {
    return null;
  }
}

module.exports = { parseWaitPrompt, willHold, RESULT_MAX_CHARS, NO_NEWS_RE };
