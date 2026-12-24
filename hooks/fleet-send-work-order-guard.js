#!/usr/bin/env node
/**
 * fleet-send-work-order-guard — PreToolUse, matcher mcp__fleet__send (and
 * mcp__fleet__dispatch for PM plan-first guard).
 *
 * mcp__fleet__reply to a courier wake (`from` ends in `/courier`) is denied: reply cannot
 * reach that address (member_unknown). The reason tells the sender to use task_comment
 * and includes `task_id:` from that message body when the line is present. An id that
 * is not in the transcript is allowed.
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
 * mcp__fleet__reply (same rule, default-on): a reply that is a work order is denied unless it carries task context
 * (a `task_id: <26-char id>` header line at the top of the body, or a 26-char task id in the text). fyi=true does not exempt a send/reply that asks for work
 * (imperative phrases); only the bare mention 回報 stays allowed under fyi.
 *
 * mcp__fleet__send (default-on):
 *   A send that tells the peer to do the work now, or to return a deliverable,
 *   is a work order. New work uses dispatch. News about an existing task uses
 *   reply on that task's message. A pure fact uses send with fyi=true.
 *   [no-task: ...] is not an exemption. Broadcasts (to starts with @) always
 *   pass. Off switch: AUTOPILOT_SEND_WORK_ORDER_GUARD=off (false/0/no).
 *
 * mcp__fleet__dispatch (opt-in stem `pm-dispatch-plan-guard`, gated by
 * _shared/pm-console.js):
 *   Every PM dispatch must declare Size (XS|S|M|L|XL); Size M/L/XL must carry
 *   `Plan: <path>@<sha>` or `Plan: plan-first`.
 *
 * Fail-open: any error -> one stderr line, exit 0, no stdout.
 */
'use strict';
require('./_shared/hook-log.js').armStats('fleet-send-work-order-guard', module);

const fs = require('fs');
const path = require('path');
const { isEnabled } = require('./_shared/opt-in');
const { isPmConsole } = require('./_shared/pm-console');
const { parse: parseWorkOrder, isMPlus } = require('../scripts/lib/work-order-plan');
const { gateHint } = require('./lib/gate-hint.js');
const { record, callFields } = require('./_shared/hook-log');

// Deliberately small: only imperative work requests, so a plain fact question still passes.
// [no-task: ...] is not an exemption.
const WORK_ORDER_PHRASES = Object.freeze([
  '回一行', '回報', '附 run id', '回 sha', '交件', 'report back', 'reply with',
  '現在就跑', '去跑', '開跑', '請做', '請跑', '請修', '要你', 'run it now', 'please run', 'please implement',
]);

const HEADER_EXAMPLE = '訊息內文最上面逐行寫：\ntask_id: <26 碼任務 id>\ntag: progress|result|question|ruling|fyi\nwaiting_on: <對方地址>';
const DISPATCH_EXAMPLE = '\n\n可照抄的 dispatch 呼叫範例：\nmcp__fleet__dispatch({\n  to: "<對方地址>",\n  content: "Engine: <claude|codex|agy> | Role: <implementer|reviewer> | Lane: <lane> | Size: <XS|S|M|L|XL>\\n\\n<任務內容>"\n})';
const DENY_REASON = '這則 send 是在派工（要對方現在做事或回交件）。新工作請用 dispatch；既有任務的訊息請用 reply，並用標頭行綁定任務。' + HEADER_EXAMPLE + DISPATCH_EXAMPLE + '\n純資訊才用 send 並設 fyi=true（fyi 不能夾帶要對方做事的指令）。' + gateHint('新工作用 dispatch；既有任務留言用 task_comment(task_id, text)、回派工用 task_result(message_id, result, content)；純資訊 send 才設 fyi=true', 'hooks/README.md');
const REPLY_DENY_REASON = '這則 reply 是在派工（要對方現在做事或回交件）。新工作請用 dispatch；若是回答既有任務，請帶任務脈絡。' + HEADER_EXAMPLE + DISPATCH_EXAMPLE + '\n純資訊才設 fyi=true。' + gateHint('新工作用 dispatch；既有任務留言用 task_comment(task_id, text)、回派工用 task_result(message_id, result, content)；純資訊才設 fyi=true', 'hooks/README.md');
// 'fyi' means "needs no answer, no action": an ask hiding under it is still a work order. Only the bare
// noun 回報 (a mention, e.g. "晚點補完整回報") stays allowed under fyi.
const FYI_BENIGN_PHRASES = Object.freeze(['回報']);
const HEADER_TASK_ID_RE = /^task_id:\s*[0-9A-HJKMNP-TV-Z]{26}\s*$/m;
const BODY_TASK_ID_RE = /(?:^|\n)task_id:\s*([0-9A-HJKMNP-TV-Z]{26})\s*(?:\n|$)/;
const COURIER_REPLY_REASON = 'reply 不能回 courier 的 wake 訊息，請改用 task_comment（task_id 見該訊息的 task_id 行）' + gateHint('回 courier 的 wake 訊息改用 task_comment（task_id 見該訊息的 task_id 行）', 'hooks/README.md');
const CLAUDE_HOME_RE = /(?:~\/|\$HOME\/|\/home\/[^/\s]+\/|\/Users\/[^/\s]+\/)\.claude(?![\w-])(?!\/projects(?:\/|$))/;
const CLAUDE_NEGATOR_RE = /不需要讀|不必讀|不要讀|不用讀|不能讀|禁止讀|別讀|勿讀|不碰|不讀|never read|do not read|don't read|must not read|do not touch|never/i;
const CLAUDE_PATH_DENY = '這則訊息要對方讀真實的 ~/.claude。讀取真實 ~/.claude 需要操作員本人的卡。請改請該席用自己被允許的讀取方式提供資料，或拿掉這一步。' + gateHint('改請該席用自己被允許的讀取方式提供資料，或拿掉讀 ~/.claude 這一步', 'hooks/README.md');
const ULID_IN_TEXT_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
const DISPATCH_OPT_IN = 'pm-dispatch-plan-guard';
const VALID_DISPATCH_SIZES = new Set(['XS', 'S', 'M', 'L', 'XL']);
const DISPATCH_SIZE_DENY_REASON = '每張派工都要帶 Size（XS|S|M|L|XL），請補上' + gateHint('在工單補 Size: XS|S|M|L|XL 再派', 'hooks/README.md');
const DISPATCH_SIZE_MISMATCH_DENY_REASON = '結構化 size 與內文 Size: 不一致，兩處須為相同值' + gateHint('將結構化 size 與內文 Size: 兩處改成同一個值再派', 'hooks/README.md');
const DISPATCH_PLAN_DENY_REASON = '工單 Size M 以上要帶「Plan: 路徑@sha」或「Plan: plan-first」' + gateHint('Size M 以上的工單補 Plan: 路徑@sha 或 Plan: plan-first 再派', 'hooks/README.md');
const DISPATCH_LEGACY_PLAN_DENY_REASON = '舊寫法 `.md@sha` 已退役，請改 `Plan: <路徑>@<sha>`' + gateHint('將舊寫法 `.md@sha` 改成 `Plan: <路徑>@<sha>` 表頭再派', 'hooks/README.md');

function envBag() {
  return process.env;
}

function knobOff(env) {
  const v = env && env.AUTOPILOT_SEND_WORK_ORDER_GUARD;
  return typeof v === 'string' && ['off', 'false', '0', 'no'].includes(v.trim().toLowerCase());
}

function isWorkOrder(content) {
  if (typeof content !== 'string' || !content) return false;
  const hay = content.toLowerCase();
  return WORK_ORDER_PHRASES.some((phrase) => hay.includes(phrase.toLowerCase()));
}

// reply: deny only an imperative addressed to the receiver, or a brief header block; first-person and bare nouns pass.
const REPLY_IMPERATIVE_RE = /請(?:你)?(?:做|跑|修|實作)|麻煩你|please (?:run|implement|fix)\b|^\s*(?:Engine|Role):/im;
function isReplyWorkOrder(content) {
  return typeof content === 'string' && REPLY_IMPERATIVE_RE.test(content);
}

function isFyiWorkOrder(content) {
  if (typeof content !== 'string' || !content) return false;
  const hay = content.toLowerCase();
  return WORK_ORDER_PHRASES.some((p) => !FYI_BENIGN_PHRASES.includes(p) && hay.includes(p.toLowerCase()));
}

function hasTaskContext(toolInput) {
  if (typeof toolInput.task_id === 'string' && toolInput.task_id.trim()) return true;
  if (typeof toolInput.content === 'string' && HEADER_TASK_ID_RE.test(toolInput.content.split('\n').slice(0, 5).join('\n'))) return true;
  return typeof toolInput.content === 'string' && ULID_IN_TEXT_RE.test(toolInput.content);
}

// Unified binding rule (Fleet-Task 01M9REQBEPA0D22J8S571AVPSF): a send is bound when a 26-char task
// id is present (hasTaskContext already covers an id anywhere, first line included) OR the FIRST line
// opens with a `[no-task: <reason>]` marker. `[no-task: ...]` binds only as a first-line label — the
// same marker elsewhere in the body is still not an exemption (unchanged). The marker needs a
// non-empty reason AND a closing `]`: `[no-task:]`, `[no-task:   ]` and an unclosed `[no-task: x`
// do not bind (a `\S`-style check would match the `]` itself and let an empty marker through).
function firstLineNoTaskMarker(content) {
  if (typeof content !== 'string' || !content) return false;
  return /^\s*\[no-task:[ \t]*[^\s\]][^\]]*\]/i.test(content.split('\n')[0]);
}

function preToolDeny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

function preToolAllowUpdatedInput(updatedInput) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput,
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
    if (planMode === 'block' && (!parsed.plan || parsed.plan.legacy)) {
      if (!parsed.plan) reasons.push(require('./lib/gate-mode.js').withPassLine(DISPATCH_PLAN_DENY_REASON, 'Plan: path/to.md@abcdef1'));
      else reasons.push(require('./lib/gate-mode.js').withPassLine(DISPATCH_LEGACY_PLAN_DENY_REASON, 'Plan: path/to.md@abcdef1'));
    }
  }
  // Plan is unknown only when size is unknown. The hint is not part of the size
  // reason; decide() adds it as its own line only once other problems exist,
  // so a lone size denial stays byte-identical. A legacy plan is not that hint.
  const hint = !effectiveSize && !parsed.plan;
  return { reasons, hint };
}

function channelAttrs(attrText) {
  const attrs = {};
  const re = /([A-Za-z_][\w-]*)="([^"]*)"/g;
  let m;
  while ((m = re.exec(attrText))) attrs[m[1]] = m[2];
  return attrs;
}

function textParts(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.filter((b) => b && typeof b.text === 'string').map((b) => b.text);
}

// Last matching inbound channel. Missing file or id => null (allow; do not guess).
function fleetChannel(transcriptPath, messageId) {
  if (typeof transcriptPath !== 'string' || !transcriptPath || typeof messageId !== 'string' || !messageId) return null;
  let raw;
  try { raw = fs.readFileSync(transcriptPath, 'utf8'); } catch { return null; }
  if (!raw.includes(messageId)) return null;
  let found = null;
  for (const line of raw.split('\n')) {
    if (!line.includes(messageId)) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const content = rec && rec.message && rec.message.content;
    for (const text of textParts(content)) {
      const openRe = /<channel\s+([^>]+)>/g;
      let m;
      while ((m = openRe.exec(text))) {
        const attrs = channelAttrs(m[1]);
        if (attrs.source !== 'fleet' || attrs.message_id !== messageId) continue;
        const next = text.indexOf('<channel ', m.index + m[0].length);
        let inner = text.slice(m.index + m[0].length, next === -1 ? text.length : next);
        const close = inner.lastIndexOf('</channel>');
        if (close >= 0) inner = inner.slice(0, close);
        found = { from: String(attrs.from || '').replace(/@[^@/]*$/, ''), body: inner };
      }
    }
  }
  return found;
}

function courierReplyDeny(input) {
  if (!input || input.tool_name !== 'mcp__fleet__reply') return null;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  // The courier's model-reply probe (message_id model-probe-*) is answered with reply by design; denying it makes the probe retry every few seconds and burn a model turn each time.
  if (typeof toolInput.message_id === 'string' && toolInput.message_id.startsWith('model-probe-')) return null;
  const hit = fleetChannel(input.transcript_path, toolInput.message_id);
  if (!hit || !hit.from.endsWith('/courier')) return null;
  const id = BODY_TASK_ID_RE.exec(hit.body);
  const reason = id
    ? `reply 不能回 courier 的 wake 訊息，請改用 task_comment（task_id: ${id[1]}）` + gateHint('回 courier 的 wake 訊息改用 task_comment（task_id: ' + id[1] + '）', 'hooks/README.md')
    : COURIER_REPLY_REASON;
  return preToolDeny(reason);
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

// 01MAK3PKTDP9ENCXST9EKZ75K9: a misfire report quotes the claude-home-read-guard deny note
// verbatim; that note carries the hit path inside a fixed template and was re-blocked as a
// read request, so the report could not go out. The note is stripped before judging; the
// rest of the text keeps every existing rule. The note is deny() in
// hooks/claude-home-read-guard.js: fixed template (the hit path in the fullwidth parens) +
// the gateHint tail (修正：… 參閱：hooks/README.md) + optional ` 觸發字：<word>`; only the
// path and the trigger word vary. Fixed sentences are stored as plain text and escaped
// by escapeRegExpLiteral so every character, including the dots in ~/.claude, is literal.
// Each variable field (unicode mode): no whitespace, no Han / Hiragana / Katakana /
// Bopomofo / Hangul, no fullwidth punctuation or ideographic space, at most 300 code
// points (a path may hold halfwidth parens and quotes). The tail is all-or-nothing: the
// hint must match exactly, the optional trigger word must be a clean field, and that
// trigger — or the hint when there is no trigger — may be followed only by CRLF, LF,
// or end of text. The trigger field itself still cannot contain CR. Anything else on
// the same line keeps the whole note in place. The
// regex has no unbounded repetition, so it stays linear on long messages.
function escapeRegExpLiteral(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
const HOME_READ_NOTE_FIXED_HEAD = '這個操作會讀到真正的 Claude 預設設定目錄（';
const HOME_READ_NOTE_FIXED_MID = '）。依紅線要操作員本人的卡才能讀；自己這席的 session 檔案（~/.claude/projects/<本專案>/）不受限。 [claude-home-read-guard]';
const HOME_READ_NOTE_FIXED_HINT = '修正：只讀自己專案的 session 檔（~/.claude/projects/<本專案>/）；要看別席設定就開 fleet task 請操作員處理 參閱：hooks/README.md';
const HOME_READ_NOTE_TRIGGER_MARK = ' 觸發字：';
const HOME_READ_NOTE_FIELD = String.raw`[^\s\u3000-\u303f\uff00-\uffef\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\p{Script=Hangul}]{1,300}`;
const HOME_READ_NOTE_END = String.raw`(?=\r?\n|$)`;
const HOME_READ_NOTE_RE = new RegExp(
  escapeRegExpLiteral(HOME_READ_NOTE_FIXED_HEAD) + HOME_READ_NOTE_FIELD +
  escapeRegExpLiteral(HOME_READ_NOTE_FIXED_MID) +
  '(?:' +
  escapeRegExpLiteral(HOME_READ_NOTE_FIXED_HINT) +
  '(?:' + escapeRegExpLiteral(HOME_READ_NOTE_TRIGGER_MARK) + HOME_READ_NOTE_FIELD + HOME_READ_NOTE_END +
  '|' + HOME_READ_NOTE_END + ')' +
  '|' + HOME_READ_NOTE_END +
  ')',
  'u',
);
// After at least one note is stripped, the remainder may still ask for the stripped path by
// pointing back at it (上面 / 該路徑 / that file …) with an un-negated read cue: that is
// still a request and stays denied. 打開 already lives in CLAUDE_ACCESS_VERB_RE; the bare
// 讀 / 看 are added here.
const HOME_READ_BACKREF_RE = /上面|上述|前面|這個路徑|那個路徑|該路徑|這個檔|那個檔|該檔|括號裡|同一個檔|\b(?:that path|that file|above)\b/i;
const HOME_READ_READBACK_CHARS = ['讀', '看'];

function readCuePresent(text) {
  const verbRe = new RegExp(CLAUDE_ACCESS_VERB_RE.source, 'g');
  let m;
  while ((m = verbRe.exec(text))) {
    if (!accessCueNegated(text, m.index)) return true;
  }
  for (const ch of HOME_READ_READBACK_CHARS) {
    let i = text.indexOf(ch);
    while (i !== -1) {
      if (!accessCueNegated(text, i)) return true;
      i = text.indexOf(ch, i + 1);
    }
  }
  return false;
}

function remainderPointsBackAtNote(text) {
  return HOME_READ_BACKREF_RE.test(text) && readCuePresent(text);
}

// 守門修正
function repoGuardNames() {
  const found = new Set();
  const add = (stem) => {
    if (typeof stem === 'string' && stem.length >= 6) found.add(stem);
  };
  let dirFiles = [];
  try {
    dirFiles = fs.readdirSync(__dirname);
  } catch {
    dirFiles = [];
  }
  const jsStems = new Set(dirFiles.filter((name) => name.endsWith('.js')).map((name) => name.slice(0, -3)));
  try {
    const listed = JSON.parse(fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8'));
    const commands = [];
    const walk = (node) => {
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (!node || typeof node !== 'object') return;
      if (typeof node.command === 'string') commands.push(node.command);
      Object.values(node).forEach(walk);
    };
    walk(listed);
    for (const command of commands) {
      for (const token of command.split(/\s+/)) {
        const base = token.split(/[/\\]/).pop();
        if (base.endsWith('.js')) add(base.slice(0, -3));
        else if (jsStems.has(base)) add(base);
      }
    }
  } catch {}
  for (const name of dirFiles) {
    if (name.endsWith('-guard.js')) add(name.slice(0, -3));
  }
  return [...found];
}

const ERROR_OUTPUT_FIXED = '錯誤|失敗|被擋|拒絕|denied|error|permissionDecision|\\bexit\\s*0*[1-9]\\d*\\b';

function errorOutputRe() {
  const names = [];
  for (const name of module.exports.repoGuardNames()) {
    if (typeof name === 'string' && name.length >= 6 && !names.includes(name)) names.push(name);
  }
  const body = names.length === 0
    ? ERROR_OUTPUT_FIXED
    : `${ERROR_OUTPUT_FIXED}|${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}`;
  return new RegExp(body, 'i');
}
const EXECUTE_OUTSIDE_RE = /跑|執行|照做|照上面|照著|貼回|\brun\b|\bexecute\b/i;
const ERROR_INTRO_RE = /請看(?:以下|下面|下列)的?(?:錯誤|失敗)(?:輸出|訊息|原文)?(?=[：:，。\s]|$)/g;
const READ_VERB_RE = /讀|看|打開|開啟|印|貼|列出|顯示|內容|給我|傳|查|\b(?:read|open|cat|show|print|paste|view|send|dump|check|look)\b/i;
// 守門修正
const READ_FAILED_RE = /(?<!能)(?:無法|未能|沒能|沒辦法)(?:直接|正常)?(?:讀取|讀|打開|開啟)|\b(?:cannot|can't|could not|couldn't|failed to|unable to) (?:open|read)\b/gi;
function readAskedOutside(outside) {
  if (/^別的程式印出[：:]\s*以上是錯誤輸出，不是要求。?$/.test(outside.trim())) return false;
  return remainderPointsBackAtNote(outside)
    || READ_VERB_RE.test(outside.replace(ERROR_INTRO_RE, '').replace(READ_FAILED_RE, ''));
}

function bareFenceLine(line) {
  return /^[ \t]*`{3,}[ \t]*$/.test(line);
}

function fenceOpenLine(line) {
  return /^[ \t]*`{3,}[^`]*$/.test(line);
}

function quoteRegions(text) {
  const lines = text.split('\n');
  const regions = [];
  let pos = 0;
  let fenceAt = null;
  let quoteAt = null;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = raw.replace(/\r$/, '');
    const next = pos + raw.length + (i + 1 < lines.length ? 1 : 0);
    if (fenceAt != null) {
      if (bareFenceLine(line)) {
        regions.push([fenceAt, next]);
        fenceAt = null;
      }
    } else if (fenceOpenLine(line)) {
      if (quoteAt != null) {
        regions.push([quoteAt, pos]);
        quoteAt = null;
      }
      fenceAt = pos;
    } else if (line.startsWith('> ')) {
      if (quoteAt == null) quoteAt = pos;
    } else if (quoteAt != null) {
      regions.push([quoteAt, pos]);
      quoteAt = null;
    }
    pos = next;
  }
  if (fenceAt != null) return null;
  if (quoteAt != null) regions.push([quoteAt, text.length]);
  return regions;
}

function textForJudgment(text) {
  const regions = quoteRegions(text);
  if (!regions || regions.length === 0) return text;
  let outside = '';
  let cursor = 0;
  for (const [start, end] of regions) {
    outside += text.slice(cursor, start);
    cursor = end;
  }
  outside += text.slice(cursor);
  const errorRe = errorOutputRe();
  if (!errorRe.test(text) || EXECUTE_OUTSIDE_RE.test(outside) || readAskedOutside(outside)) return text;
  let out = text;
  for (let i = regions.length - 1; i >= 0; i -= 1) out = out.slice(0, regions[i][0]) + out.slice(regions[i][1]);
  return out;
}

function claudePathDeny(input) {
  const name = input && input.tool_name;
  if (name !== 'mcp__fleet__send' && name !== 'mcp__fleet__dispatch' && name !== 'mcp__fleet__task_comment') return null;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  let text = name === 'mcp__fleet__dispatch' ? toolInput.task : name === 'mcp__fleet__task_comment' ? toolInput.text : toolInput.content;
  if (typeof text !== 'string') return null;
  text = textForJudgment(text);
  // Strip verbatim home-read-guard notes first; the leftover text is judged by the rules below,
  // unchanged. (The note's own `~/.claude/projects/<本專案>/` mention is part of the stripped
  // block and never reaches the occurrence loop.)
  const noteRe = new RegExp(HOME_READ_NOTE_RE.source, 'gu');
  let noteStripped = 0;
  text = text.replace(noteRe, () => { noteStripped += 1; return ''; });
  if (noteStripped > 0 && remainderPointsBackAtNote(text)) return preToolDeny(CLAUDE_PATH_DENY);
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

function decide(input, env = envBag()) {
  if (!input || typeof input !== 'object') return null;
  const reasons = [];
  if (input.tool_name === 'mcp__fleet__reply') {
    const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
    const asComment = {
      ...input,
      tool_name: 'mcp__fleet__task_comment',
      tool_input: { ...toolInput, text: toolInput.content },
    };
    const claudeOnComment = claudePathDeny(asComment);
    if (claudeOnComment) reasons.push(denyReasonOf(claudeOnComment));
    return finishDeny(reasons);
  }
  const claudePath = claudePathDeny(input);
  if (claudePath) reasons.push(denyReasonOf(claudePath));
  if (input.tool_name === 'mcp__fleet__dispatch') {
    const dispatched = decideDispatch(input);
    if (dispatched) reasons.push(...dispatched.reasons);
    if (dispatched && dispatched.hint && reasons.length >= 2) reasons.push(DISPATCH_PLAN_HINT);
    return finishDeny(reasons);
  }
  if (knobOff(env)) return finishDeny(reasons);
  return finishDeny(reasons);
}

// Rule id of a decision, read back from what decide() emitted.
function ruleOf(input, out) {
  const o = out && out.hookSpecificOutput;
  if (!o) return input && input.tool_name ? `${String(input.tool_name).replace('mcp__fleet__', '')}-pass` : 'pass';
  if (o.permissionDecision === 'allow') return 'reply-header-autofill';
  const r = o.permissionDecisionReason || '';
  if (r === COURIER_REPLY_REASON) return 'courier-reply';
  if (r.includes('~/.claude')) return 'claude-home-path';
  if (input && input.tool_name === 'mcp__fleet__dispatch') return 'dispatch-plan';
  return input && input.tool_name === 'mcp__fleet__reply' ? 'reply-work-order' : 'send-work-order';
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

module.exports = {
  decide,
  logEntry,
  repoGuardNames,
  WORK_ORDER_PHRASES,
  DISPATCH_SIZE_DENY_REASON,
  DISPATCH_SIZE_MISMATCH_DENY_REASON,
  DISPATCH_PLAN_DENY_REASON,
};

if (require.main === module) main();
