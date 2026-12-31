#!/usr/bin/env node
'use strict';
// sparse_fp_stable_accept (scripts/lib/sparse-worktree.sh): the judge for the main-checkout
// reading taken after sparse setup, shared by dispatch-hetero.sh and dispatch-foreman.sh
// (Fleet-Task 01MB34Q1TBM2AMESSFGDS80A5H item 2, 01MAWK09CCK6Q6D5X9TJ4MPBHS). No worker runs
// yet, so branches, refs and files moved by others are re-baselined; changed hooks and
// unusable readings are rejected. Fixtures only: a stubbed fingerprint function, no git,
// no network, no live state.
const test = require('node:test');
const assert = require('assert');
const { spawnSync } = require('node:child_process');
const path = require('path');
const LIB = path.join(__dirname, 'sparse-worktree.sh');

// Harness: stub main_checkout_fingerprint (the helper's default re-measure command)
// with a scripted reading, call sparse_fp_stable_accept with FP_BEFORE/FP_AFTER, and
// report ACCEPT + the accepted parts, or REJECT + the rc.
function judge(before, after, fresh, freshRc = 0) {
  const harness = `
    set -u
    . "${LIB}"
    main_checkout_fingerprint() { printf '%s\\n' "$FP_FRESH"; return ${freshRc}; }
    if _out="$(sparse_fp_stable_accept "$FP_BEFORE" "$FP_AFTER")"; then
      printf 'ACCEPT\\n%s\\n' "$_out"
    else
      printf 'REJECT rc=%d\\n' "$?"
    fi
  `;
  const r = spawnSync('bash', ['-c', harness], { env: { ...process.env, FP_BEFORE: before, FP_AFTER: after, FP_FRESH: fresh }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

const BASE = 'P head abc\nP sym refs/heads/develop\nP cfg c1\nP hooks h1\nP walk w1\nP idx 1\nR refs/heads/develop=abc=\nD old';
const SENTINEL = 'P hooks h1\nP head SENTINEL';

test('identical reading is accepted without measuring again', () => {
  assert.equal(judge(BASE, BASE, SENTINEL), `ACCEPT\n${BASE}\n`);
});

for (const [name, from, to] of [
  ['the shared config upgrade', 'P cfg c1', 'P cfg c2'],
  ['HEAD moved by a merge', 'P head abc', 'P head def'],
  ['a branch switch', 'P sym refs/heads/develop', 'P sym refs/heads/other'],
  ['a ref update', 'R refs/heads/develop=abc=', 'R refs/heads/develop=def='],
  ['a new ref', 'D old', 'R refs/heads/new=def=\nD old'],
  ['index and file changes', 'P walk w1\nP idx 1', 'P walk w2\nP idx 2'],
]) {
  test(`${name} during setup becomes the new baseline`, () => {
    const after = BASE.replace(from, to);
    assert.notEqual(after, BASE);
    assert.equal(judge(BASE, after, SENTINEL), `ACCEPT\n${after}\n`);
  });
}

test('changed hooks are rejected, also when everything else is equal', () => {
  const after = BASE.replace('P hooks h1', 'P hooks h2');
  assert.match(judge(BASE, after, after), /^REJECT rc=1/);
});

test('hooks back at the original on the second reading: the second reading is accepted', () => {
  const fresh = BASE.replace('P idx 1', 'P idx 2');
  assert.equal(judge(BASE, BASE.replace('P hooks h1', 'P hooks h2'), fresh), `ACCEPT\n${fresh}\n`);
});

test('a refused first reading is measured once more', () => {
  assert.equal(judge(BASE, 'UNVERIFIABLE-walk-1-2', BASE), `ACCEPT\n${BASE}\n`);
});

test('unusable readings are rejected', () => {
  assert.match(judge(BASE, 'UNVERIFIABLE-walk-1-2', 'UNVERIFIABLE-walk-3-4'), /^REJECT rc=1/);
  assert.match(judge('UNVERIFIABLE-walk-1-2', BASE, BASE), /^REJECT rc=1/);
  assert.match(judge(BASE, 'UNVERIFIABLE-walk-1-2', BASE, 1), /^REJECT rc=1/);
});
