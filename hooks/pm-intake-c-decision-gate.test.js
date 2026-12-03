'use strict';
/**
 * PM decision-gate wiring in pm-intake-c (call-site only).
 * Run: node --test hooks/pm-intake-c-decision-gate.test.js
 *
 * The stub gate is the only judge. These tests check that MCP and Bash normalize
 * to the same meta, and that a non-static body is logged and not blocked.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, 'pm-intake-c.js');
const FIXTURE = path.join(__dirname, 'fixtures/pm-intake/constraints.md');
const PM = 'ns/courier/pm--claude';
const OTHER = 'ns/courier/fleet--claude';
const TEXT = 'status [ref:abc] [evidence:ev1] [disposition:hold]';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pm-gate-'));
}

function writeExe(file, body) {
  fs.writeFileSync(file, body, { mode: 0o755 });
}

function gateScript(home) {
  const file = path.join(home, 'decision_gate.py');
  writeExe(file, `#!/usr/bin/env python3
import json, os, sys
log = os.environ.get('GATE_LOG')
rec = {'argv': sys.argv[1:], 'stdin': sys.stdin.read()}
if log:
    with open(log, 'a', encoding='utf-8') as fh:
        fh.write(json.dumps(rec) + '\\n')
err = os.environ.get('GATE_STDERR') or ''
if err:
    sys.stderr.write(err)
sys.exit(int(os.environ.get('GATE_EXIT') or '0'))
`);
  return file;
}

function fleetBin(home, messages) {
  const file = path.join(home, 'fleet');
  const body = JSON.stringify({ messages });
  writeExe(file, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(process.env.FLEET_CALLS, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'recent' && process.argv[3] === '--json') {
  process.stdout.write(${JSON.stringify(body)});
  process.exit(0);
}
process.stderr.write('unexpected');
process.exit(9);
`);
  return file;
}

function shellSingle(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function run(home, payload, extra) {
  const env = {
    ...process.env,
    HOME: home,
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    FLEET_ADDRESS: PM,
    AUTOPILOT_FLEET_ADDRESS: PM,
    PM_CONSTRAINTS_FILE: '',
    PM_PLAN_REPO: '',
    PM_ANSWER_LOOKUP_BIN: '',
    PM_INTAKE_BIN: '',
    PM_DECISION_GATE: '',
    PM_DECISION_OPS_LOG: '',
    PM_FLEET_BIN: '',
    PM_UNRESOLVED_BODY_LOG: path.join(home, 'unresolved.jsonl'),
    GATE_LOG: path.join(home, 'gate.jsonl'),
    GATE_EXIT: '0',
    GATE_STDERR: '',
    FLEET_CALLS: path.join(home, 'fleet-calls.jsonl'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra,
  };
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 20000,
    env,
  });
}

function gateRows(home) {
  const file = path.join(home, 'gate.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function metaOf(row) {
  const i = row.argv.indexOf('--meta');
  return JSON.parse(row.argv[i + 1]);
}

function sendPayload(content, to, fyi) {
  return {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-1',
    tool_name: 'mcp__fleet__send',
    tool_input: { to, content, fyi: fyi === true },
  };
}

test('MCP send and static Bash send give the same meta and the same reject', () => {
  const home = tmp();
  const script = gateScript(home);
  const ops = path.join(home, 'ops.log');
  fleetBin(home, []);
  const extra = {
    PM_DECISION_GATE: script,
    PM_FLEET_BIN: path.join(home, 'fleet'),
    PM_DECISION_OPS_LOG: ops,
    GATE_EXIT: '3',
    GATE_STDERR: 'rejected by gate\n',
  };
  const mcp = run(home, sendPayload(TEXT, 'ns/c/m', false), extra);
  const bash = run(home, {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-1',
    tool_name: 'Bash',
    tool_input: { command: `fleet send ns/c/m ${shellSingle(TEXT)}` },
  }, extra);
  for (const r of [mcp, bash]) {
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(out.hookSpecificOutput.permissionDecisionReason, 'rejected by gate');
  }
  const rows = gateRows(home);
  assert.equal(rows.length, 2);
  assert.deepEqual(metaOf(rows[0]), metaOf(rows[1]));
  assert.equal(rows[0].stdin, TEXT);
  assert.equal(metaOf(rows[0]).tool, 'send');
  assert.equal(metaOf(rows[0]).to, 'ns/c/m');
  assert.equal(metaOf(rows[0]).fyi, false);
  assert.equal(metaOf(rows[0]).ref, 'abc');
  assert.equal(metaOf(rows[0]).evidence, 'ev1');
  assert.equal(metaOf(rows[0]).disposition, 'hold');
  assert.ok(rows[0].argv.includes('--ops-log'));
  assert.ok(rows[0].argv.includes(ops));
  assert.ok(rows[0].argv.includes('--ref'));
  assert.ok(rows[0].argv.includes('abc'));
});

test('negative control: a different address is not the same meta', () => {
  const home = tmp();
  const script = gateScript(home);
  const extra = { PM_DECISION_GATE: script, GATE_EXIT: '0' };
  run(home, sendPayload(TEXT, 'ns/c/m', false), extra);
  run(home, sendPayload(TEXT, 'ns/c/other', false), extra);
  const rows = gateRows(home);
  assert.notEqual(metaOf(rows[0]).to, metaOf(rows[1]).to);
  assert.equal(rows[0].stdin, rows[1].stdin);
});

test('non-static Bash logs unresolved_body and is not blocked', () => {
  const home = tmp();
  const script = gateScript(home);
  const command = 'fleet send ns/c/m "$BODY"';
  const r = run(home, {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-1',
    tool_name: 'Bash',
    tool_input: { command },
  }, { PM_DECISION_GATE: script, GATE_EXIT: '3', GATE_STDERR: 'rejected by gate\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(gateRows(home).length, 0);
  const lines = fs.readFileSync(path.join(home, 'unresolved.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]);
  assert.equal(row.event, 'unresolved_body');
  assert.equal(row.session_id, 'sess-1');
  assert.equal(row.tool, 'send');
  assert.equal(row.to, 'ns/c/m');
  assert.equal(row.command_sha256, crypto.createHash('sha256').update(command).digest('hex'));
  assert.equal(JSON.stringify(row).includes('$BODY'), false);
  assert.equal(JSON.stringify(row).includes('fleet send'), false);
});

test('negative control: the same text, written statically, is rejected', () => {
  const home = tmp();
  const script = gateScript(home);
  const r = run(home, {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-1',
    tool_name: 'Bash',
    tool_input: { command: `fleet send ns/c/m ${shellSingle(TEXT)}` },
  }, { PM_DECISION_GATE: script, GATE_EXIT: '3', GATE_STDERR: 'rejected by gate\n' });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(fs.existsSync(path.join(home, 'unresolved.jsonl')), false);
  assert.equal(gateRows(home).length, 1);
});

test('PM_DECISION_GATE unset leaves the hook unchanged', () => {
  const home = tmp();
  const script = gateScript(home);
  const ruling = {
    hook_event_name: 'PreToolUse',
    tool_name: 'mcp__fleet__reply',
    tool_input: { text: 'tag: ruling\n搬遷改用 vzdump 整機備份', message_id: 'm-none' },
  };
  const blocked = run(home, ruling, {
    PM_DECISION_GATE: '',
    PM_CONSTRAINTS_FILE: FIXTURE,
  });
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.equal(JSON.parse(blocked.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(JSON.parse(blocked.stdout).hookSpecificOutput.permissionDecisionReason, /C-16c69c54-f2|vzdump|約束/);
  assert.equal(gateRows(home).length, 0);
  const quiet = run(home, sendPayload('hello from send', 'ns/c/m', false), { PM_DECISION_GATE: '' });
  assert.equal(quiet.stdout, '');
  assert.equal(gateRows(home).length, 0);
});

test('negative control: the same send is rejected once the gate is set', () => {
  const home = tmp();
  const script = gateScript(home);
  const r = run(home, sendPayload('hello from send', 'ns/c/m', false), {
    PM_DECISION_GATE: script,
    GATE_EXIT: '3',
    GATE_STDERR: 'rejected by gate\n',
  });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, 'rejected by gate');
  assert.equal(gateRows(home).length, 1);
});

test('reply to is the sender from fleet recent --json', () => {
  const home = tmp();
  const script = gateScript(home);
  fleetBin(home, [{ message_id: 'm1', from: 'ns/courier/alice' }]);
  const extra = {
    PM_DECISION_GATE: script,
    PM_FLEET_BIN: path.join(home, 'fleet'),
    GATE_EXIT: '0',
  };
  const mcp = run(home, {
    hook_event_name: 'PreToolUse',
    tool_name: 'mcp__fleet__reply',
    tool_input: { message_id: 'm1', content: TEXT, fyi: false },
  }, extra);
  const bash = run(home, {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: `fleet reply m1 ${shellSingle(TEXT)}` },
  }, extra);
  assert.equal(mcp.stdout, '', mcp.stderr);
  assert.equal(bash.stdout, '', bash.stderr);
  const rows = gateRows(home);
  assert.equal(rows.length, 2);
  assert.equal(metaOf(rows[0]).tool, 'reply');
  assert.equal(metaOf(rows[0]).to, 'ns/courier/alice');
  assert.deepEqual(metaOf(rows[0]), metaOf(rows[1]));
});

test('negative control: an unknown reply id sets to null and still calls the gate', () => {
  const home = tmp();
  const script = gateScript(home);
  fleetBin(home, [{ message_id: 'm1', from: 'ns/courier/alice' }]);
  run(home, {
    hook_event_name: 'PreToolUse',
    tool_name: 'mcp__fleet__reply',
    tool_input: { message_id: 'missing', content: 'ping' },
  }, { PM_DECISION_GATE: script, PM_FLEET_BIN: path.join(home, 'fleet'), GATE_EXIT: '0' });
  assert.equal(metaOf(gateRows(home)[0]).to, null);
});

test('a quoted mention of fleet send in grep is not a send', () => {
  const home = tmp();
  const script = gateScript(home);
  const r = run(home, {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-1',
    tool_name: 'Bash',
    tool_input: { command: "grep -n 'fleet send ns/c/m hello' notes.txt" },
  }, { PM_DECISION_GATE: script, GATE_EXIT: '3', GATE_STDERR: 'rejected by gate\n' });
  assert.equal(r.stdout, '');
  assert.equal(gateRows(home).length, 0);
  assert.equal(fs.existsSync(path.join(home, 'unresolved.jsonl')), false);
});

test('negative control: an actual fleet send in that shell is a send', () => {
  const home = tmp();
  const script = gateScript(home);
  const r = run(home, {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: "grep -n 'fleet send ns/c/m hello' notes.txt && fleet send ns/c/m hello" },
  }, { PM_DECISION_GATE: script, GATE_EXIT: '3', GATE_STDERR: 'rejected by gate\n' });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const rows = gateRows(home);
  assert.equal(rows.length, 1);
  assert.equal(metaOf(rows[0]).content, 'hello');
  assert.equal(metaOf(rows[0]).to, 'ns/c/m');
});

test('gate exit 0 continues into the existing constraint check; send is not a constraint trigger', () => {
  const home = tmp();
  const script = gateScript(home);
  const reply = run(home, {
    hook_event_name: 'PreToolUse',
    tool_name: 'mcp__fleet__reply',
    tool_input: { text: 'tag: ruling\n搬遷改用 vzdump 整機備份', message_id: 'm1' },
  }, {
    PM_DECISION_GATE: script,
    PM_CONSTRAINTS_FILE: FIXTURE,
    PM_FLEET_BIN: fleetBin(home, [{ message_id: 'm1', from: 'ns/courier/alice' }]),
    GATE_EXIT: '0',
  });
  assert.equal(JSON.parse(reply.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(JSON.parse(reply.stdout).hookSpecificOutput.permissionDecisionReason, /vzdump/);
  const send = run(home, {
    hook_event_name: 'PreToolUse',
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/c/m', content: 'tag: ruling\n搬遷改用 vzdump 整機備份' },
  }, { PM_DECISION_GATE: script, PM_CONSTRAINTS_FILE: FIXTURE, GATE_EXIT: '0' });
  assert.equal(send.stdout, '', send.stderr);
});

test('negative control: a non-PM seat does not call the gate', () => {
  const home = tmp();
  const script = gateScript(home);
  const r = run(home, sendPayload(TEXT, 'ns/c/m', false), {
    FLEET_ADDRESS: OTHER,
    AUTOPILOT_FLEET_ADDRESS: OTHER,
    PM_DECISION_GATE: script,
    GATE_EXIT: '3',
    GATE_STDERR: 'rejected by gate\n',
  });
  assert.equal(r.stdout, '');
  assert.equal(gateRows(home).length, 0);
});

test('missing script and a non-0/3 exit fail open with one stderr line', () => {
  const home = tmp();
  const missing = run(home, sendPayload('hello', 'ns/c/m', false), {
    PM_DECISION_GATE: path.join(home, 'no-such-gate.py'),
  });
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /^pm-intake-c: fail-open: decision gate missing:.*\n$/);
  const other = run(home, sendPayload('hello', 'ns/c/m', false), {
    PM_DECISION_GATE: gateScript(home),
    GATE_EXIT: '4',
    GATE_STDERR: 'boom\n',
  });
  assert.equal(other.stdout, '');
  assert.match(other.stderr, /^pm-intake-c: fail-open: decision gate exit 4\n$/);
});

test('negative control: exit 3 is a deny, not a fail-open', () => {
  const home = tmp();
  const r = run(home, sendPayload('hello', 'ns/c/m', false), {
    PM_DECISION_GATE: gateScript(home),
    GATE_EXIT: '3',
    GATE_STDERR: 'no\n',
  });
  assert.equal(r.stderr, '');
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('several static sends joined by && are each gated', () => {
  const home = tmp();
  run(home, {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'fleet send a one && fleet send b two' },
  }, { PM_DECISION_GATE: gateScript(home), GATE_EXIT: '0' });
  const rows = gateRows(home);
  assert.equal(rows.length, 2);
  assert.equal(metaOf(rows[0]).to, 'a');
  assert.equal(metaOf(rows[0]).content, 'one');
  assert.equal(metaOf(rows[1]).to, 'b');
  assert.equal(metaOf(rows[1]).content, 'two');
});

function bashGate(command, extra) {
  const home = tmp();
  const r = run(home, {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-1',
    tool_name: 'Bash',
    tool_input: { command },
  }, { PM_DECISION_GATE: gateScript(home), GATE_EXIT: '0', ...extra });
  return { home, r, rows: gateRows(home) };
}

test('grouping, substitution and then/do/else are real sends', () => {
  const statics = [
    '(fleet send a/b/c go)',
    '{ fleet send a/b/c go; }',
    'echo "$(fleet send a/b/c go)"',
    'x=$(fleet send a/b/c go)',
    'echo `fleet send a/b/c go`',
    'if true; then fleet send a/b/c go; fi',
    'while true; do fleet send a/b/c go; done',
    'if false; then :; else fleet send a/b/c go; fi',
  ];
  for (const command of statics) {
    const { home, rows } = bashGate(command);
    assert.equal(rows.length, 1, command);
    assert.equal(metaOf(rows[0]).to, 'a/b/c', command);
    assert.equal(metaOf(rows[0]).content, 'go', command);
    assert.equal(fs.existsSync(path.join(home, 'unresolved.jsonl')), false, command);
  }
  const command = '(fleet send a/b/c "$BODY")';
  const { home, r, rows } = bashGate(command, { GATE_EXIT: '3', GATE_STDERR: 'rejected by gate\n' });
  assert.equal(r.stdout, '', command);
  assert.equal(rows.length, 0, command);
  const line = fs.readFileSync(path.join(home, 'unresolved.jsonl'), 'utf8').trim();
  const row = JSON.parse(line);
  assert.equal(row.event, 'unresolved_body');
  assert.equal(row.tool, 'send');
  assert.equal(row.to, 'a/b/c');
});

test('reserved prefixes and dynamic assignments still gate the static send', () => {
  const statics = [
    "if fleet send a/b/c 'hello'; then :; fi",
    "! fleet send a/b/c 'hello'",
    "while fleet send a/b/c 'hello'; do :; done",
    "until fleet send a/b/c 'hello'; do :; done",
    "if false; then :; elif fleet send a/b/c 'hello'; then :; fi",
    "time fleet send a/b/c 'hello'",
    "command fleet send a/b/c 'hello'",
    "X=$(date) fleet send a/b/c 'hello'",
  ];
  for (const command of statics) {
    const { home, rows } = bashGate(command);
    assert.equal(rows.length, 1, command);
    assert.equal(metaOf(rows[0]).to, 'a/b/c', command);
    assert.equal(metaOf(rows[0]).content, 'hello', command);
    assert.equal(fs.existsSync(path.join(home, 'unresolved.jsonl')), false, command);
  }
});

test('a send after a heredoc stays a separate command', () => {
  const after = [
    'cat <<EOF\nx\nEOF\nfleet send a/b/c go',
    'cat <<EOF; fleet send a/b/c go\nx\nEOF',
    'cat <<EOF && fleet send a/b/c go\nx\nEOF',
  ];
  for (const command of after) {
    const { home, rows } = bashGate(command);
    assert.equal(rows.length, 1, command);
    assert.equal(metaOf(rows[0]).to, 'a/b/c', command);
    assert.equal(metaOf(rows[0]).content, 'go', command);
    assert.equal(fs.existsSync(path.join(home, 'unresolved.jsonl')), false, command);
  }

  const dashed = 'cat <<-EOF\n\tx\n\tEOF\nfleet send a/b/c \'hello\'';
  const dashedGate = bashGate(dashed);
  assert.equal(dashedGate.rows.length, 1, dashed);
  assert.equal(metaOf(dashedGate.rows[0]).to, 'a/b/c', dashed);
  assert.equal(metaOf(dashedGate.rows[0]).content, 'hello', dashed);
  assert.equal(fs.existsSync(path.join(dashedGate.home, 'unresolved.jsonl')), false, dashed);

  const plainTab = 'cat <<EOF\nx\n\tEOF\nfleet send a/b/c \'hello\'\nEOF';
  const plainTabGate = bashGate(plainTab, { GATE_EXIT: '3', GATE_STDERR: 'rejected by gate\n' });
  assert.equal(plainTabGate.r.stdout, '');
  assert.equal(plainTabGate.rows.length, 0, plainTab);
  assert.equal(fs.existsSync(path.join(plainTabGate.home, 'unresolved.jsonl')), false, plainTab);

  const fed = 'fleet send a/b/c <<EOF\ngo\nEOF';
  const eaten = bashGate(fed, { GATE_EXIT: '3', GATE_STDERR: 'rejected by gate\n' });
  assert.equal(eaten.r.stdout, '');
  assert.equal(eaten.rows.length, 0);
  const fedRow = JSON.parse(fs.readFileSync(path.join(eaten.home, 'unresolved.jsonl'), 'utf8').trim());
  assert.equal(fedRow.event, 'unresolved_body');
  assert.equal(fedRow.tool, 'send');
  assert.equal(fedRow.to, 'a/b/c');
});

test('output redirections are not message words', () => {
  const commands = [
    "fleet send a/b/c 'go' > /tmp/out",
    "fleet send a/b/c 'go' >> /tmp/out",
    "fleet send a/b/c 'go' 2>&1",
    "fleet send a/b/c 'go' 2>/dev/null",
    "fleet send a/b/c 'go' &>f",
  ];
  for (const command of commands) {
    const { home, rows } = bashGate(command);
    assert.equal(rows.length, 1, command);
    assert.equal(metaOf(rows[0]).to, 'a/b/c', command);
    assert.equal(metaOf(rows[0]).content, 'go', command);
    assert.equal(fs.existsSync(path.join(home, 'unresolved.jsonl')), false, command);
  }
});

test('negative control: a quoted mention in grep or echo single quotes is not a send', () => {
  const command = "grep -n 'fleet send a/b/c go' notes.txt; echo 'fleet send a/b/c go'; echo '(fleet send a/b/c go)'; echo '$(fleet send a/b/c go)'";
  const { home, r, rows } = bashGate(command, { GATE_EXIT: '3', GATE_STDERR: 'rejected by gate\n' });
  assert.equal(r.stdout, '');
  assert.equal(rows.length, 0);
  assert.equal(fs.existsSync(path.join(home, 'unresolved.jsonl')), false);
});

test('assignments and command prefixes in any order still reach the gate', () => {
  const statics = [
    "FOO=1 command fleet send a/b/c 'body'",
    "command -- fleet send a/b/c 'body'",
    "command FOO=1 fleet send a/b/c 'body'",
    "FOO=1 command -- fleet send a/b/c 'body'",
    "command -- FOO=1 fleet send a/b/c 'body'",
    "BAR=2 command -- FOO=1 fleet send a/b/c 'body'",
  ];
  for (const command of statics) {
    const { home, rows } = bashGate(command);
    assert.equal(rows.length, 1, command);
    assert.equal(metaOf(rows[0]).to, 'a/b/c', command);
    assert.equal(metaOf(rows[0]).content, 'body', command);
    assert.equal(fs.existsSync(path.join(home, 'unresolved.jsonl')), false, command);
  }
});

function assertUnresolvedMention(command) {
  const { home, r, rows } = bashGate(command, { GATE_EXIT: '3', GATE_STDERR: 'rejected by gate\n' });
  assert.equal(r.stdout, '', command);
  assert.equal(rows.length, 0, command);
  const raw = fs.readFileSync(path.join(home, 'unresolved.jsonl'), 'utf8').trim();
  const lines = raw.split('\n');
  assert.ok(lines.length >= 1, command);
  for (const line of lines) {
    const row = JSON.parse(line);
    assert.equal(row.event, 'unresolved_body', command);
    assert.ok(row.to === null || typeof row.to === 'string', command);
  }
}

test('unparsed process substitution logs unresolved_body and does not block', () => {
  assertUnresolvedMention("cat <(fleet send a/b/c 'body')");
});

test('unparsed parameter expansion logs unresolved_body and does not block', () => {
  assertUnresolvedMention("unset x; printf '%s' \"${x:-$(fleet send a/b/c 'body')}\"");
});

test('unquoted heredoc body with a command substitution logs unresolved_body', () => {
  assertUnresolvedMention("cat <<EOF\n$(fleet send a/b/c 'body')\nEOF");
  assertUnresolvedMention("cat <<EOF\n`fleet send a/b/c 'body'`\nEOF");
  assertUnresolvedMention("cat <<EOF\n$(fleet reply m1 'body')\nEOF");
});

test('negative control: a quoted heredoc with the same body logs nothing', () => {
  const command = "cat <<'EOF'\n$(fleet send a/b/c 'body')\n`fleet send a/b/c 'body'`\nEOF";
  const { home, r, rows } = bashGate(command, { GATE_EXIT: '3', GATE_STDERR: 'rejected by gate\n' });
  assert.equal(r.stdout, '');
  assert.equal(rows.length, 0);
  assert.equal(fs.existsSync(path.join(home, 'unresolved.jsonl')), false);
});
