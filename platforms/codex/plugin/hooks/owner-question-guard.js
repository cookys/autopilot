#!/usr/bin/env node
/**
 * owner-question-guard — Stop. Default-on.
 * Shared rules: hooks/lib/owner-question-rules.js.
 *
 * Owner rule: anything that needs the owner's decision or answer is opened as a card
 * (`node scripts/open-decision.js open ...`) and the reply names the card id (`d-` + 8 hex);
 * a question that lives only in the chat gets scrolled away. hooks/ask-decision.js covers the
 * AskUserQuestion tool; this hook covers the plain-text question that nobody else watches.
 *
 * Behaviour: read the LAST assistant text of the turn. The shared rule module detects questions,
 * operator steps and reminder promises. Each hit needs a same-sentence live local card
 * (open / awaiting_operator_action) or a fleet task with an explicit due date.
 * A short correction (<= 400 chars) after a blocked assistant message in the same turn is judged
 * as a pair: each prior ask is resolved only by a sentence that restates that ask and carries a live card or a due task.
 * Repeated Stops are checked again. False positives may be named individually using
 * OWNER-GUARD-FALSE-POSITIVE [class,...] exact sentence :: reason (at most 8 per reply).
 * A sentence that states a decision already taken passes without a card when it matches
 * RULED_DECISION (`已裁:<依據>/<執行席>/<回滾>`, three non-empty parts) and names a go-ledger id
 * (GO_LEDGER_ID, `G` plus digits). The same ask without that id, or with an empty part, still blocks.
 * Full syntax: references/owner-question-guard.md.
 *
 * Opt-out: AUTOPILOT_OWNER_QUESTION_GUARD=off (false/0/no) or `owner_question_guard: false`
 * in ~/.autopilot/config.json. Bare-id check only: AUTOPILOT_BARE_CARD_ID_LINT=off.
 * Reply language: AUTOPILOT_REPLY_LANGUAGE=zh-Hant or config `reply_language`.
 * Fail-open: any error -> one stderr line, exit 0.
 */
'use strict';

const fs = require('fs');
const rules = require('./lib/owner-question-rules.js');
const { readTranscriptTail, STOP_TRANSCRIPT_TAIL_BYTES } = require('./transcript-reader-lib.js');

// Claude Code can run Stop hooks before the turn's final reply line reaches the transcript. When the newest
// entry is not assistant text, re-read for up to READ_SETTLE_MS before deciding (a real session missed every reply).
const READ_SETTLE_MS = 2000;
const READ_STEP_MS = 100;
// Progressive tail reads: 256 KB covers almost every single turn (and recent card history) without reading 16 MB;
// settle polling reads at most 64 KB and skips re-reads while file size/mtime are unchanged.
const FAST_TAIL_BYTES = 256 * 1024;
const SETTLE_TAIL_BYTES = 64 * 1024;
const CARD_ID_TEST = /\bd-[0-9a-f]{8}\b/i;

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function effectiveMaxTailBytes() {
  const n = parseInt(rules.envBag().AUTOPILOT_STOP_TRANSCRIPT_TAIL_BYTES, 10);
  return Number.isFinite(n) && n > 0 ? n : STOP_TRANSCRIPT_TAIL_BYTES;
}

function readTailCapped(tp, capBytes) {
  const maxTail = effectiveMaxTailBytes();
  const limit = Math.min(capBytes, maxTail);
  const st = fs.statSync(tp);
  const raw = readTranscriptTail(tp, { AUTOPILOT_STOP_TRANSCRIPT_TAIL_BYTES: String(limit) });
  return { raw, fileSize: st.size, truncated: st.size > limit && limit < maxTail };
}

function lastEntryIsAssistantText(raw) {
  const str = String(raw);
  let end = str.length;
  while (end > 0) {
    const nl = str.lastIndexOf('\n', end - 1);
    const start = nl === -1 ? 0 : nl + 1;
    const line = str.slice(start, end);
    end = nl;
    if (!line || !line.trim()) continue;
    if (!line.includes('"assistant"') && !line.includes('"user"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const role = e && (e.type || (e.message && e.message.role));
    if (role !== 'user' && role !== 'assistant') continue;
    if (role === 'user') return false;
    const c = e.message && e.message.content;
    return typeof c === 'string' ? Boolean(c.trim()) : Array.isArray(c) && c.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim());
  }
  return false;
}

function readSettledTranscript(tp, settleMs = READ_SETTLE_MS) {
  let st = fs.statSync(tp);
  let lastSig = `${st.size}:${st.mtimeMs}:${st.ino}`;
  let settled = readTailCapped(tp, SETTLE_TAIL_BYTES);
  const until = Date.now() + settleMs;
  while (!lastEntryIsAssistantText(settled.raw) && Date.now() < until) {
    sleepMs(READ_STEP_MS);
    st = fs.statSync(tp);
    const sig = `${st.size}:${st.mtimeMs}:${st.ino}`;
    if (sig === lastSig) continue;
    lastSig = sig;
    settled = readTailCapped(tp, SETTLE_TAIL_BYTES);
  }
  const waitedMs = settleMs - Math.max(0, until - Date.now());
  if (settled.truncated) {
    const fast = readTailCapped(tp, FAST_TAIL_BYTES);
    return { ...fast, waitedMs };
  }
  return { ...settled, waitedMs };
}

function logLanguage(rec) {
  try {
    const dir = require('./live-session-lib.js').liveBase();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(require('path').join(dir, 'reply-language.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), ...rec })}\n`);
  } catch { /* diagnostics never block a Stop */ }
}

function decide(input, opts = {}) {
  const tp = input.transcript_path;
  const langOn = rules.replyLanguageActive();
  const guardOn = opts.guardOn !== false;
  if (typeof tp !== 'string' || !tp) {
    if (langOn) logLanguage({ session: input.session_id || null, active: true, outcome: 'no_transcript_path' });
    return null;
  }
  // The Stop payload carries this turn's final reply; with it there is nothing to wait for (the settle loop
  // only covers a transcript that lags the reply). The fast tail (256 KB) is read first and only expanded
  // to the full 16 MB tail if this turn spans >256 KB or an unresolved bare card id needs deeper history.
  const direct = typeof input.last_assistant_message === 'string' && input.last_assistant_message.trim() ? input.last_assistant_message : null;
  let { raw, truncated, waitedMs } = langOn && !direct ? readSettledTranscript(tp, opts.settleMs) : { ...readTailCapped(tp, FAST_TAIL_BYTES), waitedMs: 0 };
  let scan = rules.assistantTextsThisTurnScan(raw, { wholeTranscript: false });
  let texts = scan.texts;
  let fullLoaded = !truncated;
  const needFullForTurn = !fullLoaded && !scan.hitUserBoundary
    && (!direct || direct.length <= rules.SHORT_CORRECTION_MAX || texts.length === 0);
  if (needFullForTurn) {
    raw = readTranscriptTail(tp);
    fullLoaded = true;
    scan = rules.assistantTextsThisTurnScan(raw, { wholeTranscript: false });
    texts = scan.texts;
  }
  if (direct && texts[texts.length - 1] !== direct) texts.push(direct);
  const text = texts.length ? texts[texts.length - 1] : null;
  const prev = texts.length >= 2 ? texts[texts.length - 2] : null;
  // S5b: the language check blocks at most once per turn; a retry (stop_hook_active) passes it.
  // AUTOPILOT_STOP_ONCE=0 restores the old repeat-block behaviour.
  const stopOnce = input.stop_hook_active === true && String(rules.envBag().AUTOPILOT_STOP_ONCE) !== '0';
  const lang = langOn && text && !stopOnce ? rules.languageCheck(text) : null;
  if (langOn) {
    const st = text ? rules.stripForLanguage(text) : '';
    const cjk = (st.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
    const letters = (st.match(/[A-Za-z]/g) || []).length;
    logLanguage({ session: input.session_id || null, active: true, guard_on: guardOn, waited_ms: waitedMs, outcome: !text ? 'no_text' : lang ? 'block' : 'pass', cjk, letters });
  }
  if (!text) return null;
  if (!guardOn) return lang ? { decision: 'block', reason: lang.reason + require('./lib/gate-hint.js').gateHint('用正體中文重寫這段回覆（簡體字逐字改回正體）', 'references/owner-question-guard.md') } : null;
  // Compute topicedCardIds lazily: only when bare-card lint is active AND text (or short-correction prev)
  // actually has an unresolved bare card id. Most Stops have no card ids and skip history scanning entirely.
  let topiced = new Set();
  if (!rules.bareCardLintOff()) {
    const wanted = new Set();
    if (CARD_ID_TEST.test(text)) {
      for (const id of rules.unresolvedBareIds(text)) wanted.add(id);
    }
    if (prev && text.length <= rules.SHORT_CORRECTION_MAX && CARD_ID_TEST.test(prev)) {
      for (const id of rules.unresolvedBareIds(prev)) wanted.add(id);
    }
    if (wanted.size > 0) {
      // History comes from the same list as text: on a lagging transcript the payload reply is not in raw yet,
      // and slicing raw alone would drop the real previous text (a false bare_card_id block).
      const historyOf = (src) => {
        const all = rules.assistantTextsThisTurn(src, true, 201);
        if (direct && all[all.length - 1] !== direct) all.push(direct);
        return all.slice(-201, -1);
      };
      const historyFast = historyOf(raw);
      topiced = rules.topicedCardIds(historyFast, wanted);
      if (!fullLoaded && topiced.size < wanted.size && historyFast.length < 200) {
        raw = readTranscriptTail(tp);
        fullLoaded = true;
        topiced = rules.topicedCardIds(historyOf(raw), wanted);
      }
    }
  }
  const reason = rules.reasonForTurn({ ...input, topicedCardIds: topiced, ...(stopOnce ? { includeLanguage: false } : {}) }, text, prev);
  if (!reason) return null;
  const { gateMode, recordGate, withPassLine } = require('./lib/gate-mode.js');
  const full = reason + require('./lib/gate-hint.js').gateHint('照上面逐條修正回覆後再結束 turn', 'references/owner-question-guard.md');
  if (gateMode('owner-question-guard') !== 'block') {
    recordGate('owner-question-guard', full);
    return null;
  }
  return { decision: 'block', reason: withPassLine(full, '依上一行修正回覆後再結束這個 turn') };
}


function main() {
  try {
    const guardOn = !rules.optedOut(rules.envBag(), rules.loadCfg());
    if (!guardOn && !rules.replyLanguageActive()) return;
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const out = decide(input && typeof input === 'object' ? input : {}, { guardOn });
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    process.stderr.write(`owner-question-guard: fail-open: ${err && err.message}\n`);
  }
}

function replayLanguage(tp, n = 2) {
  const out = [];
  const lines = fs.readFileSync(tp, 'utf8').split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < n; i -= 1) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if (!e || e.type !== 'assistant') continue;
    const c = e.message && e.message.content;
    const text = Array.isArray(c) ? c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n') : typeof c === 'string' ? c : '';
    if (!text.trim()) continue;
    out.push({ line: i + 1, chars: text.length, cjk: (rules.stripForLanguage(text).match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length, letters: (rules.stripForLanguage(text).match(/[A-Za-z]/g) || []).length, verdict: rules.languageCheck(text) ? 'block' : 'pass' });
  }
  return out;
}

if (require.main === module) {
  if (process.argv[2] === '--replay-language') {
    process.stdout.write(`${JSON.stringify(replayLanguage(process.argv[3], Number(process.argv[4]) || 2))}\n`);
  } else main();
}

module.exports = {
  ...rules,
  decide,
  replayLanguage,
  lastEntryIsAssistantText,
};
