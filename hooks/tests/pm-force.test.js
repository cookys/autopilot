'use strict';
// pm-force (autopilot side, fleet slice H counterpart): the cases that need a multi-turn
// transcript (the cross-turn force boundary of the pm-intake-b Stop gate) plus the
// fleet-send-work-order-guard first-line binding cases from the appended scope.
//
// The one-case-per-hook bypass coverage, the reason rules (one line, <= 300 chars), the audit
// field shape and the red-line negative cases live in hooks/lib/pm-force.test.js.
//
// Fleet-Task 01M9REQBEPA0D22J8S571AVPSF.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HOOKS = path.join(ROOT, 'hooks');

const PM = 'ns/pm/pm--claude';
const ID26 = '01M7RSNEWJ85N4906CNC4Z3QFX'; // valid Crockford base32, 26 chars

// Run the real pm-intake-b Stop hook as a child with a throwaway HOME. The audit (when there is
// one) lands in the sandboxed live dir (AUTOPILOT_LIVE_DIR); FLEET_ADDRESS/AUTOPILOT_FLEET_ADDRESS
// are always set so the seat resolver never falls back to a whoami spawn and a parent-environment
// seat can never leak in.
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
    AUTOPILOT_CONFIG_FILE: path.join(home, 'no-such-config.json'),
    AUTOPILOT_LIVE_DIR: path.join(home, 'live'),
    XDG_STATE_HOME: path.join(home, 'xdg-state'),
    FLEET_ADDRESS: seat,
    AUTOPILOT_FLEET_ADDRESS: seat,
    PM_INTAKE_LOG: path.join(home, 'intake.jsonl'),
    PM_HOST_DENY_FILE: path.join(home, 'no-deny.txt'),
    AUTOPILOT_HOOK_LOG: 'off',
  };
  return spawnSync(process.execPath, [path.join(HOOKS, 'pm-intake-b.js')], { input: stdin, encoding: 'utf8', timeout: 30000, env });
}

// A two-turn transcript: turn 1's assistant carries a Bash tool_use with `--force --reason "old reason"`,
// turn 2 (the current turn) is a plain advice reply with no force anywhere. The turn boundary is
// the real user entry at the head of turn 2.
function staleForceTranscript(home) {
  const p = path.join(home, 'stale.jsonl');
  const lines = [
    { type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'turn1 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls --force --reason "old reason"' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'turn1 done' }] } },
    { type: 'user', timestamp: '2026-12-01T10:05:00.000Z', message: { role: 'user', content: 'turn2 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '建議改用目錄打包。選項 A) 打包 B) vzdump' }] } },
  ];
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

function auditLines(home) {
  const file = path.join(home, 'live', 'pm-force-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

// A writable scratch base: os.tmpdir() honours TMPDIR, but a stripped environment (env -u TMPDIR)
// can leave it on a read-only /tmp (EROFS). Probe once; on failure fall back to the repo root
// (always writable here). Every scratch dir is removed in the caller's finally, so nothing is
// left behind and no real config dir is ever touched.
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

function withScratch(name, fn) {
  const home = mkScratch(name);
  try {
    return fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// Review fix ② (agy round 1): the force reason must ride on the CURRENT turn only. Red before the
// fix: forceCallFromTranscript scanned the whole tail without stopping at the turn's real user
// boundary, so turn 1's --force --reason disarmed pm-intake-b on every later turn and wrote a bogus
// audit line with the stale reason.
test('pm-intake-b: a force from an earlier turn does not disarm a later turn', () => {
  withScratch('pm-force-stale-', (home) => {
    const tp = staleForceTranscript(home);
    // Baseline: with no force anywhere in the tail, the same reply blocks (the hook is armed).
    const plain = path.join(home, 'plain.jsonl');
    // Negative control: reverting pm-intake-b's userIdx boundary fix fails only the stale-force
    // assertion below; this force-free baseline still blocks.
    fs.writeFileSync(plain, fs.readFileSync(tp, 'utf8').replace(' --force --reason \\"old reason\\"', ''));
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
