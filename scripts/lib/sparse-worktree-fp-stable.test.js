#!/usr/bin/env node
'use strict';
// sparse_fp_stable_accept (scripts/lib/sparse-worktree.sh) — the retry-once judge for
// the post-sparse-setup main-checkout fingerprint comparison shared by
// dispatch-hetero.sh and dispatch-foreman.sh (Fleet-Task 01MB34Q1TBM2AMESSFGDS80A5H
// item 2). Contrast test: a fingerprint that changed once then stabilized is accepted
// (the fresh reading becomes the new baseline); one that keeps changing is rejected
// (rc 1) so the rails fail closed with their own _wt_lock_fail / die_precondition.
// The ONLY relaxation is comparing with `^P cfg ` and `^D ` lines stripped; every
// other component stays byte-exact. Fixtures only: a stubbed fingerprint function,
// no git, no network, no live state.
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

test('identical fingerprint accepts the after reading without re-measuring', () => {
  const parts = 'P head abc\nP idx 1';
  const out = judge(parts, parts, 'P head SENTINEL-MUST-NOT-APPEAR');
  assert.equal(out, `ACCEPT\n${parts}\n`);
  assert.doesNotMatch(out, /SENTINEL/, 'an immediate match must not re-measure');
});

test('cfg/D-only delta accepts — the one allowed relaxation', () => {
  // The shared-config upgrade (P cfg …) and the D digest move; everything else is identical.
  const out = judge('P cfg core.sparseCheckout=true\nP head abc\nP idx 1\nD old.txt',
    'P cfg core.sparseCheckout=true extra\nP head abc\nP idx 1\nD new.txt',
    'P head SENTINEL-MUST-NOT-APPEAR');
  assert.equal(out, 'ACCEPT\nP cfg core.sparseCheckout=true extra\nP head abc\nP idx 1\nD new.txt\n');
  assert.doesNotMatch(out, /SENTINEL/, 'a stripped match must not re-measure');
});

test('changes once then stabilizes: the fresh reading is accepted as the new baseline', () => {
  const before = 'P head abc\nP idx 1';
  const stable = 'P head abc\nP idx 2\nD touched.txt'; // first re-measure differs…
  const out = judge(before, stable, stable);            // …the second equals it → accept the second
  assert.equal(out, `ACCEPT\n${stable}\n`);
});

test('keeps changing: rejected so the caller fails closed', () => {
  const out = judge('P head abc', 'P head b', 'P head c');
  assert.match(out, /^REJECT rc=1/);
});

test('non-cfg/D component delta with a different fresh reading is rejected', () => {
  // The first re-measure moves P idx (NOT a cfg/D line, so no stripped match), and the
  // fresh reading moves P head again: the change is NOT stable, acceptance is refused.
  const out = judge('P head abc\nP idx 1', 'P head abc\nP idx 2', 'P head xyz\nP idx 2');
  assert.match(out, /^REJECT rc=1/);
});

test('negative control: a failing re-measure rejects instead of accepting', () => {
  // The stubbed fingerprint fails (rc 1): the helper must fail closed, never accept.
  const out = judge('P head abc', 'P head b', 'UNVERIFIABLE-head', 1);
  assert.match(out, /^REJECT rc=1/);
});