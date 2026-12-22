// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
/**
 * Tests for depth0-delegate-gate.js (PreToolUse WebFetch|WebSearch|Read|Grep|Glob|Bash|
 * Agent|Task|Skill, default-on, v2.36.1 P3). Black-box: spawns the real hook.
 *
 * Run: node --test hooks/depth0-delegate-gate.test.js
 */
'use strict';
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';

// Tests never write the real state dir: the decision log is off unless a test sets its own path.
process.env.AUTOPILOT_HOOK_LOG = process.env.AUTOPILOT_HOOK_LOG || 'off';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Every temp dir this file makes is registered here and removed when the test process exits
// (also after failed assertions); BL-0140.
const madeDirs = [];
process.on('exit', () => {
  for (const d of madeDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
});
function mkTmp(base, prefix) {
  const d = fs.mkdtempSync(path.join(base, prefix));
  madeDirs.push(d);
  return d;
}


const HOOK = path.join(__dirname, 'depth0-delegate-gate.js');

function shmTmp(prefix) {
  const base = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
  return mkTmp(base, prefix);
}

function runHook(stdinObj, env) {
  return spawnSync('node', [HOOK], {
    input: typeof stdinObj === 'string' ? stdinObj : JSON.stringify(stdinObj),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

// freshEnv() has no test context to hang t.after() on, so every dir it makes is registered and
// removed when this test file's process exits. That runs after failed assertions too.
const freshDirs = [];
process.on('exit', () => {
  for (const d of freshDirs) fs.rmSync(d, { recursive: true, force: true });
});

function freshEnv(extra = {}) {
  const home = mkTmp(os.tmpdir(), 'd0gate-home-');
  const liveDir = shmTmp('d0gate-live-');
  freshDirs.push(home, liveDir);
  return {
    HOME: home,
    AUTOPILOT_CONFIG_FILE: path.join(home, '.autopilot', 'config.json'),
    AUTOPILOT_LIVE_DIR: liveDir,
    ...extra,
  };
}

function payload(tool, extra = {}) {
  return { tool_name: tool, session_id: 'd0-test-session', tool_input: {}, hook_event_name: 'PreToolUse', ...extra };
}

function bashPayload(cmd, extra = {}) {
  return payload('Bash', { tool_input: { command: cmd }, ...extra });
}

test('PM advisory dedupe: second identical rewrite keeps updatedInput and drops the advisory text', () => {
  const xdg = shmTmp('d0gate-xdg-');
  const env = {
    ...freshEnv(),
    XDG_RUNTIME_DIR: xdg,
    FLEET_ADDRESS: 'test/courier/pm--claude',
    AUTOPILOT_FLEET_ADDRESS: '',
    FLEET_BIN: '',
    CLAUDE_CODE_SESSION_ID: '',
    AUTOPILOT_ADVISORY_DEDUPE: '',
    AUTOPILOT_BASH_GUARD_SHELL: 'zsh',
  };
  const cmd = 'echo a*.zzq_nonexistent_dedupe';
  const body = bashPayload(cmd, { session_id: 'pm-dedupe-sess', cwd: env.HOME });
  const expected = "echo 'a*.zzq_nonexistent_dedupe'";
  const a = runHook(body, env);
  assert.equal(a.status, 0, a.stderr);
  const aj = JSON.parse(a.stdout);
  assert.equal(aj.hookSpecificOutput.updatedInput.command, expected);
  assert.equal(aj.hookSpecificOutput.additionalContext, undefined);
  assert.equal(a.stderr, '');
  const b = runHook(body, env);
  assert.equal(b.status, 0, b.stderr);
  const bj = JSON.parse(b.stdout);
  assert.equal(bj.hookSpecificOutput.updatedInput.command, expected);
  assert.equal(bj.hookSpecificOutput.additionalContext, undefined);
  assert.equal(b.stderr, '');
});

function writeLiveMain(base, sid, obj) {
  const dir = path.join(base, 'context');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify(obj));
}

function liveMainFixture(overrides = {}) {
  return {
    schema_version: 1,
    session_id: 'd0-test-session',
    written_at: new Date().toISOString(),
    cc_version: '2.1.260',
    model: { id: 'claude-fable-5-1', display_name: 'Fable 5.1' },
    context_window: {
      context_window_size: 1_000_000, used_percentage: 1, total_input_tokens: 1000,
      current_usage: { input_tokens: 1, cache_creation_input_tokens: 1, cache_read_input_tokens: 1 },
    },
    ...overrides,
  };
}

function readState(liveDir, sid) {
  return JSON.parse(fs.readFileSync(path.join(liveDir, 'depth0-gate', `${sid}.json`), 'utf8'));
}

// ---- basic no-op / skip behavior ----

test('subagent fire (agent_id present) is silent regardless of tool or count', () => {
  const env = freshEnv();
  for (let i = 0; i < 12; i += 1) {
    const r = runHook(payload('Read', { agent_id: 'sub-1' }), env);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stdout.trim(), '');
    assert.strictEqual(r.stderr.trim(), '');
  }
});

test('garbage stdin ⇒ fail-open exit 0', () => {
  const r = runHook('not json{{{', freshEnv());
  assert.strictEqual(r.status, 0);
});

test('off mode ⇒ silent, no state written', () => {
  const env = freshEnv({ AUTOPILOT_DEPTH0_DELEGATE_GATE_MODE: 'off' });
  for (let i = 0; i < 10; i += 1) {
    const r = runHook(payload('Read'), env);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stderr.trim(), '');
  }
  assert.ok(!fs.existsSync(path.join(env.AUTOPILOT_LIVE_DIR, 'depth0-gate')), 'off mode must not write state');
});

test('an unrelated tool (Edit) is a no-op: counter untouched', () => {
  const env = freshEnv();
  for (let i = 0; i < 7; i += 1) runHook(payload('Read'), env);
  const before = readState(env.AUTOPILOT_LIVE_DIR, 'd0-test-session').reads;
  const r = runHook(payload('Edit', { tool_input: { file_path: 'x.js' } }), env);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr.trim(), '');
  const after = readState(env.AUTOPILOT_LIVE_DIR, 'd0-test-session').reads;
  assert.strictEqual(after, before, 'Edit must not touch the read counter');
});

// ---- below threshold silent ----

test('below threshold: silent for each of Read/Grep/Glob/WebFetch/WebSearch', () => {
  const env = freshEnv();
  for (const tool of ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch']) {
    const r = runHook(payload(tool), env);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stderr.trim(), '', `${tool} below threshold must be silent`);
  }
});

// ---- read counter still increments; the threshold warning is gone ----

test('reads past the old threshold stay silent while the counter increments', () => {
  const env = freshEnv();
  for (let i = 1; i <= 24; i += 1) {
    const r = runHook(payload('Read'), env);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stderr.trim(), '', `call ${i} must not warn`);
    assert.doesNotMatch(r.stdout, /consecutive read-class/);
    assert.strictEqual(readState(env.AUTOPILOT_LIVE_DIR, 'd0-test-session').reads, i);
  }
});

// ---- reset on Agent/Task/Skill ----

for (const resetTool of ['Agent', 'Task', 'Skill']) {
  test(`${resetTool} resets the counter to 0`, () => {
    const env = freshEnv();
    for (let i = 0; i < 7; i += 1) runHook(payload('Read'), env);
    assert.strictEqual(readState(env.AUTOPILOT_LIVE_DIR, 'd0-test-session').reads, 7);
    const r = runHook(payload(resetTool, { tool_input: {} }), env);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stderr.trim(), '');
    assert.strictEqual(readState(env.AUTOPILOT_LIVE_DIR, 'd0-test-session').reads, 0);
    // and the next 8 reads stay silent (the old threshold warning is gone) while the counter climbs
    for (let i = 1; i <= 8; i += 1) {
      const rr = runHook(payload('Read'), env);
      assert.strictEqual(rr.stderr.trim(), '');
    }
    assert.strictEqual(readState(env.AUTOPILOT_LIVE_DIR, 'd0-test-session').reads, 8);
  });
}

// ---- Bash read-class classification ----

test('Bash grep/rg/find/cat/sed -n/head/tail count as read-class', () => {
  const env = freshEnv();
  const cmds = ['grep -R foo .', 'rg foo', 'find . -name "*.js"', 'cat README.md', 'sed -n 1,5p file', 'head -n 5 file', 'tail -n 5 file'];
  for (const cmd of cmds) runHook(bashPayload(cmd), env);
  assert.strictEqual(readState(env.AUTOPILOT_LIVE_DIR, 'd0-test-session').reads, cmds.length);
});

test('Bash npm test does not count', () => {
  const env = freshEnv();
  const r = runHook(bashPayload('npm test'), env);
  assert.strictEqual(r.status, 0);
  assert.ok(!fs.existsSync(path.join(env.AUTOPILOT_LIVE_DIR, 'depth0-gate', 'd0-test-session.json')),
    'a non-read-class Bash must not even create state');
});

test('heredoc body containing grep is data, not counted', () => {
  const env = freshEnv();
  // The literal command does not start with a read-class prefix; a heredoc BODY happens to
  // mention grep, which the executable-text lexer strips as data before the prefix check.
  const cmd = "npm test <<'EOF'\ngrep pattern in the body, not executed\nEOF";
  const r = runHook(bashPayload(cmd), env);
  assert.strictEqual(r.status, 0);
  assert.ok(!fs.existsSync(path.join(env.AUTOPILOT_LIVE_DIR, 'depth0-gate', 'd0-test-session.json')),
    'heredoc-body grep must not count as a read-class Bash call');
});

test('a comment containing a read-class word is data, not counted', () => {
  const env = freshEnv();
  const r = runHook(bashPayload('npm test # grep this later'), env);
  assert.strictEqual(r.status, 0);
  assert.ok(!fs.existsSync(path.join(env.AUTOPILOT_LIVE_DIR, 'depth0-gate', 'd0-test-session.json')));
});

// ---- block mode ----

function blockEnv(extra = {}) {
  return freshEnv({ AUTOPILOT_DEPTH0_DELEGATE_GATE_MODE: 'block', ...extra });
}

for (const modelId of ['claude-fable-5-1', 'CLAUDE-FABLE-5-1', 'claude-opus-4-8[1m]']) {
  test(`block mode denies at 2x threshold with a fresh guarded model id "${modelId}"`, () => {
    const env = blockEnv();
    writeLiveMain(env.AUTOPILOT_LIVE_DIR, 'd0-test-session', liveMainFixture({ model: { id: modelId, display_name: 'x' } }));
    let lastDenyIdx = -1;
    for (let i = 1; i <= 16; i += 1) {
      const r = runHook(payload('Read'), env);
      assert.strictEqual(r.status, 0, 'deny is still exit 0 on stdin');
      if (i >= 16) {
        assert.match(r.stdout, /"permissionDecision":"deny"/, `call ${i} at/after 2x threshold must deny`);
        lastDenyIdx = i;
      }
    }
    assert.strictEqual(lastDenyIdx, 16);
    // and it keeps denying past 2x threshold, not just once
    const again = runHook(payload('Read'), env);
    assert.match(again.stdout, /"permissionDecision":"deny"/);
  });
}

for (const modelId of ['claude-sonnet-5', 'fable-ish', 'claude-fable']) {
  test(`block mode does NOT deny for non-guarded/malformed model id "${modelId}"`, () => {
    const env = blockEnv();
    writeLiveMain(env.AUTOPILOT_LIVE_DIR, 'd0-test-session', liveMainFixture({ model: { id: modelId, display_name: 'x' } }));
    let r;
    for (let i = 1; i <= 16; i += 1) r = runHook(payload('Read'), env);
    assert.doesNotMatch(r.stdout, /"permissionDecision":"deny"/);
    assert.strictEqual(r.stderr.trim(), '', 'read-counter warning is gone in block mode too');
  });
}

test('block mode: malformed model id (does not match grammar) never blocks', () => {
  const env = blockEnv();
  writeLiveMain(env.AUTOPILOT_LIVE_DIR, 'd0-test-session', liveMainFixture({ model: { id: 'not-a-real-id', display_name: 'x' } }));
  let r;
  for (let i = 1; i <= 16; i += 1) r = runHook(payload('Read'), env);
  assert.doesNotMatch(r.stdout, /"permissionDecision":"deny"/);
});

test('block mode: stale live file (>120s) never blocks', () => {
  const env = blockEnv();
  writeLiveMain(env.AUTOPILOT_LIVE_DIR, 'd0-test-session', liveMainFixture({
    written_at: new Date(Date.now() - 121_000).toISOString(),
  }));
  let r;
  for (let i = 1; i <= 16; i += 1) r = runHook(payload('Read'), env);
  assert.doesNotMatch(r.stdout, /"permissionDecision":"deny"/);
});

test('block mode: absent live file never blocks and does not warn', () => {
  const env = blockEnv();
  let r;
  for (let i = 1; i <= 16; i += 1) r = runHook(payload('Read'), env);
  assert.doesNotMatch(r.stdout, /"permissionDecision":"deny"/);
  assert.strictEqual(r.stderr.trim(), '');
});

test('warn mode never blocks even with a fresh guarded model far past 2x threshold', () => {
  const env = freshEnv({ AUTOPILOT_DEPTH0_DELEGATE_GATE_MODE: 'warn' });
  writeLiveMain(env.AUTOPILOT_LIVE_DIR, 'd0-test-session', liveMainFixture());
  let r;
  for (let i = 1; i <= 20; i += 1) r = runHook(payload('Read'), env);
  assert.doesNotMatch(r.stdout, /"permissionDecision":"deny"/);
});

test('below-2x-threshold reads with a fresh guarded model in block mode stay silent', () => {
  const env = blockEnv();
  writeLiveMain(env.AUTOPILOT_LIVE_DIR, 'd0-test-session', liveMainFixture());
  let r;
  for (let i = 1; i <= 8; i += 1) r = runHook(payload('Read'), env);
  assert.doesNotMatch(r.stdout, /"permissionDecision":"deny"/);
  assert.strictEqual(r.stderr.trim(), '');
  assert.strictEqual(readState(env.AUTOPILOT_LIVE_DIR, 'd0-test-session').reads, 8);
});

// ---- state location ----

test('state file lands under the resolved live-dir base at depth0-gate/<sid>.json', () => {
  const env = freshEnv();
  runHook(payload('Read'), env);
  const expected = path.join(env.AUTOPILOT_LIVE_DIR, 'depth0-gate', 'd0-test-session.json');
  assert.ok(fs.existsSync(expected), `expected state at ${expected}`);
});

test('AUTOPILOT_DEPTH0_GATE_DIR overrides the state directory', () => {
  const env = freshEnv();
  const override = mkTmp(os.tmpdir(), 'd0gate-override-');
  runHook(payload('Read'), { ...env, AUTOPILOT_DEPTH0_GATE_DIR: override });
  assert.ok(fs.existsSync(path.join(override, 'd0-test-session.json')));
  assert.ok(!fs.existsSync(path.join(env.AUTOPILOT_LIVE_DIR, 'depth0-gate', 'd0-test-session.json')));
});

test('24 concurrent read-class calls are all counted (load→modify→save is locked)', async () => {
  // v2.36.2: the unlocked read-modify-write lost updates under parallel tool calls
  // (24 concurrent ⇒ 22–23 counted, review round 1). Same `withLock` as foreman-guard.js.
  const { spawn } = require('child_process');
  const env = freshEnv();
  const stateDir = mkTmp(os.tmpdir(), 'd0gate-parallel-');
  const N = 24;
  const runs = [];
  for (let i = 0; i < N; i += 1) {
    runs.push(new Promise((resolve, reject) => {
      const child = spawn('node', [HOOK], { env: { ...process.env, ...env, AUTOPILOT_DEPTH0_GATE_DIR: stateDir } });
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
      child.stdin.end(JSON.stringify(payload('Read')));
    }));
  }
  const codes = await Promise.all(runs);
  assert.ok(codes.every((c) => c === 0), `every fire exits 0 (got ${codes.join(',')})`);
  const st = JSON.parse(fs.readFileSync(path.join(stateDir, 'd0-test-session.json'), 'utf8'));
  assert.strictEqual(st.reads, N, `all ${N} reads counted, none lost to a concurrent write`);
});

test('lock held by another writer: waiting costs no CPU, and the 2 s timeout still fails open', () => {
  // BL-0137: withLock used to spin on Date.now() while waiting (a full core for up to 2 s).
  // A fresh (<5 s) lock file is held by "someone else", so the hook waits out its deadline,
  // then counts without the lock. Measured via bash `time` on the hook process: user+sys CPU
  // must stay well under wall-clock time, and the wait itself must really happen.
  const env = freshEnv();
  const stateDir = mkTmp(os.tmpdir(), 'd0gate-lockwait-');
  try {
    const file = path.join(stateDir, 'd0-test-session.json');
    fs.writeFileSync(`${file}.lock`, '');
    const r = spawnSync('bash', ['-c', 'LC_ALL=C; TIMEFORMAT="%U %S %R"; time node "$1"', 'bash', HOOK], {
      input: JSON.stringify(payload('Read')),
      encoding: 'utf8',
      env: { ...process.env, ...env, LC_ALL: 'C', AUTOPILOT_DEPTH0_GATE_DIR: stateDir },
    });
    assert.strictEqual(r.status, 0, `hook exits 0 (stderr: ${r.stderr})`);
    const [user, sys, wall] = r.stderr.trim().split('\n').pop().split(' ').map(Number);
    const cpu = user + sys;
    assert.ok(wall >= 1.5, `the lock wait really happened (wall ${wall}s; deadline is 2 s)`);
    assert.ok(cpu < wall / 2, `waiting does not spin: cpu ${cpu}s vs wall ${wall}s`);
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(st.reads, 1, 'timeout fails open: the read is still counted without the lock');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('subagent fire with empty or null agent_id is still skipped (presence, not truthiness)', () => {
  const env = freshEnv();
  for (const v of ['', null]) {
    for (let i = 0; i < 12; i += 1) {
      const r = runHook(payload('Read', { agent_id: v }), env);
      assert.strictEqual(r.status, 0);
      assert.strictEqual(r.stdout.trim(), '');
      assert.strictEqual(r.stderr.trim(), '');
    }
  }
});

test('garbage env mode maps to warn even when config says block and the live model is guarded', () => {
  const env = blockEnv();
  env.AUTOPILOT_DEPTH0_DELEGATE_GATE_MODE = 'bogus';
  writeLiveMain(env.AUTOPILOT_LIVE_DIR, 'd0-test-session', liveMainFixture({ model: { id: 'claude-fable-5-1', display_name: 'x' } }));
  let last;
  for (let i = 1; i <= 16; i += 1) last = runHook(payload('Read'), env); // 16 = 2x threshold: block would deny here
  assert.strictEqual(last.status, 0);
  assert.doesNotMatch(last.stdout, /"permissionDecision":"deny"/);
  assert.strictEqual(last.stderr.trim(), '');
});


// ---- foreground-wait advisory (advice-only) ----

const WAIT_RE = /depth0-delegate-gate: foreground wait at depth-0/;

function waitBash(cmd, extra = {}) {
  return bashPayload(cmd, extra);
}

test('wait advisory: foreground sleep 30 warns, exit 0, no deny', () => {
  const r = runHook(waitBash('sleep 30'), freshEnv());
  assert.strictEqual(r.status, 0);
  assert.match(r.stderr, WAIT_RE);
  assert.match(r.stdout, /additionalContext/);
  assert.doesNotMatch(r.stdout, /permissionDecision/);
});

test('wait advisory: sleep 5 is silent', () => {
  const r = runHook(waitBash('sleep 5'), freshEnv());
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr.trim(), '');
  assert.strictEqual(r.stdout.trim(), '');
});

test('wait advisory: run_in_background sleep 300 is silent', () => {
  const r = runHook(bashPayload('sleep 300', { tool_input: { command: 'sleep 300', run_in_background: true } }), freshEnv());
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr.trim(), '');
  assert.strictEqual(r.stdout.trim(), '');
});

test('wait advisory: a subagent call (agent_id) is foreman-guard territory, silent here', () => {
  const r = runHook(waitBash('sleep 30', { agent_id: 'sub-1' }), freshEnv());
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr.trim(), '');
  assert.strictEqual(r.stdout.trim(), '');
});

test('wait advisory: foreground until-loop with sleep warns', () => {
  const r = runHook(waitBash('until grep -q x f; do sleep 10; done'), freshEnv());
  assert.strictEqual(r.status, 0);
  assert.match(r.stderr, WAIT_RE);
});

test('wait advisory: tail -f warns', () => {
  const r = runHook(waitBash('tail -f /tmp/x.log'), freshEnv());
  assert.strictEqual(r.status, 0);
  assert.match(r.stderr, WAIT_RE);
});

test('wait advisory: ordinary commands stay silent', () => {
  for (const cmd of ['git status', 'npm test', 'tail -n 20 /tmp/x.log', 'echo sleeping', 'sleep 5 && ls']) {
    const r = runHook(waitBash(cmd), freshEnv());
    assert.strictEqual(r.status, 0);
    assert.doesNotMatch(r.stderr, WAIT_RE, cmd);
  }
});

test('wait advisory: a sleep inside a heredoc body is data, silent', () => {
  const r = runHook(waitBash('cat > f.sh <<EOF\nsleep 300\nEOF'), freshEnv());
  assert.doesNotMatch(r.stderr, WAIT_RE);
});

test('wait advisory: mode off is silent', () => {
  const r = runHook(waitBash('sleep 30'), freshEnv({ AUTOPILOT_DEPTH0_DELEGATE_GATE_MODE: 'off' }));
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr.trim(), '');
  assert.strictEqual(r.stdout.trim(), '');
});

test('wait advisory: block mode still only advises, never denies', () => {
  const r = runHook(waitBash('sleep 30'), freshEnv({ AUTOPILOT_DEPTH0_DELEGATE_GATE_MODE: 'block' }));
  assert.strictEqual(r.status, 0);
  assert.match(r.stderr, WAIT_RE);
  assert.doesNotMatch(r.stdout, /"deny"/);
});

test('wait advisory: throttled to the 1st hit and every 5th after in a session', () => {
  const env = freshEnv();
  const fired = [];
  for (let i = 1; i <= 11; i += 1) {
    const r = runHook(waitBash('sleep 30'), env);
    assert.strictEqual(r.status, 0);
    if (WAIT_RE.test(r.stderr)) fired.push(i);
  }
  assert.deepStrictEqual(fired, [1, 6, 11]);
});

test('wait advisory: does not touch the read counter', () => {
  const env = freshEnv();
  for (let i = 0; i < 7; i += 1) runHook(waitBash('sleep 30'), env);
  // 7 waits must not have counted as reads. The 8th Read increments the counter and does not warn.
  for (let i = 1; i <= 8; i += 1) assert.strictEqual(runHook(payload('Read'), env).stderr.trim(), '');
  assert.strictEqual(readState(env.AUTOPILOT_LIVE_DIR, 'd0-test-session').reads, 8);
});

// Fleet-Task 01M9SR08N7NMYB1CH2H962ZBD8 (rewrite-outcome-loss): a rewrite that rides along with
// advisory lines must still record its bash-rewrite/override row — the tally's override count
// must not disappear when the gate both warns and rewrites in one call.
test('rewrite alongside advisory lines still logs one bash-rewrite override (combined case)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'd0gate-combined-'));
  madeDirs.push(home);
  const log = path.join(home, 'hook-log.jsonl');
  const env = {
    ...freshEnv(),
    AUTOPILOT_HOOK_LOG: log,
    AUTOPILOT_BASH_GUARD_RMVAR_MODE: 'warn', // rm -rf "$D" -> advisory line, not deny
    AUTOPILOT_BASH_GUARD_SHELL: 'zsh',       // unmatched glob -> rewrittenInput
  };
  // rm-var (warn) + unmatched zsh glob (rewrite): launchWarns non-empty AND rewrittenInput set.
  const cmd = 'rm -rf "$D"; echo a*.zzq_nonexistent_combined';
  const r = runHook(bashPayload(cmd, { cwd: env.HOME }), env);
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.hookSpecificOutput.updatedInput.command, "rm -rf \"$D\"; echo 'a*.zzq_nonexistent_combined'");
  assert.match(r.stderr, /rm-var-target/);
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const override = rows.filter((x) => x.rule === 'bash-rewrite' && x.outcome === 'override');
  assert.strictEqual(override.length, 1, `expected exactly one override row, got ${JSON.stringify(rows)}`);
  assert.strictEqual(override[0].decision, 'allow');
  assert.strictEqual(override[0].intercepted, true);
  assert.ok(rows.some((x) => x.rule === 'bash-launch-guard:rm-var-target' && x.decision === 'warn'));
});
