// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
/**
 * Tests for depth0-delegate-gate.js (PreToolUse Bash, default-on). Black-box: spawns the
 * real hook. The gate is the Bash-launch guard only (read counter, foreground-wait
 * advisory and zsh rules removed 2026-12-23); the rule-level cases live in
 * hooks/bash-launch-guard.test.js — this file covers the hook envelope.
 *
 * Run: node --test hooks/depth0-delegate-gate.test.js
 */
'use strict';
require('./tests/isolate-self.js');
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

function runHook(stdinObj, env, hookPath = HOOK) {
  return spawnSync('node', [hookPath], {
    input: typeof stdinObj === 'string' ? stdinObj : JSON.stringify(stdinObj),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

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

// ---- basic no-op behavior ----

test('garbage stdin ⇒ fail-open exit 0', () => {
  const r = runHook('not json{{{', freshEnv());
  assert.strictEqual(r.status, 0);
});

test('non-Bash tools are a silent no-op (matcher shrank to Bash)', () => {
  const env = freshEnv();
  for (const tool of ['Read', 'Edit', 'Agent', 'Task', 'Skill']) {
    const r = runHook(payload(tool, { tool_input: { command: 'tmux kill-server' } }), env);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stdout.trim(), '');
    assert.strictEqual(r.stderr.trim(), '');
  }
});

// ---- PM-seat advisory dedupe (kept-rule warn: rm-var-target in warn mode) ----

test('PM advisory dedupe: second identical warn keeps the envelope and drops the context text', () => {
  const xdg = shmTmp('d0gate-xdg-');
  const env = {
    ...freshEnv(),
    // Own fake registry row: the repo table's class dates move on every version bump, and an
    // expired class stops judging (no warn at all) — the dedupe must not depend on that clock.
    AUTOPILOT_GATE_REGISTRY_DIR: registryDir([registryRow('depth0-recursive-delete')]),
    XDG_RUNTIME_DIR: xdg,
    FLEET_ADDRESS: 'test/courier/pm--claude',
    AUTOPILOT_FLEET_ADDRESS: '',
    FLEET_BIN: '',
    CLAUDE_CODE_SESSION_ID: '',
    AUTOPILOT_ADVISORY_DEDUPE: '',
    AUTOPILOT_BASH_GUARD_RMVAR_MODE: 'warn',
  };
  const body = bashPayload('rm -rf "$D"', { session_id: 'pm-dedupe-sess', cwd: env.HOME });
  const a = runHook(body, env);
  assert.equal(a.status, 0, a.stderr);
  const aj = JSON.parse(a.stdout);
  assert.match(aj.hookSpecificOutput.additionalContext, /rm-var-target/);
  assert.match(a.stderr, /rm-var-target/);
  const b = runHook(body, env);
  assert.equal(b.status, 0, b.stderr);
  const bj = JSON.parse(b.stdout);
  assert.equal(bj.hookSpecificOutput.additionalContext, undefined);
  assert.match(b.stderr, /rm-var-target/);
});

// ---- registry-gated rule categories (gates-registry.tsv) ----

// One command per category: secret-print, tmux-server, recursive-delete.
const CATEGORY_CMDS = {
  'depth0-secret-print': 'cat /tmp/x/.env',
  'depth0-tmux-server': 'tmux kill-server',
  'depth0-recursive-delete': 'rm -rf "$D"',
};

const REGISTRY_HEADER = 'id\towner_repo\tincident\tadded_at\texpires\tenabled\thard_exempt\trepo\tkind\tsource';

// A fake registry dir; rows default to far-future expiry so every category is active.
function registryRow(id, { incident = '', added = '2026-12-01', expires = '2099-01-01', enabled = 1, hard = 0 } = {}) {
  return [id, 'autopilot', incident, added, expires, enabled, hard, 'autopilot', 'hook', 'hooks/depth0-delegate-gate.js'].join('\t');
}

function registryDir(rows) {
  const dir = mkTmp(os.tmpdir(), 'd0gate-reg-');
  fs.writeFileSync(path.join(dir, 'gates-registry.tsv'), [REGISTRY_HEADER, ...rows].join('\n') + '\n');
  return dir;
}

test('registry: tmux expired, the other categories active — tmux passes, secret and rm still block', () => {
  const dir = registryDir([
    registryRow('depth0-delegate-gate', { added: '2026-12-19', expires: '2027-01-02', hard: 1 }),
    registryRow('depth0-secret-print', { hard: 1 }),
    // expired: added_at + 14 days < today, enabled, not hard_exempt
    registryRow('depth0-tmux-server', { incident: '01M9RRCQKPACQR749D8V118C4N', added: '2026-12-01', expires: '2026-12-15' }),
    registryRow('depth0-recursive-delete'),
  ]);
  const env = { ...freshEnv(), AUTOPILOT_GATE_REGISTRY_DIR: dir };
  const tmux = runHook(bashPayload(CATEGORY_CMDS['depth0-tmux-server']), env);
  assert.equal(tmux.status, 0, tmux.stderr);
  assert.equal(tmux.stdout.trim(), '');
  assert.equal(tmux.stderr.trim(), '');
  for (const id of ['depth0-secret-print', 'depth0-recursive-delete']) {
    const r = runHook(bashPayload(CATEGORY_CMDS[id]), env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /"permissionDecision":"deny"/, id);
  }
});

test('registry: all three categories disabled — everything passes with a clean exit', () => {
  const dir = registryDir([
    registryRow('depth0-secret-print', { enabled: 0, hard: 1 }),
    registryRow('depth0-tmux-server', { enabled: 0 }),
    registryRow('depth0-recursive-delete', { enabled: 0 }),
  ]);
  const env = { ...freshEnv(), AUTOPILOT_GATE_REGISTRY_DIR: dir };
  for (const cmd of Object.values(CATEGORY_CMDS)) {
    const r = runHook(bashPayload(cmd), env);
    assert.equal(r.status, 0, `${cmd}: ${r.stderr}`);
    assert.equal(r.stdout.trim(), '', cmd);
    assert.equal(r.stderr.trim(), '', cmd);
  }
});

test('registry: missing row, bad row, missing file — all three categories still block', () => {
  const cases = {
    'missing row': registryDir([registryRow('depth0-delegate-gate', { hard: 1 })]),
    'bad row': registryDir([registryRow('depth0-secret-print', { hard: 1 }), 'broken-row']),
    'no file': mkTmp(os.tmpdir(), 'd0gate-regempty-'),
  };
  for (const [label, dir] of Object.entries(cases)) {
    const env = { ...freshEnv(), AUTOPILOT_GATE_REGISTRY_DIR: dir };
    for (const cmd of Object.values(CATEGORY_CMDS)) {
      const r = runHook(bashPayload(cmd), env);
      assert.equal(r.status, 0, `${label}/${cmd}: ${r.stderr}`);
      assert.match(r.stdout, /"permissionDecision":"deny"/, `${label}/${cmd}`);
    }
  }
});

// The three rule classes write their events to gate-class-events.jsonl beside the main file.
function classEventsPath(eventsFile) {
  return path.join(path.dirname(eventsFile), 'gate-class-events.jsonl');
}

function readClassEvents(eventsFile) {
  return fs.readFileSync(classEventsPath(eventsFile), 'utf8');
}

test('deny records one category event per family; the command text is never stored', () => {
  const dir = registryDir([
    registryRow('depth0-secret-print', { hard: 1 }),
    registryRow('depth0-tmux-server', { incident: '01M9RRCQKPACQR749D8V118C4N' }),
    registryRow('depth0-recursive-delete'),
  ]);
  const events = path.join(mkTmp(os.tmpdir(), 'd0gate-ev-'), 'gate-events.jsonl');
  for (const [id, cmd] of Object.entries(CATEGORY_CMDS)) {
    const env = {
      ...freshEnv(),
      AUTOPILOT_GATE_REGISTRY_DIR: dir,
      AUTOPILOT_GATE_EVENTS: events,
      FLEET_SEAT: 'fixture-seat',
    };
    const r = runHook(bashPayload(cmd), env);
    assert.equal(r.status, 0, r.stderr);
    const text = readClassEvents(events);
    const lines = text.trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    assert.equal(last.gate, id);
    assert.equal(last.result, 'deny');
    assert.equal(last.tool, 'Bash');
    assert.equal(last.seat, 'fixture-seat');
    assert.match(last.digest, /^[0-9a-f]{12}$/);
    assert.ok(!text.includes(cmd), `command text leaked into ${id} event`);
  }
});

test('warn-mode hit records a warn category event', () => {
  const dir = registryDir([registryRow('depth0-secret-print', { hard: 1 })]);
  const events = path.join(mkTmp(os.tmpdir(), 'd0gate-evw-'), 'gate-events.jsonl');
  const env = {
    ...freshEnv(),
    AUTOPILOT_GATE_REGISTRY_DIR: dir,
    AUTOPILOT_GATE_EVENTS: events,
    FLEET_SEAT: 'fixture-seat',
    AUTOPILOT_BASH_GUARD_SECRET_MODE: 'warn',
  };
  const r = runHook(bashPayload(CATEGORY_CMDS['depth0-secret-print']), env);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /"permissionDecision":"deny"/);
  const lines = readClassEvents(events).trim().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  assert.equal(last.gate, 'depth0-secret-print');
  assert.equal(last.result, 'warn');
});

test('registry(): incident 無 parses; another non-26-char incident is a broken table', () => {
  const { registry } = require(path.join(__dirname, '_shared', 'gate-registry.js'));
  const lookupFor = (incident) => registry(registryDir([
    registryRow('probe-disabled', { enabled: 0 }),
    registryRow('depth0-recursive-delete', { incident }),
  ]));
  const ok = lookupFor('無');
  assert.equal(ok('depth0-recursive-delete'), 'run');
  assert.equal(ok('probe-disabled'), 'skipped_disabled'); // the table parsed
  const bad = lookupFor('nope');
  assert.equal(bad('probe-disabled'), 'run'); // corrupt table ⇒ fail-open run
});

// ---- allow events: a same-class action that PASSED, from real hook runs ----

function plusDaysFrom(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function localDayOf(ms) {
  const d = new Date(ms);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

test('clean passes record allow events; git status records nothing; command text never stored', () => {
  const dir = registryDir([
    registryRow('depth0-delegate-gate', { hard: 1 }),
    registryRow('depth0-secret-print', { hard: 1 }),
    registryRow('depth0-tmux-server', { incident: '01M9RRCQKPACQR749D8V118C4N' }),
    registryRow('depth0-recursive-delete'),
  ]);
  const events = path.join(mkTmp(os.tmpdir(), 'd0gate-allow-'), 'gate-events.jsonl');
  const stale = path.join(mkTmp(os.tmpdir(), 'd0gate-stale-'), 'stale');
  fs.mkdirSync(stale, { recursive: true });
  fs.chmodSync(stale, 0o700); // own uid, not group/world-writable: passes the shared-dir advisory
  const base = { ...freshEnv(), AUTOPILOT_GATE_REGISTRY_DIR: dir, AUTOPILOT_GATE_EVENTS: events, FLEET_SEAT: 'fixture-seat' };
  // The spec sequence: variable rm (deny) → literal rm (pass) → tmux kill-server (deny) → git status (pass).
  for (const cmd of ['rm -rf "$D"', `rm -rf ${stale}`, 'tmux kill-server', 'git status']) {
    const r = runHook(bashPayload(cmd), base);
    assert.equal(r.status, 0, `${cmd}: ${r.stderr}`);
  }
  const rows = readClassEvents(events).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((e) => `${e.gate}:${e.result}`), [
    'depth0-recursive-delete:deny',
    'depth0-recursive-delete:allow',
    'depth0-tmux-server:deny',
  ]);
  const text = readClassEvents(events);
  assert.ok(!text.includes('git status') && !text.includes('$D'), 'command text leaked into events');
  // The main events file keeps only non-class rows: the class rows never land there.
  assert.ok(!fs.existsSync(events), 'class events must not be written to the main event file');
});

test('a warned pass records no allow; a disabled category records no allow', () => {
  const events = path.join(mkTmp(os.tmpdir(), 'd0gate-warn-'), 'gate-events.jsonl');
  const base = { ...freshEnv(), AUTOPILOT_GATE_EVENTS: events, FLEET_SEAT: 'fixture-seat' };
  // (a) warn mode: the command passed but carried an advisory — no allow on top of the warn.
  const active = registryDir([
    registryRow('depth0-secret-print', { hard: 1 }),
    registryRow('depth0-recursive-delete'),
  ]);
  const warned = runHook(bashPayload('rm -rf "$D"'), {
    ...base, AUTOPILOT_GATE_REGISTRY_DIR: active, AUTOPILOT_BASH_GUARD_RMVAR_MODE: 'warn',
  });
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stderr, /rm-var-target/);
  const rows = readClassEvents(events).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((e) => `${e.gate}:${e.result}`), ['depth0-recursive-delete:warn']);
  // (b) a disabled category is not judged and records nothing, even on a clean class-action pass.
  const retired = registryDir([
    registryRow('depth0-secret-print', { hard: 1 }),
    registryRow('depth0-tmux-server', { enabled: 0 }),
  ]);
  const r2 = runHook(bashPayload('tmux kill-server'), { ...base, AUTOPILOT_GATE_REGISTRY_DIR: retired });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stdout.trim(), '');
  assert.equal(readClassEvents(events).trim().split('\n').length, rows.length);
});

test('renewal file: a valid row extends an expired class; bad rows, a missing file and enabled=0 do not', () => {
  const today = localDayOf(Date.now());
  const yesterday = localDayOf(Date.now() - 86400000);
  const dir = registryDir([
    registryRow('depth0-delegate-gate', { hard: 1 }),
    registryRow('depth0-tmux-server', { incident: '01M9RRCQKPACQR749D8V118C4N', added: '2026-12-01', expires: yesterday }),
    registryRow('depth0-recursive-delete', { added: '2026-12-01', expires: yesterday }),
  ]);
  const events = path.join(mkTmp(os.tmpdir(), 'd0gate-ren-'), 'gate-events.jsonl');
  const base = { ...freshEnv(), AUTOPILOT_GATE_REGISTRY_DIR: dir, AUTOPILOT_GATE_EVENTS: events };
  const renewals = classEventsPath(events).replace('gate-class-events.jsonl', 'gate-renewals.tsv');
  const run = (cmd) => runHook(bashPayload(cmd), base);
  // No renewal file: both classes are expired per the registry → both pass.
  assert.equal(run('tmux kill-server').stdout.trim(), '');
  assert.equal(run('rm -rf "$D"').stdout.trim(), '');
  // Bad rows count as no renewal → still pass.
  fs.writeFileSync(renewals, 'garbage\ndepth0-tmux-server\tbad-day\ndepth0-recursive-delete\t2027-01-01\textra\n');
  assert.equal(run('tmux kill-server').stdout.trim(), '');
  assert.equal(run('rm -rf "$D"').stdout.trim(), '');
  // A valid renewal row re-arms the class: rm blocks again; tmux (no renewal) stays expired.
  fs.writeFileSync(renewals, `depth0-recursive-delete\t${plusDaysFrom(today, 14)}\n`);
  assert.match(run('rm -rf "$D"').stdout, /"permissionDecision":"deny"/);
  assert.equal(run('tmux kill-server').stdout.trim(), '');
  // enabled=0 wins over any renewal: the row stays retired.
  const dir2 = registryDir([
    registryRow('depth0-delegate-gate', { hard: 1 }),
    registryRow('depth0-recursive-delete', { added: '2026-12-01', expires: yesterday, enabled: 0 }),
  ]);
  fs.writeFileSync(renewals, `depth0-recursive-delete\t${plusDaysFrom(today, 14)}\n`);
  const r = runHook(bashPayload('rm -rf "$D"'), { ...base, AUTOPILOT_GATE_REGISTRY_DIR: dir2 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '');
});

// Negative control (red before green): a copy of the hook WITHOUT the allow recording must leave
// the same command sequence with no allow row — the assertion below is shown red on the copy first.
test('negative control: a hook copy without allow recording records no allow event', () => {
  const src = fs.readFileSync(HOOK, 'utf8');
  const mutated = src.replace('if (!launchWarns.length) {', 'if (false) {');
  assert.notEqual(mutated, src, 'mutation anchor not found');
  const copy = path.join(__dirname, 'depth0-delegate-gate.negcopy.js');
  fs.writeFileSync(copy, mutated);
  try {
    const dir = registryDir([
      registryRow('depth0-delegate-gate', { hard: 1 }),
      registryRow('depth0-recursive-delete'),
    ]);
    const events = path.join(mkTmp(os.tmpdir(), 'd0gate-neg-'), 'gate-events.jsonl');
    const base = { ...freshEnv(), AUTOPILOT_GATE_REGISTRY_DIR: dir, AUTOPILOT_GATE_EVENTS: events, FLEET_SEAT: 'fixture-seat' };
    // The mutated copy runs the same two commands first, then the real hook: exactly one allow
    // (the real hook's literal-rm pass) proves the copy stayed silent. Each run gets its own
    // literal target because a passing rm really deletes it.
    for (const hook of [copy, HOOK]) {
      const stale = path.join(mkTmp(os.tmpdir(), 'd0gate-negstale-'), 'stale');
      fs.mkdirSync(stale, { recursive: true });
      fs.chmodSync(stale, 0o700); // own uid, not group/world-writable: no shared-dir advisory
      for (const cmd of [`rm -rf ${stale}`, 'rm -rf "$D"']) {
        runHook(bashPayload(cmd), base, hook);
      }
      fs.rmSync(path.dirname(stale), { recursive: true, force: true });
    }
    // Real hook: one allow (the literal rm pass). Mutated copy: deny + no allow at all.
    const rows = readClassEvents(events).trim().split('\n').map((l) => JSON.parse(l));
    const real = rows.filter((e) => e.result === 'allow');
    assert.equal(real.length, 1, `expected exactly one allow from the real hook, got ${JSON.stringify(rows)}`);
  } finally {
    fs.rmSync(copy, { force: true });
  }
});
