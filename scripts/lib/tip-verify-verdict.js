'use strict';
// A red tip-verify command that proves nothing about the commit. Anything not matched here stays a failure.
const SELECTORS = [
  { cmd: /tests-affected/, rc: 3, red: /\b[1-9]\d*\s+(?:tests?\s+)?failed\b/i, line: /^.*挑不到[:：].*\(no test maps to it; this is NOT a pass\).*$/m },
  { cmd: /affected-suites/, rc: 1, line: /^.*empty suites is not a pass: not every changed file is documentation.*$/m },
];
const ENV_LINES = [/^.*to normalize alternate object path.*$/m, /^.*No space left on device.*$/m];
// A selector that also reports a failure ran something that failed: never "no matching test".
const FAILURE_MARKS = /\b(?:FAIL|FAILED)\b|^\s*not ok\b|AssertionError/m;
// A command that never started outranks the rest: one of them leaves the run unverified.
const RANK = ['env_error', 'no_matching_test', 'inconclusive'];

// affected-suites prints one `rc=N <path>` line per entry; a non-zero one is a failing suite.
function failedEntries(text) {
  return [...String(text || '').matchAll(/^rc=(\d+) (\S+)/gm)].filter((m) => m[1] !== '0').map((m) => m[2]);
}
function newEntries(tip, base) {
  const left = failedEntries(base);
  return failedEntries(tip).filter((p) => {
    const i = left.indexOf(p);
    if (i < 0) return true;
    left.splice(i, 1);
    return false;
  });
}
// A nested sandbox that could not start: the test command itself never ran. Explicit wording only.
const NOT_RUN_LINES = /^bwrap: (?:No permissions to create (?:a )?new namespace|Creating new namespace failed|setting up uid map: Permission denied)[^\n]*/m;
// Passed tests from a runner's summary line.
const PASSED_SHAPES = [/^=+ .*?\b(\d+) passed\b/gm, /^test result: ok\. (\d+) passed\b/gm,
  /^\s*Tests:?\s+(?:\d+ \w+, )*(\d+) passed\b/gm, /^(\d+) passed(?=, \d+ failed\b| in [\d.]+s)/gm];
// Proof that tests ran when no number comes with it.
const RAN_MARKS = /^(?:not ok \d+|--- (?:PASS|FAIL):|ok\s+\S+\s+(?:[\d.]+s|\(cached\))|rc=\d+ \S+|test result:|PASS \[[^\]]+\]|FAIL(?::| \[)|\s*(?:✔|✖|✗) )/m;

// { ran, count }: count is null when tests ran but the output gives no number.
function evidence(output) {
  const text = String(output || '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
  const sum = (re) => [...text.matchAll(re)].reduce((n, m) => n + Number(m[1]), 0);
  const lines = (re) => (text.match(re) || []).length;
  const tap = lines(/^ok \d+\b(?![^\n]*#\s*skip)/gim);
  const node = sum(/^(?:ℹ|#) pass (\d+)$/gm) || lines(/^\s*✔ /gm);
  const count = Math.max(tap, node) + lines(/^--- PASS: /gm)
    + PASSED_SHAPES.reduce((n, re) => n + sum(re), 0)
    + sum(/^PASS \[[^\]]+\]\s+(\d+) assertions/gm) + sum(/^Ran (\d+) tests? in /gm);
  if (count > 0) return { ran: true, count };
  return { ran: RAN_MARKS.test(text), count: null };
}
// The line that says the command never ran its tests, else ''. A failure mark or any sign that a
// test ran wins. A wrapper's non-zero `rc=N path` line is no such sign: it is printed for a suite
// that never started too.
function notRunLine(output) {
  const text = String(output || '');
  const m = NOT_RUN_LINES.exec(text);
  if (!m || FAILURE_MARKS.test(text)) return '';
  return evidence(text.replace(/^rc=[1-9]\d* \S+[^\n]*/gm, '')).ran ? '' : m[0].trim().slice(0, 300);
}
const oneLine = (s) => String(s || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
const unchecked = (cause, why) => ({ kind: 'not_verified', cause, count: null, text: `沒驗到：${oneLine(why)}` });
// What a person is told about a tip_verify value (object or scalar). null: a real failure, or unknown.
// cause 'not_run' (tests were wanted and did not run) is the only one a ctl must not accept;
// syntax only, no command, no matching test and an equally red base are accepted as before.
function summarize(tip) {
  if (tip === 'no_source') return unchecked('no_source', '沒有驗證指令');
  if (tip === 'skipped_by_flag') return unchecked('skipped', '驗證被旗標略過');
  if (tip === 'skipped_by_host') return unchecked('skipped', '驗證被主機設定略過');
  if (!tip || typeof tip !== 'object') return null;
  if (tip.status === 'timeout') return unchecked('timeout', '驗收逾時');
  if (tip.status === 'pass') {
    if (!tip.ran) return null;
    if (!tip.ran.any) return { kind: 'syntax_only', cause: null, count: null, text: '只查了語法' };
    const count = tip.ran.unknown ? null : tip.ran.count;
    return { kind: 'tested', cause: null, count, text: `測試過（${count === null ? '題數不明' : `${count} 題`}）` };
  }
  const u = tip.unverified;
  if (!u) return null;
  if (u.kind === 'env_error') return unchecked('not_run', u.line);
  if (u.kind === 'no_matching_test') return unchecked('no_matching_test', `沒有對應測試，要補驗收指令：${u.line}`);
  return unchecked('inconclusive', `底版同樣紅、結束碼相同，列不出新紅：${u.line}`);
}
// row: { cmd, rc, tipText, baseText, tipIds, crashSigs, baseline, notRun }
function classify(row) {
  if (row.notRun) return { kind: 'env_error', line: row.notRun };
  const { cmd, rc, tipText, baseText, baseline } = row;
  const tipIds = row.tipIds || [];
  const crash = row.crashSigs || [];
  if (tipIds.length === 0 && crash.length === 0 && failedEntries(tipText).length === 0 && !FAILURE_MARKS.test(tipText)) {
    for (const s of SELECTORS) {
      const m = s.cmd.test(cmd) && rc === s.rc && !(s.red && s.red.test(tipText)) && s.line.exec(tipText);
      if (m) return { kind: 'no_matching_test', line: m[0].trim() };
    }
  }
  if (!baseline || baseline.base_rc === null || baseline.base_rc === undefined) return null;
  if (baseline.base_rc === 0 || baseline.base_rc !== rc) return null;
  if ((baseline.new_reds || []).length || (baseline.unnamed || []).length) return null;
  if (newEntries(tipText, baseText).length) return null;
  if (tipIds.length === 0 && (baseline.base_reds || []).length === 0) {
    for (const re of ENV_LINES) {
      const m = re.exec(tipText);
      if (m && re.test(String(baseText || ''))) return { kind: 'env_error', line: m[0].trim() };
    }
    if (baseline.missing_program) {
      const name = String(baseline.missing_program).split('、')[0];
      const orig = String(tipText || '').split('\n').find((l) => l.includes(name) && /not found|not installed|No such file/.test(l));
      return { kind: 'env_error', line: `找不到程式：${baseline.missing_program}${orig ? `；原文：${orig.trim().slice(0, 300)}` : ''}` };
    }
  }
  const last = String(tipText || '').trim().split('\n').pop() || '';
  return { kind: 'inconclusive', line: last.trim().slice(0, 300) };
}
// Every red command must be unverified; one real red keeps the whole run a failure.
function verdict(reds) {
  if (!reds.length) return null;
  const got = reds.map(classify);
  if (got.some((g) => !g)) return null;
  return got.sort((a, b) => RANK.indexOf(a.kind) - RANK.indexOf(b.kind))[0];
}
module.exports = { classify, verdict, failedEntries, evidence, notRunLine, summarize };

// CLI: tip_verify JSON on stdin -> the summary object, or `null`.
if (require.main === module) {
  let tip = null;
  try { tip = JSON.parse(require('fs').readFileSync(0, 'utf8')); } catch (e) { tip = null; }
  process.stdout.write(JSON.stringify(summarize(tip)));
}
