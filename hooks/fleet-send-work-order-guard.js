#!/usr/bin/env node
/**
 * fleet-send-work-order-guard — PreToolUse, matcher mcp__fleet__send (and
 * mcp__fleet__dispatch for PM plan-first guard).
 *
 * mcp__fleet__send, mcp__fleet__dispatch and mcp__fleet__task_comment: each real
 * ~/.claude path (`~/`, `$HOME/`, `/home/<user>/`, `/Users/<user>/`) is judged alone.
 * A path under `.claude/projects/` is allowed. Any other occurrence is allowed only
 * when its clause (split on 。；; newline and a sentence-ending `.`), within 12
 * characters before the path, contains a negator (不讀 / do not read / never / …),
 * or the clause is a positive non-request mention (the guard, a rule, a changelog,
 * or the sender's own act) and the whole message does not ask the receiver to read
 * the path. A bare path, a list item, a command, or anything ambiguous is denied.
 * Reading the real ~/.claude needs the operator's card.
 *
 * mcp__fleet__dispatch (opt-in stem `pm-dispatch-plan-guard`, gated by
 * _shared/pm-console.js):
 *   Every PM dispatch must declare Size (XS|S|M|L|XL); Size M/L/XL must carry
 *   `Plan: <path>@<sha>` or `Plan: plan-first`.
 *
 * The former work-order send/reply rules and the courier-wake reply rule were
 * deleted (mostly false blocks, pure cost; PM ruling 2026-12-19).
 *
 * Fail-open: any error -> one stderr line, exit 0, no stdout.
 */
'use strict';
require('./_shared/hook-log.js').armStats('fleet-send-work-order-guard', module);

const fs = require('fs');
const { isEnabled } = require('./_shared/opt-in');
const { isPmConsole } = require('./_shared/pm-console');
const { parse: parseWorkOrder, isMPlus } = require('../scripts/lib/work-order-plan');
const { gateHint } = require('./lib/gate-hint.js');
const { record, callFields } = require('./_shared/hook-log');

const CLAUDE_HOME_RE = /(?:~\/|\$HOME\/|\/home\/[^/\s]+\/|\/Users\/[^/\s]+\/)\.claude(?![\w-])(?!\/projects(?:\/|$))/;
const CLAUDE_NEGATOR_RE = /不需要讀|不必讀|不要讀|不用讀|不能讀|禁止讀|別讀|勿讀|不碰|不讀|never read|do not read|don't read|must not read|do not touch|never/i;
const CLAUDE_PATH_DENY = '這則訊息要對方讀真實的 ~/.claude。讀取真實 ~/.claude 需要操作員本人的卡。請改請該席用自己被允許的讀取方式提供資料，或拿掉這一步。' + gateHint('改請該席用自己被允許的讀取方式提供資料，或拿掉讀 ~/.claude 這一步', 'hooks/README.md');
const DISPATCH_OPT_IN = 'pm-dispatch-plan-guard';
const VALID_DISPATCH_SIZES = new Set(['XS', 'S', 'M', 'L', 'XL']);
const DISPATCH_SIZE_DENY_REASON = '每張派工都要帶 Size（XS|S|M|L|XL），請補上' + gateHint('在工單補 Size: XS|S|M|L|XL 再派', 'hooks/README.md');
const DISPATCH_SIZE_MISMATCH_DENY_REASON = '結構化 size 與內文 Size: 不一致，兩處須為相同值' + gateHint('將結構化 size 與內文 Size: 兩處改成同一個值再派', 'hooks/README.md');
const DISPATCH_PLAN_DENY_REASON = '工單 Size M 以上要帶「Plan: 路徑@sha」或「Plan: plan-first」' + gateHint('Size M 以上的工單補 Plan: 路徑@sha 或 Plan: plan-first 再派', 'hooks/README.md');
const DISPATCH_LEGACY_PLAN_DENY_REASON = '舊寫法 `.md@sha` 已退役，請改 `Plan: <路徑>@<sha>`' + gateHint('將舊寫法 `.md@sha` 改成 `Plan: <路徑>@<sha>` 表頭再派', 'hooks/README.md');

function preToolDeny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

const DISPATCH_PLAN_HINT = '若 Size 為 M 以上，同時補 Plan: <路徑>@<sha> 或 Plan: plan-first';

function combineReasons(reasons) {
  if (!reasons || reasons.length === 0) return null;
  if (reasons.length === 1) return reasons[0];
  return `${reasons.length} 個問題一次列齊，全部修好再送：\n${reasons.map((r, i) => `${i + 1}. ${r}`).join('\n')}`;
}

function decideDispatch(input) {
  if (!isEnabled(DISPATCH_OPT_IN)) return null;
  if (!isPmConsole(input)) return null;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const reasons = [];
  const pushSize = () => {
    if (!reasons.includes(DISPATCH_SIZE_DENY_REASON)) reasons.push(DISPATCH_SIZE_DENY_REASON);
  };
  const hasStructuredSize = toolInput.size !== undefined && toolInput.size !== null && toolInput.size !== '';
  const structuredInvalid = hasStructuredSize && !VALID_DISPATCH_SIZES.has(toolInput.size);
  if (structuredInvalid) pushSize();
  const structuredSize = hasStructuredSize && !structuredInvalid ? toolInput.size : null;
  const parsed = parseWorkOrder(toolInput.task);
  if (parsed.size === 'conflict') pushSize();
  if (parsed.size && parsed.size !== 'conflict' && structuredSize && parsed.size !== structuredSize) {
    reasons.push(`結構化 size=${structuredSize} 與內文 Size: ${parsed.size} 不一致。${DISPATCH_SIZE_MISMATCH_DENY_REASON}`);
  }
  const bodySize = parsed.size && parsed.size !== 'conflict' ? parsed.size : null;
  const effectiveSize = bodySize || structuredSize;
  if (!effectiveSize) pushSize();
  if (effectiveSize && isMPlus(effectiveSize)) {
    const planMode = require('./lib/gate-mode.js').gateMode('size-m-plan');
    if (!parsed.plan || parsed.plan.legacy) {
      if (planMode !== 'block') {
        require('./lib/gate-mode.js').recordGate('size-m-plan', parsed.plan && parsed.plan.legacy ? 'legacy plan' : 'missing plan');
      } else if (!parsed.plan) reasons.push(require('./lib/gate-mode.js').withPassLine(DISPATCH_PLAN_DENY_REASON, 'Plan: path/to.md@abcdef1'));
      else reasons.push(require('./lib/gate-mode.js').withPassLine(DISPATCH_LEGACY_PLAN_DENY_REASON, 'Plan: path/to.md@abcdef1'));
    }
  }
  // Plan is unknown only when size is unknown. The hint is not part of the size
  // reason; decide() adds it as its own line only once other problems exist,
  // so a lone size denial stays byte-identical. A legacy plan is not that hint.
  const hint = !effectiveSize && !parsed.plan;
  return { reasons, hint };
}

function clauseStart(text, index) {
  const prefix = text.slice(0, index);
  const boundary = /[。；;\n]|\.(?=\s|$)/g;
  let start = 0;
  let m;
  while ((m = boundary.exec(prefix))) start = m.index + m[0].length;
  return start;
}

function pathOccurrenceNegated(text, index) {
  const clause = text.slice(clauseStart(text, index), index);
  const negator = new RegExp(CLAUDE_NEGATOR_RE.source, 'ig');
  let m;
  while ((m = negator.exec(clause))) {
    if (clause.length - (m.index + m[0].length) <= 12) return true;
  }
  return false;
}

function clauseExtent(text, index) {
  const start = clauseStart(text, index);
  const after = text.slice(index);
  const boundary = /[。；;\n]|\.(?=\s|$)/.exec(after);
  const end = boundary ? index + boundary.index : text.length;
  return text.slice(start, end);
}

// Same-clause frames that state a fact and ask nothing. Absence of a request is not enough.
function clauseIsPureMention(clause) {
  if (/(?:我|本席)(?:這次|這邊|這裡)?(?:並沒有|並未|未曾|不曾|沒有|未)/.test(clause)) return true;
  if (/\bI (?:did not|didn't|have not|haven't|never)\b/i.test(clause)) return true;
  if (/changelog|變更紀錄/i.test(clause)) return true;
  if (/守門/.test(clause) && /擋/.test(clause)) return true;
  if (/只是(?:在)?描述|純提及|引用該規則|沒有要求對方|不要求對方/.test(clause)) return true;
  if (/the guard/i.test(clause) && /\b(?:deny|denies|denied|block|blocks)\b/i.test(clause)) return true;
  if (/這次提交/.test(clause) && /沒有/.test(clause)) return true;
  return false;
}

const CLAUDE_ASK_RE = /請|幫我|幫忙|幫看|幫查|幫讀|勞駕|拜託|麻煩|各席|可否|能不能|是否可以|看一下|看一看|看看|你看|看它|貼給|貼上|附上|列出|列一下|比對|抄給|抄一下|抄(?=\s*(?:~|\$HOME|\/home|\/Users))|回報|是什麼|是啥|裡面的|有哪些|算一下|算\s*sha|\bsha256\b|can you|could you|would you|please\b|send me|show me|look at|[?？]/i;
const CLAUDE_ACCESS_VERB_RE = /讀取|讀一下|讀它|讀這個|打開|開啟|查看|查一下|查閱|看(?=\s*(?:它|這|那|~|\$HOME|\/home|\/Users))|讀(?=\s*(?:它|這|那|~|\$HOME|\/home|\/Users))|查(?=\s*(?:它|這|那|~|\$HOME|\/home|\/Users))|\b(?:cat|ls|grep|egrep|fgrep|rg|head|tail|less|more|sed|awk|wc|stat|file|find|cp|mv|diff|shasum|sha256sum|sha1sum|md5sum|xdg-open|open|bat|nl|od|hexdump|strings|base64|xxd|paste|source|vim|vi|nano|read|show|print|check|hash|copy)\b/gi;

function accessCueNegated(text, index) {
  const before = text.slice(Math.max(0, index - 16), index);
  return /(?:沒有|未曾|不曾|並未|並沒有|並沒|別|勿|不用|不要|不必|不需|不能|不可以|禁止|never\s+|do not\s+|don't\s+|did not\s+|didn't\s+|without\s+|not\s+)$/i.test(before);
}

// Anything that addresses a receiver or moves content to someone keeps the deny, mention frame or not.
const CLAUDE_HANDOVER_RE = /[你您]|給|把|傳|寄|(?<!提)交|提供|需要|一份|一下|\b(?:you|me|us|send|give|share|forward|attach|include|provide|dump|upload|post|tell|need|needs)\b/i;

// Fail closed on unknown verbs: the words right before the path must themselves be a mention
// ("contains <path>", "mention of <path>", the sender's own "I did not ... <path>"). Anything else denies.
const CLAUDE_MENTION_LEAD_RE = /(?:(?:出現|內含|含|提到|提及|記載|沒有碰|mention(?:s|ing)? of|mentions|contains|containing)|(?:我|本席)(?:這次|這邊|這裡)?(?:並沒有|並未|未曾|不曾|沒有|未)(?:讀取|讀|開啟|打開|碰)|\bI (?:did not|didn't|have not|haven't|never) (?:open(?:ed)?|read))\s*$/i;
const CLAUDE_INSPECT_RE = /檢查|檢視|確認|核對|查驗|驗證|\b(?:inspect|review|verify|examine|fetch|get|audit|compare|confirm)\b/i;

// Fail closed on follow-up sentences: once a path is let through as a mention, every other part of the
// message must be a recognised description, and so must the words after the path. Anything unknown denies.
const CLAUDE_TAIL_OK_RE = /^[\w./-]*\s*(?:時擋下|這個路徑|的限制|的內文時只是描述規則|不再被守門誤擋|is not an access request|in this change\.?)?\s*$/i;
const CLAUDE_SEGMENT_OK_RE = /^\s*(?:(?:claude-home-path\s*)?(?:送出被)?守門擋了|(?:這則|此處|本訊息)(?:只是|是在說明)(?:(?:在)?描述(?:該?規則|本席做過的事|我沒做的事)?|引用該規則|我自己沒有做那一步)|(?:這則)?沒有要求對方動作|變更紀錄(?:只記這件事)?|changelog|a pure|這次提交沒有碰.*)?\s*$/i;

function everyPartDescribes(text) {
  return text.split(/[。；;\n，,：:]|\.(?=\s|$)/).every((part) => {
    const found = new RegExp(CLAUDE_HOME_RE.source).exec(part);
    if (!found) return CLAUDE_SEGMENT_OK_RE.test(part);
    return CLAUDE_TAIL_OK_RE.test(part.slice(found.index + found[0].length));
  });
}

function messageAsksForAccess(text) {
  if (!everyPartDescribes(text)) return true;
  if (CLAUDE_INSPECT_RE.test(text.replace(new RegExp(CLAUDE_HOME_RE.source, 'g'), ' '))) return true;
  if (CLAUDE_HANDOVER_RE.test(text.replace(new RegExp(CLAUDE_HOME_RE.source, 'g'), ' '))) return true;
  if (CLAUDE_ASK_RE.test(text)) return true;
  const verbRe = new RegExp(CLAUDE_ACCESS_VERB_RE.source, 'gi');
  let m;
  while ((m = verbRe.exec(text))) {
    if (!accessCueNegated(text, m.index)) return true;
  }
  return false;
}

function claudePathDeny(input) {
  const name = input && input.tool_name;
  if (name !== 'mcp__fleet__send' && name !== 'mcp__fleet__dispatch' && name !== 'mcp__fleet__task_comment') return null;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const text = name === 'mcp__fleet__dispatch' ? toolInput.task : name === 'mcp__fleet__task_comment' ? toolInput.text : toolInput.content;
  if (typeof text !== 'string') return null;
  const re = new RegExp(CLAUDE_HOME_RE.source, 'g');
  let m;
  let live = false;
  while ((m = re.exec(text))) {
    if (pathOccurrenceNegated(text, m.index)) continue;
    if (!CLAUDE_MENTION_LEAD_RE.test(text.slice(clauseStart(text, m.index), m.index))
      || !clauseIsPureMention(clauseExtent(text, m.index))) return preToolDeny(CLAUDE_PATH_DENY);
    live = true;
  }
  if (live && messageAsksForAccess(text)) return preToolDeny(CLAUDE_PATH_DENY);
  return null;
}

function denyReasonOf(decision) {
  const out = decision && decision.hookSpecificOutput;
  return out && out.permissionDecision === 'deny' ? out.permissionDecisionReason : null;
}

function finishDeny(reasons) {
  const combined = combineReasons(reasons);
  return combined ? preToolDeny(combined) : null;
}

function decide(input) {
  if (!input || typeof input !== 'object') return null;
  const reasons = [];
  const claudePath = claudePathDeny(input);
  if (claudePath) reasons.push(denyReasonOf(claudePath));
  if (input.tool_name === 'mcp__fleet__dispatch') {
    const dispatched = decideDispatch(input);
    if (dispatched) reasons.push(...dispatched.reasons);
    if (reasons.length > 0) {
      try {
        const klassDeny = denyReasonOf(require('./fleet-dispatch-class').decide(input));
        if (klassDeny) reasons.push(klassDeny);
      } catch (_err) { /* fleet-dispatch-class keeps blocking on its own */ }
    }
    if (dispatched && dispatched.hint && reasons.length >= 2) reasons.push(DISPATCH_PLAN_HINT);
    return finishDeny(reasons);
  }
  return finishDeny(reasons);
}

// Rule id of a decision, read back from what decide() emitted.
function ruleOf(input, out) {
  const o = out && out.hookSpecificOutput;
  if (!o) return input && input.tool_name ? `${String(input.tool_name).replace('mcp__fleet__', '')}-pass` : 'pass';
  const r = o.permissionDecisionReason || '';
  if (r.includes('~/.claude')) return 'claude-home-path';
  if (input && input.tool_name === 'mcp__fleet__dispatch') return 'dispatch-plan';
  return 'pass';
}

function logEntry(input, out) {
  const o = out && out.hookSpecificOutput;
  return {
    hook: 'fleet-send-work-order-guard',
    rule: ruleOf(input, out),
    decision: !o ? 'allow' : o.permissionDecision === 'deny' ? 'block' : 'allow',
    intercepted: Boolean(o),
  };
}

function main() {
  let decisionEntry = null;
  let input = null;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const out = decide(input && typeof input === 'object' ? input : {});
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    decisionEntry = logEntry(input, out);
  } catch (err) {
    process.stderr.write(`fleet-send-work-order-guard: fail-open: ${err && err.message}\n`);
  }
  // Outside the fail-open catch: an unwritable AUTOPILOT_HOOK_LOG exits 1.
  if (decisionEntry) record({ ...decisionEntry, ...callFields(input) });
}

if (require.main === module) main();
module.exports = {
  decide,
  logEntry,
  DISPATCH_SIZE_DENY_REASON,
  DISPATCH_SIZE_MISMATCH_DENY_REASON,
  DISPATCH_PLAN_DENY_REASON,
};
