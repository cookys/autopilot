/**
 * Shared rule module for the owner-question Stop hook and scripts/reply-precheck.js.
 * Shared rules: hooks/lib/owner-question-rules.js.
 * Pure checks live here only. The hook adds transcript settling; precheck adds the CLI.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { configPath } = require('../../scripts/lib/config-path.js');
const { classifyFleetRead } = require('../../scripts/lib/pm-readback.js');

// The whole-process.env scanner does not understand regex literals, and the
// backtick in shellQuotePath below opens a template it never closes. A
// process.env after that line is invisible, so this helper stays above it.
function envBag() {
  return process.env;
}

// Safe path characters stay bare so today's copy-paste text does not change.
// Anything else is a single-quoted shell word, with ' written as '\'' .
function shellQuotePath(p) {
  if (/^[A-Za-z0-9_/.:@%+=,-]+$/.test(p)) return p;
  return `'${String(p).replace(/'/g, `'\\''`)}'`;
}
const OPEN_DECISION_JS = path.join(__dirname, '..', '..', 'scripts', 'open-decision.js');
const OPEN_DECISION_CMD = shellQuotePath(OPEN_DECISION_JS);

const REQUEST_ID = /\br-[0-9a-f]{8}\b/i;

// The PM question-gate seat decision (hooks/lib/ask-guard.js): the seat is the session's fleet
// address, never team.json (the <host> incident). 'allow' seats keep today's solo/pm treatment;
// every other seat is gated — blocked after the ask_guard.enforce_from + 1 h warn window.
const askGuard = require('./ask-guard.js');
// Problems that are NOT the owner-question gate itself (they keep applying to a gated seat
// inside the warn window): reply-language, root-scope and card-format lints.
const NON_GATE_RULES = new Set(['reply_language', 'unbound_card', 'bare_card_id']);
const CARD_ID = /\bd-[0-9a-f]{8}\b/gi;
// PM go-ledger entry ids are G plus digits (G25, G29), the id the ledger and the backlog cite.
const GO_LEDGER_ID = /\bG\d+\b/;
// A decision already taken: 已裁:<依據>/<執行席>/<回滾>, three non-empty parts. A real approval ask still needs a card.
const RULED_DECISION = /已裁:([^/\s]+)\/([^/\s]+)\/([^/\s，,。；;、？?：:]+)/;
// A textual scheduling reference, not a claim that this hook queried the fleet.
// ISO calendar day, optionally a UTC/offset timestamp; invalid calendar days do not qualify.
// Group 1 is the task id (only the task_id= form; the fleet task line has none), group 2 the due.
const FLEET_DUE = /\b(?:fleet\s+task\s+[^\n]*?\s--due(?:=|\s+)|task_id=([A-Za-z0-9][A-Za-z0-9_-]{2,63})\s+due=)["']?(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2}))?)(?=["'\s)\],.;:?!，。；：、）？！】]|$)/g;
const ESCAPE_PREFIX = 'OWNER-GUARD-FALSE-POSITIVE';
const MAX_ESCAPES = 8;

// All positive phrase patterns live in this table, matched per clause.
const HIT_PATTERNS = {
  question: [
  // explicit waiting phrases (zh)
  /請(?:你|您)?(?:決定|確認|選|回覆|核准|批准|同意|授權|回答|指示)/, /你說可以我再/, /等你(回答|決定|回覆|確認|說)/, /請你(決定|確認|回答|選)/, /你選好我就/, /你(決定|確認)後我再/,
  // "needs / waits for your <approval verb>": 要你批准、會等你批准、需要您同意、待你授權、等你點頭
  /[要需會得待等請](?:要)?[你您](?:的)?(?:批准|核准|同意|授權|確認|決定|許可|首肯|點頭|拍板|放行|回覆|回答|指示|表態)/,
  /等(?:待|候)?\s*(?:owner|你|您)/i,
  /(?:須|必須|需)經(?:過)?\s*(?:owner|你|您)/i,
  // "after you approve I will ..."
  /[你您](?:批准|核准|同意|授權|確認|決定|點頭|拍板)(?:之後|後|才|再)/,
  // "should I / may I ...嗎": a yes-no question put to the reader, with or without the question mark
  /(?:要我|讓我|需要我|是否要我|我可以|我能|我要不要|我該不該|我應不應該)[^。？?！\n]{0,40}嗎/,
  /(?:可以|能不能|能否|行不行|好不好|對不對|同意|批准|核准|沒問題|ok)\s*嗎/i,
  // explicit waiting phrases (en)
  /\bplease (?:confirm|approve|decide|advise|reply|respond|choose|sign off|let me know)\b/i, /\bshall I\b/i, /\bshould I\b/i, /\bdo you want\b/i, /\bwant me to\b/i, /\bwould you like\b/i,
  /\blet me know (if|whether|which)\b/i, /\bwaiting for (your|you)\b/i,
  /\b(?:awaiting|pending|need|needs|require|requires|waiting (?:on|for))\s+(?:your|the owner'?s?)\s+(?:approval|go-?ahead|decision|confirmation|sign-?off|ok|okay|permission)\b/i,
  /\b(?:waiting|waits) (?:on|for) (?:the )?owner\b/i,
  /\b(?:may I|can I (?:go ahead|proceed|push|merge)|ok(?:ay)? to (?:push|merge|proceed))\b/i,
  // Additional asks from the retired PM Stop hook (bare 要不要 is only a question with ?).
  /你覺得(?:可以|如何|呢|怎樣)|請你(?:看|回)|你(?:同意|決定|選)(?:嗎|哪)/,
  /跟我說一聲|告訴我你|你看(?:要|是)|等你(?:回|選)|你希望.{0,20}(?:就|再)|你點頭|由你決定/,
  ],
  // Operator physical steps are not a phrase list. asksOperatorPhysicalStep is the only matcher.
  'operator-step': [],
  promise: [
    /(?:我會|會提前|到時|再|我)(?:先|再|提前)?開(?:一張)?卡|會提醒[你您]|系統開(?:一張)?卡/,
    /(?:併進|加進|列入)[^。？！\n]{0,40}清單|明(?:天|早)[^。？！\n]{0,40}[你您]/,
    /我會(?:集中|收成)[^。？！\n]{0,20}(?:卡|清單)|我收成一張卡給[你您]/,
    /\bI(?:['’]ll| will)\s+(?:open\s+(?:a\s+)?(?:decision\s+)?card|remind\s+you)\b/i,
  ],
};
// Preserve the existing exported question-pattern API; there is only one source table.
const OWNER_WAIT_PATTERNS = HIT_PATTERNS.question;
// Decision order (recall-biased: a missed owner question costs far more than one extra card prompt):
//   1. strip quotes, code, quote lines, source-comment lines and markdown headings (stripCode); `* ` / `- ` list markers are body text and stay;
//   2. split into sentences, then each sentence into clauses;
//   3. MAIN RULE: a sentence that ENDS with ？ or ? is a question to the owner, unless it is rhetorical (RHETORICAL, a small explicit list)
//      or a title-style sentence ("章節標題：如何…？", TITLE_STYLE);
//   4. WAIT RULE (statements): per clause, CONDITION_ON_OWNER ("沒有你的批准就不能…") is a wait; a NEGATED clause ("沒有要你決定的事") awaits
//      nothing and ONLY that clause is skipped; any other clause that matches OWNER_WAIT_PATTERNS is a wait.
const RHETORICAL = [/不是[^。？?！]*嗎/, /難道/, /豈不是|何嘗不|誰不/, /還有什麼[^。？?！]*嗎|有什麼好[^。？?！]*嗎|怎麼可能/, /\bisn'?t it\b|\bright\?$/i];
const TITLE_STYLE = /^[^：:，,。]{0,16}(?:標題|章節|題目|主題|title|heading|section)\s*[：:]/i;
const ENDS_WITH_QUESTION = /[？?][\s)）"'*_~]*$/;
const CONDITION_ON_OWNER = /(?:沒有|沒|未經|未獲|未得到|缺少)[你您]的?(?:批准|核准|同意|授權|許可|確認)/;
// Explicit negators only. A bare 不 is NOT one: "能不能請你確認", "是不是要你批准" are A-not-A questions, not denials.
const NEGATED = /(?:沒有|沒|無需|不需要|不用|不必|毋須|不會|不要)[^，。,；;、]{0,6}[你您]|\b(?:no|not|nothing|don'?t|doesn'?t|isn'?t)\b[^.,;]{0,24}\b(?:you|your)\b|\bno (?:approval|decision|confirmation)\b/i;
const CLAUSE_SPLIT = /[，,；;：:、]|但是|但|不過|而是|\bbut\b|\bhowever\b/i;
// Bare 你拍板 is an ask. The same words inside a habitual or past role split
// (一直是 / 大多是 … 我起草，你拍板，之後由我維護) describe how the roles worked, not a forward promise.
const BARE_PAIBAN = /(?<![等請要待需會得])你拍板(?!後|再|才)/;
const HABITUAL_ROLE_FRAME = /一直是|一向是|向來是|大多是/;
const ROLE_SPLIT_WORK = /我起草|提方案|由我維護|是我在維護|我在維護|討論出來/;
// A statement that says who set a rule and that changing it changes their standard, closing with the bare
// tail 要你決定, explains the rule; it does not ask for a decision now. Both markers are required and only that
// final clause is exempt, so "換掉評審的事，要你決定。" (no ownership statement) still blocks.
const RULE_OWNERSHIP = /[是由][你您](?:指定|制定|訂|定)的/;
const RULE_CONSEQUENCE = /等於(?:改|換|動)[你您]的/;
const BARE_DECIDE_TAIL = /^要[你您]決定[。.！]?$/;
function explainsOwnerRule(sentence, clause) {
  return RULE_OWNERSHIP.test(sentence) && RULE_CONSEQUENCE.test(sentence) && BARE_DECIDE_TAIL.test(clause.trim());
}
// A sentence that opens by naming a reminder or guard rule and saying what it is or does ("提醒規則是：…") explains
// the rule; the words 卡 / 你 in it ask nothing of the operator. A clause with 請, or the writer's own 我, still counts.
const RULE_EXPLAINER = /^[-*\s]*(?:這條|這個|這支)?(?:提醒|守門|比對)(?:的)?(?:規則|機制)(?:的意思)?(?:是|：|:|只)/;
function explainsReminderRule(sentence, clause) {
  if (asksOperatorPhysicalStep(clause)) return false;
  return RULE_EXPLAINER.test(sentence) && !ENDS_WITH_QUESTION.test(sentence) && !/[請我]/.test(clause);
}
// Promise exemptions only. A physical step is asksOperatorPhysicalStep, decided before this runs,
// so a reminder or a cancellation cannot hide one.
const OPERATOR_ASK = /(?:請|要|需要)[你您]/;
const EXPLAINS_MENTION = /解釋|是指|意思是|規則寫著|規則說明/;
const SYSTEM_REMINDS = /(?:系統|規則|機制|卡片).{0,24}會提醒[你您]/;
const OPERATOR_ACTION = /登入|輸入|執行|操作|貼上|點選|點擊|安裝|確認|批准|核准|處理|按|接上|插/;
// System-reminder / system-opens-card text is an explanation only when no operator
// action follows 提醒你 or 系統 in the same sentence (a later clause still counts).
function systemMentionExempt(clause, sentence) {
  if (/我/.test(clause)) return false;
  let anchor = null;
  if (SYSTEM_REMINDS.test(clause)) anchor = /會提醒[你您]/;
  else if (/開(?:一張)?卡/.test(clause) && /系統/.test(clause)) anchor = /系統/;
  if (!anchor) return false;
  const m = anchor.exec(sentence);
  if (!m) return false;
  return !OPERATOR_ACTION.test(sentence.slice(m.index + m[0].length));
}
function mentionNotAsk(kind, sentence, clause) {
  if (kind !== 'promise') return false;
  if (ENDS_WITH_QUESTION.test(sentence)) return false;
  if (OPERATOR_ASK.test(clause)) return false;
  if (/我會/.test(clause)) return false;
  if (asksOperatorPhysicalStep(clause)) return false;
  if (EXPLAINS_MENTION.test(clause)) return true;
  if (systemMentionExempt(clause, sentence)) return true;
  return false;
}
// First-person negation directly governing a promise verb in the same clause cancels that promise hit.
// Lookbehinds skip A-not-A questions (會不會 / 要不要); (?!的) skips adjectival 不要的.
const PROMISE_FIRST_PERSON_NEG = /(?<!會)不會|(?<!要)不要(?!的)|不打算|不再|沒有要/g;
const PROMISE_NEG_ADVERB = '(?:再|先|又|也|都|就|才|只|還|仍(?:舊)?|依然|直接|主動|自動|自行|隨便|輕易|任意|馬上|立刻|立即|順手|重複|另外|另行|私下|偷偷|額外|暫時|目前|現在|以後|之後|往後|今後|提前|提早|幫[你您]|替[你您]|在|於)';
// A negator governs the promise match only when no separate verb/predicate sits between them:
// either optional adverbials directly before the verb, or a 把/將 object phrase with no polarity flip.
const PROMISE_NEG_DIRECT_GAP = new RegExp(`^\\s*(?:${PROMISE_NEG_ADVERB}\\s*)*$`);
const PROMISE_NEG_DISPOSAL_GAP = new RegExp(`^\\s*(?:${PROMISE_NEG_ADVERB}\\s*)*[把將](?!.*(?:把|將(?!來|近|要)))(?!.*(?:我會|會\\s*(?:${PROMISE_NEG_ADVERB}\\s*)*(?:[把將]|$)))[^。？！\\n]+$`);
// 已知限制（known limits），由 hooks/owner-question-rules-false-block.test.js 的 `known-limit:` 測例釘住目前判定：
//   1.「我把不會把資料外傳的廠商加進清單。」目前放行（理想是擋：這是承諾）——關係子句裡的「不會」被當成主句否定。
//   2.「我不會在明天把例外加進清單。」目前擋（理想是放行）——時間詞「在明天」卡在否定詞與「把」之間，下面兩個 gap 正則都比不中。
//   3.「我不會把門把加進清單。」目前擋（理想是放行）——「門把」的「把」被當成第二個處置標記，gap 正則比不中。
//   後續做法是「同一事項只擋一次」，不再補句型（PM 01M9CQZEZZ）。
function promiseMatchNegated(clause, matchStart) {
  if (clause.startsWith('我會', matchStart)) return false;
  for (const neg of clause.matchAll(PROMISE_FIRST_PERSON_NEG)) {
    if (neg.index >= matchStart) break;
    const negEnd = neg.index + neg[0].length;
    const gap = negEnd >= matchStart ? '' : clause.slice(negEnd, matchStart);
    if (PROMISE_NEG_DIRECT_GAP.test(gap) || PROMISE_NEG_DISPOSAL_GAP.test(gap)) return true;
  }
  return false;
}
function matchesPromise(clause, patterns) {
  return patterns.some((re) => collectSpans(re, clause).some(([start]) => !promiseMatchNegated(clause, start)));
}
// One entry for "does this clause ask the operator to do a physical step?"
// Structure: a cue (請 / 需要你 / 麻煩 / 要你 / 等你) plus an action verb, a bare imperative,
// or a fixed duty phrase, whose object is the step. Completion (已經…完成 / 操作已完成),
// cancellation, and a system-reminder quotation cover only their own span. A frame after
// that span is still a request. A definition predicate (是指 / 意思是) is not a request.
const PHYSICAL_VERB = '(?:重新)?(?:登入|輸入|按下|按一下|按|接上|接下|插上|插入|插|執行|操作|貼上|點選|點擊|安裝|處理|查看|閱讀|參考)';
const STEP_CUE = '(?:請|麻煩)(?:你|您)?|(?:需要|要|等)(?:你|您)';
const CUE_VERB = new RegExp('(?<![不沒非])(?:' + STEP_CUE + ')(?:親手|親自|本人|自己)?' + PHYSICAL_VERB);
const BARE_IMPERATIVE = /^(?:登入|輸入|打|執行|操作|貼上|點選|點擊|安裝|查看|閱讀)(?!到|見|起來)/;
// Exempt only complete operator-noun clauses that describe no action or a completed login.
const OPERATOR_NOUN_NO_ASK = /^操作員(?:(?:本人)?(?:不用|不必|不需要|無需|毋須)(?:親自)?(?:到場|到公司|到機房|處理|操作|登入|動手)|[0-9 /:\-年月日]*已(?:經)?(?:登入一次|登入過一次|登入過|登入))[。.！!]?$/;
const LOGIN_ONCE = /登入[^。？！\n]{0,30}一次/;
const LOGIN_CMD = /(?:輸入|打)\s*\/login\b/;
const DUTY = /要[你您]本人|[你您]自己(?:執行|做|登入|操作)|有空時照做|[你您]要做的事|[你您]只要(?:貼|輸入|執行)|[你您](?:親手|親自)(?:執行|登入|操作|按)|下次(?:到場|到公司)/;
const EN_STEP = /\b(?:you|please)\s+(?:run|execute|log\s*in|sign\s*in|enter|type|click|install)\b/i;
const DEFINITION_OBJECT = /(?:查看|閱讀|參考|看)(?!到|見|起來).{0,8}(?:規則寫著|規則說明)|(?:點選|點擊|執行|操作|貼上|安裝).{0,12}(?:規則寫著|規則說明)/;
const ASK_CUE_SPLIT = /(?:請|麻煩)(?:你|您)|(?:需要|要)(?:你|您)/;

function collectSpans(re, text) {
  const copy = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  const out = [];
  for (const m of text.matchAll(copy)) out.push([m.index, m.index + m[0].length]);
  return out;
}

function shrinkBeforeAsk(text, start, end) {
  const cut = text.slice(start, end).search(ASK_CUE_SPLIT);
  return [start, cut === -1 ? end : start + cut];
}

function doneSpans(text) {
  const patterns = [
    /已(?:經)?[^，。,；;]{0,16}?(?:完成|做完|處理完|執行完|登入|操作)/,
    /(?:登入|操作|步驟|流程)[^，。,；;]{0,10}已(?:經)?(?:完成|做完)?/,
    /做完了|完成了|操作已完成/,
    /已經[^，。,；;]{0,16}完成/,
  ];
  const spans = [];
  for (const re of patterns) {
    for (const span of collectSpans(re, text)) spans.push(shrinkBeforeAsk(text, span[0], span[1]));
  }
  return spans;
}

function cancelSpans(text) {
  const re = /(?:取消(?:這次|本次)?判定|取消這次|不用(?:你|您)|不需要(?:你|您)|不必(?:你|您)|無需(?:你|您)|不要(?:你|您)|沒有要(?:你|您))/g;
  const spans = [];
  for (const m of text.matchAll(re)) {
    const rest = text.slice(m.index + m[0].length);
    const cueAt = rest.search(/(?:請|麻煩)(?:你|您)/);
    const window = cueAt === -1 ? rest.slice(0, 16) : rest.slice(0, cueAt);
    spans.push([m.index, m.index + m[0].length + window.length]);
  }
  return spans;
}

function spanCovers(spans, index) {
  return spans.some(([start, end]) => index >= start && index < end);
}

function asksOperatorPhysicalStep(clause) {
  const t = clause.trim();
  if (!t) return false;
  if (/是指|意思是/.test(t) && !DEFINITION_OBJECT.test(t) && !CUE_VERB.test(t) && !DUTY.test(t) && !EN_STEP.test(t)) return false;
  const governors = doneSpans(t).concat(cancelSpans(t));
  const frames = [
    ...collectSpans(CUE_VERB, t),
    ...collectSpans(LOGIN_ONCE, t),
    ...collectSpans(LOGIN_CMD, t),
    ...collectSpans(DUTY, t),
    ...collectSpans(EN_STEP, t),
    ...collectSpans(DEFINITION_OBJECT, t),
  ];
  const completionClause = /已(?:經)?[^，。]{0,8}(?:完成|做完)|做完了|完成了|操作已完成/.test(t);
  if (BARE_IMPERATIVE.test(t) && !OPERATOR_NOUN_NO_ASK.test(t) && !(completionClause && !ASK_CUE_SPLIT.test(t))) frames.push([0, 1]);
  return frames.some(([index]) => !spanCovers(governors, index));
}
function habitualPastRole(sentence) {
  return HABITUAL_ROLE_FRAME.test(sentence) && ROLE_SPLIT_WORK.test(sentence);
}
// Only one fixed form is exempt: "<plain statement, no ask>已裁:<a>/<b>/<c>，若有異議，請你確認。" with a go-ledger id.
// Anything else in the sentence (another ask, extra clauses, a different tail) keeps it a hit.
const RULED_FIXED_TAIL = /^[，,]\s*若有(?:異議|不同意見)[，,]?\s*請你(?:確認|告知)[。.]?\s*$/;
// The words before 已裁 may only be a plain statement of the decision; anything else (English, other clauses) keeps it a hit.
const RULED_PLAIN_PREFIX = /^[我已決定議裁，,：:\s]*$/;
const PREFIX_ASK = /confirm|approval|please|request|proceed|拍板|請|確認|告知|批准|核准|授權|同意|准許|是否|可否|能否|嗎|[？?]|approve|authori[sz]e|sign[ -]?off|go[ -]ahead|whether|\bobject/i;
function ruledDecision(sentence) {
  const m = RULED_DECISION.exec(sentence);
  if (!m) return false;
  const prefix = sentence.slice(0, m.index);
  const tail = sentence.slice(m.index + m[0].length);
  return GO_LEDGER_ID.test(m[0] + prefix) && RULED_PLAIN_PREFIX.test(prefix) && !PREFIX_ASK.test(m[0]) && RULED_FIXED_TAIL.test(tail);
}

function offValue(v) {
  return typeof v === 'string' && ['off', 'false', '0', 'no'].includes(v.trim().toLowerCase());
}

function optedOut(env, cfg) {
  if (offValue(env.AUTOPILOT_OWNER_QUESTION_GUARD)) return true;
  return cfg.owner_question_guard === false;
}

function bareCardLintOff() {
  return offValue(envBag().AUTOPILOT_BARE_CARD_ID_LINT);
}

function loadCfg() {
  try {
    const c = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    return c && typeof c === 'object' ? c : {};
  } catch { return {}; }
}

function replyLanguageActive(env = envBag(), cfg = null) {
  if (env && env.AUTOPILOT_REPLY_LANGUAGE !== undefined) {
    return typeof env.AUTOPILOT_REPLY_LANGUAGE === 'string' && env.AUTOPILOT_REPLY_LANGUAGE.trim() === 'zh-Hant';
  }
  const c = cfg || loadCfg();
  return Boolean(c && typeof c.reply_language === 'string' && c.reply_language.trim() === 'zh-Hant');
}

const LANGUAGE_MIN_CHARS = 20;
const LANGUAGE_MIN_CJK_RATIO = 0.20;
const LANGUAGE_BLOCK_LEAD = '回覆要用正體中文（技術名詞和 id 可保留原文）；請改寫。';
const CJK_IDEOGRAPH_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/g;
const ASCII_LETTER_RE = /[A-Za-z]/g;
const FILE_EXT_RE = /(?<![A-Za-z0-9_])[A-Za-z0-9._~@-]+\.(?:js|cjs|mjs|jsx|ts|cts|mts|tsx|sh|bash|zsh|ps1|py|rb|go|rs|c|cc|cpp|h|hpp|java|kt|swift|php|cs|lua|pl|sql|md|mdx|txt|rst|json|jsonl|jsonc|yaml|yml|toml|ini|cfg|conf|env|xml|html|htm|css|scss|less|svg|png|jpg|jpeg|gif|webp|ico|pdf|csv|tsv|log|lock|bak|tmp|tar|gz|tgz|zip|xz|zst|patch|diff|service|timer|socket|wasm|proto|graphql|vue|svelte)(?::\d+(?::\d+)?)?(?![A-Za-z0-9_-])/gi;

const SIMPLIFIED_TO_TRADITIONAL = Object.freeze({
  这: '這', 应: '應', 该: '該', 档: '檔', 讯: '訊', 说: '說', 对: '對', 时: '時', 问: '問', 题: '題',
  们: '們', 个: '個', 会: '會', 来: '來', 过: '過', 还: '還', 没: '沒', 么: '麼', 进: '進', 发: '發',
  现: '現', 经: '經', 让: '讓', 实: '實', 码: '碼', 处: '處', 务: '務', 认: '認', 设: '設', 计: '計',
  运: '運', 关: '關', 门: '門', 间: '間', 东: '東', 写: '寫', 选: '選', 项: '項', 测: '測', 试: '試',
  错: '錯', 误: '誤', 输: '輸', 状: '狀', 态: '態', 报: '報', 达: '達', 变: '變', 将: '將', 与: '與',
  动: '動', 届: '屆', 质: '質', 级: '級', 无: '無', 为: '為', 数: '數', 据: '據', 库: '庫', 节: '節', 点: '點',
  // Unambiguous high-frequency additions (01M8NYEPQ2): each key is Simplified-only, never a legal Traditional character.
  罢: '罷', 备: '備', 笔: '筆', 币: '幣', 毕: '畢', 边: '邊', 宾: '賓', 补: '補', 参: '參', 层: '層',
  产: '產', 长: '長', 厂: '廠', 车: '車', 彻: '徹', 称: '稱', 齿: '齒', 虫: '蟲', 础: '礎', 储: '儲',
  触: '觸', 传: '傳', 创: '創', 从: '從', 带: '帶', 单: '單', 担: '擔', 当: '當', 党: '黨', 导: '導',
  灯: '燈', 邓: '鄧', 敌: '敵', 递: '遞', 电: '電', 垫: '墊', 调: '調', 订: '訂', 顶: '頂', 断: '斷',
  队: '隊', 吨: '噸', 夺: '奪', 儿: '兒', 飞: '飛', 费: '費', 纷: '紛', 风: '風', 负: '負', 盖: '蓋',
  赶: '趕', 给: '給', 贡: '貢', 构: '構', 购: '購', 观: '觀', 规: '規', 国: '國', 汉: '漢', 号: '號',
  贺: '賀', 护: '護', 画: '畫', 话: '話', 怀: '懷', 环: '環', 换: '換', 黄: '黃', 汇: '匯', 货: '貨',
  击: '擊', 机: '機', 积: '積', 极: '極', 记: '記', 际: '際', 济: '濟', 继: '繼', 价: '價', 驾: '駕',
  艰: '艱', 检: '檢', 简: '簡', 见: '見', 键: '鍵', 奖: '獎', 讲: '講', 结: '結', 紧: '緊', 惊: '驚',
  旧: '舊', 剧: '劇', 开: '開', 乐: '樂', 类: '類', 离: '離', 礼: '禮', 厉: '厲', 丽: '麗', 联: '聯',
  链: '鏈', 两: '兩', 灵: '靈', 领: '領', 刘: '劉', 龙: '龍', 楼: '樓', 录: '錄', 虑: '慮', 论: '論',
  马: '馬', 卖: '賣', 满: '滿', 梦: '夢', 灭: '滅', 难: '難', 脑: '腦', 农: '農', 欧: '歐', 盘: '盤',
  评: '評', 苹: '蘋', 凭: '憑', 启: '啟', 气: '氣', 迁: '遷', 钱: '錢', 强: '強', 桥: '橋', 亲: '親',
  轻: '輕', 请: '請', 区: '區', 权: '權', 劝: '勸', 确: '確', 热: '熱', 荣: '榮', 软: '軟', 赛: '賽',
  伤: '傷', 烧: '燒', 审: '審', 声: '聲', 圣: '聖', 师: '師', 湿: '濕', 适: '適', 书: '書', 属: '屬',
  帅: '帥', 双: '雙', 顺: '順', 丝: '絲', 孙: '孫', 汤: '湯', 体: '體', 条: '條', 铁: '鐵', 听: '聽',
  头: '頭', 图: '圖', 团: '團', 万: '萬', 网: '網', 维: '維', 伟: '偉', 卫: '衛', 温: '溫', 习: '習',
  戏: '戲', 细: '細', 县: '縣', 线: '線', 响: '響', 协: '協', 兴: '興', 须: '須', 许: '許', 续: '續',
  压: '壓', 严: '嚴', 页: '頁', 业: '業', 艺: '藝', 议: '議', 译: '譯', 阴: '陰', 营: '營', 优: '優',
  邮: '郵', 犹: '猶', 远: '遠', 愿: '願', 约: '約', 阅: '閱', 杂: '雜', 灾: '災', 赞: '贊', 脏: '髒',
  则: '則', 择: '擇', 贼: '賊', 扎: '紮', 战: '戰', 张: '張', 账: '賬', 种: '種', 众: '眾', 烛: '燭',
  诸: '諸', 转: '轉', 庄: '莊', 装: '裝', 资: '資', 总: '總', 组: '組', 钻: '鑽', 隶: '隸', 惯: '慣',
  滚: '滾', 缓: '緩', 献: '獻', 贯: '貫', 缴: '繳', 编: '編', 缩: '縮', 镜: '鏡', 钩: '鉤', 铺: '鋪',
  额: '額', 颜: '顏', 显: '顯', 驱: '驅', 验: '驗', 骑: '騎', 鱼: '魚', 鸟: '鳥', 鸡: '雞', 麦: '麥',
  齐: '齊', 闭: '閉', 闪: '閃', 闲: '閒', 阶: '階', 阵: '陣', 陆: '陸', 陈: '陳', 隐: '隱', 雾: '霧',
  顾: '顧', 预: '預', 频: '頻', 颗: '顆', 饭: '飯', 饮: '飲', 馆: '館', 驻: '駐', 鲜: '鮮', 浏: '瀏',
  滤: '濾', 灶: '竈', 炉: '爐', 烂: '爛', 杀: '殺', 杨: '楊', 样: '樣', 桨: '槳', 欢: '歡', 异: '異',
  挂: '掛', 拟: '擬', 拥: '擁', 摄: '攝', 摆: '擺', 旷: '曠', 晓: '曉', 暂: '暫', 标: '標', 栏: '欄',
  树: '樹', 椭: '橢', 毁: '毀', 浅: '淺', 渐: '漸', 湾: '灣', 爷: '爺', 牵: '牽', 独: '獨', 猎: '獵',
  琐: '瑣', 疗: '療', 盏: '盞', 监: '監', 矿: '礦', 税: '稅', 稳: '穩', 穷: '窮', 窃: '竊', 筑: '築',
  签: '簽', 粮: '糧', 纠: '糾', 红: '紅', 纪: '紀', 纯: '純', 纱: '紗', 纸: '紙', 纹: '紋', 纺: '紡',
  练: '練', 织: '織', 终: '終', 绍: '紹', 绑: '綁', 绕: '繞', 绘: '繪', 络: '絡', 绝: '絕', 统: '統',
  综: '綜', 绿: '綠', 缘: '緣', 罗: '羅', 翘: '翹', 聪: '聰', 肃: '肅', 肠: '腸', 肤: '膚', 肿: '腫',
  胜: '勝', 胆: '膽', 脉: '脈', 脱: '脫', 腊: '臘', 舰: '艦', 芦: '蘆', 苏: '蘇', 萝: '蘿',
  药: '藥', 蓝: '藍', 蚀: '蝕', 衬: '襯', 袜: '襪', 觉: '覺', 览: '覽', 证: '證', 识: '識', 诉: '訴',
  诗: '詩', 诚: '誠', 诞: '誕', 读: '讀', 课: '課', 谁: '誰', 谈: '談', 谋: '謀', 谢: '謝', 谱: '譜',
  贝: '貝', 贞: '貞', 财: '財', 责: '責', 贤: '賢', 败: '敗', 贩: '販', 贱: '賤', 贴: '貼', 贵: '貴',
  贷: '貸', 赋: '賦', 赌: '賭', 赏: '賞', 赐: '賜', 赔: '賠', 赖: '賴', 赚: '賺', 赠: '贈', 赵: '趙',
  趋: '趨', 跃: '躍', 践: '踐', 踪: '蹤', 轨: '軌', 轩: '軒', 轮: '輪', 轰: '轟', 载: '載', 较: '較',
  辅: '輔', 辆: '輛', 辈: '輩', 辉: '輝', 辑: '輯', 辞: '辭', 辽: '遼', 迈: '邁', 违: '違', 连: '連',
  迟: '遲', 逻: '邏', 遗: '遺', 邻: '鄰', 郑: '鄭', 酱: '醬', 释: '釋', 针: '針', 钉: '釘', 钓: '釣',
  钢: '鋼', 钥: '鑰', 钮: '鈕', 铃: '鈴', 铜: '銅', 铭: '銘', 银: '銀', 锁: '鎖', 锅: '鍋', 镇: '鎮',
  闯: '闖', 闷: '悶', 闹: '鬧', 阳: '陽', 陕: '陝', 险: '險', 随: '隨', 雏: '雛', 静: '靜', 韩: '韓',
  顿: '頓', 颁: '頒', 颂: '頌', 飘: '飄', 饰: '飾', 饱: '飽', 饼: '餅', 馈: '饋', 驳: '駁', 驶: '駛',
  骂: '罵', 骄: '驕', 骗: '騙', 鸣: '鳴', 鸭: '鴨', 鸿: '鴻', 鹅: '鵝', 鹤: '鶴', 龄: '齡', 龟: '龜',
});

// Simplified-looking characters that are also legal or ambiguous in Traditional text: NOT in the table above (false-block risk).
// Examples: 准 (核准、批准), 游 (游標、游離), 划 (划算), 内 (variant), 脚 (variant of 腳), 里 (里長), 后 (皇后), 干 (干涉), 周, 术, 范, 面, 台, 只, 几 (发 stays in the table: 發 dominates; 髮 is the rare reading).
const SIMPLIFIED_NEEDS_CONTEXT = Object.freeze(['范', '复', '干', '后', '获', '里', '历', '术', '系', '钟', '周', '杆', '面', '台', '只', '几', '划', '内', '游', '准', '霉', '脚']);

// Strip code, URLs, paths and machine ids before measuring reply language; quoted 「」 Chinese stays.
function stripForLanguage(text) {
  if (typeof text !== 'string' || !text) return '';
  let t = text.replace(/```[\s\S]*?(?:```|$)/g, ' ');
  t = t.replace(/(?:^|\n)[ \t]*~~~[\s\S]*?(?:\n[ \t]*~~~|$)/g, '\n');
  t = t.replace(/(`+)((?:(?!\1)[^\n])*)\1/g, ' ');
  t = t.replace(/\[[^\]]*\]\([^)]*\)/g, ' ');
  t = t.replace(/\[[^\]]+\]/g, ' ');
  t = t.replace(/\bhttps?:\/\/[A-Za-z0-9._~:/?#@!$&*+=%-]+/gi, ' ');
  t = t.replace(/\b(?:localhost|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})(?::\d+)?\/[A-Za-z0-9._~:/?#@!$&*+=%-]*/gi, ' ');
  t = t.replace(/(?:~|\.{1,2})?\/[A-Za-z0-9._~+:@#/-]+|[A-Za-z0-9._~+@:-]+\/[A-Za-z0-9._~+:@#/-]*/g, ' ');
  t = t.replace(FILE_EXT_RE, ' ');
  t = t.replace(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g, ' ');
  t = t.replace(/(?<![A-Za-z0-9-])--[a-z][a-z0-9-]*(?![A-Za-z0-9-])/g, ' ');
  t = t.replace(/(?<![A-Za-z0-9._-])(?=[A-Za-z0-9._-]*\d)(?=[A-Za-z0-9._-]*[.-])[A-Za-z0-9._-]+(?![A-Za-z0-9._-])/g, ' ');
  t = t.replace(/\bd-[0-9a-f]{8}\b/gi, ' ');
  t = t.replace(/\br-[0-9a-f]{8}\b/gi, ' ');
  t = t.replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/gi, ' ');
  t = t.replace(/\b[0-9a-f]{7,64}\b/gi, ' ');
  return t;
}

function languageCheck(text) {
  const stripped = stripForLanguage(text);
  const cjk = (stripped.match(CJK_IDEOGRAPH_RE) || []).length;
  const letters = (stripped.match(ASCII_LETTER_RE) || []).length;
  const total = letters + cjk;
  const ratio = total > 0 ? cjk / total : null;
  const lowRatio = total >= LANGUAGE_MIN_CHARS && ratio < LANGUAGE_MIN_CJK_RATIO;
  const simplified = [];
  const seen = new Set();
  const unquoted = stripped.replace(/「[^」\r\n]*」|『[^』\r\n]*』|“[^”\r\n]*”|"[^"\r\n]*"/g, ' ');
  for (const ch of unquoted) {
    const trad = SIMPLIFIED_TO_TRADITIONAL[ch];
    if (trad && !seen.has(ch)) {
      seen.add(ch);
      simplified.push(`${ch}→${trad}`);
      if (simplified.length >= 5) break;
    }
  }
  if (!lowRatio && !simplified.length) return null;
  const parts = [LANGUAGE_BLOCK_LEAD];
  if (lowRatio) {
    const pct = Number((ratio * 100).toFixed(1));
    parts.push(`中文字比例 ${pct}%（需至少 ${Math.round(LANGUAGE_MIN_CJK_RATIO * 100)}%）。`);
  }
  if (simplified.length) {
    parts.push(`偵測到簡體字：${simplified.join('、')}。`);
  }
  return {
    decision: 'block',
    reason: parts.join(''),
    cjk,
    letters,
    ratio,
    simplified,
  };
}

// Drop fenced blocks and inline code: a question mark inside code is not a question to the owner.
// Also drop quoted text (「」 『』 “” "") and Markdown quote lines (> ...): a relayed question is not ours to the owner.
const QUOTED = [/「[^」]*」/g, /『[^』]*』/g, /“[^”]*”/g, /"[^"]*"/g];
const HEADING_MARK = '\u0001';
const LABEL_MARK = '\u0002'; // a self-answered title line: no hit of any class (the body under it is still checked)
// A standalone heading-style line that the next line answers or fills: a short label ("等你決定的卡片"), or a
// self-answered "why" title ("為什麼要盯著 repo？" then "因為..."). A bold-only line counts as a title unless it
// addresses the owner ("你/您/請/嗎/要不要/是否"). A question line with no body under it never qualifies.
const ANSWER_START = /^\s*(?:答[：:]|因為|因|由於|原因|簡單說|所以)/;
const OWNER_ADDRESS = /[你您請]|嗎|要不要|是否|可以|能不能|還是|[選哪]|該不該/;
const LABEL_DIRECTIVE = /^請|要不要|是否|嗎|還是|麻煩|拜託/; // a label never starts a request to the owner
const LABEL_NOUN = /(?:卡片|清單|項目|事項|題目|說明|結論|原因|做法|狀態|進度|摘要|重點|背景|結果)$/;
function isSelfAnsweredHeading(line, next) {
  if (typeof next !== 'string' || !next.trim()) return false;
  const t = line.trim();
  const bold = /^\*\*[^*]+\*\*$/.test(t);
  const bare = t.replace(/^\*\*(.*)\*\*$/, '$1').trim();
  if (!bare || bare.length > 40 || /^(?:[-*+]\s|\d+[.)]\s|[>#])/.test(t)) return false;
  if (!/[？?]$/.test(bare)) return LABEL_NOUN.test(bare) && !LABEL_DIRECTIVE.test(bare) && !/[。！!：:，,.；;]$/.test(bare) && bare.length <= 20;
  return !OWNER_ADDRESS.test(bare) && (ANSWER_START.test(next) || bold);
}

function stripCode(text) {
  let t = text.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/`([^`\n]*)`/g,
    (_, code) => /^(?:\/login\b|d-[0-9a-f]{8}$|fleet\s+task\s|task_id=)/i.test(code) ? code : ' ');
  // Quoting a due value is shell syntax, not a relayed lane quote.
  t = t.replace(/((?:--due(?:=|\s+)|due=))["'](\d{4}-\d{2}-\d{2}(?:T[\d:+Z-]+)?)["']/g, '$1$2');
  // quote lines, `//` comment lines, markdown headings, and the lines of a real (unclosed-until-`*/`) block comment; list bullets `* ` / `- ` stay
  let inBlock = false;
  t = t.split('\n').filter((l) => {
    if (inBlock) { if (l.includes('*/')) inBlock = false; return false; }
    if (/^\s*\/\*/.test(l)) { if (!l.includes('*/')) inBlock = true; return false; }
    return !/^\s*(>|\/\/)/.test(l);
  }).map((l, i, arr) => (isSelfAnsweredHeading(l, arr.slice(i + 1).find((x) => x.trim())) ? LABEL_MARK + l.trim().replace(/^\*\*(.*)\*\*$/, '$1') : l.replace(/^\s*#{1,6}\s+/, HEADING_MARK))).join('\n'); // a heading keeps its text; HEADING_MARK only switches off the question-mark rule for it
  for (const re of QUOTED) t = t.replace(re, ' ');
  return t;
}

// ASCII ? ! . end a sentence before whitespace, the end of text, or a CJK / full-width character ("嗎?如果"); a URL query "a?b=1" and "v1.2" are not sentence ends.
function sentences(text) {
  const body = stripCode(text).split('\n').filter((line) => !parseEscape(line.trim())).join('\n');
  const parts = body.split(/(?<=[。？！])\s*|(?<=[?!.])(?=\s|$|[\u3000-\u9fff\uff00-\uffef])\s*|\n+/).map((s) => s.trim()).filter(Boolean);
  // A line ending in a colon (bold allowed) and the bullet lines right under it are one sentence.
  const out = [];
  for (let i = 0; i < parts.length; i += 1) {
    let cur = parts[i];
    if (COLON_HEADER.test(cur)) {
      while (i + 1 < parts.length && BULLET_START.test(parts[i + 1])) { cur += ' ' + parts[i + 1]; i += 1; }
    }
    out.push(cur);
  }
  return out;
}
const COLON_HEADER = /[：:][\s*_~]*$/;
const BULLET_START = /^[-*]\s/;

// The speaker's own remaining work is not an operator step and does not need a request id.
// A question mark or an address to 你/您 keeps the sentence a real ask.
function speakerOwnWork(sentence) {
  const t = sentence.trim();
  if (ENDS_WITH_QUESTION.test(t)) return false;
  if (/(?:請|麻煩)(?:你|您)|(?:需要|要|等)(?:你|您)|[你您]/.test(t)) return false;
  if (/張單要整理/.test(t) && /回報\s*PM/.test(t)) return true;
  return /^[-*]\s+\S/.test(t) && /(?:核對|整理|回報|還剩)/.test(t);
}

// One hit per sentence, with every matching class. Exemptions are evaluated separately.
function findHits(text) {
  const hits = [];
  for (const raw of sentences(text)) {
    if (raw.startsWith(LABEL_MARK)) continue;
    const heading = raw.startsWith(HEADING_MARK);
    const s = heading ? raw.slice(1).trim() : raw;
    if (speakerOwnWork(s)) continue;
    // exclusions are scoped to the question-mark rule only; the wait rule below always runs
    const classes = new Set();
    if (!heading && !TITLE_STYLE.test(s) && ENDS_WITH_QUESTION.test(s) && !RHETORICAL.some((re) => re.test(s))) classes.add('question');
    for (const clause of s.split(CLAUSE_SPLIT)) {
      if (CONDITION_ON_OWNER.test(clause)) classes.add('question');
      // Physical-step structure runs before cancellation and reminder exemptions.
      // Those exemptions cover only their own span inside asksOperatorPhysicalStep.
      if (asksOperatorPhysicalStep(clause)) classes.add('operator-step');
      if (NEGATED.test(clause)) continue;
      if (explainsOwnerRule(s, clause)) continue;
      if (explainsReminderRule(s, clause)) continue;
      for (const [kind, patterns] of Object.entries(HIT_PATTERNS)) {
        if (kind === 'operator-step') continue;
        if (mentionNotAsk(kind, s, clause)) continue;
        const matched = kind === 'promise'
          ? matchesPromise(clause, patterns)
          : patterns.some((re) => re.test(clause));
        if (matched) classes.add(kind);
      }
      if (BARE_PAIBAN.test(clause) && !habitualPastRole(s)) classes.add('question');
    }
    if (classes.size && !ruledDecision(s)) hits.push({ sentence: s, classes: [...classes] });
  }
  return hits;
}

function findOwnerQuestion(text) { return findHits(text)[0]?.sentence || null; }

// A task's fleet record as JSON (fields top level: next_evidence_due, hard_deadline, state).
// The default shells out to `fleet task show <id> --json`; tests inject a fake so a test
// never runs a real fleet. Returns the parsed object, or null when the exit status is not 0,
// the output is not a JSON object, or the fleet binary is missing. Exit 3/4 and a timeout are
// unknown: null does not count as a task that has a due (the due escape stays closed).
const FLEET_BUDGET_MS = 1000;
let fleetBudgetEnd = null;
// Ms left of the shared 1 s fleet budget of this evaluation (started by the first fleet call: whoami or task show).
function fleetLeftMs() {
  if (fleetBudgetEnd === null) fleetBudgetEnd = Date.now() + FLEET_BUDGET_MS;
  return fleetBudgetEnd - Date.now();
}
function defaultFleetTaskLookup(id) {
  // 即時，因為 task show 沒有 --max-age；lookupTask 同一次評估對同一個 task id 只讀一次。
  // R8: one 1 s budget for all lookups of this hook run, so a hung hub costs 1 s in total, not 2 s per id.
  // Same breaker as the other Stop hooks (scripts/lib/fleet-hub-breaker.js): an open breaker costs no spawn; a read cut
  // at this hook's own cap records a SOFT open, a verdict reader still reads live, bounded by VERDICT_SOFT_MS.
  const breaker = require('../../scripts/lib/fleet-hub-breaker.js');
  const left = Math.min(fleetLeftMs(), breaker.VERDICT_SOFT_MS);
  const g = left > 0 ? breaker.begin(process.env, 'fleet', { verdict: true }) : { open: false };
  const r = left > 0 && !g.open
    ? spawnSync('fleet', ['task', 'show', id, '--json'], {
      encoding: 'utf8',
      timeout: g.probe ? Math.min(left, g.probeTimeoutMs || left) : left,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
    })
    : { status: null, error: { code: g.open ? 'hub_down' : 'ETIMEDOUT' }, stdout: '', stderr: '' };
  if (left > 0 && !g.open) {
    breaker.report(process.env, 'fleet', g, breaker.isHubFailure({ error: r.error && (r.error.code || r.error.message), signal: r.signal, status: r.status }), 'soft');
  }
  // Exit 3/4, a signal, a null status, a timeout, or any other non-zero that does not prove
  // the task is absent: do not parse stdout. A truncated JSON body must not count as a due.
  // Null stays the conservative result. Those unread cases also say 狀態未知.
  const kind = classifyFleetRead(r);
  if (kind.kind !== 'ok') {
    const errCode = r.error && (r.error.code || r.error.message) || r.signal || '';
    if (kind.kind === 'unknown') {
      try {
        process.stderr.write(`owner-question: 狀態未知：fleet task show ${id} 讀失敗或截斷${r.status != null ? ` exit ${r.status}` : ''}${errCode ? ` ${errCode}` : ''}。補救：重跑 fleet task show，或查 counts。\n`);
      } catch { /* diagnostic only; the due escape stays closed */ }
    }
    return null;
  }
  try {
    const parsed = JSON.parse(r.stdout);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    try {
      process.stderr.write(`owner-question: 狀態未知：fleet task show ${id} 讀失敗或截斷（bad json: ${e.message}）。補救：重跑 fleet task show，或查 counts。\n`);
    } catch { /* diagnostic only */ }
    return null;
  }
}

let fleetTaskLookup = defaultFleetTaskLookup;
// One lookup per task id per evaluation. Null outside an evaluation so the next call re-reads fleet.
let taskCache = null;
// Per-evaluation cache for rootState and askGuard.decide so one reasonForTurn never repeats I/O or whoami.
let evalCache = null;

function setFleetTaskLookup(fn) {
  fleetTaskLookup = typeof fn === 'function' ? fn : defaultFleetTaskLookup;
  taskCache = null;
}

function withShowCache(fn) {
  if (taskCache) return fn();
  taskCache = new Map();
  evalCache = { root: new Map(), seat: new Map() };
  fleetBudgetEnd = null; // a new evaluation gets a new 1 s fleet budget
  try { return fn(); }
  finally { taskCache = null; evalCache = null; fleetBudgetEnd = null; }
}

function lookupTask(id) {
  if (!taskCache) return fleetTaskLookup(id);
  if (!taskCache.has(id)) taskCache.set(id, fleetTaskLookup(id));
  return taskCache.get(id);
}

// A due field counts only when it is a non-empty value other than the fleet placeholder "-".
function realDues(task) {
  return [task.next_evidence_due, task.hard_deadline].filter((v) => typeof v === 'string' && v !== '' && v !== '-');
}

// An id written as task_id=<id> is judged with its quoted due (quotedDueIsReal), not here.
const TASK_ID = /(?<!task_id=)\b[0-9A-HJKMNP-TV-Z]{26}\b/g;
// A 26-char fleet task id written in the sentence counts when that task really has a due.
function namesTaskWithDue(sentence) {
  return [...sentence.matchAll(TASK_ID)].some(([id]) => {
    const task = lookupTask(id);
    return Boolean(task) && typeof task === 'object' && realDues(task).length > 0;
  });
}

// A quoted `task_id=<ID> due=<T>` is real only when the task exists, <T> is not later than the
// task's earliest fleet due, and that due is not already past at `now` (opts.now, ms; Date.now()).
function quotedDueIsReal(taskId, due, now) {
  const task = lookupTask(taskId);
  if (!task || typeof task !== 'object') return false; // unknown task
  const fleet = realDues(task);
  if (!fleet.length) return false; // the task has no due
  let earliest = null;
  for (const v of fleet) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && (earliest === null || ms < earliest)) earliest = ms;
  }
  if (earliest === null) return false;
  if (earliest < now) return false; // the real due is already past
  return Date.parse(due) <= earliest; // the quoted time must not beat the real due
}

function hasDueTask(sentence, opts = {}) {
  return withShowCache(() => hasDueTaskNow(sentence, opts));
}

function hasDueTaskNow(sentence, opts) {
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  if (namesTaskWithDue(sentence)) return true;
  return [...sentence.matchAll(FLEET_DUE)].some(([, taskId, due]) => {
    const day = due.slice(0, 10);
    const date = new Date(`${day}T00:00:00Z`);
    if (!(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day)) return false;
    if (!Number.isFinite(Date.parse(due))) return false;
    if (taskId === undefined) return true; // a fleet task line has no id to check: today's behaviour
    return quotedDueIsReal(taskId, due, now);
  });
}

function hasLiveCard(sentence, cwd, excludedIds = null) {
  const ids = [...sentence.matchAll(CARD_ID)];
  if (!ids.length) return false;
  try {
    const { findCard } = require('../../scripts/open-decision.js');
    const { cardState } = require('../../src/status/scope-key.js');
    return ids.some(([id]) => {
      const norm = id.toLowerCase();
      if (excludedIds && excludedIds.has(norm)) return false;
      const card = findCard(cwd, norm, { all: true });
      return card && ['open', 'awaiting_operator_action'].includes(cardState(card.entry));
    });
  } catch {
    return false;
  }
}

const BARE_CARD_CLASS = 'bare_card_id';
const ESCAPE_CLASSES = new Set([...Object.keys(HIT_PATTERNS), BARE_CARD_CLASS]);
const TITLE_LABEL = /(?:標題|章節|題目|主題|title|heading|section)\s*[：:][ \t]*[^\n]*$/i;

function parseEscape(line) {
  const m = line.match(/^OWNER-GUARD-FALSE-POSITIVE \[([a-z_,-]+)\] (.+) :: (\S.{0,239})$/);
  if (!m) return null;
  const classes = m[1].split(',');
  if (classes.some((c) => !ESCAPE_CLASSES.has(c))) return null;
  return { sentence: m[2], classes: [...new Set(classes)].sort().join(',') };
}

function escapeRecords(text) {
  const lines = stripCode(text).split('\n').map((l) => l.trim()).filter((l) => l.startsWith(ESCAPE_PREFIX));
  if (lines.length > MAX_ESCAPES) return [];
  return lines.map(parseEscape).filter(Boolean);
}

function splitParagraphs(stripped) {
  const blocks = stripped.split(/\r?\n[ \t]*\r?\n+/);
  const out = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    let cur = [];
    for (const line of lines) {
      if (/^\s*[-*]\s/.test(line) && cur.length) {
        out.push(cur.join('\n'));
        cur = [line];
      } else {
        cur.push(line);
      }
    }
    if (cur.length) out.push(cur.join('\n'));
  }
  return out;
}

function paragraphHasTaskId(text, sentence) {
  const normS = sentence.replace(/\s+/g, ' ').trim();
  if (!normS) return false;
  for (const p of splitParagraphs(stripCode(text))) {
    if (p.replace(/\s+/g, ' ').includes(normS) && namesTaskWithDue(p)) return true;
  }
  return false;
}

function unresolvedHits(text, cwd = process.cwd(), excludedIds = null) {
  return withShowCache(() => unresolvedHitsNow(text, cwd, excludedIds));
}

function unresolvedHitsNow(text, cwd, excludedIds) {
  const escapes = escapeRecords(text);
  return findHits(text).filter(({ sentence, classes }) => !hasLiveCard(sentence, cwd, excludedIds) && !hasDueTask(sentence)
    && !paragraphHasTaskId(text, sentence)
    && !escapes.some((e) => e.sentence === sentence && e.classes === [...classes].sort().join(',')));
}

function blankSpan(chars, start, end) {
  for (let i = start; i < end; i += 1) {
    if (chars[i] !== '\n') chars[i] = ' ';
  }
}

// Length-preserving copy of stripCode's exclusions, plus every inline span (a span
// whose whole content is a card id still counts for the question rule, not for this one).
// Escape lines are blanked so the id on the marker is not itself a hit. Subjects are
// judged on the original text, so a preceding 「主題」 stays visible to the check.
function maskBareExclusions(text) {
  const chars = text.split('');
  for (const m of text.matchAll(/```[\s\S]*?(```|$)/g)) blankSpan(chars, m.index, m.index + m[0].length);
  let working = chars.join('');
  for (const m of working.matchAll(/`([^`\n]*)`/g)) blankSpan(chars, m.index, m.index + m[0].length);
  working = chars.join('');
  const lines = working.split('\n');
  let offset = 0;
  let inBlock = false;
  for (const line of lines) {
    let drop = false;
    if (inBlock) {
      drop = true;
      if (line.includes('*/')) inBlock = false;
    } else if (/^\s*\/\*/.test(line)) {
      drop = true;
      if (!line.includes('*/')) inBlock = true;
    } else if (/^\s*(>|\/\/)/.test(line) || parseEscape(line.trim())) {
      drop = true;
    }
    if (drop) blankSpan(chars, offset, offset + line.length);
    offset += line.length + 1;
  }
  working = chars.join('');
  for (const re of QUOTED) {
    re.lastIndex = 0;
    for (const m of working.matchAll(re)) blankSpan(chars, m.index, m.index + m[0].length);
    re.lastIndex = 0;
  }
  return chars.join('');
}

function subjectTextOk(inner) {
  return inner.replace(/\s/g, '').length >= 2;
}

function bareSubjectOk(text, index, idLength) {
  const before = text.slice(0, index);
  const after = text.slice(index + idLength);
  const open = /^[ \t]*([（(])/.exec(after);
  if (open) {
    const close = open[1] === '（' ? '）' : ')';
    const rest = after.slice(open[0].length);
    const end = rest.indexOf(close);
    if (end >= 0 && subjectTextOk(rest.slice(0, end))) return true;
  }
  const quoted = /「([^」]*)」[ \t]*$/.exec(before);
  if (quoted && subjectTextOk(quoted[1])) return true;
  return TITLE_LABEL.test(before);
}

// Escapes apply; the bare-id off switch does not. Unique ids, first bare occurrence order.
function unresolvedBareIds(text) {
  const escapes = escapeRecords(text);
  const masked = maskBareExclusions(text);
  const out = [];
  const seen = new Set();
  for (const m of masked.matchAll(/\bd-[0-9a-f]{8}\b/gi)) {
    const id = m[0].toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    if (bareSubjectOk(text, m.index, m[0].length)) continue;
    if (escapes.some((e) => e.classes.split(',').includes(BARE_CARD_CLASS) && e.sentence.toLowerCase() === id)) {
      continue;
    }
    out.push(id);
  }
  return out;
}

function topicedCardIds(texts, wantedIds = null) {
  const ids = new Set();
  const wanted = wantedIds instanceof Set && wantedIds.size ? wantedIds : null;
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const s = String(texts[i]);
    if (!/\bd-[0-9a-f]{8}\b/i.test(s)) continue;
    let candidates = null;
    if (wanted) {
      candidates = [];
      for (const [id] of s.matchAll(/\bd-[0-9a-f]{8}\b/gi)) {
        const lower = id.toLowerCase();
        if (wanted.has(lower) && !ids.has(lower)) candidates.push(lower);
      }
      if (!candidates.length) continue;
    }
    const bare = new Set(unresolvedBareIds(s));
    if (candidates) {
      for (const lower of candidates) {
        if (!bare.has(lower)) ids.add(lower);
      }
      if (ids.size >= wanted.size) break;
    } else {
      for (const [id] of s.matchAll(/\bd-[0-9a-f]{8}\b/gi)) {
        if (!bare.has(id.toLowerCase())) ids.add(id.toLowerCase());
      }
    }
  }
  return ids;
}

function bareCardReason(ids) {
  return `這些卡片編號旁邊沒有白話主題，操作員看不出每張卡是什麼：${ids.join('、')}。`
    + '編號後面緊接（主題）或 (主題)，主題至少兩個非空白字；或編號前面緊接「主題」，或「標題：」「章節：」「題目：」「主題：」這類標籤。'
    + '合格例子：d-47602dd8（週一手機重連 Wi-Fi）。'
    + '若為誤判，每個編號各加一行 OWNER-GUARD-FALSE-POSITIVE [bare_card_id] <編號> :: 理由。';
}

// Fast existence check matching scripts/session-mode.js markerDir/normalizeSessionId so a session
// without a marker file does not load the 2,200-line session-mode module on every Stop (~30 ms).
function sessionMarkerExists(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  try {
    const env = envBag();
    const dir = env.AUTOPILOT_SESSION_MODE_DIR || path.join(os.homedir(), '.autopilot', 'session-mode');
    const norm = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    return fs.existsSync(path.join(dir, `${norm}.json`));
  } catch { return false; }
}

// Where this session's root is and whether a card it already opened landed outside it. Fail-open: any error => { root: null, unbound: [] }.
function rootState(input) {
  try {
    if (typeof input.session_id !== 'string' || !input.session_id) return { root: null, unbound: [] };
    if (!sessionMarkerExists(input.session_id)) return { root: null, unbound: [] };
    const sm = require('../../scripts/session-mode.js');
    const { root, session } = sm.readSessionRoot(input.session_id, { liveBase: require('../live-session-lib.js').liveBase() });
    if (!root) return { root: null, unbound: [] };
    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
    return { root, unbound: require('../../scripts/open-decision.js').unboundCardsOf(cwd, session) };
  } catch { return { root: null, unbound: [] }; }
}

function cachedRootState(input) {
  if (!evalCache) return rootState(input);
  const key = `${input.session_id || ''}\0${input.cwd || ''}`;
  if (!evalCache.root.has(key)) evalCache.root.set(key, rootState(input));
  return evalCache.root.get(key);
}

function cachedSeatDecision(cwd) {
  if (!evalCache) return askGuard.decide({ env: envBag(), cwd, whoamiBudgetMs: fleetLeftMs });
  if (!evalCache.seat.has(cwd)) evalCache.seat.set(cwd, askGuard.decide({ env: envBag(), cwd, whoamiBudgetMs: fleetLeftMs }));
  return evalCache.seat.get(cwd);
}

// Autonomous = an unexpired orchestrator marker (level l3-l6) for this session. Fail-open: any error => false.
function isAutonomous(sessionId) {
  try {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    if (!sessionMarkerExists(sessionId)) return false;
    return require('../../scripts/session-mode.js').isAutonomousSession(sessionId);
  } catch { return false; }
}


const OPEN_EXAMPLE = 'node ' + OPEN_DECISION_CMD + ' open --category <c> --executor <addr> --question <q> --option A::<desc> --option B::<desc> --recommendation A --why <r> --not-authorized <b>';
const LANE_EXAMPLE = 'node scripts/request-decision.js send --question <q> --option A::<desc> --option B::<desc> --recommendation <r> --boundary <b>';
const SHORT_CORRECTION_LINE = '只送一則短更正（補上缺的卡號／task id／改寫那一句），不要整則重寫。';
const CARD_FIX = '同句寫出 live 卡片編號（d- 加 8 hex，狀態 open 或 awaiting_operator_action）或有 due 的 fleet task。' + OPEN_EXAMPLE + '（其餘見 --help）';
const LANE_FIX = '同句寫出請求編號（r- 加 8 hex）。' + LANE_EXAMPLE;
const BARE_FIX = '編號後面緊接（主題）或 (主題)，主題至少兩個非空白字；或編號前面緊接「主題」，或「標題：」「章節：」「題目：」「主題：」。合格例子：d-47602dd8（週一手機重連 Wi-Fi）。';
const SHORT_CORRECTION_MAX = 400;

function oneLine(s) {
  return String(s).replace(/[\r\n]+/g, ' ').replace(/"/g, "'");
}

// Reverse line scan without splitting the whole transcript string into an array.
// Pre-filters lines by literal role tokens before JSON.parse and stops once `limit` texts are collected.
function assistantTextsThisTurnScan(transcript, opts = {}) {
  const wholeTranscript = opts.wholeTranscript === true;
  const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? opts.limit : Infinity;
  const str = String(transcript);
  const texts = [];
  let hitUserBoundary = false;
  let end = str.length;
  while (end > 0 && texts.length < limit) {
    const nl = str.lastIndexOf('\n', end - 1);
    const start = nl === -1 ? 0 : nl + 1;
    const line = str.slice(start, end);
    end = nl;
    if (!line || !line.trim()) continue;
    if (wholeTranscript) {
      if (!line.includes('"assistant"')) continue;
    } else if (!line.includes('"assistant"') && !line.includes('"user"')) {
      continue;
    }
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const role = e && (e.type || (e.message && e.message.role));
    const content = e && e.message && e.message.content;
    if (role === 'user') {
      const onlyToolResult = Array.isArray(content) && content.length && content.every((b) => b && b.type === 'tool_result');
      if (!onlyToolResult && !wholeTranscript) { hitUserBoundary = true; break; }
      continue;
    }
    if (role !== 'assistant') continue;
    const text = typeof content === 'string' ? content
      : Array.isArray(content) ? content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n') : '';
    if (text.trim()) texts.push(text);
  }
  texts.reverse();
  return { texts, hitUserBoundary };
}

function assistantTextsThisTurn(transcript, wholeTranscript = false, limit = Infinity) {
  return assistantTextsThisTurnScan(transcript, { wholeTranscript, limit }).texts;
}

function lastAssistantText(transcript) {
  const texts = assistantTextsThisTurn(transcript);
  return texts.length ? texts[texts.length - 1] : null;
}

function collectProblems(text, input = {}) {
  return withShowCache(() => collectProblemsNow(text, input));
}

function collectProblemsNow(text, input) {
  const notes = [];
  const cwd = input.cwd || process.cwd();
  let rs = { root: null, unbound: [] };
  if (input.skipSession) {
    notes.push('session-state checks skipped (card bound to session); pass --session <id>');
  } else {
    rs = cachedRootState({ session_id: input.session_id, cwd });
  }
  const unboundIds = !input.skipSession && rs.root && rs.unbound.length
    ? new Set(rs.unbound.map((u) => u.id.toLowerCase())) : null;
  const hits = unresolvedHits(text, cwd, unboundIds);
  const mentioned = unboundIds ? new Set([...stripCode(text).matchAll(CARD_ID)].map(([id]) => id.toLowerCase())) : null;
  const namedUnbound = mentioned ? rs.unbound.filter((u) => mentioned.has(u.id.toLowerCase())) : [];
  const bare = bareCardLintOff() ? [] : unresolvedBareIds(text).filter((id) => !input.topicedCardIds?.has(id));
  const problems = [];
  if (input.includeLanguage !== false && replyLanguageActive()) {
    const lang = languageCheck(text);
    if (lang) problems.push({ rule: 'reply_language', sentence: oneLine(text).slice(0, 120), fix: lang.reason });
  }
  // ask-guard seat decision (never team.json): a gated seat gets the lane treatment (LANE_FIX),
  // an allowed seat keeps the solo/pm treatment.
  // A turn with no operator question, bare card id or unbound card has nothing for the seat to gate: no whoami, no fleet.
  const seat = hits.length || bare.length || namedUnbound.length
    ? cachedSeatDecision(cwd)
    : { verdict: 'allow', why: 'no-question' };
  const lane = !namedUnbound.length && seat.verdict !== 'allow';
  const silenced = lane && (REQUEST_ID.test(text) || /\bd-[0-9a-f]{8}\b/i.test(text));
  if (!silenced) {
    if (lane) {
      for (const h of hits) problems.push({ rule: [...h.classes].sort().join(','), sentence: h.sentence, fix: LANE_FIX });
    } else {
      for (const id of bare) problems.push({ rule: 'bare_card_id', sentence: id, fix: BARE_FIX });
      for (const u of namedUnbound) {
        problems.push({
          rule: 'unbound_card',
          sentence: u.id,
          fix: '卡片 ' + u.id + ' 落在未綁定範圍（本 session 的 root 是 ' + rs.root + '）：請先執行 node ' + OPEN_DECISION_CMD + ' close --id ' + u.id + '，再用 node ' + OPEN_DECISION_CMD + ' open --root-run-id ' + rs.root + ' --category <c> 重新開卡。',
        });
      }
      const fix = CARD_FIX + (isAutonomous(input.session_id) ? ' 若在 DOA 內請自行決定，不要開卡。' : '');
      for (const h of hits) problems.push({ rule: [...h.classes].sort().join(','), sentence: h.sentence, fix });
    }
  } else {
    for (const id of bare) problems.push({ rule: 'bare_card_id', sentence: id, fix: BARE_FIX });
  }
  return { problems, notes };
}

function formatReason(problems) {
  if (!problems.length) return null;
  const lines = problems.map((p) => (p.rule === 'reply_language' ? p.fix : p.rule + ': "' + oneLine(p.sentence) + '" -> ' + p.fix));
  if (problems.some((p) => p.rule !== 'reply_language')) lines.push(SHORT_CORRECTION_LINE);
  return lines.join('\n');
}

function normSentence(s) {
  return String(s).replace(/[。？！?.!\s]+$/g, '');
}

// Same ask, or the same ask with only a trailing card id or due task appended.
// A longer or shorter wording is a different ask. Substring inclusion either way is not a restatement.
function askCore(s) {
  let t = normSentence(s);
  let prev;
  do {
    prev = t;
    t = t.replace(/[，,、\s]*(?:卡號)?\s*\bd-[0-9a-f]{8}\b(?:\s*[（(][^）)]*[）)])?\s*$/i, '');
    t = t.replace(/[，,、\s]*(?:fleet\s+task\s+\S+(?:\s+\S+){0,8}\s+--due(?:=|\s+)\S+|task_id=\S+\s+due=\S+)\s*$/i, '');
    t = normSentence(t);
  } while (t !== prev);
  return t;
}

function restates(a, b) {
  const x = askCore(a);
  const y = askCore(b);
  return x.length > 0 && x === y;
}

function sentenceClearsAsk(prevSentence, corrSentence, cwd) {
  return restates(prevSentence, corrSentence) && (hasLiveCard(corrSentence, cwd) || hasDueTask(corrSentence));
}

function applyShortCorrection(prevProblems, corrText, corrProblems, cwd = process.cwd()) {
  const corrSentences = sentences(corrText);
  const fixedPrev = (p) => {
    if (p.rule === 'reply_language' || p.rule === 'unbound_card') return false;
    if (p.rule === 'bare_card_id') return !unresolvedBareIds(corrText).some((id) => id === String(p.sentence).toLowerCase());
    return corrSentences.some((s) => sentenceClearsAsk(p.sentence, s, cwd));
  };
  const stillPrev = prevProblems.filter((p) => !fixedPrev(p));
  const keptCorr = corrProblems.filter((p) => {
    if (p.rule === 'bare_card_id' || p.rule === 'reply_language' || p.rule === 'unbound_card') return true;
    return !prevProblems.some((pp) => pp.rule !== 'bare_card_id' && pp.rule !== 'reply_language' && pp.rule !== 'unbound_card'
      && corrSentences.some((s) => s === p.sentence && sentenceClearsAsk(pp.sentence, s, cwd)));
  });
  const seen = new Set();
  const out = [];
  for (const p of [...stillPrev, ...keptCorr]) {
    const key = p.rule + '\0' + p.sentence;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function reasonForTurn(input, text, prev) {
  return withShowCache(() => reasonForTurnNow(input, text, prev));
}

function reasonForTurnNow(input, text, prev) {
  const cur = collectProblems(text, input);
  let problems = cur.problems;
  if (prev && text.length <= SHORT_CORRECTION_MAX) {
    const prevRun = collectProblems(prev, input);
    if (prevRun.problems.length) problems = applyShortCorrection(prevRun.problems, text, problems, input.cwd || process.cwd());
  }
  // Inside the ask_guard warn window a gated seat's owner question is not blocked: the gate
  // records one hits.jsonl line and one stderr line, and lets the reply stand (rule 3 rollout,
  // same shape as foreman_guard.poll_enforce_from). After the window the same problems block.
  if (problems.length) {
    const seat = cachedSeatDecision(input.cwd || process.cwd());
    if (seat.verdict === 'warn') {
      const gated = problems.filter((p) => !NON_GATE_RULES.has(p.rule));
      if (gated.length) {
        askGuard.recordHit(seat, { env: envBag(), sessionId: input.session_id });
        process.stderr.write(`${askGuard.warnLine(seat)}\n`);
        problems = problems.filter((p) => NON_GATE_RULES.has(p.rule));
      }
    }
  }
  return formatReason(problems);
}

module.exports = {
  findOwnerQuestion,
  findHits,
  asksOperatorPhysicalStep,
  unresolvedHits,
  hasDueTask,
  setFleetTaskLookup,
  unresolvedBareIds,
  topicedCardIds,
  bareCardLintOff,
  lastAssistantText,
  assistantTextsThisTurn,
  assistantTextsThisTurnScan,
  stripForLanguage,
  languageCheck,
  replyLanguageActive,
  collectProblems,
  formatReason,
  reasonForTurn,
  applyShortCorrection,
  envBag,
  optedOut,
  loadCfg,
  OWNER_WAIT_PATTERNS,
  HIT_PATTERNS,
  GO_LEDGER_ID,
  RULED_DECISION,
  SIMPLIFIED_TO_TRADITIONAL,
  SIMPLIFIED_NEEDS_CONTEXT,
  OPEN_EXAMPLE,
  SHORT_CORRECTION_LINE,
  SHORT_CORRECTION_MAX,
};
