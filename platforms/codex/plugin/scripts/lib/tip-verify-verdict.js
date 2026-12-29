'use strict';
// A red tip-verify command that proves nothing about the commit. Anything not matched here stays a failure.
const SELECTORS = [
  { cmd: /tests-affected/, rc: 3, red: /\b[1-9]\d*\s+(?:tests?\s+)?failed\b/i, line: /^.*挑不到[:：].*\(no test maps to it; this is NOT a pass\).*$/m },
  { cmd: /affected-suites/, rc: 1, line: /^.*empty suites is not a pass: not every changed file is documentation.*$/m },
];
const ENV_LINES = [/^.*to normalize alternate object path.*$/m, /^.*No space left on device.*$/m];
// A selector that also reports a failure ran something that failed: never "no matching test".
const FAILURE_MARKS = /\b(?:FAIL|FAILED)\b|^\s*not ok\b|AssertionError/m;
const RANK = ['no_matching_test', 'env_error', 'inconclusive'];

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
// row: { cmd, rc, tipText, baseText, tipIds, crashSigs, baseline }
function classify(row) {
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
module.exports = { classify, verdict, failedEntries };
