'use strict';
// pm-force (autopilot side, fleet slice H counterpart): the PM-seat forced bypass of the four
// guard hooks — one-line reason of at most 300 chars, seat via the shared resolver, one audit
// line per bypass at <live-state base>/pm-force-audit.jsonl with the fleet field set
// {namespace, atMs, actor, target, op, skipped, reason}.
//
// Fleet-Task 01M9REQBEPA0D22J8S571AVPSF. One e2e case per hook (PM seat + flag -> pass + one
// audit line); cross-cutting: non-PM + flag -> blocked with pm_force_not_pm; PM seat without a
// valid flag -> blocked as usual; a multi-line or >300-char reason counts as NO flag; and a PM
// seat with the flag reading the real ~/.claude is STILL denied — claude-home-read-guard never
// calls this module. Negative control: reverting the pm-force integration in any guard makes its
// pass case red (a block exit / deny JSON where exit 0 is asserted) and drops the audit line the
// assertions count.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HOOKS = path.join(ROOT, 'hooks');
const pmForce = require('./pm-force.js');

const ID26 = '01M7RSNEWJ85N4906CNC4Z3QFX'; // valid Crockford base32, 26 chars
const PM = 'ns/pm/pm--claude';
const WORKER = 'ns/host/worker--claude';

// Save/restore a set of process.env keys around an in-process lib call.
function withEnv(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(vars)) {
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
    }
  }
}

function mkScratch(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmScratch(home) {
  fs.rmSync(home, { recursive: true, force: true });
}

// Run a real guard hook as a child with a throwaway HOME. The audit lands in the sandboxed live
// dir (AUTOPILOT_LIVE_DIR), and FLEET_ADDRESS/AUTOPILOT_FLEET_ADDRESS are always set (so the seat
// resolver never falls back to a whoami spawn, and a parent-environment seat can never leak in).
function runHook(hookRel, payload, { seat, home, extra }) {
  return spawnSync(process.execPath, [path.join(HOOKS, hookRel)], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 30000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      AUTOPILOT_CONFIG_FILE: path.join(home, 'no-such-config.json'),
      AUTOPILOT_LIVE_DIR: path.join(home, 'live'),
      XDG_STATE_HOME: path.join(home, 'xdg-state'),
      FLEET_ADDRESS: seat,
      AUTOPILOT_FLEET_ADDRESS: seat,
      AUTOPILOT_HOOK_LOG: 'off',
      ...(extra || {}),
    },
  });
}

function auditLines(home) {
  const file = path.join(home, 'live', 'pm-force-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

// A Bash command pm-terminal-call-guard refuses regardless of task state or gate mode: two
// terminal calls in one command. Both ids are canonical 26-char, so no prefix resolve or task
// read happens before the count problem is raised — a deterministic red case.
function twoCalls(force) {
  const suffix = force ? ` --pm-force "${force}"` : '';
  return `fleet task accept ${ID26}; fleet task reject ${ID26}${suffix}`;
}

// A Bash poll loop foreman-guard denies for ANY session (poll_scope=all, enforce-from in the
// past): the pm-force flag rides on the echo, the loop stays intact for the poll detector.
const POLL_CMD = 'echo --pm-force "operator override"; until test -f /tmp/pm-force-never-ready; do sleep 5; done';

// A `fleet task go` whose --scope lacks the compliance line: pm-intake-c denies it, no external
// files needed.
function taskGo(force) {
  const suffix = force ? ` --pm-force "${force}"` : '';
  return `fleet task go ${ID26} --scope "裸 sha 而已"${suffix}`;
}

// A two-turn Stop transcript: the current turn's assistant message carries a Bash tool_use with a
// non-empty --pm-force, plus an advice reply (建議 + 選項) that needs an intake verdict.
function currentForceTranscript(home) {
  const p = path.join(home, 'current.jsonl');
  const lines = [
    { type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'turn1 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'turn1 done' }] } },
    { type: 'user', timestamp: '2026-12-01T10:05:00.000Z', message: { role: 'user', content: 'turn2 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'Bash', input: { command: `fleet task accept ${ID26} --pm-force "current turn reason"` } },
      { type: 'text', text: '建議改用目錄打包。選項 A) 打包 B) vzdump' },
    ] } },
  ];
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

test('lib: the reason is one line of at most 300 chars; empty, multi-line or over-long counts as absent', () => {
  const bash = (r) => pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force "${r}"` });
  assert.equal(bash('operator says go'), 'operator says go');
  assert.equal(bash('x'.repeat(300)), 'x'.repeat(300)); // exactly 300 is still valid
  assert.equal(bash('x'.repeat(301)), ''); // 301 -> absent
  assert.equal(bash(''), '');
  assert.equal(bash('   '), '');
  assert.equal(bash('line1\nline2'), ''); // multi-line -> absent
  assert.equal(bash('line1\rline2'), '');
  assert.equal(bash('a\nb'.repeat(40)), ''); // multi-line AND over-long
  const mcp = (r) => pmForce.forceReason('mcp__fleet__task_accept', { task_id: ID26, pm_force: r });
  assert.equal(mcp('mcp reason'), 'mcp reason');
  assert.equal(mcp('x'.repeat(301)), '');
  assert.equal(mcp('a\nb'), '');
  assert.equal(mcp('   '), '');
});

test('lib: reason extraction keeps the bash forms (quoted, glued, bare, empty, no steal after =)', () => {
  const b = (c) => pmForce.forceReason('Bash', { command: c });
  assert.equal(b(`fleet task accept ${ID26} --pm-force "reason with spaces"`), 'reason with spaces');
  assert.equal(b(`fleet task accept ${ID26} --pm-force=glued`), 'glued');
  assert.equal(b(`fleet task accept ${ID26} --pm-force bareword`), 'bareword');
  assert.equal(b(`fleet task accept ${ID26} --pm-force ""`), '');
  assert.equal(b(`fleet task accept ${ID26} --pm-force=`), '');
  assert.equal(b(`fleet task accept ${ID26} --pm-force= nextarg`), ''); // must not steal nextarg
  assert.equal(b(`fleet task accept ${ID26}`), '');
});

test('lib: decision is PM-seat gated through the shared resolver', () => {
  withEnv({ FLEET_ADDRESS: PM, AUTOPILOT_FLEET_ADDRESS: PM }, () => {
    assert.equal(pmForce.isPmSeat(), true);
    const d = pmForce.decision('Bash', { command: twoCalls('go') }, process.env);
    assert.equal(d.bypass, true);
    assert.equal(d.isPm, true);
    assert.equal(d.reason, 'go');
    assert.equal(d.target, ID26);
    assert.equal(d.notPm, false);
    assert.equal(pmForce.decision('Bash', { command: twoCalls() }, process.env).bypass, false);
    // an over-300 reason counts as NO flag: no bypass and no notPm tag
    const d2 = pmForce.decision('Bash', { command: twoCalls('x'.repeat(301)) }, process.env);
    assert.equal(d2.bypass, false);
    assert.equal(d2.notPm, false);
    assert.equal(d2.reason, '');
    assert.equal(d2.target, null);
  });
  withEnv({ FLEET_ADDRESS: WORKER, AUTOPILOT_FLEET_ADDRESS: WORKER }, () => {
    assert.equal(pmForce.isPmSeat(), false);
    const d = pmForce.decision('Bash', { command: twoCalls('go') }, process.env);
    assert.equal(d.bypass, false);
    assert.equal(d.notPm, true);
    assert.equal(d.notPmTag, 'pm_force_not_pm');
  });
});

test('lib: target is the task id, else a seat address, else null', () => {
  assert.equal(pmForce.targetOf('Bash', { command: `fleet task accept ${ID26}` }), ID26);
  assert.equal(pmForce.targetOf('mcp__fleet__send', { to: 'ns/host/gpu-lead--claude', content: '請回報 run id' }), 'ns/host/gpu-lead--claude');
  assert.equal(pmForce.targetOf('Bash', { command: 'ls /tmp' }), null);
  // a task id in the same call wins over a seat
  assert.equal(pmForce.targetOf('Bash', { command: `fleet send ns/pm/pm--claude re ${ID26}` }), ID26);
});

test('lib: audit writes one fleet-shaped line under the live-state base and a refusal never throws', () => {
  const home = mkScratch('pm-force-audit-');
  try {
    const env = {
      ...process.env,
      HOME: home,
      AUTOPILOT_LIVE_DIR: path.join(home, 'live'),
      FLEET_ADDRESS: PM,
      AUTOPILOT_FLEET_ADDRESS: PM,
    };
    const file = pmForce.audit({ op: 'Bash', target: ID26, skipped: ['pm-terminal-call-guard'], reason: 'r' }, env);
    assert.equal(file, pmForce.auditFile(env));
    assert.equal(path.dirname(file), path.join(home, 'live'));
    assert.equal(path.basename(file), 'pm-force-audit.jsonl');
    const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
    assert.deepEqual(Object.keys(row).sort(), ['actor', 'atMs', 'namespace', 'op', 'reason', 'skipped', 'target']);
    assert.equal(row.namespace, 'autopilot');
    assert.equal(typeof row.atMs, 'number');
    assert.equal(row.actor, PM);
    assert.equal(row.target, ID26);
    assert.equal(row.op, 'Bash');
    assert.deepEqual(row.skipped, ['pm-terminal-call-guard']);
    assert.equal(row.reason, 'r');
    // a missing target is written as null, and a second bypass appends a second line
    const file2 = pmForce.audit({ op: 'Bash', skipped: ['foreman-guard'], reason: 'r2' }, env);
    assert.equal(file2, file);
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 2);
    assert.equal(rows[1].target, null);
    assert.deepEqual(rows[1].skipped, ['foreman-guard']);
    // a refused AUTOPILOT_LIVE_DIR override (a plain file) must never break the caller
    const blocked = path.join(home, 'blocked-file');
    fs.writeFileSync(blocked, 'x');
    assert.equal(pmForce.audit({ op: 'Bash', skipped: [], reason: 'r' }, { ...env, AUTOPILOT_LIVE_DIR: blocked }), null);
  } finally {
    rmScratch(home);
  }
});

test('structural: exactly the four guard hooks call lib/pm-force.js (red-line guards do not)', () => {
  const callers = [];
  for (const f of fs.readdirSync(HOOKS)) {
    if (!f.endsWith('.js') || f.endsWith('.test.js')) continue;
    const text = fs.readFileSync(path.join(HOOKS, f), 'utf8');
    if (text.includes("require('./lib/pm-force.js')")) callers.push(f);
  }
  assert.deepEqual(callers.sort(), [
    'foreman-guard.js',
    'pm-intake-b.js',
    'pm-intake-c.js',
    'pm-terminal-call-guard.js',
  ]);
});

test('pm-terminal-call-guard: PM seat with the flag passes a blocked accept and writes one audit line', () => {
  const home = mkScratch('pm-force-term-');
  try {
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: twoCalls('operator override') }, session_id: 'pm-force-test' },
      { seat: PM, home });
    assert.equal(r.status, 0, `expected allow (exit 0), got ${r.status}: ${r.stderr}`);
    const lines = auditLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].namespace, 'autopilot');
    assert.equal(typeof lines[0].atMs, 'number');
    assert.equal(lines[0].actor, PM);
    assert.equal(lines[0].target, ID26);
    assert.equal(lines[0].op, 'Bash');
    assert.deepEqual(lines[0].skipped, ['pm-terminal-call-guard']);
    assert.equal(lines[0].reason, 'operator override');
  } finally {
    rmScratch(home);
  }
});

test('foreman-guard: PM seat with the flag passes a denied poll loop and writes one audit line', () => {
  const home = mkScratch('pm-force-fg-');
  try {
    const r = runHook('foreman-guard.js',
      { tool_name: 'Bash', tool_input: { command: POLL_CMD }, session_id: 'pm-force-fg', cwd: home },
      {
        seat: PM,
        home,
        extra: {
          AUTOPILOT_FOREMAN_GUARD_POLL_ENFORCE_FROM: '2000-01-01T00:00:00Z',
          AUTOPILOT_GATE_ASSUME_BLOCK: '1',
        },
      });
    assert.equal(r.status, 0, `expected allow (exit 0), got ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, '', `expected no block JSON on bypass, got ${r.stdout}`);
    const lines = auditLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].namespace, 'autopilot');
    assert.equal(lines[0].actor, PM);
    assert.equal(lines[0].op, 'Bash');
    assert.deepEqual(lines[0].skipped, ['foreman-guard']);
    assert.equal(lines[0].reason, 'operator override');
  } finally {
    rmScratch(home);
  }
});

test('pm-intake-b: PM seat force on the current turn passes the intake block and writes one audit line', () => {
  const home = mkScratch('pm-force-intakeb-');
  try {
    const tp = currentForceTranscript(home);
    const r = runHook('pm-intake-b.js',
      { hook_event_name: 'Stop', transcript_path: tp, session_id: 'pm-force-intake-test' },
      {
        seat: PM,
        home,
        extra: {
          PM_INTAKE_LOG: path.join(home, 'intake.jsonl'),
          PM_HOST_DENY_FILE: path.join(home, 'no-deny.txt'),
        },
      });
    assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, '', `expected bypass (no block JSON), got ${r.stdout}`);
    const lines = auditLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].actor, PM);
    assert.equal(lines[0].op, 'Bash');
    assert.equal(lines[0].target, ID26);
    assert.deepEqual(lines[0].skipped, ['pm-intake-b']);
    assert.equal(lines[0].reason, 'current turn reason');
  } finally {
    rmScratch(home);
  }
});

test('pm-intake-c: PM seat with the flag passes a scope-denied task go and writes one audit line', () => {
  const home = mkScratch('pm-force-intakec-');
  try {
    const r = runHook('pm-intake-c.js',
      { tool_name: 'Bash', tool_input: { command: taskGo('operator override') }, session_id: 'pm-force-intakec-test' },
      { seat: PM, home });
    assert.equal(r.status, 0, `expected allow (exit 0), got ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, '', `expected no block JSON on bypass, got ${r.stdout}`);
    const lines = auditLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].actor, PM);
    assert.equal(lines[0].target, ID26);
    assert.equal(lines[0].op, 'Bash');
    assert.deepEqual(lines[0].skipped, ['pm-intake-c']);
    assert.equal(lines[0].reason, 'operator override');
  } finally {
    rmScratch(home);
  }
});

test('non-PM seat with the flag is still blocked and tagged pm_force_not_pm (no audit line)', () => {
  const h1 = mkScratch('pm-force-notpm1-');
  try {
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: twoCalls('operator override') }, session_id: 'pm-force-notpm' },
      { seat: WORKER, home: h1 });
    assert.equal(r.status, 2, `expected block (exit 2), got ${r.status}`);
    assert.match(r.stderr, /pm_force_not_pm/);
    assert.equal(auditLines(h1).length, 0, 'no audit line for a non-PM');
  } finally {
    rmScratch(h1);
  }
  const h2 = mkScratch('pm-force-notpm2-');
  try {
    const r = runHook('foreman-guard.js',
      { tool_name: 'Bash', tool_input: { command: POLL_CMD }, session_id: 'pm-force-notpm-fg', cwd: h2 },
      {
        seat: WORKER,
        home: h2,
        extra: {
          AUTOPILOT_FOREMAN_GUARD_POLL_ENFORCE_FROM: '2000-01-01T00:00:00Z',
          AUTOPILOT_GATE_ASSUME_BLOCK: '1',
        },
      });
    assert.match(r.stdout, /"permissionDecision":"deny"/, `expected a deny JSON, got ${r.stdout}`);
    assert.match(r.stdout, /pm_force_not_pm/);
    assert.equal(auditLines(h2).length, 0, 'no audit line for a non-PM');
  } finally {
    rmScratch(h2);
  }
});

test('PM seat without a valid flag is still blocked, with no audit line and no notPm tag', () => {
  // no flag at all
  const h1 = mkScratch('pm-force-noflag1-');
  try {
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: twoCalls() }, session_id: 'pm-force-noflag' },
      { seat: PM, home: h1 });
    assert.equal(r.status, 2, `expected block (exit 2), got ${r.status}`);
    assert.doesNotMatch(r.stderr, /pm_force_not_pm/);
    assert.equal(auditLines(h1).length, 0);
  } finally {
    rmScratch(h1);
  }
  // a multi-line reason counts as NO flag: still blocked
  const h2 = mkScratch('pm-force-noflag2-');
  try {
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: twoCalls('line1\nline2') }, session_id: 'pm-force-multiline' },
      { seat: PM, home: h2 });
    assert.equal(r.status, 2, `expected block (exit 2) for a multi-line reason, got ${r.status}: ${r.stderr}`);
    assert.equal(auditLines(h2).length, 0, 'a multi-line reason must not bypass or audit');
  } finally {
    rmScratch(h2);
  }
  // an over-300-char reason counts as NO flag: still blocked
  const h3 = mkScratch('pm-force-noflag3-');
  try {
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: twoCalls('x'.repeat(301)) }, session_id: 'pm-force-toolong' },
      { seat: PM, home: h3 });
    assert.equal(r.status, 2, `expected block (exit 2) for a >300-char reason, got ${r.status}: ${r.stderr}`);
    assert.equal(auditLines(h3).length, 0, 'a >300-char reason must not bypass or audit');
  } finally {
    rmScratch(h3);
  }
  // pm-intake-c without the flag still denies the scope-less task go
  const h4 = mkScratch('pm-force-noflag4-');
  try {
    const r = runHook('pm-intake-c.js',
      { tool_name: 'Bash', tool_input: { command: taskGo() }, session_id: 'pm-force-intakec-noflag' },
      { seat: PM, home: h4 });
    assert.match(r.stdout, /"permissionDecision":"deny"/, `expected a deny JSON, got ${r.stdout}`);
    assert.equal(auditLines(h4).length, 0);
  } finally {
    rmScratch(h4);
  }
});

test('PM seat with the flag still cannot read the real ~/.claude (claude-home-read-guard never calls pm-force)', () => {
  const temp = mkScratch('pm-force-claudehome-');
  try {
    const home = path.join(temp, 'homes', 'pm');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const cwd = path.join(temp, 'project');
    fs.mkdirSync(cwd, { recursive: true });
    const { handle } = require(path.join(HOOKS, 'claude-home-read-guard.js'));
    withEnv({
      HOME: home,
      CLAUDE_PROJECT_DIR: cwd,
      AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*',
      AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'),
      FLEET_ADDRESS: PM,
      AUTOPILOT_FLEET_ADDRESS: PM,
    }, () => {
      const result = handle({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'cat ~/.claude/settings.json --pm-force "operator override"' },
        cwd,
      });
      assert.equal(
        result && result.hookSpecificOutput && result.hookSpecificOutput.permissionDecision,
        'deny',
        `claude-home-read-guard must stay deny, got ${JSON.stringify(result)}`,
      );
    });
  } finally {
    rmScratch(temp);
  }
});
