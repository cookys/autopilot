#!/usr/bin/env node
'use strict';
// Task 01MAM0R0VPY0HVC4S2QRNDB1TK: the live agent-event registration (state=accepted, the
// event whose session_id is fleet-<task>) must carry the dispatch's Fleet task id on all three
// rails. dispatch-hetero.sh already passed it; dispatch-review.sh / dispatch-author.sh now
// resolve it as --fleet-task -> env (AUTOPILOT_FLEET_TASK / AUTOPILOT_UPSTREAM_TASK_ID) ->
// the Fleet-Task line in the brief/spec file -> the cwd head commit trailer, reusing
// scripts/lib/fleet-task-ref.js. With nothing anywhere the rails still dispatch and print one
// stderr line containing 沒綁單.
// Evidence discipline: every assertion reads what the FAKE fleet received (event-emit stdin
// log) or whether the FAKE engine ran (marker / committed file) — never a source scan.
// node:test, sandbox HOME + temp state dir, fake fleet/engine binaries, no network.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HETERO = path.join(REPO_ROOT, 'scripts', 'dispatch-hetero.sh');
const REVIEW = path.join(REPO_ROOT, 'scripts', 'dispatch-review.sh');
const AUTHOR = path.join(REPO_ROOT, 'scripts', 'dispatch-author.sh');
const TASK_ID = '01MAM0R0VPY0HVC4S2QRNDB1TK';

function writeExec(file, body) {
  fs.writeFileSync(file, body, { mode: 0o755 });
}

// One scratch tree per test: fake fleet (logs event-emit stdin), fake engine stubs, sandbox
// HOME and state dir. Nothing here touches the real ~/.autopilot or a live hub.
function mkSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-carries-task-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const sbx = {
    dir,
    home: path.join(dir, 'home'),
    state: path.join(dir, 'state'),
    bin: path.join(dir, 'bin'),
    eventLog: path.join(dir, 'fleet-events.log'),
    engineMarker: path.join(dir, 'engine.ran'),
    fleet: path.join(dir, 'fleet'),
  };
  for (const d of [sbx.home, sbx.state, sbx.bin]) fs.mkdirSync(d, { recursive: true });
  // The fake fleet: `event emit` logs every stdin line (one JSON event per line); everything
  // else answers open so the rails' fail-soft fleet calls proceed.
  writeExec(sbx.fleet, [
    '#!/usr/bin/env bash',
    'if [ -n "$FLEET_EVENT_LOG" ] && [ "${1:-}" = "event" ] && [ "${2:-}" = "emit" ]; then',
    '  cat >> "$FLEET_EVENT_LOG"',
    'fi',
    'if [ "${1:-}" = "whoami" ]; then printf \'%s\\n\' \'{"address":"testns/build/lane--claude"}\'; fi',
    'exit 0',
    '',
  ].join('\n'));
  // cc-shim engine stub used by review and author: touches the marker, answers inside the
  // dispatcher's output frame (verdict lines for the review frame, plain text for author).
  writeExec(path.join(sbx.bin, 'eng-cc'), [
    '#!/usr/bin/env bash',
    '[ -n "$ENGINE_MARKER" ] && touch "$ENGINE_MARKER"',
    'prompt=$(cat || true)',
    'begin=$(printf \'%s\\n\' "$prompt" | grep -E \'^<<<AUTOPILOT-(AUTHOR|REVIEW)-[0-9a-f]{32}>>>$\' | head -n1)',
    'end=$(printf \'%s\\n\' "$prompt" | grep -E \'^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$\' | head -n1)',
    'if [ -n "$begin" ] && [ -n "$end" ]; then',
    '  printf \'%s\\n\' "$begin"',
    '  case "$begin" in',
    '    *REVIEW*)',
    '      echo "VERDICT: SHIP-AS-IS"',
    '      echo "FINDINGS: none"',
    '      echo "NO-FINDING-PROOF: checked=diff and criteria; evidence=traced; conclusion=no blocking failure"',
    '      ;;',
    '    *) echo "cc-ok" ;;',
    '  esac',
    '  printf \'%s\\n\' "$end"',
    'else',
    '  printf \'cc-ok\\n\'',
    'fi',
    '',
  ].join('\n'));
  return sbx;
}

// A git repo WITHOUT any formal Fleet-Task trailer in its head commit: from here the
// cwd-trailer fallback resolves to nothing, so `no_task` is deterministic even when the
// temp dir happens to sit inside a worktree of a repo whose HEAD carries a trailer.
// The head commit deliberately carries a standalone "Fleet-Task:" line in the MIDDLE of
// its body, followed by an ordinary paragraph: git's trailer parser does not count it
// (a trailer lives in the final paragraph), and neither may the rails (01MAM0R0VPY0HVC4S2QRNDB1TK).
function gitIn(sbx, repo, args) {
  // Full-replacement env: an ambient GIT_DIR / GIT_WORK_TREE from the caller must never be
  // inherited by the test-repo git calls — only PATH and a scratch HOME are passed.
  const r = spawnSync('git', args, { cwd: repo, env: { PATH: process.env.PATH, HOME: sbx.home, AUTOPILOT_ACCOUNTS_DIR: path.join(sbx.home, 'accounts') }, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args[0]} failed: ${(r.stderr || '').trim()}`);
  return r;
}

function mkTrailerlessRepo(t, sbx) {
  const repo = path.join(sbx.dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  gitIn(sbx, repo, ['init', '-q', '-b', 'develop']);
  gitIn(sbx, repo, ['-c', 'user.email=f', '-c', 'user.name=f', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'base: no trailer']);
  // Negative control: the old full-message scan bound this id; a trailer-only read must see
  // nothing here (the line is mid-body, the final paragraph is an ordinary sentence).
  gitIn(sbx, repo, ['-c', 'user.email=f', '-c', 'user.name=f', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'body carries a stray line\n\nFleet-Task: 01MAHJ9DHE0ZHNA2NJV09P8M1R\n\njust an ordinary paragraph']);
  return repo;
}

// A repo whose head commit carries a FORMAL Fleet-Task trailer (in the final paragraph).
function mkTrailerRepo(sbx, name, trailerId) {
  const repo = path.join(sbx.dir, name);
  fs.mkdirSync(repo, { recursive: true });
  gitIn(sbx, repo, ['init', '-q', '-b', 'develop']);
  gitIn(sbx, repo, ['-c', 'user.email=f', '-c', 'user.name=f', 'commit', '-q', '--allow-empty', '-m', 'base']);
  gitIn(sbx, repo, ['-c', 'user.email=f', '-c', 'user.name=f', 'commit', '-q', '--allow-empty', '-m', `reviewed commit\n\nFleet-Task: ${trailerId}`]);
  const head = gitIn(sbx, repo, ['rev-parse', 'HEAD']).stdout.trim();
  assert.ok(/^[0-9a-f]{40}$/.test(head), `rev-parse HEAD is a full sha: ${head}`);
  return { repo, head };
}

// Full-replacement env: inherited AUTOPILOT_* (session ids, task ids) must NOT leak in.
function railEnv(sbx, extra) {
  return {
    ...extra,
    PATH: `${sbx.bin}:${process.env.PATH}`,
    HOME: sbx.home,
    TMPDIR: sbx.dir, // the rail keeps log dirs under TMPDIR; without this they land in the host /tmp
    AUTOPILOT_STATE_DIR: sbx.state,
    FLEET_BIN: sbx.fleet,
    AUTOPILOT_FLEET_BIN: sbx.fleet,
    FLEET_ADDRESS: 'testns/build/lane--claude',
    FLEET_EVENT_LOG: sbx.eventLog,
    ENGINE_MARKER: sbx.engineMarker,
    AUTOPILOT_DATA_CLASS_LANE_MODE: 'off',
    AUTOPILOT_HOOK_LOG: 'off',
    AUTOPILOT_GATE_EVENTS: 'off',
    DISPATCH_QUIET: '1',
    AUTOPILOT_STRIKE_WRITER: 'off',
    AUTOPILOT_DISPATCH_USAGE: 'off',
    AUTOPILOT_CODEFORGE_COLLECT: 'off',
    AUTOPILOT_GROK_PROBE: 'off',
    // cc-shim preconditions: an Anthropic-compatible endpoint must be declared (never contacted;
    // the engine is the --bin stub).
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/v1',
    ANTHROPIC_AUTH_TOKEN: 'test-token',
  };
}

function runRail(t, script, args, env, cwd) {
  const r = spawnSync('bash', [script, ...args], { env, cwd, encoding: 'utf8', timeout: 180000 });
  assert.ok(r.status === 0, `${path.basename(script)} exit ${r.status}: out=${(r.stdout || '').slice(-500)} err=${(r.stderr || '').slice(-400)}`);
  return r;
}

// The accepted agent-event of a run, read from the fake fleet's stdin log.
function acceptedEvent(sbx) {
  const lines = fs.readFileSync(sbx.eventLog, 'utf8').split('\n').filter((l) => l.trim());
  for (const line of lines) {
    const e = JSON.parse(line);
    if (e.state === 'accepted') return e;
  }
  return null;
}

// Runs within one test share the sandbox: clear the fleet log and the engine marker so every
// assertion reads only the run it names.
function freshRun(sbx) {
  fs.writeFileSync(sbx.eventLog, '');
  fs.rmSync(sbx.engineMarker, { force: true });
}

// hetero needs the fuller fixture: committing claude stub on PATH (plus exit-97 sentinels so a
// real CLI can never be reached), per-ticket lock dir, capability/session-mode dirs and a
// worktree parent under the sandbox HOME. The repo it dispatches from is passed in, so the
// unbound case can dispatch from a repo whose head commit carries no Fleet-Task trailer.
function heteroFixture(sbx) {
  writeExec(path.join(sbx.bin, 'claude'), [
    '#!/usr/bin/env bash',
    'printf \'ok\\n\' > ok.txt',
    'git add ok.txt',
    'git -c user.email=fixture -c user.name=fixture -c core.hooksPath=/dev/null commit -q -m smoke',
    'node -e \'process.stdout.write(JSON.stringify({type:"result",is_error:false,subtype:"success",result:"done"})+"\\n")\'',
    'exit 0',
    '',
  ].join('\n'));
  for (const n of ['grok', 'codex', 'agy', 'opencode', 'kimi']) {
    writeExec(path.join(sbx.bin, n), '#!/bin/sh\nexit 97\n');
  }
  for (const d of ['cap', 'session-mode', 'fast-root', 'ticket-locks']) fs.mkdirSync(path.join(sbx.dir, d), { recursive: true });
  fs.chmodSync(path.join(sbx.dir, 'ticket-locks'), 0o700);
}

// A plain sandbox repo for the hetero runs (one empty base commit, no trailers).
function mkHeteroRepo(sbx, name) {
  const repo = path.join(sbx.dir, name);
  fs.mkdirSync(repo, { recursive: true });
  gitIn(sbx, repo, ['init', '-q', '-b', 'develop']);
  gitIn(sbx, repo, ['-c', 'user.email=f', '-c', 'user.name=f', 'commit', '-q', '--allow-empty', '-m', 'base']);
  return repo;
}

function runHetero(sbx, repo, extraEnv, withTask) {
  freshRun(sbx);
  const prompt = path.join(sbx.dir, 'hetero-prompt.txt');
  fs.writeFileSync(prompt, 'update repo file\n');
  const args = [
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output', '--runner', 'cc-shim', '--pin-reason', 'test fixture', '--model', 'mini',
    '--branch', `b-${path.basename(sbx.dir)}`,
    '--prompt-file', prompt, '--context-window', 'off', '--timeout', '60s',
  ];
  if (withTask) args.push('--fleet-task', TASK_ID);
  const env = railEnv(sbx, {
    ...extraEnv,
    AUTOPILOT_FAST_ROOT: path.join(sbx.home, 'fast-root'),
    ENGINE_CAPABILITY_DIR: path.join(sbx.dir, 'cap'),
    AUTOPILOT_SESSION_MODE_DIR: path.join(sbx.dir, 'session-mode'),
    AUTOPILOT_TICKET_LOCK_DIR: path.join(sbx.dir, 'ticket-locks'),
  });
  const r = spawnSync('bash', [HETERO, ...args], { env, cwd: repo, encoding: 'utf8', timeout: 180000 });
  assert.equal(r.status, 0, `hetero exit ${r.status}: out=${(r.stdout || '').slice(-500)} err=${(r.stderr || '').slice(-400)}`);
  const m = (r.stdout || '').match(/"status": "([a-z_]+)"/);
  assert.equal(m && m[1], 'committed', `hetero status: ${(r.stdout || '').slice(-400)}`);
  return r;
}

test('inherits_parent_task', (t) => {
  const sbx = mkSandbox(t);
  const envTask = { AUTOPILOT_FLEET_TASK: TASK_ID }; // the parent dispatcher's exported id
  // review: parent env id reaches the registration
  fs.writeFileSync(path.join(sbx.dir, 'd.diff'), '+def f(): return x[::1]\n');
  freshRun(sbx);
  runRail(t, REVIEW, ['--runner', 'cc-shim', '--model', 'claude-haiku', '--diff-file', path.join(sbx.dir, 'd.diff'), '--bin', path.join(sbx.bin, 'eng-cc')],
    railEnv(sbx, envTask), sbx.dir);
  let a = acceptedEvent(sbx);
  assert.ok(a, 'review emitted an accepted agent-event');
  assert.equal(a.task_id, TASK_ID);
  assert.equal(a.session_id, `fleet-${TASK_ID}`);

  // author: same env, same registration id
  fs.writeFileSync(path.join(sbx.dir, 'prompt.txt'), 'do the thing\n');
  freshRun(sbx);
  runRail(t, AUTHOR, ['--runner', 'cc-shim', '--model', 'claude-haiku', '--prompt-file', path.join(sbx.dir, 'prompt.txt'), '--bin', path.join(sbx.bin, 'eng-cc')],
    railEnv(sbx, envTask), sbx.dir);
  a = acceptedEvent(sbx);
  assert.ok(a, 'author emitted an accepted agent-event');
  assert.equal(a.task_id, TASK_ID);
  assert.equal(a.session_id, `fleet-${TASK_ID}`);

  // hetero: same env, same registration id
  heteroFixture(sbx);
  const repo = mkHeteroRepo(sbx, 'hetero-repo');
  runHetero(sbx, repo, envTask, false);
  a = acceptedEvent(sbx);
  assert.ok(a, 'hetero emitted an accepted agent-event');
  assert.equal(a.task_id, TASK_ID);
  assert.equal(a.session_id, `fleet-${TASK_ID}`);
});

test('brief_line_used', (t) => {
  const sbx = mkSandbox(t);
  const noEnv = {};
  // review: the SPEC FILE carries the Fleet-Task line
  fs.writeFileSync(path.join(sbx.dir, 'd.diff'), '+def f(): return x[::1]\n');
  const spec = path.join(sbx.dir, 'spec.txt');
  fs.writeFileSync(spec, `review the diff\nFleet-Task: ${TASK_ID}\n`);
  freshRun(sbx);
  runRail(t, REVIEW, ['--runner', 'cc-shim', '--model', 'claude-haiku', '--diff-file', path.join(sbx.dir, 'd.diff'), '--spec-file', spec, '--bin', path.join(sbx.bin, 'eng-cc')],
    railEnv(sbx, noEnv), sbx.dir);
  let a = acceptedEvent(sbx);
  assert.ok(a, 'review emitted an accepted agent-event');
  assert.equal(a.task_id, TASK_ID);
  assert.equal(a.session_id, `fleet-${TASK_ID}`);

  // author: the BRIEF carries the line
  fs.writeFileSync(path.join(sbx.dir, 'prompt.txt'), `do the thing\n\nFleet-Task: ${TASK_ID}\n`);
  freshRun(sbx);
  runRail(t, AUTHOR, ['--runner', 'cc-shim', '--model', 'claude-haiku', '--prompt-file', path.join(sbx.dir, 'prompt.txt'), '--bin', path.join(sbx.bin, 'eng-cc')],
    railEnv(sbx, noEnv), sbx.dir);
  a = acceptedEvent(sbx);
  assert.ok(a, 'author emitted an accepted agent-event');
  assert.equal(a.task_id, TASK_ID);
  assert.equal(a.session_id, `fleet-${TASK_ID}`);

  // hetero: the prompt file carries the line
  heteroFixture(sbx);
  const repo = mkHeteroRepo(sbx, 'hetero-repo');
  const prompt = path.join(sbx.dir, 'hetero-prompt.txt');
  fs.writeFileSync(prompt, `update repo file\n\nFleet-Task: ${TASK_ID}\n`);
  const args = [
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output', '--runner', 'cc-shim', '--pin-reason', 'test fixture', '--model', 'mini',
    '--branch', `b-${path.basename(sbx.dir)}`,
    '--prompt-file', prompt, '--context-window', 'off', '--timeout', '60s',
  ];
  const env = railEnv(sbx, {
    AUTOPILOT_FAST_ROOT: path.join(sbx.home, 'fast-root'),
    ENGINE_CAPABILITY_DIR: path.join(sbx.dir, 'cap'),
    AUTOPILOT_SESSION_MODE_DIR: path.join(sbx.dir, 'session-mode'),
    AUTOPILOT_TICKET_LOCK_DIR: path.join(sbx.dir, 'ticket-locks'),
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    ANTHROPIC_AUTH_TOKEN: 'test-token',
  });
  const r = spawnSync('bash', [HETERO, ...args], { env, cwd: repo, encoding: 'utf8', timeout: 180000 });
  assert.equal(r.status, 0, `hetero exit ${r.status}: out=${(r.stdout || '').slice(-500)} err=${(r.stderr || '').slice(-400)}`);
  a = acceptedEvent(sbx);
  assert.ok(a, 'hetero emitted an accepted agent-event');
  assert.equal(a.task_id, TASK_ID);
  assert.equal(a.session_id, `fleet-${TASK_ID}`);

  // review: NO env; the reviewed commit's FORMAL trailer is A but the spec file carries B ->
  // B wins. review_bind_upstream_task_from_head exports the trailer into
  // AUTOPILOT_UPSTREAM_TASK_ID for the usage ledger, yet the agent-event resolution samples
  // the env BEFORE that export and reuses the trailer the bind already read (the trailer is
  // the LAST source, 01MAM0R0VPY0HVC4S2QRNDB1TK).
  const TRAILER_ID = '01MAHJ9DHE0ZHNA2NJV09P8M1R'; // a valid ULID, different from TASK_ID
  const { repo: trailerRepo, head: trailerHead } = mkTrailerRepo(sbx, 'trailer-repo', TRAILER_ID);
  const diffT = path.join(trailerRepo, 'd.diff');
  fs.writeFileSync(diffT, '+def f(): return x[::1]\n');
  const specT = path.join(sbx.dir, 'spec-trailer.txt');
  fs.writeFileSync(specT, `review the diff\nFleet-Task: ${TASK_ID}\n`);
  freshRun(sbx);
  runRail(t, REVIEW, ['--runner', 'cc-shim', '--model', 'claude-haiku', '--diff-file', diffT, '--spec-file', specT, '--head-sha', trailerHead, '--bin', path.join(sbx.bin, 'eng-cc')],
    railEnv(sbx, { AUTOPILOT_HEAD_SHA_PIN: '0' }), trailerRepo);
  a = acceptedEvent(sbx);
  assert.ok(a, 'review (trailer vs spec) emitted an accepted agent-event');
  assert.equal(a.task_id, TASK_ID, 'spec file B beats the reviewed commit trailer A');

  // The shared resolver called with three arguments (dispatch-hetero): the inherited env still counts.
  const emitLib = path.join(REPO_ROOT, 'scripts/lib');
  const resolve = (cwd, extraEnv, args) => {
    const r = spawnSync('bash', ['-c', '. "$0/agent-event-emit.sh"; d="$1"; shift; agent_event_resolve_task_id "$d" "$@"', emitLib, path.join(REPO_ROOT, 'scripts'), ...args],
      { cwd, env: { PATH: process.env.PATH, HOME: sbx.home, AUTOPILOT_ACCOUNTS_DIR: path.join(sbx.home, 'accounts'), ...extraEnv }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const plain = mkTrailerlessRepo(t, sbx);
  assert.equal(resolve(plain, { AUTOPILOT_FLEET_TASK: TASK_ID }, ['', '']), TASK_ID, 'three-argument caller keeps the inherited env id');
  assert.equal(resolve(plain, { AUTOPILOT_FLEET_TASK: TASK_ID }, ['', '', '', '', '']), '', 'an explicitly empty snapshot stays empty');
  // Two formal trailers, the first malformed: the valid one wins.
  const two = mkTrailerRepo(sbx, 'two-trailers', `bad-id\nFleet-Task: ${TRAILER_ID}`);
  assert.equal(resolve(two.repo, {}, ['', '']), TRAILER_ID, 'a malformed first trailer does not hide a valid one');

  // An indented continuation belongs to the malformed value; it is not a second id.
  const folded = mkTrailerRepo(sbx, 'folded-trailer', `obsolete\n  ${TRAILER_ID}`);
  assert.equal(resolve(folded.repo, {}, ['', '']), '', 'a folded malformed trailer binds nothing');
  assert.equal(a.session_id, `fleet-${TASK_ID}`);
});

test('no_task_still_runs_and_says_so', (t) => {
  const sbx = mkSandbox(t);
  heteroFixture(sbx); // claude stub + dirs for the hetero run below
  // Head commit has NO formal trailer, but a stray "Fleet-Task:" line in the middle of the
  // commit body: a trailer-only read sees nothing, so nothing can bind and 沒綁單 must print.
  const repo = mkTrailerlessRepo(t, sbx);
  const noEnv = {};

  // review: still dispatched (engine ran, verdict parsed), one 沒綁單 line, no task on the event
  fs.writeFileSync(path.join(sbx.dir, 'd.diff'), '+def f(): return x[::1]\n');
  freshRun(sbx);
  let r = runRail(t, REVIEW, ['--runner', 'cc-shim', '--model', 'claude-haiku', '--diff-file', path.join(sbx.dir, 'd.diff'), '--bin', path.join(sbx.bin, 'eng-cc')],
    railEnv(sbx, noEnv), repo);
  assert.ok(fs.existsSync(sbx.engineMarker), 'review engine was invoked');
  assert.match(r.stderr, /沒綁單/);
  let a = acceptedEvent(sbx);
  assert.ok(a, 'review emitted an accepted agent-event');
  assert.equal(a.task_id, undefined);

  // author: same contract
  fs.writeFileSync(path.join(sbx.dir, 'prompt.txt'), 'do the thing\n');
  freshRun(sbx);
  r = runRail(t, AUTHOR, ['--runner', 'cc-shim', '--model', 'claude-haiku', '--prompt-file', path.join(sbx.dir, 'prompt.txt'), '--bin', path.join(sbx.bin, 'eng-cc')],
    railEnv(sbx, noEnv), repo);
  assert.ok(fs.existsSync(sbx.engineMarker), 'author engine was invoked');
  assert.match(r.stderr, /沒綁單/);
  a = acceptedEvent(sbx);
  assert.ok(a, 'author emitted an accepted agent-event');
  assert.equal(a.task_id, undefined);

  // hetero: unbound dispatch still commits, still says 沒綁單 once
  r = runHetero(sbx, repo, noEnv, false);
  assert.match(r.stderr, /沒綁單/);
  a = acceptedEvent(sbx);
  assert.ok(a, 'hetero emitted an accepted agent-event');
  assert.equal(a.task_id, undefined);
});
