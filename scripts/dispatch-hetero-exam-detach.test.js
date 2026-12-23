'use strict';
// Detach-boundary coverage for the exam-seal setups: every opencode_seal_* /
// ccshim_* helper the two setups can reach (directly or transitively), plus
// the state they read, must cross dispatch_detached_run's declare -f / -p
// serialization. Otherwise the detached child dies with "command not found"
// before the worker starts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPTS = [
  'scripts/dispatch-hetero.sh',
  'platforms/codex/plugin/scripts/dispatch-hetero.sh',
];

function loadFuncs(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const funcs = {};
  let i = 0;
  while (i < lines.length) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\(\) \{/.exec(lines[i]);
    if (m) { const name = m[1]; let j = i + 1; while (j < lines.length && lines[j] !== '}') j++; funcs[name] = lines.slice(i, j).join('\n'); i = j; }
    i++;
  }
  return funcs;
}

function reachable(funcs, root) {
  const seen = new Set();
  const stack = [root];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f) || !funcs[f]) continue;
    seen.add(f);
    for (const m of funcs[f].matchAll(/\b([a-z_][a-z0-9_]*)\b/g)) if (funcs[m[1]]) stack.push(m[1]);
  }
  return seen;
}

for (const scriptRel of SCRIPTS) {
  test(`${scriptRel}: exam-seal helpers cross the detach boundary`, () => {
    const source = fs.readFileSync(path.join(__dirname, '..', scriptRel), 'utf8');
    const funcs = { ...loadFuncs(path.join(__dirname, 'lib', 'local-sandbox-endpoint.sh')), ...loadFuncs(path.join(__dirname, '..', scriptRel)) };
    const detachAt = source.indexOf('dispatch_detached_run()');
    assert.ok(detachAt >= 0, 'dispatch_detached_run found');
    const stateEnd = source.indexOf('} > "$state_file.tmp"', detachAt);
    assert.ok(stateEnd > detachAt, 'state-file block found');
    const block = source.slice(detachAt, stateEnd);
    const carriedFns = new Set();
    for (const m of block.matchAll(/declare -f\s+([^\n]*)/g)) {
      for (const name of m[1].split(/\s+/).filter((x) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(x))) carriedFns.add(name);
    }
    const carriedVars = new Set();
    for (const m of block.matchAll(/declare -p\s+([^\n]*)/g)) {
      for (const name of m[1].split(/\s+/).filter((x) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(x))) carriedVars.add(name);
    }
    const needed = new Set([...reachable(funcs, 'opencode_seal_setup'), ...reachable(funcs, 'ccshim_exam_seal_setup')]);
    const missingFns = [...needed].filter((n) => !carriedFns.has(n));
    assert.deepEqual(missingFns, [], `exam-seal helper(s) reachable from the two setups but missing from the detach declare -f list: ${missingFns.join(', ')}`);
    for (const v of ['OPENCODE_SEAL_MOUNT_ERR']) {
      assert.ok(carriedVars.has(v), `${v} must cross the detach declare -p list`);
    }
  });
}
