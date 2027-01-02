#!/usr/bin/env node
'use strict';

// run-report.js — split ONE ticket-run state record into what the REVIEW said and what the
// test GATE did, so a notification can tell 「審查過了、關卡沒選到測試」 apart from
// 「審查沒過」. The two used to ride one sentence (「結論 red／看審查檔，決定重派或改任務書」),
// which sent the chair to re-dispatch a branch that had already shipped.
//
//   const { report, testCounts } = require('./lib/run-report.js');
//   report(stateJson) -> { review, gate, summary, next }
//   testCounts(tailText) -> { passed, failed } | null
//
// `state` is the JSON ticket-run.sh writes (steps[{step,status,log}], terminal, detail,
// writeback.review="<receipt path>:<verdict>"). The report is a READING of that record: it
// changes no verdict, no exit code and no gate judgement — terminal, review_passed and the
// gate rules stay exactly where they were. It only says what already happened, in words that
// name which of the two halves failed.
//
// report() NEVER throws: a state record that cannot be read is reported as 「沒審成」, never
// as a crash inside whatever called it (ticket-run's finish(), dispatch's chained review).
//
// Review verdict comes from the REVIEW FILE'S CONTENT only — dispatch-review's output carries
// one JSON object with "status":"reviewed" and "verdict", possibly surrounded by other text
// lines (a `sh: 0: getcwd() failed` line is common). The last JSON object holding a verdict
// wins. SHIP-AS-IS is the only pass; any other non-empty verdict is a fail; no readable file,
// no JSON, a status that is not "reviewed", or an empty verdict is 「沒審成」.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');

// The one verdict that means the review passed (ticket-run.sh's review_passed / SHIP_VERDICT).
const SHIP = 'SHIP-AS-IS';
// The gate's own words for "this repo configures no test gate" — kept here so the report and
// ticket-run's stderr hint agree on what happened.
const NO_GATE_REASON = '這個庫沒設測試關卡（TICKET_RUN_TEST_GATE_CMD），選到 0 支測試';
const NOT_REACHED = '流程沒走到關卡';
// A gate cause that means the gate never ran, not that it ran red.
const GATE_NOT_RUN_CAUSES = new Set(['test_gate_cmd_not_found', 'run worktree unavailable']);
// First line of a test log that reads as an error. `^\s*not ok` is TAP; the rest is what the
// common runners print (node --test, cargo, pytest, a panic).
const ERROR_LINE = /\bFAIL(?:ED)?\b|✖|^\s*not ok\b|error|panicked/i;
// The affected-suites contract line: `rc=<non-zero> <path>`.
const RC_LINE = /^rc=([1-9][0-9]*)\s+(\S+)\s*$/;
// Every field a person reads is one line and bounded.
const CAP = 200;

const str = (v) => (v == null ? '' : String(v));
const oneLine = (v) => str(v).replace(/\s+/g, ' ').trim();
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// A file's text, or '' when it cannot be read. Never throws.
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- review half

// Where the review receipt lives: writeback.review is "<path>:<verdict>", so everything after
// the LAST colon is the verdict word. With no writeback, the last step whose name starts with
// "review" and that did not skip — its log IS the receipt path. '' when neither exists.
function reviewFileOf(state) {
  const raw = isObj(state.writeback) ? str(state.writeback.review) : '';
  if (raw) {
    const i = raw.lastIndexOf(':');
    const head = (i === -1 ? raw : raw.slice(0, i)).trim();
    if (head && head !== '-') return head;
  }
  const steps = Array.isArray(state.steps) ? state.steps : [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (!isObj(s) || !str(s.step).startsWith('review') || str(s.status) === 'skipped') continue;
    const log = str(s.log).trim();
    if (log) return log;
  }
  return '';
}

// The LAST JSON object in the text that carries a "verdict" key. Every line starting with `{`
// is a candidate start; from there the following lines are joined until JSON.parse accepts
// them (a single-line object parses at once, a pretty-printed one only at the closing brace).
// Surrounding text lines — `sh: 0: getcwd() failed`, a runner's banner — are never parsed.
function lastVerdictJson(text) {
  const lines = str(text).split('\n');
  let found = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trimStart().startsWith('{')) continue;
    for (let j = i + 1; j <= lines.length; j += 1) {
      let obj;
      try {
        obj = JSON.parse(lines.slice(i, j).join('\n'));
      } catch {
        continue;
      }
      if (isObj(obj) && Object.prototype.hasOwnProperty.call(obj, 'verdict')) found = obj;
      break; // this start parses: a longer join is not this object
    }
  }
  return found;
}

// The review half. `reason` is the parenthesised cause of a 「沒審成」 and '' otherwise; an
// unreadable file names its cause (the terminal detail's reason, else the terminal itself).
function reviewOf(state) {
  const file = reviewFileOf(state);
  const detail = isObj(state.detail) ? state.detail : {};
  const cause = oneLine(detail.reason) || oneLine(state.terminal);
  // The cause of an unreadable receipt: the terminal detail's own reason, else the terminal.
  const unreadable = (what) => `審查檔${what}${cause ? `：${cause}` : ''}`;
  if (!file) return { status: 'none', verdict: '', file: '', reason: unreadable('讀不到') };
  const text = readText(file);
  if (!text.trim()) return { status: 'none', verdict: '', file, reason: unreadable('讀不到') };
  const j = lastVerdictJson(text);
  if (!j) return { status: 'none', verdict: '', file, reason: '審查檔裡沒有判定 JSON' };
  const verdict = typeof j.verdict === 'string' ? j.verdict.trim() : '';
  if (str(j.status) !== 'reviewed') {
    return { status: 'none', verdict, file, reason: `審查沒有完成，status=${oneLine(j.status) || '-'}` };
  }
  if (!verdict) return { status: 'none', verdict: '', file, reason: '審查沒有給判定' };
  return { status: verdict === SHIP ? 'pass' : 'fail', verdict, file, reason: '' };
}

// ------------------------------------------------------------------ gate half

// The first line of a test log that reads as an error; with none, the last non-empty line.
// Both are collapsed to one line and capped.
function firstErrorOf(text) {
  const lines = str(text).split('\n');
  for (const line of lines) {
    if (ERROR_LINE.test(line)) return oneLine(line).slice(0, CAP);
  }
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const t = lines[i].trim();
    if (t) return oneLine(t).slice(0, CAP);
  }
  return '';
}

// What a red gate names as the thing that is red: the first `rc=<n> <path>` line of the log,
// else the terminal detail's own reason, else the first new-red path, else the step's status.
function redItemOf(text, detail, stepStatus) {
  for (const line of str(text).split('\n')) {
    const m = RC_LINE.exec(line.trim());
    if (m) return m[2];
  }
  const why = oneLine(detail.reason);
  if (why) return why;
  if (Array.isArray(detail.new_red)) {
    const first = detail.new_red.map(oneLine).find(Boolean);
    if (first) return first;
  }
  return str(stepStatus);
}

// The gate half. `log` is always the tests log PATH (detail.tests_log, else the tests step's
// log) and `first_error` is read out of it — a gate that never ran still carries both, because
// 「沒跑」 and 「跑了但選到 0 支」 are different sentences with the same shape.
function gateOf(state) {
  const steps = Array.isArray(state.steps) ? state.steps : [];
  const detail = isObj(state.detail) ? state.detail : {};
  let tests = null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (isObj(steps[i]) && str(steps[i].step) === 'tests') {
      tests = steps[i];
      break;
    }
  }
  const log = oneLine(detail.tests_log) || (tests ? str(tests.log).trim() : '');
  const firstError = firstErrorOf(readText(log));
  const status = tests ? str(tests.status) : '';
  if (!tests || status === 'skipped') {
    return { status: 'not_run', item: '', first_error: firstError, log, reason: NOT_REACHED };
  }
  const text = readText(log);
  // Whether anything ran is read from the contract lines, never from a phrase anywhere in the
  // output: a failing suite may well print 「empty suites is not a pass」 in its own assertion.
  const ranRed = text.split('\n').some((line) => RC_LINE.test(line.trim()));
  const selectedNone = !/^rc=\d+\s+\S/m.test(text) && (/^empty suites is not a pass\b/m.test(text) || /^summary: 0 run\b/m.test(text));
  // A custom gate that calls a runner directly writes no contract line: its own 「0 pass, 0 fail」 says the same.
  const ownCounts = testCounts(text);
  const ranZero = !/^rc=\d+\s+\S/m.test(text) && ownCounts !== null && ownCounts.passed + ownCounts.failed === 0;
  if (status === 'ok') {
    if (selectedNone || ranZero) return { status: 'not_run', item: '', first_error: '', log, reason: '選到 0 支測試' };
    return { status: 'pass', item: '', first_error: '', log, reason: '' };
  }
  if (!ranRed && oneLine(detail.no_test_gate)) {
    return { status: 'not_run', item: '', first_error: firstError, log, reason: NO_GATE_REASON };
  }
  // A custom gate that selected nothing says so in its log: nothing ran, so nothing is red.
  if (selectedNone) {
    return { status: 'not_run', item: '', first_error: firstError, log, reason: '選到 0 支測試' };
  }
  const why = oneLine(detail.reason);
  if (GATE_NOT_RUN_CAUSES.has(why)) return { status: 'not_run', item: '', first_error: firstError, log, reason: why };
  return { status: 'red', item: redItemOf(readText(log), detail, status), first_error: firstError, log, reason: '' };
}

// ------------------------------------------------------------------- wording

function summaryOf(review, gate) {
  const r = review.status === 'pass' ? `審查過（${review.verdict}）`
    : review.status === 'fail' ? `審查沒過（${review.verdict}）`
      : `沒審成（${review.reason}）`;
  const g = gate.status === 'pass' ? '關卡過'
    : gate.status === 'red' ? `關卡紅：${gate.item}，第一行錯誤：${gate.first_error || '-'}`
      : `測試沒跑（${gate.reason}）`;
  return oneLine(`${r}；${g}`);
}

// What the reader does next. The point of the whole report: a passed review with a red or an
// unrun gate says 不用重派, because re-dispatching would redo work that already shipped.
function nextOf(review, gate, terminal) {
  if (review.status === 'fail') return oneLine(`審查沒過，看審查檔 ${review.file}`);
  if (review.status === 'none') return '沒審成，重送審查';
  if (gate.status === 'red') return oneLine(`審查已過，看關卡紀錄 ${gate.log}；不用重派`);
  if (gate.status === 'not_run' && terminal === 'merged') return '已併入（測試沒跑），做讀回驗收';
  if (gate.status === 'not_run') {
    return oneLine(`審查已過、測試沒跑：${gate.reason}；先跑受影響測試，綠了再合併`);
  }
  if (terminal === 'merged') return '已併入，做讀回驗收';
  if (terminal === 'hot_path') return '已審過，排班車併';
  return oneLine(`審查和關卡都過，可以合併（合併步驟停在 ${terminal || '-'}，先看原因）`);
}

/**
 * Read one ticket-run state record into review / gate / summary / next. Never throws.
 * @param {object} state the state JSON ticket-run.sh writes
 * @returns {{review:{status:string,verdict:string,file:string,reason:string},
 *            gate:{status:string,item:string,first_error:string,log:string,reason:string},
 *            summary:string,next:string}}
 */
function report(state) {
  try {
    const s = isObj(state) ? state : {};
    const review = reviewOf(s);
    const gate = gateOf(s);
    const terminal = oneLine(s.terminal);
    return { review, gate, summary: summaryOf(review, gate), next: nextOf(review, gate, terminal) };
  } catch (e) {
    // A state record this cannot read is 「沒審成」, never an exception on the caller's stack.
    const reason = oneLine(e && e.message) || '狀態讀不出來';
    return {
      review: { status: 'none', verdict: '', file: '', reason },
      gate: { status: 'not_run', item: '', first_error: '', log: '', reason: NOT_REACHED },
      summary: oneLine(`沒審成（${reason}）；測試沒跑（${NOT_REACHED}）`),
      next: '沒審成，重送審查',
    };
  }
}

// ------------------------------------------------------------- test counts

/**
 * Count the tests a runner's output reports. Supports node --test (`ℹ pass N` / `# pass N`),
 * cargo (`test result: ... N passed; M failed`, summed over every suite) and pytest / a plain
 * `N passed` (an absent failed counts as 0).
 * @param {string} tail the runner's output text
 * @returns {{passed:number,failed:number}|null} null when the text reports no counts
 */
function testCounts(tail) {
  const text = str(tail);
  if (!text.trim()) return null;
  // node --test's spec reporter and its TAP-ish summary both name the two counts.
  const infoPass = /[ℹ#]\s*pass\s+(\d+)/.exec(text);
  const infoFail = /[ℹ#]\s*fail\s+(\d+)/.exec(text);
  if (infoPass || infoFail) {
    return { passed: infoPass ? Number(infoPass[1]) : 0, failed: infoFail ? Number(infoFail[1]) : 0 };
  }
  // cargo prints one `test result:` line per test binary: every line is summed.
  let cargoPassed = 0;
  let cargoFailed = 0;
  let cargoLines = 0;
  for (const m of text.matchAll(/test result:[^\n]*?(\d+)\s+passed(?:;\s*(\d+)\s+failed)?/g)) {
    cargoLines += 1;
    cargoPassed += Number(m[1]);
    if (m[2] != null) cargoFailed += Number(m[2]);
  }
  if (cargoLines) return { passed: cargoPassed, failed: cargoFailed };
  // pytest, and any runner that says `N passed` with or without `, M failed`.
  const plain = /(\d+)\s+passed\b/.exec(text);
  if (plain) {
    const failed = /(\d+)\s+failed\b/.exec(text);
    return { passed: Number(plain[1]), failed: failed ? Number(failed[1]) : 0 };
  }
  return null;
}

module.exports = { report, testCounts };