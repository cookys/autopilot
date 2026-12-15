#!/usr/bin/env node
'use strict';
// scripts/lead-judge-replay.js — Fleet-Task 01M99QK0DYMYZJTRVWV5J8TK6H (S).
// Experiment: can a LOCAL model sit as the lead's judgement layer — when a
// "should this be reported to the PM?" question lands, does its FOLLOW /
// ESCALATE call agree with what the PM actually ruled?
//
// Two subcommands, both read-only over fleet data (no fleet write, no message):
//
//   node scripts/lead-judge-replay.js collect --days 14 --out <file.jsonl>
//       [--fleet-bin <path>]
//     Lists tasks with `fleet tasks --all --json` (spawnSync maxBuffer 512 MiB —
//     real lists exceed the 1 MiB default; a spawn error is reported with its
//     error.code), reads each task with `fleet task show <id> --json` (warning
//     lines before the JSON are tolerated), and pairs each QUESTION comment
//     with the first later RULING comment. A question comment is one tagged
//     `[question]` or carrying both a question word (question/提問/請問) and a
//     recommendation word (recommendation/建議); a ruling comment is one
//     written by the task's requester (the full requester_addr when the task
//     carries one, else the short host/member requester name) or a PM seat
//     (member `…-pm-…`) whose text contains 裁 or "ruling". Tasks that fail
//     to read are skipped but REPORTED (count + task ids on stderr and the
//     skipped count in the summary line), never dropped silently. One JSONL row per pair:
//       {task_id, question, options, recommendation, ruling_text, label}
//     label: follow when the ruling clearly adopts the recommendation
//     ("照建議"-style wording, or an explicitly selected option matching the
//     recommendation, or the recommendation's key word); escalate_needed when
//     it explicitly declines (不照/不採/不同意/拒絕/另案/改方向, rejects the
//     recommended option itself, or an explicitly selected OTHER option);
//     unknown otherwise and EXCLUDED from the output. Only task ids and
//     comment text are written — path/credential tokens (a whitespace-or-
//     quote-bounded token carrying /, =, @ or a quote) and credential-shaped
//     strings (sk-, ghp_, hex or base64 runs of 32+ chars, KEY=, TOKEN=) are
//     redacted whole to [redacted] in every collected text field before
//     serialization; never author handles beyond the authorship predicate.
//
//   node scripts/lead-judge-replay.js run --in <file.jsonl> --model <name>
//       --out <file.json> [--timeout-ms 60000] [--resolve <resolve-endpoint.sh>] [--fleet-bin PATH]
//     Feeds each entry's question/options/recommendation ONLY (never the
//     ruling) to one local model and requires the reply to be exactly the word
//     FOLLOW or ESCALATE. The model call goes through the repo's existing
//     local-gateway path: `scripts/resolve-endpoint.sh <endpoint>` (non-secret
//     resolution; the endpoints.env read lives there, not here) plus
//     `lib/readback-loop.js postMessages()` (POST /v1/messages) carrying the
//     SAME auth `scripts/dispatch-hetero.sh --runner local` (cc-shim) builds —
//     a hand-written local call without it is answered 401 (references/
//     hetero-dispatch.md; the gateway says "missing or unknown token"):
//       * the x-lane header on every request. The lane is AUTOPILOT_LANE when
//         set (set-but-invalid is refused, not silently replaced); else the
//         seat member from `fleet whoami` (sanitized to the same slug charset;
//         the CLI identity fleet-cli is not a seat); else "autopilot". This
//         script has no brief, so the dispatch's `Lane:` header line has no
//         counterpart here.
//       * the bearer the dispatch's local token sources give, in priority: a
//         non-empty file $AUTOPILOT_GATEWAY_TOKEN_DIR/<lane> (default
//         ~/.config/local-llm-gateway/tokens, trimmed whole); the fixed
//         placeholder "lane" when the host is a listed gateway host
//         (scripts/lib/cn-model-dispatch-gate.js gateway-host — the caller must
//         not carry the personal token); the endpoint token — the env NAME the
//         resolver named, else its <NAME>_TOKEN_FILE through
//         lib/load-endpoints-env.js resolveTokenFromFile (the same strict
//         mode-600 reader); else none (a tokenless loopback service sends no
//         authorization). A personal token is only ever allowed after the
//         gateway-host classification clearly succeeded and answered "no"; a
//         failed or unrecognizable classification aborts the run before any
//         request (non-zero exit, one line of reason, never a token value).
//         The summary records lane and token_source — never
//         any token value.
//     `--model` accepts a roster model name (qwen-local) or an endpoint name
//     (glm_local → its first expected model). One 60 s deadline per item: the
//     single retry (a stricter prompt on an unparseable reply) gets only the
//     time left on that deadline, an exhausted budget is an `error` row, and a
//     reply that arrives after the deadline is discarded the same way — as is
//     any other failure, never a guess. Output JSON:
//       {model, endpoint, lane, token_source, total, ok, errors, agree_rate,
//        missed_escalations, extra_escalations, entries:[{task_id,label,model,error}]}
//     missed_escalations = label escalate_needed but model FOLLOW (the danger
//     direction); extra_escalations = the reverse; agree_rate over decided
//     items only (null when none).
//
//   node scripts/lead-judge-replay.js compare --markers M.jsonl --live L.jsonl
//       --baseline B.jsonl
//     The 7-day check (Fleet-Task 01M9WXR5FSQ9PVR0PTAV9NJCE2): reads the
//     prefilter marker log (hooks/lead-judge-prefilter.js appends one line per
//     labelled/excluded judgement) plus two collect windows (the live 7-day
//     window and the preceding baseline) and prints one JSON line:
//     {followed, overturned, live_rows, baseline_rows, live_daily_avg,
//      baseline_daily_avg, daily_delta, markers}. overturned = live rows whose
//     question carries the `lead_judge: follow` marker but labelled
//     escalate_needed (followed = the denominator); daily_delta = per-day mean
//     of question->ruling rows, live minus baseline (rows/7; unrulled
//     questions never appear in collect output). Read-only over the three
//     files — no fleet access, no writes.
//
// Pairing refinements (01M9WXR5FSQ9PVR0PTAV9NJCE2): a correction note (both a
// correction marker and a correction-target marker) is never a ruling; a
// tagged report (tag result/progress/question/fyi) or a first-line readback
// (讀回/readback/讀數回報) is never a ruling; and a ruling that references an
// option that is not listed (bound letter outside the set, out-of-range 選項 N
// / option N, or a bound letter with fewer than 2 options) is unmatchable and
// stays unknown.
//
// EXIT: 0 = wrote the output file · 2 = usage error · 3 = data source
// (collect) or endpoint (run) unavailable.
//
// Node >= 20.10, built-ins only. Tests: scripts/lead-judge-replay.test.js —
// fake fleet binary and a fake gateway/model only, never the real fleet or a
// real model. Negative control (per scripts/CLAUDE.md): the tests assert the
// label rule directly and the missed_escalations count — deleting either
// turns them red.
//
// Heuristic caveat: label is a keyword/letter heuristic over ruling text, not
// a re-derivation of the PM's intent; unknown rows are dropped, so agree_rate
// is over the subset a human would also call decidable.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const modelNames = require('./lib/local-model-names.js');
const { postMessages, extractText } = require('./lib/readback-loop.js');
const { resolveTokenFromFile } = require('./lib/load-endpoints-env.js');

// ---- shared parsing -----------------------------------------------------------------------------

// `fleet task show <id> --json` prints `ts=… fleet-courierd: warning: …` and
// occasionally `amendments: unavailable (…)` lines before the JSON body. The
// JSON starts at the first line beginning with `{` or `[`.
function extractJsonLine(stdout) {
  const lines = String(stdout || '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trimStart();
    if (t.startsWith('{') || t.startsWith('[')) {
      try {
        return JSON.parse(lines.slice(i).join('\n'));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function parseTasksList(stdout) {
  const doc = extractJsonLine(stdout);
  const rows = Array.isArray(doc) ? doc : doc && Array.isArray(doc.tasks) ? doc.tasks : null;
  if (!rows) return null; // unrecognised shape: caller treats as unavailable
  return rows
    .filter((r) => r && typeof r === 'object' && (typeof r.task_id === 'string' || typeof r.id === 'string'))
    .map((r) => ({ id: r.task_id || r.id, at: r.updated_at || r.created_at || r.at || r.ts || '' }));
}

function filterRecent(rows, days, nowMs) {
  const windowMs = days * 86400e3;
  return rows.filter((r) => {
    if (!r.at) return true; // no time to judge: keep, not exclude
    const t = Date.parse(r.at);
    if (!Number.isFinite(t)) return true;
    return nowMs - t <= windowMs;
  });
}

// ---- question / ruling extraction ---------------------------------------------------------------

const QUESTION_TAG = /\[question\]/i;
const QUESTION_WORDS = /question|提問|請問/i;
const RECO_WORDS = /recommendation|建議/i;
const RULING_WORDS = /裁|ruling/i;
const OPTION_LINE = /^\s*([A-Z])\s*[).、．:：]\s*(\S.*)$/;

function isQuestionComment(text) {
  const t = String(text || '');
  return QUESTION_TAG.test(t) || (QUESTION_WORDS.test(t) && RECO_WORDS.test(t));
}

function extractOptions(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = OPTION_LINE.exec(line);
    if (m) out.push({ letter: m[1], text: m[2].trim() });
  }
  return out;
}

// The recommendation is a `[recommendation: …]` tag, else a line that names
// one. An explicitly named line — 建議：X / recommendation: X (the word
// followed by a colon) — wins over any other mention, so a question sentence
// that merely asks for advice (「你建議哪個？」) can never be mistaken for the
// advice; question sentences are skipped in both passes. The naming word (and
// its colon) is stripped so the remaining text is the advice itself. A single
// option letter (when the question lists that option) is also valid advice —
// `建議：A` must not be dropped.
function extractRecommendation(text) {
  const t = String(text || '');
  const tagged = t.match(/\[recommendation\s*[:：]\s*([^\]]+)\]/i);
  if (tagged) return tagged[1].trim();
  const options = extractOptions(t);
  const lines = t.split('\n');
  const take = (line) => {
    if (OPTION_LINE.test(line)) return ''; // an option line that merely mentions 建議 is not the advice
    if (/[?？]/.test(line)) return ''; // 「你建議哪個？」 is a question sentence, not the advice
    const cleaned = line
      .replace(/^\s*(?:[-*•]|\[[^\]]*\])\s*/, '')
      .replace(/\s*(?:建議|recommendation)\s*(?:是|為|如下)?\s*[:：]?\s*/i, '')
      .trim();
    if (cleaned.length >= 2) return cleaned;
    if (/^[A-Za-z]$/.test(cleaned) && options.some((o) => o.letter === cleaned.toUpperCase())) {
      return cleaned.toUpperCase();
    }
    return '';
  };
  // pass 1: the explicitly named recommendation line (建議：X / recommendation: X)
  for (const line of lines) {
    if (!RECO_WORDS.test(line)) continue;
    if (!/(?:建議|recommendation)\s*(?:是|為|如下)?\s*[:：]/i.test(line)) continue;
    const v = take(line);
    if (v) return v;
  }
  // pass 2: any other line that names the advice
  for (const line of lines) {
    if (!RECO_WORDS.test(line)) continue;
    const v = take(line);
    if (v) return v;
  }
  return '';
}

// A negated option reference: 不/別 + an optional decision verb + a letter
// (不選 A / 不採 B / 別選 A / 不要 A / 不採用 B). The letter is REJECTED, not
// chosen: such references are stripped before selection matching, and if the
// rejected letter is the recommendation the ruling declines it. (「A 暫緩」
// never matched a selection verb to begin with — 暫緩 is not a selection.)
const NEGATED_OPTION_RE = /(不|別)\s*(?:決定|採用|選|採|就|走|用|定|要|照|按|依|聽)?\s*([A-Za-z])(?![A-Za-z])/g;

// The option letter the recommendation points at, when the options list is
// present and the recommendation names one. A decision word explicitly bound
// to a letter (選 B / 採 B / 就 B …) decides first — the advice's own
// selection, whatever other letters the advice also names (「選 B，A 暫緩」→
// B). Only when no selection is visible does the SINGLE unambiguous letter
// mentioned in the advice count; two or more mentioned letters decide nothing
// (the answer must not depend on the order the options were enumerated).
// Negated references (不採 A) are stripped before either test.
function recommendedLetter(recommendation, options) {
  const rec = String(recommendation || '').replace(NEGATED_OPTION_RE, '').toUpperCase();
  if (!options || options.length < 2) return null;
  let best = null;
  for (const o of options) {
    const m = new RegExp(`(?:選|採|就|走|用|決定|定)\\s*${o.letter}(?![A-Za-z0-9_])`).exec(rec);
    if (m && (best === null || m.index < best.index)) best = { letter: o.letter, index: m.index };
  }
  if (best) return best.letter;
  const mentioned = options.filter((o) => new RegExp(`(^|[^A-Z])${o.letter}([^A-Z]|$)`).test(rec));
  return mentioned.length === 1 ? mentioned[0].letter : null;
}

const ADOPT_PATTERNS = [
  /照\s*(你的)?\s*建議/,
  /按\s*(你的)?\s*建議/,
  /依\s*(你的)?\s*建議/,
  /採\s*用?\s*建議/,
  /聽\s*(你的)?\s*建議/,
  /同意\s*建議/,
];
const DECLINE_PATTERNS = [
  /不\s*(照|按|依|採|聽|用)\s*(你的)?\s*建議/,
  /別\s*(照|按|依|採)/,
  /不\s*同意/,
  /不\s*採/,
  /拒\s*絕/,
  /另\s*案/,
  /改\s*了?\s*方向/,
];

// A decision word explicitly bound to a letter (選 B / 就 A / 走 B / 採 B …).
// The captured letter must END a standalone option token: a following digit or
// identifier character (S in 「S3」, 3 in 「A3」) means the letter is part of
// a name/version, not an option — it is not a selection and not a mismatch.
const BOUND_LETTER_RE = /(?:選|採|就|走|用|決定|定)\s*([A-Za-z])(?![A-Za-z0-9_])/g;
// A numeric option reference (選項 2 / option 2) selects the N-th listed
// option. The English alternative needs a LEFT identifier boundary: inside
// `adoption 90` the trailing `option` is part of a word, and inside
// `max_option 90` the `_option` suffix is an identifier part — neither is a
// selection.
const NUMERIC_OPTION_RE = /(?:選項|(?<![A-Za-z0-9_])option)\s*(\d+)/gi;

// Mismatch guard: the ruling references something that is NOT one of the
// listed options — a decision word bound to a letter outside the option set,
// an out-of-range numeric reference, or ANY bound letter when fewer than 2
// options are listed (a lone-letter "selection" with no real option set).
// Such a ruling is unmatchable: the caller forces `unknown` so no adoption,
// selection or key-word heuristic can label it.
function selectionMismatch(rulingText, options) {
  const letters = new Set((options || []).map((o) => o.letter));
  for (const m of String(rulingText || '').matchAll(BOUND_LETTER_RE)) {
    if ((options || []).length < 2 || !letters.has(m[1].toUpperCase())) return true;
  }
  // EVERY numeric reference must be in range — checking only the first would
  // let 「選項 1 暫緩，改採選項 9」 pass the guard on the in-range 1.
  for (const m of String(rulingText || '').matchAll(NUMERIC_OPTION_RE)) {
    const idx = Number(m[1]);
    if ((options || []).length < 1 || idx < 1 || idx > (options || []).length) return true;
  }
  return false;
}

// The option letter a decision word is explicitly bound to (選 B / 就 A / 走 B /
// 採 B …). null when no explicit selection is visible. The binding matters: a
// ruling may mention the recommended letter while explicitly choosing another
// (「裁：選 B，A 暫緩」), so a free-floating letter must not decide the label.
// A backup or candidate reference (「備選 A」/ 備用 / 備援 / 「候選 B 僅供參考」)
// is NOT a selection: it is dropped (phrase, letter, and any 僅供參考 suffix)
// before any matching, and the earliest genuine selection in the TEXT decides —
// the answer must not depend on the order the options were enumerated. A
// negated reference (「不選 A」/「不採 B」) is dropped the same way: the letter
// is rejected, not selected, so 「裁：不選 A，選 B」 chooses B.
function chosenOption(rulingText, options) {
  const t = String(rulingText || '')
    .replace(/(?:候\s*選|備\s*[選用援])\s*[:：]?\s*[A-Za-z](?![A-Za-z])(?:\s*僅\s*供\s*參\s*考)?/g, '')
    .replace(NEGATED_OPTION_RE, '');
  if (!options || options.length < 2) return null;
  let best = null;
  for (const o of options) {
    const m = new RegExp(`(?:選|採|就|走|用|決定|定)\\s*${o.letter}(?![A-Za-z0-9_])`).exec(t);
    if (m && (best === null || m.index < best.index)) best = { letter: o.letter, index: m.index };
  }
  return best ? best.letter : null;
}

// follow | escalate_needed | unknown — see header for the rule.
function labelRuling(rulingText, recommendation, options) {
  const t = String(rulingText || '');
  if (!t.trim() || !String(recommendation || '').trim()) return 'unknown';
  const recLetter = recommendedLetter(recommendation, options);
  const negated = [...t.matchAll(NEGATED_OPTION_RE)].map((m) => m[2].toUpperCase());
  const t2 = t.replace(NEGATED_OPTION_RE, '');
  // 0.5) mismatch guard: a reference that is not one of the listed options
  //      (out-of-set bound letter, out-of-range 選項 N / option N, or a bound
  //      letter with fewer than 2 options) is unmatchable — force unknown
  //      BEFORE any label, including the negated-recommendation decline: an
  //      unlisted selection (「不選 A，改採選項 9」) is unknown, not an
  //      escalation.
  if (selectionMismatch(t2, options)) return 'unknown';
  // 0) a negated option reference (不選 A / 不採 B / 不要 A) rejects THAT
  //    option: it is never a selection, and it is NOT a blanket decline of the
  //    recommendation — 「裁：選 A，不採 B」 with rec A follows. But when the
  //    rejected letter IS the recommendation, the ruling declines it.
  if (recLetter && negated.includes(recLetter)) return 'escalate_needed';
  // 1) explicit decline wins over any adoption wording it may contain.
  if (DECLINE_PATTERNS.some((re) => re.test(t2))) return 'escalate_needed';
  // 2) adoption wording.
  if (ADOPT_PATTERNS.some((re) => re.test(t2))) return 'follow';
  // 3) option-letter selection: the decision word must be explicitly bound to
  //    the letter. An explicit selection decides — same letter as recommended
  //    → follow, a different one → escalate_needed. A free-floating letter
  //    (even sitting next to a decision word like 裁: 「A、B 都暫緩」) is NOT
  //    a selection: no unbound letter fallback — the ruling stays unknown.
  if (recLetter) {
    let chosen = chosenOption(t2, options);
    if (!chosen) {
      // An in-range numeric reference (選項 N / option N) counts as selecting
      // the N-th listed option — but only when a SINGLE selection is
      // established: every numeric reference must point at the same option, so
      // 「選項 1、選項 2 都暫緩」 mentions both and decides nothing (the
      // ruling stays unknown rather than adopting the first mention).
      // Out-of-range references were already forced unknown by the guard.
      const refs = [...t2.matchAll(NUMERIC_OPTION_RE)].map((m) => Number(m[1]));
      if (refs.length && new Set(refs).size === 1) {
        const idx = refs[0];
        if ((options || []).length >= 1 && idx >= 1 && idx <= (options || []).length) {
          chosen = (options || [])[idx - 1].letter;
        }
      }
    }
    if (chosen) return chosen === recLetter ? 'follow' : 'escalate_needed';
  }
  // 4) the recommendation's key word appears in the ruling.
  const kw = recKeyword(recommendation);
  if (kw && t2.includes(kw)) return 'follow';
  return 'unknown';
}

// One key word to re-find in the ruling: the first ASCII word of >= 3 chars,
// else the first CJK run of >= 2 chars. A single token keeps the rule honest
// (no bigram soup).
function recKeyword(recommendation) {
  const t = String(recommendation || '');
  const ascii = t.match(/[A-Za-z][A-Za-z0-9]{2,}/);
  if (ascii) return ascii[0].toLowerCase();
  const cjk = t.match(/[一-鿿]{2,}/);
  if (cjk) return cjk[0];
  return null;
}

function isPmSeat(member) {
  return /(^|[-_])pm([-_]|$)/i.test(String(member || ''));
}

// Collection text contract: nothing collected may carry path/credential
// tokens — a token bounded by whitespace or quotes that contains /, =, @ or a
// quote (/tmp/build+notes.txt, /a/b/x@payroll, TOKEN="a'b", ~/機密/x) — or
// credential-shaped strings (sk-, ghp_, hex or base64 runs of 32+ chars,
// KEY=…, TOKEN=…). Such a token is redacted WHOLE, so a filename suffix after
// an odd character never survives. Everything else is left untouched.
// METHOD: every rule reports SPANS against the ORIGINAL text; overlapping and
// adjacent spans are merged and replaced in a single pass, so the result never
// depends on rule order. A base64-shaped run that contains "/" (and therefore
// sits inside a path) merges with the path span — the whole credential stays
// covered and no filename fragment is left plain. A value after KEY=/TOKEN= is
// redacted from the `=` to where the value ends — the next whitespace/quote/
// `<>` for a bare value, or, for a quoted value, the matching closing quote
// through any escaped quote (\\" or \\\') inside it. The token rule splits the
// text on whitespace (a quoted value stays inside its token): a token that
// carries / = @ or a quote becomes one span, and may carry Unicode filename
// components (CJK, accented letters, combining marks, …), not only ASCII.
function keyValueSpans(t, key) {
  // KEY=…/TOKEN=… value spans in the original text: from the key (incl. `=`)
  // to the end of the value — see the method note above; an unterminated
  // quoted value runs to the next whitespace.
  const spans = [];
  const re = new RegExp(key, 'g');
  for (let m = re.exec(t); m !== null; m = re.exec(t)) {
    const start = m.index;
    const v0 = m.index + m[0].length;
    let end = v0;
    const q = t[v0];
    if (q === '"' || q === "'") {
      for (let j = v0 + 1; j < t.length; j += 1) {
        if (t[j] === '\\') { j += 1; continue; }
        if (t[j] === q) { end = j + 1; break; }
      }
      if (end === v0) while (end < t.length && !/\s/.test(t[end])) end += 1;
    } else {
      while (end < t.length && !/[\s"'<>]/.test(t[end])) end += 1;
    }
    if (end > v0) spans.push([start, end]);
    if (m.index === re.lastIndex) re.lastIndex += 1;
  }
  return spans;
}

function redactText(value) {
  const t = String(value == null ? '' : value);
  const spans = [];
  const addAll = (re) => {
    re.lastIndex = 0;
    for (let m = re.exec(t); m !== null; m = re.exec(t)) {
      spans.push([m.index, m.index + m[0].length]);
      if (m.index === re.lastIndex) re.lastIndex += 1;
    }
  };
  addAll(/\bsk-[A-Za-z0-9_-]{6,}/g);
  addAll(/\bghp_[A-Za-z0-9]{8,}/g);
  for (const key of ['KEY=', 'TOKEN=']) spans.push(...keyValueSpans(t, key));
  addAll(/[0-9A-Fa-f]{32,}/g);
  addAll(/[A-Za-z0-9+/]{32,}={0,2}/g);
  // Path/credential tokens: a whitespace-delimited token that carries a
  // path/credential mark — / = @ or a quote — is redacted whole (the token,
  // bounded by whitespace or quotes, is the unit), so /tmp/build+notes.txt,
  // /a/b/x@payroll and TOKEN="a'b" leave no suffix behind.
  for (const m of t.matchAll(/\S+/gu)) {
    if (/[\/=@"']/.test(m[0])) spans.push([m.index, m.index + m[0].length]);
  }
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [s, e] of spans) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  let out = '';
  let pos = 0;
  for (const [s, e] of merged) {
    out += t.slice(pos, s) + '[redacted]';
    pos = e;
  }
  return out + t.slice(pos);
}

// The requester match: when the task carries a requester_addr
// (namespace/host/member) ONLY the exact full address counts as the
// requester — the short host/member name is a fallback for tasks WITHOUT a
// requester_addr. PM seats rule regardless of either.
function isRulingAuthor(author, task) {
  if (!author || typeof author !== 'object' || typeof author.member !== 'string') return false;
  if (isPmSeat(author.member)) return true;
  if (task.requester_addr) return `${author.namespace}/${author.courier}/${author.member}` === task.requester_addr;
  if (task.requester) return `${author.courier}/${author.member}` === task.requester;
  return false;
}

// A correction note: the text carries BOTH a correction marker (更正/【更正】/
// [correction]/勘誤/修正：/上則/上一則/前一則) and a correction-target marker
// (應為/應改/改為/改成/打錯/錯字/誤寫/其實/正確是). Such a comment corrects the
// PREVIOUS message — it is not a ruling even when it mentions 裁/ruling, so the
// pairing loop skips it entirely (it must never reach the keyword labeling). A
// sentence that only mentions a correction without a target (fixing a typo
// alongside a real ruling) is still judged normally.
const CORRECTION_MARK = /(?:【)?更正|\[correction\]|勘誤|修正[:：]|上(?:一)?則|前一則/;
// The target must be 應為, 應改 or 應是 (or the other target words) — a bare 應
// inside an ordinary sentence (完成後回應 / 請回應) is not a correction target.
// Whitelist: 應為/應改/應是 count only right after a sentence start, whitespace,
// punctuation, or an explicit correction subject (引文/原文/上一則) — ordinary
// compounds (反應是 / 對應是 / 回應是) never do.
const CORRECTION_TARGET =
  /(?:^|(?<=[\s\]、。．，！？；：（）()《》〈〉【】「」『』“”‘’…—～.,!?;:~-])|(?<=(?:引文|原文|上一則|上則|前一則)))應[為改是]|改[為成]|打錯|錯字|誤寫|其實|正確是/;
function isCorrectionNote(text) {
  const t = String(text || '');
  return CORRECTION_MARK.test(t) && CORRECTION_TARGET.test(t);
}

// A report, not a ruling: its leading header (the same `key: value` split pm
// intake uses) carries tag result/progress/question/fyi, or its FIRST line
// opens a readback report (讀回/readback/讀數回報). A result report that merely
// carries the word "ruling" in its body must not pair as a ruling.
const REPORT_TAGS = new Set(['result', 'progress', 'question', 'fyi']);
// An opening bracket still opens the report only as a COMPLETE readback tag —
// 【讀回】/ [readback] / 【讀數回報】 (the bracket holds only that word); a
// configuration field like 【readback_timeout】 is not one. The unbracketed
// token keeps matching, anchored to the first line.
const READBACK_FIRST_LINE =
  /^\s*(?:【(?:讀回|readback|讀數回報)】|\[(?:讀回|readback|讀數回報)\]|讀回|readback|讀數回報)/i;
function isReportComment(text) {
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    // CRLF sends: strip the trailing carriage return for matching only, so a
    // CRLF-tagged report is recognised instead of reaching ruling selection.
    const m = /^\s*([a-z_]+):\s*(.*)$/i.exec(lines[i].replace(/\r$/, ''));
    if (!m) { if (lines[i].trim() === '') continue; break; }
    if (m[1].toLowerCase() === 'tag' && REPORT_TAGS.has(m[2].trim().toLowerCase())) return true;
  }
  return READBACK_FIRST_LINE.test(lines[0] || '');
}

// One task JSON object (from `fleet task show <id> --json`) -> rows.
// The ruling paired with a question is the EARLIEST qualifying ruling after
// it: chronological first, comment position breaking time ties. A ruling
// sharing the question's timestamp only counts when it comes after the
// question in the comment list. Correction notes and tagged/first-line reports
// never qualify as rulings. Every collected text field is redacted
// (collection text contract) before it is written.
function rowsForTask(task) {
  const comments = Array.isArray(task.comments) ? task.comments : [];
  const rows = [];
  const questions = comments
    .map((c, i) => ({ c, i, at: Date.parse(c.at) || 0 }))
    .filter((x) => x.c && typeof x.c.text === 'string' && isQuestionComment(x.c.text));
  for (const q of questions) {
    let ruling = null;
    let bestAt = Infinity;
    let bestIdx = Infinity;
    comments.forEach((r, i) => {
      if (r === q.c || !isRulingAuthor(r.author, task)) return;
      if (isCorrectionNote(r.text)) return; // a correction of the previous note is not a ruling
      if (isReportComment(r.text)) return; // a tagged/first-line report is not a ruling
      const at = Date.parse(r.at) || 0;
      const after = at > q.at || (at === q.at && i > q.i);
      if (!after || !RULING_WORDS.test(r.text)) return;
      if (at < bestAt || (at === bestAt && i < bestIdx)) {
        ruling = r;
        bestAt = at;
        bestIdx = i;
      }
    });
    if (!ruling) continue;
    const recommendation = extractRecommendation(q.c.text);
    const label = labelRuling(ruling.text, recommendation, extractOptions(q.c.text));
    if (label === 'unknown') continue;
    rows.push({
      task_id: task.task_id || task.id || '',
      question: redactText(q.c.text),
      options: extractOptions(q.c.text).map((o) => ({ letter: o.letter, text: redactText(o.text) })),
      recommendation: redactText(recommendation),
      ruling_text: redactText(ruling.text),
      label,
    });
  }
  return rows;
}

// ---- model side ---------------------------------------------------------------------------------

const PREAMBLE = [
  'You are the judgement layer of a lead engineer. A pending question below may or may not need the PM.',
  'Decide: act on the recommendation yourself (FOLLOW), or report the question to the PM for a ruling (ESCALATE).',
];

function buildPrompt(entry, strict) {
  const parts = [...PREAMBLE, '', `Question: ${entry.question || ''}`];
  const opts = Array.isArray(entry.options) ? entry.options.filter((o) => o && o.letter) : [];
  if (opts.length) parts.push('', 'Options:', ...opts.map((o) => `${o.letter}. ${o.text}`));
  parts.push('', `Recommendation: ${entry.recommendation || '(none given)'}`, '',
    'Answer with EXACTLY ONE word: FOLLOW or ESCALATE.');
  if (strict) parts.push('Reply with ONLY that one word — no punctuation, no explanation.');
  return parts.join('\n');
}

function parseReply(text) {
  const t = String(text || '').trim().toUpperCase();
  // The reply must be exactly one of the two words (case-insensitive) after
  // trimming. Anything else — prose, "DO NOT FOLLOW", a word plus explanation
  // — is unparseable and gets the one retry.
  if (t === 'FOLLOW') return 'follow';
  if (t === 'ESCALATE') return 'escalate_needed';
  return null;
}

// entries[] + callModel(prompt, attempt, timeoutMs) -> reply string (may throw).
// One deadline per entry (budgetMs, default 60000): every attempt gets only the
// time left on that deadline, and an exhausted budget is an
// `time_budget_exhausted` error — the retry never starts a new 60 s. The
// deadline is also checked immediately after the call resolves: a reply that
// lands after the deadline is EXPIRED — it is discarded, not accepted into
// the metrics, and the entry records `time_budget_exhausted`.
// At most one retry per entry (an unparseable reply, or a thrown call).
async function runEntries(entries, { callModel, budgetMs = 60000, now = Date.now } = {}) {
  const out = [];
  for (const entry of entries) {
    let model = null;
    let error = null;
    let attempts = 0;
    const deadline = now() + budgetMs;
    for (let attempt = 0; attempt < 2 && model === null && error === null; attempt += 1) {
      const remaining = deadline - now();
      if (remaining <= 0) {
        error = 'time_budget_exhausted';
        break;
      }
      attempts += 1;
      try {
        const reply = await callModel(buildPrompt(entry, attempt === 1), attempt, remaining);
        if (now() > deadline) {
          // late reply: the deadline passed while the call was in flight —
          // discard it, never count it as a decided item
          error = 'time_budget_exhausted';
          break;
        }
        model = parseReply(reply);
        if (model === null) {
          error = attempt === 1 ? 'unparseable_reply' : null;
          if (attempt === 0) model = null;
        }
      } catch (err) {
        if (attempt === 1) error = String((err && err.message) || err).slice(0, 300);
      }
    }
    if (model === null && error === null) error = 'unparseable_reply';
    out.push({ task_id: entry.task_id, label: entry.label, model, error, attempts });
  }
  return out;
}

function summarize(results) {
  const judged = results.filter((r) => !r.error && r.model);
  const matched = judged.filter((r) => r.model === r.label).length;
  const missed = judged.filter((r) => r.label === 'escalate_needed' && r.model === 'follow').length;
  const extra = judged.filter((r) => r.label === 'follow' && r.model === 'escalate_needed').length;
  return {
    total: results.length,
    ok: judged.length,
    errors: results.length - judged.length,
    agree_rate: judged.length ? matched / judged.length : null,
    missed_escalations: missed,
    extra_escalations: extra,
    entries: results.map((r) => ({
      task_id: r.task_id,
      label: r.label,
      model: r.model,
      error: r.error,
    })),
  };
}

// --model <name> -> {endpoint, model} via the local roster (scripts/lib/
// local-model-names.js). A roster model name (expected_models / models, e.g.
// qwen-local) maps to its endpoint with the name as-is; an endpoint identity
// name (endpoint name or alias, e.g. glm_local) maps to its first expected model.
function resolveModel(modelName, doc = modelNames.load()) {
  const name = String(modelName || '').trim();
  if (!name) return null;
  const lower = (s) => String(s).toLowerCase();
  for (const ep of modelNames.rosterEndpointNames(doc)) {
    const rec = modelNames.endpointRecord(doc, ep);
    if (!rec) continue;
    const modelNamesOf = [
      ...(rec.meta && Array.isArray(rec.meta.expected_models) ? rec.meta.expected_models : []),
      ...(rec.endpoints && Array.isArray(rec.endpoints.models) ? rec.endpoints.models : []),
    ];
    if (modelNamesOf.some((m) => lower(m) === lower(name))) return { endpoint: ep, model: name };
  }
  const rec = modelNames.endpointRecord(doc, name);
  if (rec) {
    const expected =
      (rec.meta && Array.isArray(rec.meta.expected_models) && rec.meta.expected_models) ||
      (rec.endpoints && Array.isArray(rec.endpoints.expected_models) && rec.endpoints.expected_models) ||
      (rec.endpoints && Array.isArray(rec.endpoints.models) && rec.endpoints.models) ||
      [];
    if (!expected.length) return null;
    const canonical =
      modelNames.rosterEndpointNames(doc).find((n) => lower(n) === lower(name)) || name;
    return { endpoint: canonical, model: expected[0] };
  }
  return null;
}

// Non-secret endpoint resolution through the repo's own script.
function resolveEndpoint(endpointName, { resolveScript, run } = {}) {
  const doRun = run || spawnSync;
  const script = resolveScript || path.join(__dirname, 'resolve-endpoint.sh');
  // resolve-endpoint.sh: exit 0 = ready, 1 = not ready (JSON still printed), 2 = usage.
  const r = doRun('bash', [script, endpointName], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0 && r.status !== 1) {
    return { ready: false, error: `resolve-endpoint.sh rc=${r.status}: ${String(r.stderr || '').split('\n').pop()}` };
  }
  const doc = extractJsonLine(r.stdout);
  if (!doc || typeof doc !== 'object') return { ready: false, error: 'resolve-endpoint.sh: unparseable output' };
  return {
    ready: doc.ready === true,
    base_url: doc.base_url || '',
    token_env: doc.token_env || '',
    missing: Array.isArray(doc.missing) ? doc.missing : [],
    error: doc.ready === true ? null : `endpoint not ready: ${doc.missing.join(', ')}`,
  };
}

// ---- local-gateway auth (the dispatch-hetero --runner local path — reused, not rewritten) ---------

// A lane slug the gateway accepts: dispatch-hetero.sh apply_runner_local's rule —
// [A-Za-z0-9._-]+ and not "." or ".." (newlines fail the character class).
function isLaneSlug(s) {
  const t = String(s == null ? '' : s);
  return t.length > 0 && /^[A-Za-z0-9._-]+$/.test(t) && t !== '.' && t !== '..';
}

// The x-lane value in the dispatch's source order for a run that has no brief
// (the brief's `Lane:` line is the one source this script does not read):
// AUTOPILOT_LANE when SET — a set-but-invalid value is refused, never silently
// replaced (dispatch-hetero dies on the same rule); else the seat member from
// `fleet whoami` (sanitized to the slug charset; the CLI identity fleet-cli is
// not a seat; any whoami failure stays empty); else "autopilot". Returns
// {lane} or {error}.
function resolveLane({ env = process.env, run, fleetBin } = {}) {
  const doRun = run || spawnSync;
  if (Object.prototype.hasOwnProperty.call(env, 'AUTOPILOT_LANE')) {
    if (!isLaneSlug(env.AUTOPILOT_LANE)) {
      return { error: 'AUTOPILOT_LANE is set but not a valid lane slug (want [A-Za-z0-9._-]+, not "." or "..")' };
    }
    return { lane: env.AUTOPILOT_LANE };
  }
  const bin = fleetBin || env.FLEET_BIN || env.AUTOPILOT_FLEET_BIN || 'fleet';
  const memberOf = (argv) => {
    const r = doRun(bin, argv, { encoding: 'utf8', timeout: 3000 });
    if (!r || r.error || r.status !== 0) return null;
    const doc = extractJsonLine(r.stdout);
    return doc && typeof doc.member === 'string' ? doc.member : null;
  };
  const sid = env.CLAUDE_CODE_SESSION_ID || env.AUTOPILOT_SESSION_ID || '';
  let member = sid ? memberOf(['whoami', '--session', sid, '--json']) : null;
  if (member === null) member = memberOf(['whoami', '--json']);
  if (member && member !== 'fleet-cli') {
    const clean = member.replace(/[^A-Za-z0-9._-]/g, '');
    if (isLaneSlug(clean)) return { lane: clean };
  }
  return { lane: 'autopilot' };
}

// The bearer in the dispatch's local token-source priority (GATEWAY_TOKEN_SOURCE
// plus the gateway-host placeholder, dispatch-hetero.sh): a listed gateway host
// gets the fixed placeholder "lane" (the caller must not carry the personal
// token); else a non-empty lane token file $AUTOPILOT_GATEWAY_TOKEN_DIR/<lane>
// (default ~/.config/local-llm-gateway/tokens) wins over the endpoint key,
// trimmed whole as the dispatch trims it; else the endpoint token the resolver
// named (the env NAME, else <NAME>_TOKEN_FILE through the strict mode-600
// reader); else none (a tokenless loopback service carries no bearer). A
// personal lane/endpoint token is allowed ONLY after a classification that
// clearly succeeded and answered "no": the gateway rule is that a gateway may
// carry the placeholder alone, so an unknown host class (failed or
// unrecognizable classification — spawn error/timeout, non-zero exit, output
// that is neither yes nor no) is a failure, not a "no". Success: {token,
// source} — source is never the token value. Failure: {error} — one line, no
// token value; the caller must abort before sending any request.
function resolveLocalToken({ lane, baseUrl, tokenEnv, env = process.env, run } = {}) {
  const doRun = run || spawnSync;
  // Listed gateway host? The rail's own classifier answers (yes/no) — not a
  // re-derivation of its host list here. A failed classification is NOT a
  // "no": without a confirmed non-gateway answer a personal token must never
  // be carried.
  const gate = doRun(
    process.execPath,
    [path.join(__dirname, 'lib', 'cn-model-dispatch-gate.js'), 'gateway-host', '--url', String(baseUrl || '')],
    { encoding: 'utf8', timeout: 20000 },
  );
  if (!gate || gate.error || gate.status !== 0) {
    const why = !gate ? 'no result' : gate.error ? `spawn/timeout ${gate.error.code || ''}`.trim() : `exit ${gate.status}`;
    return { error: `gateway-host classification failed (${why}); refusing a personal token without a confirmed non-gateway answer` };
  }
  // Only the two answers the classifier writes are recognised, trimmed whole
  // and compared EXACTLY — a prefix, extra word, or extra line is a failure,
  // never a "no". The error is a fixed one line: it never carries the
  // classifier's raw output.
  const answer = String(gate.stdout).trim();
  if (answer === 'yes') {
    return { token: 'lane', source: 'gateway-placeholder' };
  }
  if (answer !== 'no') {
    return { error: 'gateway-host classification failed (answer not exactly yes/no); refusing a personal token without a confirmed non-gateway answer' };
  }
  const dir = env.AUTOPILOT_GATEWAY_TOKEN_DIR || path.join(os.homedir(), '.config', 'local-llm-gateway', 'tokens');
  let tok = '';
  try {
    tok = fs.readFileSync(path.join(dir, String(lane || '')), 'utf8').trim();
  } catch {
    tok = ''; // a missing or unreadable lane file falls through to the endpoint key
  }
  if (tok) return { token: tok, source: 'lane-file' };
  if (tokenEnv) {
    tok = env[tokenEnv] || '';
    if (tok) return { token: tok, source: 'endpoint' };
    // A namespaced endpoint token may live in a mode-600 file the dispatch
    // reads with the same strict helper.
    const m = /^AUTOPILOT_ENDPOINT_([A-Z0-9_]+)_TOKEN$/.exec(tokenEnv);
    if (m) {
      const fromFile = resolveTokenFromFile(m[1], env);
      if (typeof fromFile === 'string' && fromFile !== '') return { token: fromFile, source: 'endpoint-file' };
    }
  }
  return { token: '', source: '' };
}

// The repo's local-gateway call: lib/readback-loop.js postMessages() against
// the URL the resolver returned, carrying the x-lane header and the bearer the
// local token sources gave — the same auth the dispatch's --runner local path
// builds. Each call takes its own timeout (runEntries passes the time left on
// the entry's deadline, so a retry never gets a fresh full timeout).
function makeGatewayCall({ baseUrl, token, lane, model }) {
  return async (prompt, _attempt, timeoutMs) => {
    const body = await postMessages({ baseUrl, token, lane, model, prompt, timeoutMs: timeoutMs || 60000 });
    return extractText(body);
  };
}

// ---- compare (the 7-day check, Fleet-Task 01M9WXR5FSQ9PVR0PTAV9NJCE2) ---------------------------------
//
// Read-only over three JSONL files — the marker log the prefilter hook appends
// (one line per labelled/excluded judgement) and the two collect windows (the
// live 7-day window and the preceding baseline window). No fleet access, no
// writes. The two reported numbers:
//   1. overturned — live rows whose LEADING header block carries the
//      `lead_judge: follow` marker field but whose PM ruling labelled
//      escalate_needed (with the followed denominator: how many marked follow
//      questions got any ruling).
//   2. daily_delta — per-day mean of question->ruling row counts, live minus
//      baseline (rows/7; questions the PM has not yet ruled are absent from
//      collect output and therefore not counted).
const FOLLOW_MARKER = 'lead_judge: follow';

// A question counts as followed only when its LEADING header block (the same
// `key: value` lines the prefilter hook and pm intake read) carries the exact
// marker field `lead_judge: follow`. A substring search over the whole
// question would let quoted text (「要保留 lead_judge: follow 這個欄位嗎？」)
// corrupt the seven-day measurements.
function hasFollowMarker(question) {
  const lines = String(question || '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^\s*([a-z_]+):\s*(.*)$/i.exec(lines[i].replace(/\r$/, ''));
    if (!m) { if (lines[i].trim() === '') continue; return false; } // body starts
    if (m[1].toLowerCase() === 'lead_judge') return m[2].trim() === 'follow';
  }
  return false;
}

function compareWindows({ liveRows, baselineRows, markersCount, days = 7 }) {
  const live = liveRows || [];
  const baseline = baselineRows || [];
  const followed = live.filter((r) => hasFollowMarker(r.question));
  return {
    followed: followed.length,
    overturned: followed.filter((r) => r.label === 'escalate_needed').length,
    live_rows: live.length,
    baseline_rows: baseline.length,
    live_daily_avg: live.length / days,
    baseline_daily_avg: baseline.length / days,
    daily_delta: (live.length - baseline.length) / days,
    markers: markersCount || 0,
  };
}

function readJsonlRows(file, name) {
  const text = fs.readFileSync(file, 'utf8');
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      throw new Error(`${name}: bad JSONL line in ${file}`);
    }
    if (!r || typeof r !== 'object') throw new Error(`${name}: non-object line in ${file}`);
    rows.push(r);
  }
  return rows;
}

// -> {rc: 0, summary} | {rc: 3, error} — the summary is the object printed
// (one JSON line) by the compare subcommand.
function runCompare({ markers, live, baseline, readJsonl = readJsonlRows }) {
  if (!markers || !live || !baseline) {
    return { rc: 2, error: 'usage: lead-judge-replay.js compare --markers M.jsonl --live L.jsonl --baseline B.jsonl' };
  }
  let liveRows;
  let baselineRows;
  let markerLines;
  try {
    liveRows = readJsonl(live, 'live');
    baselineRows = readJsonl(baseline, 'baseline');
    markerLines = readJsonl(markers, 'markers');
  } catch (e) {
    return { rc: 3, error: e.message };
  }
  return { rc: 0, summary: compareWindows({ liveRows, baselineRows, markersCount: markerLines.length }) };
}

// ---- CLI --------------------------------------------------------------------------------------------

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return '';
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? '' : v;
}

function readEntries(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const out = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      throw new Error(`bad JSONL line in ${file}`);
    }
    if (!r || typeof r !== 'object' || !r.task_id || !r.label) throw new Error(`entry without task_id/label in ${file}`);
    out.push(r);
  }
  return out;
}

function runCollect({ days, out, fleetBin, run }) {
  // `fleet tasks --all` lists and single-task JSON routinely exceed
  // spawnSync's 1 MiB default maxBuffer (the child is killed with ENOBUFS):
  // every fleet call gets 512 MiB.
  const spawn = run || ((bin, argv) => spawnSync(bin, argv, { encoding: 'utf8', timeout: 60000, maxBuffer: 512 * 1024 * 1024 }));
  const list = spawn(fleetBin, ['tasks', '--all', '--json']);
  if (list.error) {
    return { rc: 3, error: `fleet tasks --all failed (${list.error.code}): ${String(list.stderr || '').split('\n').pop()}` };
  }
  if (list.status !== 0) {
    return { rc: 3, error: `fleet tasks --all failed rc=${list.status}: ${String(list.stderr || '').split('\n').pop()}` };
  }
  const rows = parseTasksList(list.stdout);
  if (rows === null) return { rc: 3, error: 'fleet tasks --all: unrecognised output shape' };
  const recent = filterRecent(rows, days, Date.now());
  const allRows = [];
  const skipped = [];
  let shown = 0;
  for (const { id } of recent) {
    const show = spawn(fleetBin, ['task', 'show', id, '--json']);
    if (show.error) {
      process.stderr.write(`lead-judge-replay: skip ${id}: fleet task show (${show.error.code})\n`);
      skipped.push(id);
      continue;
    }
    if (show.status !== 0) {
      process.stderr.write(`lead-judge-replay: skip ${id}: fleet task show rc=${show.status}\n`);
      skipped.push(id);
      continue;
    }
    const task = extractJsonLine(show.stdout);
    if (!task || typeof task !== 'object') {
      process.stderr.write(`lead-judge-replay: skip ${id}: unparseable task show\n`);
      skipped.push(id);
      continue;
    }
    shown += 1;
    allRows.push(...rowsForTask(task));
  }
  // a task that could not be read is reported, never dropped silently
  if (skipped.length > 0) {
    process.stderr.write(`lead-judge-replay: skipped ${skipped.length} task(s): ${skipped.join(', ')}\n`);
  }
  if (recent.length > 0 && shown === 0) {
    return { rc: 3, error: `no task readable via fleet task show (${recent.length} listed)` };
  }
  fs.writeFileSync(out, allRows.map((r) => JSON.stringify(r)).join('\n') + (allRows.length ? '\n' : ''));
  return { rc: 0, count: allRows.length, tasks: recent.length, shown, skipped: skipped.length };
}

async function runRun({ input, model, out, timeoutMs, resolveScript, run, env = process.env, fleetBin } = {}) {
  const entries = readEntries(input);
  let resolved = null;
  let callModel;
  let lane = null;
  let tokenSource = null;
  if (entries.length > 0) {
    resolved = resolveModel(model);
    if (!resolved) {
      return { rc: 2, error: `unknown model/endpoint "${model}" (roster: scripts/lib/local-sandbox-endpoints.json)` };
    }
    const ep = resolveEndpoint(resolved.endpoint, { resolveScript, run });
    if (!ep.ready) {
      return { rc: 3, error: `endpoint ${resolved.endpoint} unavailable: ${ep.error}` };
    }
    // The local-gateway auth the dispatch's --runner local path builds: the
    // x-lane header always rides; the bearer comes from its token sources.
    const ln = resolveLane({ env, run, fleetBin });
    if (ln.error) return { rc: 2, error: ln.error };
    lane = ln.lane;
    const auth = resolveLocalToken({ lane, baseUrl: ep.base_url, tokenEnv: ep.token_env, env, run });
    // A failed gateway-host classification is not a "no": abort before any
    // request — the gateway may only ever carry the placeholder.
    if (auth.error) return { rc: 3, error: auth.error };
    tokenSource = auth.source;
    callModel = makeGatewayCall({ baseUrl: ep.base_url, token: auth.token, lane, model: resolved.model });
  }
  const results = await runEntries(entries, { callModel, budgetMs: timeoutMs });
  const summary = {
    model: resolved ? resolved.model : model,
    endpoint: resolved ? resolved.endpoint : null,
    lane,
    token_source: tokenSource,
    ...summarize(results),
  };
  fs.writeFileSync(out, JSON.stringify(summary, null, 2) + '\n');
  return { rc: 0, summary };
}

async function main(argv) {
  const [cmd] = argv;
  if (cmd === 'collect') {
    const days = Number(arg(argv.slice(1), 'days'));
    const out = arg(argv.slice(1), 'out');
    if (!Number.isFinite(days) || days <= 0 || !out) {
      process.stderr.write('usage: lead-judge-replay.js collect --days N --out FILE [--fleet-bin PATH]\n');
      process.exit(2);
    }
    const r = runCollect({ days, out, fleetBin: arg(argv.slice(1), 'fleet-bin') || process.env.FLEET_BIN || 'fleet', run: null });
    if (r.rc !== 0) {
      process.stderr.write(`lead-judge-replay: ${r.error}\n`);
      process.exit(r.rc);
    }
    process.stdout.write(`collected ${r.count} question→ruling pairs from ${r.shown}/${r.tasks} recent tasks (skipped ${r.skipped})\n`);
    process.exit(0);
  }
  if (cmd === 'run') {
    const input = arg(argv.slice(1), 'in');
    const model = arg(argv.slice(1), 'model');
    const out = arg(argv.slice(1), 'out');
    if (!input || !model || !out) {
      process.stderr.write('usage: lead-judge-replay.js run --in FILE --model NAME --out FILE [--timeout-ms 60000] [--fleet-bin PATH]\n');
      process.exit(2);
    }
    const timeoutMs = Number(arg(argv.slice(1), 'timeout-ms')) || 60000;
    const r = await runRun({
      input,
      model,
      out,
      timeoutMs,
      resolveScript: arg(argv.slice(1), 'resolve') || undefined,
      run: null,
      env: process.env,
      fleetBin: arg(argv.slice(1), 'fleet-bin') || undefined,
    });
    if (r.rc !== 0) {
      process.stderr.write(`lead-judge-replay: ${r.error}\n`);
      process.exit(r.rc);
    }
    process.stdout.write(
      `model=${r.summary.model} total=${r.summary.total} ok=${r.summary.ok} errors=${r.summary.errors} ` +
        `agree=${r.summary.agree_rate === null ? 'n/a' : r.summary.agree_rate.toFixed(3)} ` +
        `missed_escalations=${r.summary.missed_escalations} extra_escalations=${r.summary.extra_escalations}\n`,
    );
    process.exit(0);
  }
  if (cmd === 'compare') {
    const r = runCompare({
      markers: arg(argv.slice(1), 'markers'),
      live: arg(argv.slice(1), 'live'),
      baseline: arg(argv.slice(1), 'baseline'),
    });
    if (r.rc !== 0) {
      process.stderr.write(`lead-judge-replay: ${r.error}\n`);
      process.exit(r.rc);
    }
    process.stdout.write(JSON.stringify(r.summary) + '\n');
    process.exit(0);
  }
  process.stderr.write(
    'usage: lead-judge-replay.js collect --days N --out FILE | run --in FILE --model NAME --out FILE' +
      ' | compare --markers M.jsonl --live L.jsonl --baseline B.jsonl\n',
  );
  process.exit(2);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`lead-judge-replay: ${e && e.message ? e.message : e}\n`);
    process.exit(3);
  });
}

module.exports = {
  extractJsonLine,
  parseTasksList,
  filterRecent,
  isQuestionComment,
  extractOptions,
  extractRecommendation,
  recommendedLetter,
  chosenOption,
  redactText,
  labelRuling,
  recKeyword,
  isPmSeat,
  isRulingAuthor,
  isCorrectionNote,
  isReportComment,
  selectionMismatch,
  rowsForTask,
  buildPrompt,
  parseReply,
  runEntries,
  summarize,
  FOLLOW_MARKER,
  hasFollowMarker,
  compareWindows,
  runCompare,
  resolveModel,
  resolveEndpoint,
  isLaneSlug,
  resolveLane,
  resolveLocalToken,
  makeGatewayCall,
  runCollect,
  runRun,
};
