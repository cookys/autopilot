'use strict';
// secret-print deny tally (Fleet-Task: 01MB24ZPWX4PSE9NCWVSR492HG).
// depth0-delegate-gate.js now calls recordDeny + recordDenyCommand (hooks/lib/gate-mode.js) when the
// secret-print rule denies, so denies can be tallied. These black-box tests spawn the real hook with
// AUTOPILOT_GATE_DENY_LOG pointed at a temp file; every string is fake and HOME/config are temp, so no
// real home config is read. Run: node --test hooks/tests/secret-print-deny-log.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'depth0-delegate-gate.js');
const SEAT = 'd0-denylog-seat';

// Every temp dir this file makes is removed when the test process exits (also after failed asserts).
const madeDirs = [];
process.on('exit', () => {
  for (const d of madeDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
});
function mkTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  madeDirs.push(d);
  return d;
}

const REGISTRY_HEADER = 'id\towner_repo\tincident\tadded_at\texpires\tenabled\thard_exempt\trepo\tkind\tsource';
// A fake registry dir; the three rule categories are active (enabled, hard_exempt so never expired).
function registryDir() {
  const dir = mkTmp('d0-denylog-reg-');
  const rows = ['depth0-secret-print', 'depth0-tmux-server', 'depth0-recursive-delete'].map((id) =>
    [id, 'autopilot', '無', '2026-12-01', '2099-01-01', '1', '1', 'autopilot', 'hook', 'hooks/depth0-delegate-gate.js'].join('\t'));
  fs.writeFileSync(path.join(dir, 'gates-registry.tsv'), [REGISTRY_HEADER, ...rows].join('\n') + '\n');
  return dir;
}

// Temp HOME + nonexistent config + live dir + active registry + deny log off the real state dir.
// The seat env is fixed so the recorded seat field is deterministic.
function baseEnv(overrides = {}) {
  const home = mkTmp('d0-denylog-home-');
  return {
    HOME: home,
    AUTOPILOT_CONFIG_FILE: path.join(home, '.autopilot', 'config.json'),
    AUTOPILOT_LIVE_DIR: mkTmp('d0-denylog-live-'),
    XDG_STATE_HOME: path.join(home, 'state'),
    AUTOPILOT_GATE_REGISTRY_DIR: registryDir(),
    AUTOPILOT_HOOK_LOG: 'off',
    FLEET_SEAT: SEAT,
    AUTOPILOT_FLEET_ADDRESS: '',
    FLEET_ADDRESS: '',
    ...overrides,
  };
}

function runHook(stdinObj, env) {
  return spawnSync('node', [HOOK], {
    input: typeof stdinObj === 'string' ? stdinObj : JSON.stringify(stdinObj),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function payload(tool, extra = {}) {
  return { tool_name: tool, session_id: 'd0-denylog-session', hook_event_name: 'PreToolUse', tool_input: {}, ...extra };
}
function bashPayload(cmd, extra = {}) {
  return payload('Bash', { tool_input: { command: cmd }, ...extra });
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function readDenyCommandRows(dir) {
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const name of fs.readdirSync(dir)) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
    rows.push(...readJsonl(path.join(dir, name)));
  }
  return rows;
}
// Concatenate every file under dir (recursive) so we can assert a string is nowhere in the record folder.
function readFolderText(dir) {
  let text = '';
  if (!fs.existsSync(dir)) return text;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const p = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(p);
      else if (entry.isFile()) text += fs.readFileSync(p, 'utf8') + '\n';
    }
  }
  return text;
}

test('secret-print deny adds one row to gate-deny.jsonl and one to gate-deny-commands', () => {
  const base = mkTmp('d0-denylog-basic-');
  const denyDir = path.join(base, 'deny');
  const cwd = '/work/secret-proj';
  const env = baseEnv({ AUTOPILOT_GATE_DENY_LOG: path.join(denyDir, 'gate-deny.jsonl') });
  const r = runHook(bashPayload('cat /tmp/x/.env', { cwd }), env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"permissionDecision":"deny"/);
  const denyRows = readJsonl(path.join(denyDir, 'gate-deny.jsonl'));
  assert.equal(denyRows.length, 1);
  assert.equal(denyRows[0].gate, 'secret-print');
  assert.equal(denyRows[0].rule, 'secret-print');
  assert.equal(denyRows[0].seat, SEAT);
  const cmdRows = readDenyCommandRows(path.join(denyDir, 'gate-deny-commands'));
  assert.equal(cmdRows.length, 1);
  const row = cmdRows[0];
  assert.equal(row.gate, 'secret-print');
  assert.equal(row.rule, 'secret-print');
  assert.equal(row.seat, SEAT);
  assert.equal(row.tool, 'Bash');
  assert.equal(row.cwd, cwd);
  assert.equal(row.command, 'cat /tmp/x/.env');
});

test('secret-print deny masks a fake key; the original is nowhere in the record folder', () => {
  const base = mkTmp('d0-denylog-mask-');
  const denyDir = path.join(base, 'deny');
  const env = baseEnv({ AUTOPILOT_GATE_DENY_LOG: path.join(denyDir, 'gate-deny.jsonl') });
  // Assembled, never a real credential: sk- + 28 chars matches the redaction pattern.
  const fakeKey = 'sk-' + 'FAKEKEY'.repeat(4);
  const r = runHook(bashPayload(`cat /tmp/x/.env # ${fakeKey}`), env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"permissionDecision":"deny"/);
  const rows = readDenyCommandRows(path.join(denyDir, 'gate-deny-commands'));
  assert.equal(rows.length, 1);
  assert.ok(!rows[0].command.includes(fakeKey), 'fake key must be masked in the stored command');
  assert.match(rows[0].command, /REDACTED/);
  assert.ok(!readFolderText(denyDir).includes(fakeKey), 'fake key leaked into the record folder');
});

test('an allowed command writes no deny rows', () => {
  const base = mkTmp('d0-denylog-allow-');
  const denyDir = path.join(base, 'deny');
  const env = baseEnv({ AUTOPILOT_GATE_DENY_LOG: path.join(denyDir, 'gate-deny.jsonl') });
  const r = runHook(bashPayload('echo hello'), env);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /"permissionDecision":"deny"/);
  assert.equal(fs.existsSync(path.join(denyDir, 'gate-deny.jsonl')), false);
  assert.equal(fs.existsSync(path.join(denyDir, 'gate-deny-commands')), false);
});

test('a deny from another rule writes no secret-print row', () => {
  const base = mkTmp('d0-denylog-other-');
  const denyDir = path.join(base, 'deny');
  const env = baseEnv({ AUTOPILOT_GATE_DENY_LOG: path.join(denyDir, 'gate-deny.jsonl') });
  // rm -rf "$D" is denied by the rm-var-target rule, not secret-print.
  const r = runHook(bashPayload('rm -rf "$D"'), env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"permissionDecision":"deny"/); // denied, but by another rule
  const denyRows = readJsonl(path.join(denyDir, 'gate-deny.jsonl'));
  assert.ok(!denyRows.some((x) => x.gate === 'secret-print'), 'no secret-print row for a non-secret-print deny');
  const cmdRows = readDenyCommandRows(path.join(denyDir, 'gate-deny-commands'));
  assert.ok(!cmdRows.some((x) => x.gate === 'secret-print'), 'no secret-print command row for a non-secret-print deny');
});

test('unwritable deny-log location: verdict and deny message are identical to a normal run', () => {
  const base = mkTmp('d0-denylog-nowrite-');
  const cmd = 'cat /tmp/x/.env';
  const okEnv = baseEnv({ AUTOPILOT_GATE_DENY_LOG: path.join(base, 'deny-ok', 'gate-deny.jsonl') });
  const normal = runHook(bashPayload(cmd), okEnv);
  assert.match(normal.stdout, /"permissionDecision":"deny"/);
  // The normal run really wrote a row, so the only variable in the comparison is writability.
  assert.equal(readJsonl(path.join(base, 'deny-ok', 'gate-deny.jsonl')).length, 1);
  // Unwritable: the parent of the deny-log path is a regular file, so mkdir fails.
  const blocker = path.join(base, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const badEnv = baseEnv({ AUTOPILOT_GATE_DENY_LOG: path.join(blocker, 'gate-deny.jsonl') });
  const blocked = runHook(bashPayload(cmd), badEnv);
  assert.equal(blocked.status, 0, blocked.stderr);
  const nj = JSON.parse(normal.stdout);
  const bj = JSON.parse(blocked.stdout);
  assert.equal(bj.hookSpecificOutput.permissionDecision, nj.hookSpecificOutput.permissionDecision);
  assert.equal(bj.hookSpecificOutput.permissionDecisionReason, nj.hookSpecificOutput.permissionDecisionReason);
});