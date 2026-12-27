'use strict';
// scripts/runner-binary.test.js — node:test coverage for scripts/lib/runner-binary.js.
//
// Why this file exists in this form (BL-0414): the shell suite
// (hooks/tests/runner-binary.test.sh) drives the real CLI, whose verdicts can
// only be observed through subprocess scheduling. Under load that scheduling
// is exactly what flakes. This suite instead drives resolveRunnerVersion /
// versionLineRefusalReason / versionTailRefusalReason through an INJECTED
// spawn, so every assertion reads the product's state — the refusal `reason`
// field, `ok`, the minted token — and never wall-clock elapsed time or
// subprocess completion order. Nothing here sleeps, polls, or asserts a
// duration, so 8 concurrent copies cannot make it red.
//
// Shared-resource hygiene: resolveRunnerVersion still calls
// resolveBinaryPath() on the real PATH before invoking the injected spawn.
// Each test therefore gets its OWN mkdtemp stub directory holding an empty
// executable `codex` and PATH is restored in a finally block. Parallel
// copies never share a stub dir, HOME, or PATH mutation. Under `node --test`
// the HOME fallback is off (NODE_TEST_CONTEXT), so no real runner is reached.
//
// Negative controls (must go red if the product accepts what it should
// refuse): an error line far past the old 20-line tail bound, over-long
// unscannable output, stderr-only output, a spawn error carrying
// ETIMEDOUT/ENOBUFS (asserted via error.code -> reason, never elapsed time),
// and a slow-looking but well-formed version (must still be accepted —
// acceptance is a state judgement, not a speed judgement).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const m = require('./lib/runner-binary.js');
const LIB = path.join(__dirname, 'lib', 'runner-binary.js');

// Per-test isolated PATH: a unique dir with an empty executable `codex`.
// resolveBinaryPath only needs X_OK + isFile; the injected spawn never runs it.
function withStubPath(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-binary-test-'));
  fs.writeFileSync(path.join(dir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = dir + path.delimiter + (saved || '');
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Injected spawn: returns the given result object regardless of argv. This is
// the event/state seam — the test decides the outcome, the machine's load
// cannot change it.
function fakeSpawn(result) {
  return () => result;
}
function okSpawn(stdout, stderr = '', status = 0) {
  return fakeSpawn({ stdout, stderr, status, error: null });
}
function resolveWith(spawn) {
  return withStubPath(() => m.resolveRunnerVersion('codex', { spawn }));
}

test('map: cursor -> cursor-agent, identity runners, unknown refused', () => {
  assert.equal(m.versionBinaryFor('cursor'), 'cursor-agent');
  assert.equal(m.versionBinaryFor('cc-shim'), 'claude');
  assert.equal(m.versionBinaryFor('claude-native'), 'claude');
  assert.equal(m.versionBinaryFor('codex'), 'codex');
  assert.equal(m.versionBinaryFor('totally-unknown-runner'), null);
  assert.equal(m.versionBinaryFor(''), null);
});

test('well-formed --version mints a token (state, not speed)', () => {
  const r = resolveWith(okSpawn('codex-cli 9.9.9'));
  assert.equal(r.ok, true);
  assert.equal(r.token, 'codex-cli-9.9.9');
});

test('NEGATIVE CONTROL: error line far past the old 20-line tail bound refuses', () => {
  const filler = Array.from({ length: 150 }, (_, i) => 'built step ' + i).join('\n');
  const r = resolveWith(okSpawn('tool 1.2.3\n' + filler + '\nError: something failed'));
  assert.equal(r.ok, false, 'error past the old bound must refuse, not mint a token');
  assert.equal(r.reason, 'version_output_tail_announces_an_error');
});

test('NEGATIVE CONTROL: over-long output refuses as unscannable, with its own reason', () => {
  const filler = Array.from({ length: 250 }, (_, i) => 'built step ' + i).join('\n');
  const r = resolveWith(okSpawn('tool 1.2.3\n' + filler));
  assert.equal(r.ok, false);
  assert.match(r.reason, /^version_output_unscannable_\d+_over_/);
  // Distinguishable from a real error line.
  const err = resolveWith(okSpawn('tool 1.2.3\nbuilt step 0\nError: boom'));
  assert.equal(err.reason, 'version_output_tail_announces_an_error');
});

test('stderr-only output refuses even on exit 0 (version_empty reason)', () => {
  const r = resolveWith(fakeSpawn({ stdout: '', stderr: 'Error: No Cursor IDE installation found.', status: 0, error: null }));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'version_empty');
});

test('NEGATIVE CONTROL: non-version stdout refuses as version_not_version_shaped', () => {
  const r = resolveWith(okSpawn('unknown'));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'version_not_version_shaped');
});

test('spawn truncation/timeout refused via error.code -> reason, never elapsed time', () => {
  // ETIMEDOUT: the product maps the spawn error code, not a duration.
  const timedOut = resolveWith(fakeSpawn({
    stdout: '', stderr: '', status: null,
    error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
  }));
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, 'version_probe_timeout');

  // ENOBUFS (maxBuffer truncation): a truncated probe must refuse, not mint
  // a token from a prefix. Asserted on the reason field alone.
  const truncated = resolveWith(fakeSpawn({
    stdout: '', stderr: '', status: null,
    error: Object.assign(new Error('maxBuffer exceeded'), { code: 'ENOBUFS' }),
  }));
  assert.equal(truncated.ok, false);
  assert.equal(truncated.reason, 'version_probe_failed');
});

test('a well-formed version is accepted even when reported slowly (no timing threshold)', () => {
  // The injected spawn carries no timing at all; if the product gated on
  // elapsed time this shape could flake under load. It must accept on state.
  const r = resolveWith(okSpawn('codex-cli 0.31.0', 'WARNING: config not found'));
  assert.equal(r.ok, true);
  assert.equal(r.token, 'codex-cli-0.31.0');
  assert.equal(r.stderr_nonempty, true, 'stderr is reported, not a refusal cause');
});

test('first-line guard: incident error sentence and requirement lines refuse', () => {
  assert.equal(
    m.versionLineRefusalReason("Error: No Cursor IDE installation found. Use 'cursor agent' or 'agent' to run the agent."),
    'version_looks_like_an_error',
  );
  assert.notEqual(m.versionLineRefusalReason('Cannot start: requires Node 18.0'), null);
  assert.equal(m.versionLineRefusalReason('codex-cli 0.31.0'), null);
});

test('CLI: binary map and unknown-runner refusal (exit 3, deterministic)', () => {
  const ok = spawnSync(process.execPath, [LIB, 'binary', '--runner', 'cursor'], { encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), 'cursor-agent');
  const bad = spawnSync(process.execPath, [LIB, 'binary', '--runner', 'totally-unknown-runner'], { encoding: 'utf8' });
  assert.equal(bad.status, 3);
  assert.match(bad.stderr, /refusing to guess/);
});
