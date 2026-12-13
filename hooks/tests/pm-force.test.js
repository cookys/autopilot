'use strict';
// pm-force: PM-seat forced bypass of the guard hooks (Fleet-Task 01M9REQBEPA0D22J8S571AVPSF).
//
// The three required cases, driven against pm-terminal-call-guard with a real blocked accept:
//   1. PM seat + non-empty reason -> the call passes and the audit file gains one line.
//   2. a non-PM seat carrying the same flag -> still blocked, block message gains `pm_force_not_pm`.
//   3. PM seat without a reason (empty/absent) -> still blocked.
// Plus the lib unit cases (seat test, reason extraction from Bash/MCP, audit write) and the
// fleet-send-work-order-guard first-line binding cases from the appended scope.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HOOKS = path.join(ROOT, 'hooks');
const pmForce = require(path.join(HOOKS, 'lib', 'pm-force.js'));

const ID26 = '01M7RSNEWJ85N4906CNC4Z3QFX'; // valid Crockford base32, 26 chars
const PM = 'ns/pm/pm--claude';
const WORKER = 'ns/host/worker--claude';

// A Bash command pm-terminal-call-guard refuses regardless of task state or gate mode: two terminal
// calls in one command ("一個指令內有 2 個終態呼叫"). Both ids are canonical 26-char, so no prefix
// resolve or task read happens before the count problem is raised — a deterministic red case.
function twoCalls(force) {
  const suffix = force ? ` --pm-force "${force}"` : '';
  return `fleet task accept ${ID26}; fleet task reject ${ID26}${suffix}`;
}

// Run the real guard as a child with a throwaway HOME/AUTOPILOT_HOME so the audit lands in a temp dir
// and no config/readback is enabled. AUTOPILOT_FLEET_ADDRESS is always set (empty string when the
// caller did not pass a seat) so a seat in the parent environment can never leak in: with no fleet
// env at all, the guard's seat resolver would fall back to a whoami spawn on CLAUDE_CODE_SESSION_ID.
function runGuard({ command, seat, home }) {
  const stdin = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, session_id: 'pm-force-test' });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AUTOPILOT_HOME: home,
    AUTOPILOT_CONFIG_FILE: path.join(home, 'no-such-config.json'),
    XDG_STATE_HOME: path.join(home, 'xdg-state'),
    XDG_RUNTIME_DIR: path.join(home, 'xdg-runtime'),
    FLEET_ADDRESS: seat,
    AUTOPILOT_FLEET_ADDRESS: seat || '',
    AUTOPILOT_HOOK_LOG: 'off',
  };
  return spawnSync(process.execPath, [path.join(HOOKS, 'pm-terminal-call-guard.js')], { input: stdin, encoding: 'utf8', env });
}

// Run the real pm-intake-b Stop hook the same way, for the cross-turn force-leak cases.
function runIntakeB({ transcriptPath, seat, home, extra }) {
  const stdin = JSON.stringify({
    hook_event_name: 'Stop',
    transcript_path: transcriptPath,
    session_id: 'pm-force-intake-test',
    ...(extra || {}),
  });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AUTOPILOT_HOME: home,
    FLEET_ADDRESS: seat,
    AUTOPILOT_FLEET_ADDRESS: seat || '',
    PM_INTAKE_LOG: path.join(home, 'intake.jsonl'),
    PM_HOST_DENY_FILE: path.join(home, 'no-deny.txt'),
    AUTOPILOT_HOOK_LOG: 'off',
  };
  return spawnSync(process.execPath, [path.join(HOOKS, 'pm-intake-b.js')], { input: stdin, encoding: 'utf8', env });
}

// A two-turn transcript: turn 1's assistant carries a Bash tool_use with `--pm-force "old reason"`,
// turn 2 (the current turn) is a plain advice reply with no force anywhere. The turn boundary is
// the real user entry at the head of turn 2.
function staleForceTranscript(home) {
  const p = path.join(home, 'stale.jsonl');
  const lines = [
    { type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'turn1 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls --pm-force "old reason"' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'turn1 done' }] } },
    { type: 'user', timestamp: '2026-12-01T10:05:00.000Z', message: { role: 'user', content: 'turn2 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '建議改用目錄打包。選項 A) 打包 B) vzdump' }] } },
  ];
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

function auditLines(home) {
  const file = path.join(home, 'state', 'pm-force-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

// A writable scratch base: os.tmpdir() honours TMPDIR, but a stripped environment (env -u TMPDIR)
// can leave it on a read-only /tmp (EROFS). Probe once; on failure fall back to the repo root
// (always writable here). Every scratch dir is removed in the caller's finally/t.after, so nothing
// is left behind and no real config dir is ever touched.
function scratchBase() {
  if (scratchBase.cached !== undefined) return scratchBase.cached;
  try {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-force-probe-'));
    fs.rmSync(probe, { recursive: true, force: true });
    scratchBase.cached = os.tmpdir();
  } catch {
    scratchBase.cached = ROOT;
  }
  return scratchBase.cached;
}

function mkScratch(name) {
  return fs.mkdtempSync(path.join(scratchBase(), name));
}

function withHome(name, fn) {
  const home = mkScratch(name);
  try {
    return fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('pm-force lib: seat test, reason extraction, and audit write', (t) => {
  const home = mkScratch('pm-force-lib-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // isPmSeat: member `pm--claude` from either env var; host suffix ignored; anything else is not PM.
  assert.equal(pmForce.isPmSeat({ FLEET_ADDRESS: PM }), true);
  assert.equal(pmForce.isPmSeat({ FLEET_ADDRESS: WORKER }), false);
  assert.equal(pmForce.isPmSeat({ AUTOPILOT_FLEET_ADDRESS: 'x/y/pm--claude@host' }), true);
  assert.equal(pmForce.isPmSeat({ FLEET_ADDRESS: 'x/y/pm--claude@host' }), true);
  assert.equal(pmForce.isPmSeat({}), false);

  // forceReason: Bash `--pm-force "…"` / `--pm-force=…`, MCP `pm_force`; empty and whitespace-only are absent.
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force "operator says go"` }), 'operator says go');
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force=glued` }), 'glued');
  assert.equal(pmForce.forceReason('mcp__fleet__task_accept', { task_id: ID26, pm_force: 'mcp reason' }), 'mcp reason');
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26}` }), '');
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force ""` }), '');
  assert.equal(pmForce.forceReason('mcp__fleet__task_accept', { task_id: ID26, pm_force: '   ' }), '');

  // Review fix ④ (agy round 1): `--pm-force=` with nothing after `=` is an EMPTY value, never the
  // next CLI token. Red before the fix: the whitespace skip ran even after `=`, so
  // `--pm-force= nextarg` stole `nextarg` as a non-empty reason and bypassed the guards.
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force= nextarg` }), '');
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force=\tnextarg` }), '');
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force=` }), '');
  // The glued form with a real value still works, and the spaced form still skips to its value
  // (a bare word is one token — the same contract as `--pm-force "reason with spaces"` vs a quote).
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force=glued` }), 'glued');
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force  two` }), 'two');
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force "two words"` }), 'two words');

  // decision: bypass only for PM + non-empty reason; notPm tags a non-PM that carries the flag.
  assert.equal(pmForce.decision('Bash', { command: twoCalls('go') }, { FLEET_ADDRESS: PM }).bypass, true);
  assert.equal(pmForce.decision('Bash', { command: twoCalls('go') }, { FLEET_ADDRESS: WORKER }).notPm, true);
  assert.equal(pmForce.decision('Bash', { command: twoCalls('go') }, { FLEET_ADDRESS: WORKER }).bypass, false);
  assert.equal(pmForce.decision('Bash', { command: twoCalls() }, { FLEET_ADDRESS: PM }).bypass, false);

  // audit: one JSON line at ${AUTOPILOT_HOME}/state/pm-force-audit.jsonl.
  const file = pmForce.audit({ actor: 'pm--claude', op: 'Bash', bypassed: ['pm-terminal-call-guard'], reason: 'r' }, { AUTOPILOT_HOME: home, FLEET_ADDRESS: PM });
  assert.equal(file, pmForce.auditFile({ AUTOPILOT_HOME: home }));
  const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.deepEqual(row.bypassed, ['pm-terminal-call-guard']);
  assert.equal(row.reason, 'r');
  assert.equal(row.actor, 'pm--claude');
  assert.equal(row.op, 'Bash');
  assert.ok(row.at);
});

test('PM seat with a reason passes a blocked accept and writes one audit line', () => {
  withHome('pm-force-accept-', (home) => {
    const r = runGuard({ command: twoCalls('operator override'), seat: PM, home });
    assert.equal(r.status, 0, `expected allow (exit 0), got ${r.status}: ${r.stderr}`);
    const lines = auditLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.deepEqual(lines[0].bypassed, ['pm-terminal-call-guard']);
    assert.equal(lines[0].reason, 'operator override');
    assert.equal(lines[0].actor, 'pm--claude');
  });
});

test('a non-PM seat with the same flag is still blocked and tagged pm_force_not_pm', () => {
  withHome('pm-force-notpm-', (home) => {
    const r = runGuard({ command: twoCalls('operator override'), seat: WORKER, home });
    assert.equal(r.status, 2, `expected block (exit 2), got ${r.status}`);
    assert.match(r.stderr, /pm_force_not_pm/);
    assert.equal(auditLines(home).length, 0, 'no audit line for a non-PM');
  });
});

test('PM seat without a reason is still blocked', () => {
  withHome('pm-force-noreason-', (home) => {
    const r = runGuard({ command: twoCalls(), seat: PM, home });
    assert.equal(r.status, 2, `expected block (exit 2), got ${r.status}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /pm_force_not_pm/);
    assert.equal(auditLines(home).length, 0);
  });
});

// Review fix ② (agy round 1): the force reason must ride on the CURRENT turn only. Red before the
// fix: forceCallFromTranscript scanned the whole tail without stopping at the turn's real user
// boundary, so turn 1's --pm-force disarmed pm-intake-b on every later turn and wrote a bogus
// audit line with the stale reason.
test('pm-intake-b: a force from an earlier turn does not disarm a later turn', () => {
  withHome('pm-force-stale-', (home) => {
    const tp = staleForceTranscript(home);
    // Baseline: with no force anywhere in the tail, the same reply blocks (the hook is armed).
    const plain = path.join(home, 'plain.jsonl');
    // Negative control: reverting pm-intake-b's userIdx boundary fix fails only the stale-force
    // assertion below; this force-free baseline still blocks.
    fs.writeFileSync(plain, fs.readFileSync(tp, 'utf8').replace(' --pm-force \\"old reason\\"', ''));
    const base = runIntakeB({ transcriptPath: plain, seat: PM, home });
    assert.equal(JSON.parse(base.stdout).decision, 'block', `baseline must block, got ${base.stdout}`);
    // With the stale earlier-turn force present, the current turn must STILL block: no bypass.
    const r = runIntakeB({ transcriptPath: tp, seat: PM, home });
    assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block', `expected block, got ${r.stdout}`);
    assert.equal(auditLines(home).length, 0, `no audit line for a stale force, got ${JSON.stringify(auditLines(home))}`);
    assert.doesNotMatch(r.stderr, /pm-force 放行/);
  });
});

test('pm-intake-b: a force on the current turn passes the block and writes one audit line', () => {
  withHome('pm-force-current-', (home) => {
    // Same transcript, but the force rides on the current turn's assistant message: bypass applies.
    const p = path.join(home, 'current.jsonl');
    const lines = [
      { type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'turn1 ask' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'turn1 done' }] } },
      { type: 'user', timestamp: '2026-12-01T10:05:00.000Z', message: { role: 'user', content: 'turn2 ask' } },
      { type: 'assistant', message: { role: 'assistant', content: [
        { type: 'tool_use', name: 'Bash', input: { command: 'ls --pm-force "current turn reason"' } },
        { type: 'text', text: '建議改用目錄打包。選項 A) 打包 B) vzdump' },
      ] } },
    ];
    fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const r = runIntakeB({ transcriptPath: p, seat: PM, home });
    assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, '', `expected bypass (no block JSON), got ${r.stdout}`);
    assert.match(r.stderr, /pm-force 放行/);
    const linesAudit = auditLines(home);
    assert.equal(linesAudit.length, 1, `expected one audit line, got ${JSON.stringify(linesAudit)}`);
    assert.deepEqual(linesAudit[0].bypassed, ['pm-intake-b']);
    assert.equal(linesAudit[0].reason, 'current turn reason');
  });
});

test('fleet-send-work-order-guard: first-line binding (appended scope)', () => {
  const guard = require(path.join(HOOKS, 'fleet-send-work-order-guard.js'));
  const call = (content) => guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/hostC/gpu-lead--claude', content },
  }, {});

  // A 26-char task id on the first line is already bound: no [no-task: …] needed.
  assert.equal(call(`${ID26}\n請回報 run id`), null);
  // A first-line [no-task: 理由] marker binds a message that has no task id.
  assert.equal(call('[no-task: 純裁示]\n請回報 run id'), null);
  // Neither a first-line id nor a first-line [no-task: …]: still a work order, so it is blocked.
  const blocked = call('請回報 run id');
  assert.equal(blocked.hookSpecificOutput.permissionDecision, 'deny');
});

// Review fix ③ (agy round 1): the first-line marker needs a non-empty reason AND a closing bracket.
// Red before the pattern fix: `[no-task:]`, `[no-task:   ]` and an unclosed `[no-task: x` all matched
// \S (the `]` itself, or any non-space) and let an empty-reason marker bypass the work-order guard.
test('fleet-send-work-order-guard: an empty or unclosed [no-task marker does not bind', () => {
  const guard = require(path.join(HOOKS, 'fleet-send-work-order-guard.js'));
  const decisionOf = (content) => {
    const r = guard.decide({
      tool_name: 'mcp__fleet__send',
      tool_input: { to: 'ns/hostC/gpu-lead--claude', content },
    }, {});
    return r && r.hookSpecificOutput ? r.hookSpecificOutput.permissionDecision : 'allow';
  };
  assert.equal(decisionOf('[no-task:]\n請回報 run id'), 'deny', 'empty marker [no-task:] must not bind');
  assert.equal(decisionOf('[no-task:   ]\n請回報 run id'), 'deny', 'whitespace-only marker must not bind');
  assert.equal(decisionOf('[no-task: x\n請回報 run id'), 'deny', 'unclosed marker must not bind');
  // A marker with a real reason and a closing bracket still binds.
  assert.equal(decisionOf('[no-task: 純裁示]\n請回報 run id'), 'allow');
});
