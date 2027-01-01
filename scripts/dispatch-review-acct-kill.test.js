// BL-0421: seedclean g3 hardening —
//  (1) dispatch-review.sh cc-shim + claude-native (account & legacy-seed) launches
//      carry `timeout -k 5s` so a TERM-ignoring child is SIGKILLed at the wall cap;
//  (2) those branches save the pre-existing TERM/INT/HUP traps and restore them
//      after `wait`, instead of `trap -` resetting them to default;
//  (3) claude-account.js installs signal forwarding BEFORE spawning the child, so
//      a signal landing in the spawn->handler window still reaches the child;
//  (4) a TERM-ignoring engine child is SIGKILLed by _dr_stop_child's grace
//      escalation and reports 137 (128+SIGKILL) to the caller's wait.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REVIEW = fs.readFileSync(path.join(__dirname, 'dispatch-review.sh'), 'utf8');
const ACCOUNT = fs.readFileSync(path.join(__dirname, 'claude-account.js'), 'utf8');

// The launch sections under test: from each branch marker to its `wait`.
function section(src, startMarker, endMarker, fromLast) {
  const a = fromLast ? src.lastIndexOf(startMarker) : src.indexOf(startMarker);
  assert.notStrictEqual(a, -1, `marker missing: ${startMarker}`);
  const b = src.indexOf(endMarker, a);
  assert.notStrictEqual(b, -1, `end marker missing after ${startMarker}: ${endMarker}`);
  return src.slice(a, b);
}

test('cc-shim launch (both gateway and direct) uses timeout -k', () => {
  const sec = section(REVIEW, 'elif [[ "$RUNNER" = "cc-shim" ]]', 'wait "$_ACCT_CHILD"; CCSHIM_RC=$?', true);
  const launches = sec.match(/^[^\n]*timeout -k 5s "\$TIMEOUT"[^\n]*/gm) || [];
  assert.ok(launches.length >= 2, `expected 2 cc-shim timeout launches, got: ${launches.join(' | ')}`);
  for (const l of launches) assert.match(l, /timeout -k 5s "\$TIMEOUT"/, `cc-shim launch lacks -k: ${l}`);
});

test('claude-native account and legacy-seed launches use timeout -k', () => {
  const sec = section(REVIEW, 'elif [[ "$RUNNER" = "claude-native" ]]', 'CNATIVE_RC=$?');
  const launches = sec.match(/^[^\n]*timeout -k 5s "\$TIMEOUT"[^\n]*/gm) || [];
  assert.ok(launches.length >= 2, `expected account + legacy timeout launches, got: ${launches.join(' | ')}`);
  for (const l of launches) assert.match(l, /timeout -k 5s "\$TIMEOUT"/, `account launch lacks -k: ${l}`);
});

test('account/cc-shim branches restore saved traps instead of resetting them', () => {
  const sec = section(REVIEW, 'elif [[ "$RUNNER" = "cc-shim" ]]', 'elif [[ "$RUNNER" = "anthropic-compatible" ]]', true);
  assert.ok(!/^\s*trap - TERM INT HUP\s*$/m.test(sec), 'bare `trap - TERM INT HUP` resets instead of restoring');
  assert.match(sec, /_dr_save_signal_traps/, 'cc-shim/account branches must save traps before arming');
  assert.match(sec, /_dr_restore_signal_traps/, 'cc-shim/account branches must restore traps after wait');
  // Helpers exist and round-trip a pre-existing trap.
  const helper = section(REVIEW, '_dr_save_signal_traps()', '# --- dispatch (read-only) ---');
  assert.match(helper, /trap -p/, 'save helper must capture `trap -p`');
  const probe = spawnSync('bash', ['-c', `
    ${helper}
    trap 'echo prior-term' TERM
    trap 'echo prior-int' INT
    _dr_save_signal_traps
    trap 'echo acct' TERM; trap 'echo acct' INT; trap 'echo acct' HUP
    _dr_restore_signal_traps
    trap -p TERM; trap -p INT; trap -p HUP || echo HUP-DEFAULT
  `], { encoding: 'utf8' });
  assert.strictEqual(probe.status, 0, probe.stderr);
  assert.match(probe.stdout, /trap -- 'echo prior-term' SIGTERM/, probe.stdout);
  assert.match(probe.stdout, /trap -- 'echo prior-int' SIGINT/, probe.stdout);
  assert.doesNotMatch(probe.stdout, /HUP/, `HUP (previously unset) must return to default: ${probe.stdout}`);
});

test('claude-account.js installs signal forwarding before spawning the child', () => {
  for (const fn of ['function execAttempt', 'return new Promise((resolve) => {\n    let child;']) {
    const start = ACCOUNT.indexOf(fn);
    assert.notStrictEqual(start, -1, `function missing: ${fn}`);
    const spawnAt = ACCOUNT.indexOf('= spawn(', start);
    const fwdAt = ACCOUNT.indexOf('installSignalForwarding(', start);
    assert.ok(fwdAt !== -1 && fwdAt < spawnAt, `${fn}: forwarding must be installed before spawn`);
  }
});

test('a TERM-ignoring engine child is SIGKILLed by the grace escalation (exit 137)', () => {
  // _dr_stop_child (pulled from the script, not a copy) must KILL an engine that ignores
  // TERM: TERM first, ~2 s grace, then the group KILL. wait reports 137 = 128+SIGKILL.
  // setsid makes the stub a group leader, as every forwarded child is in the real branches.
  const start = REVIEW.indexOf('_dr_stop_child() {');
  assert.notStrictEqual(start, -1, 'helper missing: _dr_stop_child');
  const end = REVIEW.indexOf('\n}', start);
  assert.notStrictEqual(end, -1, 'helper end missing');
  const helper = REVIEW.slice(start, end + 2);
  const probe = spawnSync('bash', ['-c', `
    ${helper}
    setsid bash -c 'trap "" TERM; sleep 300' &
    pid=$!
    sleep 0.5   # let the stub arm its TERM-ignore: a real signal lands mid-run, not at spawn
    _dr_stop_child "$pid"
    wait "$pid"
    echo "RC=$?"
  `], { encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(probe.status, 0, `probe failed: status=${probe.status} signal=${probe.signal} ${probe.stderr}`);
  assert.match(probe.stdout, /RC=137/, `TERM-ignoring stub must die by SIGKILL (137), got: ${probe.stdout}`);
});
