'use strict';
// pm-force (autopilot side, fleet slice H counterpart): the cases that need a multi-turn
// transcript (the cross-turn force boundary of the pm-intake-b Stop gate).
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

