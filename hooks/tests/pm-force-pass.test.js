'use strict';
// pm-force-pass (autopilot side, fleet decisions.toml alignment): the PM-seat note-based
// force-pass of the four guard hooks — the PM seat (per courier decisions.toml, closed strict
// subset: the two root-level keys `decision_pm_seat` / `decision_pm_legacy_seats` only,
// AUTOPILOT_PM_SEAT_CONFIG override, fail closed) plus a non-empty structured `note` field of
// an MCP tool call (a Bash command string NEVER supplies one) lets a blocked call through and
// appends ONE audit line to <fleet state dir>/pm-force-pass.jsonl:
// {at, seat, task_id, hook, rule, reason}. The audit task_id comes only from the call's own
// structured `task_id` / `message_id` field (full 26-char id), else null. Unwritable audit
// keeps the block (fail closed). Never bypassed even with note: tier-2 destructive ops,
// credentials/keys, ~/.claude, fleet approve (lib/pm-seat.js isNeverBypass).
//
// Fleet-Task 01M9REQBEPA0D22J8S571AVPSF.
//
// Cases: PM seat + structured note -> pass + one audit line (the audit subject is the
// structured id, a note carrying another task id does not change it); a PM seat Bash call with
// --note stays blocked in every one of the four hooks; non-PM seat + note -> blocked;
// decisions.toml absent -> blocked (fail closed); a decisions.toml outside the closed subset
// (a [table] section, a multi-line array, trailing garbage, an escape, a duplicate key) is not
// the PM; audit unwritable -> blocked; PM seat + note on a red-line rule -> never bypassed and
// claude-home-read-guard (a red-line guard that never calls pm-seat) still denies a PM seat
// reading the real ~/.claude with a note.
// Negative control: dropping the closed-subset checks (e.g. matching the two keys with a loose
// scan across the whole file) turns the [archive] / multi-line / garbage / duplicate cases red
// (the config becomes "the PM" where isPmSeat false is asserted); dropping the note-source or
// the structured-subject checks turns the pass and audit-subject assertions red (a block exit /
// deny JSON where exit 0 is asserted, or a note id in the audit row that must be null).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HOOKS = path.join(ROOT, 'hooks');
const pmSeat = require(path.join(HOOKS, 'lib', 'pm-seat.js'));

const PM = 'ns/pm/pm--claude';
const PM_LEGACY = 'ns/pm-old/pm--claude';
const WORKER = 'ns/host/worker--claude';
const ID26 = '01M7RSNEWJ85N4906CNC4Z3QFX'; // valid Crockford base32, 26 chars
const OTHER = '01M9REQBEPA0D22J8S571AVPSF'; // a second full id: note text, never the subject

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

// A writable scratch base (probe os.tmpdir(), fall back to the repo root on a read-only /tmp).
// Every scratch dir is removed in the caller's finally, so no real config dir is ever touched.
function scratchBase() {
  if (scratchBase.cached !== undefined) return scratchBase.cached;
  try {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-note-probe-'));
    fs.rmSync(probe, { recursive: true, force: true });
    scratchBase.cached = os.tmpdir();
  } catch {
    scratchBase.cached = ROOT;
  }
  return scratchBase.cached;
}

function mkScratch(prefix) {
  return fs.mkdtempSync(path.join(scratchBase(), prefix));
}

function rmScratch(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// Write the courier decisions file into a throwaway HOME: the default path
// <home>/.config/fleet/decisions.toml (the fleet courier's own config dir).
function writeDecisions(home, primary, legacy) {
  const dir = path.join(home, '.config', 'fleet');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [`decision_pm_seat = "${primary}"`];
  if (legacy && legacy.length) lines.push(`decision_pm_legacy_seats = [${legacy.map((s) => `"${s}"`).join(', ')}]`);
  fs.writeFileSync(path.join(dir, 'decisions.toml'), lines.join('\n') + '\n');
}

// Run a real guard hook as a child with a throwaway HOME. The note-pass audit lands in the
// sandboxed fleet state dir (AUTOPILOT_FLEET_STATE_DIR); FLEET_ADDRESS/AUTOPILOT_FLEET_ADDRESS
// are always set so the seat resolver never falls back to a whoami spawn and a parent
// environment seat can never leak in.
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
      AUTOPILOT_FLEET_STATE_DIR: path.join(home, 'fleet-state'),
      FLEET_ADDRESS: seat,
      AUTOPILOT_FLEET_ADDRESS: seat,
      AUTOPILOT_HOOK_LOG: 'off',
      ...(extra || {}),
    },
  });
}

function passLines(home) {
  const file = path.join(home, 'fleet-state', 'pm-force-pass.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

// A command pm-terminal-call-guard refuses regardless of task state: two terminal calls in
// one command (a deterministic red case). The (inert) --note rides the second call.
function twoCalls(note) {
  const suffix = note ? ` --note "${note}"` : '';
  return `fleet task accept ${ID26}; fleet task reject ${ID26}${suffix}`;
}

// A Bash poll loop foreman-guard denies for ANY session (poll_scope=all, enforce-from in the
// past); the (inert) --note rides on the echo.
const POLL_CMD = 'echo hi --note "operator override"; until test -f /tmp/pm-note-never-ready; do sleep 5; done';
const POLL_CMD_BARE = 'echo hi; until test -f /tmp/pm-note-never-ready; do sleep 5; done';

// A `fleet task go` whose --scope lacks the compliance line: pm-intake-c denies it, no
// external files needed.
function taskGo(note) {
  const suffix = note ? ` --note "${note}"` : '';
  return `fleet task go ${ID26} --scope "裸 sha 而已"${suffix}`;
}

// A two-turn Stop transcript: the current turn ends with ONE tool_use (the latest call) plus an
// advice reply (建議 + 選項) that needs an intake verdict. The latest call is either an MCP
// tool call with structured fields or a Bash command string.
function latestCallTranscript(home, latest, file) {
  const p = path.join(home, file);
  const lines = [
    { type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'turn1 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'turn1 done' }] } },
    { type: 'user', timestamp: '2026-12-01T10:05:00.000Z', message: { role: 'user', content: 'turn2 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [
      latest,
      { type: 'text', text: '建議改用目錄打包。選項 A) 打包 B) vzdump' },
    ] } },
  ];
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

const mcpNoteCall = (note) => ({ type: 'tool_use', name: 'mcp__fleet__task_accept', input: { task_id: ID26, note } });
const bashNoteCall = (note) => ({
  type: 'tool_use',
  name: 'Bash',
  input: { command: `fleet task accept ${ID26}${note ? ` --note "${note}"` : ''}` },
});

test('lib: isPmSeat reads only the two root-level keys of the closed subset and fails closed', () => {
  const home = mkScratch('pm-note-lib-');
  try {
    writeDecisions(home, PM, [PM_LEGACY]);
    const env = (seat) => ({
      FLEET_ADDRESS: seat,
      HOME: home,
      AUTOPILOT_FLEET_STATE_DIR: path.join(home, 'fleet-state'),
      FLEET_COURIER_PATROL_PM: WORKER, // must be ignored: only the two toml keys count
    });
    assert.equal(pmSeat.isPmSeat(env(PM)), true, 'the primary seat is the PM');
    assert.equal(pmSeat.isPmSeat(env(PM_LEGACY)), true, 'a legacy seat is the PM');
    assert.equal(pmSeat.isPmSeat(env(WORKER)), false, 'a worker seat is not the PM');
    assert.equal(pmSeat.isPmSeat({ FLEET_ADDRESS: WORKER, HOME: home }), false, 'no session seat at all is not the PM');
    assert.deepEqual(pmSeat.pmSeats(env(PM)), [PM, PM_LEGACY], 'the seat list is exactly the two keys');

    // fail closed: no config file
    const bare = mkScratch('pm-note-lib-bare-');
    try {
      assert.equal(pmSeat.isPmSeat({ FLEET_ADDRESS: PM, HOME: bare }), false, 'absent decisions.toml is not the PM');
    } finally {
      rmScratch(bare);
    }
    // fail closed: readable file with neither key
    const empty = mkScratch('pm-note-lib-empty-');
    try {
      const dir = path.join(empty, '.config', 'fleet');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'decisions.toml');
      fs.writeFileSync(file, 'decision_mirror = true\n');
      assert.equal(pmSeat.isPmSeat({ FLEET_ADDRESS: PM, HOME: empty }), false, 'a keyless file is not the PM');
      // a value outside the closed subset invalidates the WHOLE config (even a good legacy key)
      fs.writeFileSync(file, `decision_pm_seat = "bad"\ndecision_pm_legacy_seats = ["${PM}"]\n`);
      assert.equal(pmSeat.isPmSeat({ FLEET_ADDRESS: PM, HOME: empty }), false, 'an out-of-set value is not the PM');
    } finally {
      rmScratch(empty);
    }
  } finally {
    rmScratch(home);
  }
});

test('lib: decisions outside the closed strict subset are not the PM (fail closed)', () => {
  const home = mkScratch('pm-note-subset-');
  try {
    const dir = path.join(home, '.config', 'fleet');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'decisions.toml');
    const env = (seat) => ({ FLEET_ADDRESS: seat, HOME: home });
    const notPm = (cfg, label) => {
      fs.writeFileSync(file, cfg);
      assert.equal(pmSeat.isPmSeat(env(PM)), false, `not the PM: ${label}`);
    };
    // a key inside any [table] section is not adopted (the root level is the only scope)
    notPm(`[archive]\ndecision_pm_seat = "${PM}"\n`, 'a [table]-scoped decision_pm_seat');
    // root-level keys still count; table content is ignored, not malformed
    fs.writeFileSync(file,
      `decision_pm_seat = "${PM}"\n[archive]\ndecision_pm_legacy_seats = ["${WORKER}"]\n`);
    assert.equal(pmSeat.isPmSeat(env(PM)), true, 'the root-level key is adopted');
    assert.equal(pmSeat.isPmSeat(env(WORKER)), false, 'the table-scoped seat is NOT adopted');
    // a multi-line array is outside the subset
    notPm(
      `decision_pm_seat = "${PM}"\ndecision_pm_legacy_seats = [\n  "${PM_LEGACY}"\n]`,
      'a multi-line array');
    // a # inside a (now forbidden) multi-line array does not save it
    notPm(
      `decision_pm_seat = "${PM}"\ndecision_pm_legacy_seats = [\n  "${PM_LEGACY}",\n  # "${PM}"\n]\n`,
      'a multi-line array with a comment');
    // garbage after the closing ]
    notPm(`decision_pm_seat = "${PM}"\ndecision_pm_legacy_seats = ["${PM_LEGACY}"] extra\n`, 'trailing garbage after ]');
    // an escape character inside the string
    notPm(`decision_pm_seat = "ns/pm/pm--\\x"\n`, 'an escape in the string');
    notPm(`decision_pm_seat = "ns\\U0047/pm/pm--claude"\n`, 'a unicode escape in the string');
    // a duplicate key
    notPm(`decision_pm_seat = "${PM}"\ndecision_pm_seat = "${PM}"\n`, 'a duplicate decision_pm_seat');
    notPm(`decision_pm_legacy_seats = ["${PM}"]\ndecision_pm_legacy_seats = []\n`, 'a duplicate decision_pm_legacy_seats');
    // a multi-line STRING body is skipped to its close: its content is not a key, the real
    // root-level key below it is adopted
    fs.writeFileSync(file,
      'doc = """\n'
      + `decision_pm_seat = "ns/evil/evil--claude"\n`
      + '"""\n'
      + `decision_pm_seat = "${PM}"\n`);
    assert.equal(pmSeat.isPmSeat(env(PM)), true, 'a multi-line string body is skipped, the real key counts');
    // the same with a literal multi-line string
    fs.writeFileSync(file,
      "doc = '''\n"
      + `decision_pm_seat = "ns/evil/evil--claude"\n`
      + "'''\n"
      + `decision_pm_legacy_seats = ["${PM}"]\n`);
    assert.equal(pmSeat.isPmSeat(env(PM)), true, 'a literal multi-line string body is skipped too');
    // trailing comments are fine on both forms
    fs.writeFileSync(file,
      `decision_pm_seat = "${PM}" # the pm seat\n`
      + `decision_pm_legacy_seats = ["${PM_LEGACY}"] # retired seats\n`);
    assert.equal(pmSeat.isPmSeat(env(PM)), true, 'a trailing comment on the seat line is fine');
    assert.equal(pmSeat.isPmSeat(env(PM_LEGACY)), true, 'a trailing comment on the legacy line is fine');
  } finally {
    rmScratch(home);
  }
});

test('lib: isNeverBypass covers tier-2 / credentials / claude-home / fleet approve only', () => {
  for (const rule of ['tier2-destructive', 'tier-2', 'unrecoverable', 'secret-scan', 'credential-leak', 'key-rotation', 'claude-home-read', 'claude_home', 'fleet-approve', 'approval']) {
    assert.equal(pmSeat.isNeverBypass(rule), true, `${rule} must never be bypassed`);
  }
  for (const rule of ['terminal-call', 'sleep', 'while-wait', 'bash-cap', 'context-ceiling', 'reserve', 'monitor', 'bash-poll-loop', 'intake-verdict', 'constraint-forbid', 'constraint-compliance', 'ref-unreadable', 'liveness-poll', 'leaf-output-read']) {
    assert.equal(pmSeat.isNeverBypass(rule), false, `${rule} may be bypassed by the PM note`);
  }
  assert.equal(pmSeat.isNeverBypass(''), false, 'no rule: no never-bypass decision');
});

test('lib: noteOf reads only the structured MCP note field (at least four chars after trim)', () => {
  assert.equal(pmSeat.noteOf('mcp__fleet__task_cancel', { task_id: ID26, note: '  operator override ' }), 'operator override');
  assert.equal(pmSeat.noteOf('mcp__fleet__task_cancel', { task_id: ID26, note: 'abcd' }), 'abcd', 'four chars after trim count');
  assert.equal(pmSeat.noteOf('mcp__fleet__task_cancel', { task_id: ID26, note: 'abc' }), '', 'three chars after trim do not count');
  assert.equal(pmSeat.noteOf('mcp__fleet__task_cancel', { task_id: ID26, note: '   ' }), '', 'a blank MCP note is absent');
  assert.equal(pmSeat.noteOf('mcp__fleet__task_cancel', { task_id: ID26 }), '', 'no MCP note field is absent');
  assert.equal(pmSeat.noteOf('mcp__fleet__task_cancel', { task_id: ID26, note: 42 }), '', 'a non-string note is absent');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26} --note "a b"` }), '', 'a Bash --note is never a note');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26} --note=operator override` }), '', 'a Bash --note= is never a note');
  assert.equal(pmSeat.noteOf('Bash', { command: `cat ~/.claude/x --note "long enough note"` }), '', 'even a long Bash --note is never a note');
});

test('lib: taskIdOf takes only the structured task_id / message_id fields', () => {
  assert.equal(pmSeat.taskIdOf('mcp__fleet__task_cancel', { task_id: ID26, note: `see ${OTHER}` }), ID26, 'the full task_id field is the subject');
  assert.equal(pmSeat.taskIdOf('mcp__fleet__task_cancel', { task_id: '01M9', note: `併入 ${OTHER}` }), null, 'a short id is unresolved; the note id is not the subject');
  assert.equal(pmSeat.taskIdOf('mcp__fleet__task_cancel', { task_id: `${ID26} ` }), null, 'a padded id is not a strict 26-char match');
  assert.equal(pmSeat.taskIdOf('mcp__fleet__task_cancel', { message_id: ID26 }), ID26, 'the message_id field is the subject when task_id is absent');
  assert.equal(pmSeat.taskIdOf('mcp__fleet__task_cancel', { task_id: ID26, message_id: OTHER }), ID26, 'task_id wins over message_id');
  assert.equal(pmSeat.taskIdOf('mcp__fleet__task_cancel', { note: `併入 ${OTHER}` }), null, 'an id inside the note text is not the subject');
  assert.equal(pmSeat.taskIdOf('mcp__fleet__task_cancel', {}), null, 'no structured id field: null');
  assert.equal(pmSeat.taskIdOf('Bash', { command: `fleet task cancel ${ID26} --note "併入 ${OTHER}"` }), null, 'a Bash positional id is not the subject');
  assert.equal(pmSeat.taskIdOf('Bash', { command: `echo ${OTHER}` }), null, 'an id in plain text is not a subject');
});

test('lib: notePass passes a PM seat with a structured note, audits the structured subject, fails closed otherwise', () => {
  const home = mkScratch('pm-note-pass-');
  try {
    writeDecisions(home, PM, [PM_LEGACY]);
    const env = {
      FLEET_ADDRESS: PM,
      HOME: home,
      AUTOPILOT_FLEET_STATE_DIR: path.join(home, 'fleet-state'),
    };
    // the pass: an MCP tool call with a structured note
    const r = pmSeat.notePass({
      toolName: 'mcp__fleet__task_cancel',
      toolInput: { task_id: ID26, note: 'operator override' },
      hook: 'pm-terminal-call-guard',
      rule: 'terminal-call',
      env,
    });
    assert.equal(r.ok, true, `expected a pass, got ${JSON.stringify(r)}`);
    assert.deepEqual(Object.keys(r.record).sort(), ['at', 'hook', 'reason', 'rule', 'seat', 'task_id']);
    assert.equal(r.record.seat, PM);
    assert.equal(r.record.task_id, ID26);
    assert.equal(r.record.hook, 'pm-terminal-call-guard');
    assert.equal(r.record.rule, 'terminal-call');
    assert.equal(r.record.reason, 'operator override');
    assert.match(r.record.at, /^\d{4}-\d{2}-\d{2}T/, 'at is an ISO timestamp');
    const lines = passLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.deepEqual(lines[0], r.record, 'the file line is the record itself');

    // a note carrying ANOTHER task id does not change the audited subject
    const r2 = pmSeat.notePass({
      toolName: 'mcp__fleet__task_cancel',
      toolInput: { task_id: ID26, note: `併入 ${OTHER} 由操作員核准` },
      hook: 'pm-terminal-call-guard',
      rule: 'terminal-call',
      env,
    });
    assert.equal(r2.ok, true, 'the note with an embedded id still passes');
    assert.equal(r2.record.task_id, ID26, 'the structured task_id field is the subject, not the note id');
    assert.equal(r2.record.reason, `併入 ${OTHER} 由操作員核准`);

    // the message_id field names the subject when task_id is absent
    const r3 = pmSeat.notePass({
      toolName: 'mcp__fleet__send',
      toolInput: { message_id: ID26, note: 'send override' },
      hook: 'pm-intake-c',
      rule: 'constraint-compliance',
      env,
    });
    assert.equal(r3.ok, true, 'the message_id subject passes');
    assert.equal(r3.record.task_id, ID26, 'the audit subject is the message_id field');

    // a Bash call never passes, whatever --note or positional id the command carries
    assert.deepEqual(
      pmSeat.notePass({ toolName: 'Bash', toolInput: { command: `fleet task accept ${ID26} --note "operator override"` }, hook: 'h', rule: 'terminal-call', env }),
      { ok: false, why: 'no-note' },
      'a Bash --note is not a note',
    );
    // PM seat without a note: no pass, no audit line
    assert.deepEqual(pmSeat.notePass({ toolName: 'mcp__fleet__task_cancel', toolInput: { task_id: ID26 }, hook: 'h', rule: 'r', env }), { ok: false, why: 'no-note' });
    // a note under four characters after trim is no note
    assert.deepEqual(pmSeat.notePass({ toolName: 'mcp__fleet__task_cancel', toolInput: { task_id: ID26, note: 'abc' }, hook: 'h', rule: 'r', env }), { ok: false, why: 'no-note' });
    // non-PM seat with a note: no pass
    assert.deepEqual(pmSeat.notePass({ toolName: 'mcp__fleet__task_cancel', toolInput: { task_id: ID26, note: 'x note' }, hook: 'h', rule: 'r', env: { ...env, FLEET_ADDRESS: WORKER } }), { ok: false, why: 'not-pm' });
    // no config file: fail closed even for a name-PM seat
    assert.deepEqual(pmSeat.notePass({ toolName: 'mcp__fleet__task_cancel', toolInput: { task_id: ID26, note: 'x note' }, hook: 'h', rule: 'r', env: { ...env, HOME: path.join(home, 'no-home') } }), { ok: false, why: 'not-pm' });
    // a never-bypass rule: refused before seat/note even matter, and nothing is written
    assert.deepEqual(pmSeat.notePass({ toolName: 'mcp__fleet__task_cancel', toolInput: { task_id: ID26, note: 'x note' }, hook: 'h', rule: 'fleet-approve', env }), { ok: false, why: 'never-bypass' });
    assert.equal(passLines(home).length, 3, 'only the three passes above wrote audit lines');

    // an unwritable audit file (state dir under a plain file): fail closed, no pass
    const blockedBase = path.join(home, 'blocked-fsd');
    fs.writeFileSync(blockedBase, 'x');
    assert.deepEqual(
      pmSeat.notePass({ toolName: 'mcp__fleet__task_cancel', toolInput: { task_id: ID26, note: 'x note' }, hook: 'h', rule: 'r', env: { ...env, AUTOPILOT_FLEET_STATE_DIR: path.join(blockedBase, 'state') } }),
      { ok: false, why: 'audit-failed' },
    );

    // the AUTOPILOT_PM_SEAT_CONFIG override names the config file (the test seam)
    const alt = path.join(home, 'alt-decisions.toml');
    fs.writeFileSync(alt, `decision_pm_seat = "${WORKER}"\n`);
    assert.equal(pmSeat.notePass({ toolName: 'mcp__fleet__task_cancel', toolInput: { task_id: ID26, note: 'x note' }, hook: 'h', rule: 'r', env: { ...env, FLEET_ADDRESS: WORKER, AUTOPILOT_PM_SEAT_CONFIG: alt } }).ok, true, 'the override path is authoritative');
  } finally {
    rmScratch(home);
  }
});

test('pm-terminal-call-guard: a PM seat Bash call with --note stays blocked (Bash never passes)', () => {
  const home = mkScratch('pm-note-term-b-');
  try {
    writeDecisions(home, PM, []);
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: twoCalls('operator override') }, session_id: 'pm-note-term-b' },
      { seat: PM, home });
    assert.equal(r.status, 2, `expected block (exit 2), got ${r.status}: ${r.stderr}`);
    assert.match(r.stderr, /BLOCKED/, `expected the block line, got ${r.stderr}`);
    assert.equal(passLines(home).length, 0, 'a Bash --note writes no audit line');
  } finally {
    rmScratch(home);
  }
});

// An MCP call pm-terminal-call-guard refuses without any fleet read: a cancel whose successor
// equals the cancelled task itself. The note rides the structured `note` field.
function mcpSelfSuccessor(note, id = ID26) {
  return { task_id: id, successor: id, ...(note ? { note } : {}) };
}

test('pm-terminal-call-guard: a PM seat MCP call with a structured note passes and audits the structured subject', () => {
  const home = mkScratch('pm-note-term-m-');
  try {
    writeDecisions(home, PM, []);
    // Full structured task_id: the note carries ANOTHER full id, and the audit subject must
    // still be the structured field.
    const r = runHook('pm-terminal-call-guard.js',
      {
        tool_name: 'mcp__fleet__task_cancel',
        tool_input: mcpSelfSuccessor(`併入 ${OTHER} 由操作員核准`),
        session_id: 'pm-note-term-m',
      },
      { seat: PM, home });
    assert.equal(r.status, 0, `expected allow (exit 0), got ${r.status}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /BLOCKED/, `expected no block line, got ${r.stderr}`);
    assert.match(r.stderr, /PM 席帶 note 放行/);
    let lines = passLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].seat, PM);
    assert.equal(lines[0].task_id, ID26, 'the structured task_id field is the subject, not the note id');
    assert.equal(lines[0].hook, 'pm-terminal-call-guard');
    assert.equal(lines[0].rule, 'terminal-call');
    assert.equal(lines[0].reason, `併入 ${OTHER} 由操作員核准`);
    // A short structured id is unresolved: the subject is null, never the note id.
    const r2 = runHook('pm-terminal-call-guard.js',
      {
        tool_name: 'mcp__fleet__task_cancel',
        tool_input: mcpSelfSuccessor(`併入 ${OTHER} 由操作員核准`, '01M9'),
        session_id: 'pm-note-term-m2',
      },
      { seat: PM, home });
    assert.equal(r2.status, 0, `expected allow (exit 0), got ${r2.status}: ${r2.stderr}`);
    lines = passLines(home);
    assert.equal(lines.length, 2, `expected a second audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[1].task_id, null, 'the short structured id is unresolved: null, never the note id');
  } finally {
    rmScratch(home);
  }
});

test('pm-terminal-call-guard: PM seat without a note, a non-PM seat with a note, or no decisions.toml stays blocked', () => {
  // PM seat, no note: blocked as usual, no audit
  const h1 = mkScratch('pm-note-term-n-');
  try {
    writeDecisions(h1, PM, []);
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'mcp__fleet__task_cancel', tool_input: mcpSelfSuccessor(), session_id: 'pm-note-term-n' },
      { seat: PM, home: h1 });
    assert.equal(r.status, 2, `expected block (exit 2), got ${r.status}`);
    assert.equal(passLines(h1).length, 0);
  } finally {
    rmScratch(h1);
  }
  // non-PM seat with a structured note: blocked, no audit
  const h2 = mkScratch('pm-note-term-w-');
  try {
    writeDecisions(h2, PM, []);
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'mcp__fleet__task_cancel', tool_input: mcpSelfSuccessor('operator override'), session_id: 'pm-note-term-w' },
      { seat: WORKER, home: h2 });
    assert.equal(r.status, 2, `expected block (exit 2) for a non-PM seat, got ${r.status}`);
    assert.equal(passLines(h2).length, 0);
  } finally {
    rmScratch(h2);
  }
  // PM seat name but no decisions.toml: fail closed, blocked (the negative control: the PM
  // decision is effectively always false here, so the pass case above turns red too)
  const h3 = mkScratch('pm-note-term-x-');
  try {
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'mcp__fleet__task_cancel', tool_input: mcpSelfSuccessor('operator override'), session_id: 'pm-note-term-x' },
      { seat: PM, home: h3 });
    assert.equal(r.status, 2, `expected block (exit 2) without decisions.toml, got ${r.status}`);
    assert.equal(passLines(h3).length, 0);
  } finally {
    rmScratch(h3);
  }
});

test('pm-terminal-call-guard: an unwritable audit file keeps the block (fail closed)', () => {
  const home = mkScratch('pm-note-term-a-');
  try {
    writeDecisions(home, PM, []);
    const blockedBase = path.join(home, 'blocked-fsd');
    fs.writeFileSync(blockedBase, 'x');
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'mcp__fleet__task_cancel', tool_input: mcpSelfSuccessor('operator override'), session_id: 'pm-note-term-a' },
      { seat: PM, home, extra: { AUTOPILOT_FLEET_STATE_DIR: path.join(blockedBase, 'state') } });
    assert.equal(r.status, 2, `expected block (exit 2) when the audit is unwritable, got ${r.status}`);
    assert.equal(passLines(home).length, 0);
  } finally {
    rmScratch(home);
  }
});

test('foreman-guard: a PM seat Bash poll loop with --note stays denied (Bash never passes)', () => {
  const home = mkScratch('pm-note-fg-b-');
  try {
    writeDecisions(home, PM, []);
    const r = runHook('foreman-guard.js',
      { tool_name: 'Bash', tool_input: { command: POLL_CMD }, session_id: 'pm-note-fg-b', cwd: home },
      {
        seat: PM,
        home,
        extra: {
          AUTOPILOT_FOREMAN_GUARD_POLL_ENFORCE_FROM: '2000-01-01T00:00:00Z',
          AUTOPILOT_GATE_ASSUME_BLOCK: '1',
        },
      });
    assert.match(r.stdout, /"permissionDecision":"deny"/, `expected a deny JSON (the --note is inert), got ${r.stdout}`);
    assert.equal(passLines(home).length, 0, 'a Bash --note writes no audit line');
  } finally {
    rmScratch(home);
  }
});

test('foreman-guard: PM seat without a note stays denied', () => {
  const home = mkScratch('pm-note-fg-n-');
  try {
    writeDecisions(home, PM, []);
    const r = runHook('foreman-guard.js',
      { tool_name: 'Bash', tool_input: { command: POLL_CMD_BARE }, session_id: 'pm-note-fg-n', cwd: home },
      {
        seat: PM,
        home,
        extra: {
          AUTOPILOT_FOREMAN_GUARD_POLL_ENFORCE_FROM: '2000-01-01T00:00:00Z',
          AUTOPILOT_GATE_ASSUME_BLOCK: '1',
        },
      });
    assert.match(r.stdout, /"permissionDecision":"deny"/, `expected a deny JSON, got ${r.stdout}`);
    assert.equal(passLines(home).length, 0);
  } finally {
    rmScratch(home);
  }
});

test('pm-intake-b: a PM seat structured note on the current turn passes the intake block and writes one audit line', () => {
  const home = mkScratch('pm-note-intakeb-');
  try {
    writeDecisions(home, PM, []);
    const tp = latestCallTranscript(home, mcpNoteCall('current turn note'), 'current.jsonl');
    const r = runHook('pm-intake-b.js',
      { hook_event_name: 'Stop', transcript_path: tp, session_id: 'pm-note-intake-test' },
      {
        seat: PM,
        home,
        extra: {
          PM_INTAKE_LOG: path.join(home, 'intake.jsonl'),
          PM_HOST_DENY_FILE: path.join(home, 'no-deny.txt'),
        },
      });
    assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, '', `expected the pass (no block JSON), got ${r.stdout}`);
    assert.match(r.stderr, /PM 席帶 note 放行/);
    const lines = passLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].seat, PM);
    assert.equal(lines[0].task_id, ID26, 'the subject is the latest call\'s own structured task_id');
    assert.equal(lines[0].hook, 'pm-intake-b');
    assert.equal(lines[0].rule, 'intake-verdict');
    assert.equal(lines[0].reason, 'current turn note');
  } finally {
    rmScratch(home);
  }
});

test('pm-intake-b: a PM seat Bash --note on the current turn still blocks (Bash never passes)', () => {
  const home = mkScratch('pm-note-intakeb-b-');
  try {
    writeDecisions(home, PM, []);
    const tp = latestCallTranscript(home, bashNoteCall('current turn note'), 'bashnote.jsonl');
    const r = runHook('pm-intake-b.js',
      { hook_event_name: 'Stop', transcript_path: tp, session_id: 'pm-note-intake-b' },
      {
        seat: PM,
        home,
        extra: {
          PM_INTAKE_LOG: path.join(home, 'intake.jsonl'),
          PM_HOST_DENY_FILE: path.join(home, 'no-deny.txt'),
        },
      });
    assert.match(r.stdout, /"decision":"block"/, `expected a block JSON (the Bash --note is inert), got ${r.stdout}`);
    assert.equal(passLines(home).length, 0, 'a Bash --note writes no audit line');
  } finally {
    rmScratch(home);
  }
});

test('pm-intake-b: the same transcript without a note still blocks', () => {
  const home = mkScratch('pm-note-intakeb-n-');
  try {
    writeDecisions(home, PM, []);
    const tp = latestCallTranscript(home, { type: 'tool_use', name: 'mcp__fleet__task_accept', input: { task_id: ID26 } }, 'none.jsonl');
    const r = runHook('pm-intake-b.js',
      { hook_event_name: 'Stop', transcript_path: tp, session_id: 'pm-note-intake-n' },
      {
        seat: PM,
        home,
        extra: {
          PM_INTAKE_LOG: path.join(home, 'intake.jsonl'),
          PM_HOST_DENY_FILE: path.join(home, 'no-deny.txt'),
        },
      });
    assert.match(r.stdout, /"decision":"block"/, `expected a block JSON, got ${r.stdout}`);
    assert.equal(passLines(home).length, 0);
  } finally {
    rmScratch(home);
  }
});

test('pm-intake-b: a note on an older tool call does not release the block (stale note)', () => {
  const home = mkScratch('pm-note-stale-');
  try {
    writeDecisions(home, PM, []);
    // Current turn: the EARLIER tool_use carries the note, but the LATEST tool_use has none —
    // the note is stale and the intake block must stand.
    const p = path.join(home, 'stale.jsonl');
    const lines = [
      { type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'turn1 ask' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'turn1 done' }] } },
      { type: 'user', timestamp: '2026-12-01T10:05:00.000Z', message: { role: 'user', content: 'turn2 ask' } },
      { type: 'assistant', message: { role: 'assistant', content: [
        mcpNoteCall('stale note'),
        { type: 'tool_use', name: 'Bash', input: { command: 'echo done' } },
        { type: 'text', text: '建議改用目錄打包。選項 A) 打包 B) vzdump' },
      ] } },
    ];
    fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const r = runHook('pm-intake-b.js',
      { hook_event_name: 'Stop', transcript_path: p, session_id: 'pm-note-stale' },
      {
        seat: PM,
        home,
        extra: {
          PM_INTAKE_LOG: path.join(home, 'intake.jsonl'),
          PM_HOST_DENY_FILE: path.join(home, 'no-deny.txt'),
        },
      });
    assert.match(r.stdout, /"decision":"block"/, `the latest call has no note: the block stands, got ${r.stdout}`);
    assert.equal(passLines(home).length, 0, 'no audit line for a stale note');
  } finally {
    rmScratch(home);
  }
});

test('pm-intake-b: the latest tool call\'s own note releases the block', () => {
  const home = mkScratch('pm-note-latest-');
  try {
    writeDecisions(home, PM, []);
    // The earlier call has no note; the LATEST call carries one — that is the qualifying note.
    const p = path.join(home, 'latest.jsonl');
    const lines = [
      { type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'turn1 ask' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'turn1 done' }] } },
      { type: 'user', timestamp: '2026-12-01T10:05:00.000Z', message: { role: 'user', content: 'turn2 ask' } },
      { type: 'assistant', message: { role: 'assistant', content: [
        { type: 'tool_use', name: 'Bash', input: { command: 'echo nothing noted' } },
        mcpNoteCall('latest note'),
        { type: 'text', text: '建議改用目錄打包。選項 A) 打包 B) vzdump' },
      ] } },
    ];
    fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const r = runHook('pm-intake-b.js',
      { hook_event_name: 'Stop', transcript_path: p, session_id: 'pm-note-latest' },
      {
        seat: PM,
        home,
        extra: {
          PM_INTAKE_LOG: path.join(home, 'intake.jsonl'),
          PM_HOST_DENY_FILE: path.join(home, 'no-deny.txt'),
        },
      });
    assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, '', `expected the pass (no block JSON), got ${r.stdout}`);
    assert.match(r.stderr, /PM 席帶 note 放行/);
    const audit = passLines(home);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].task_id, ID26, 'the subject is the latest call\'s own structured task_id');
    assert.equal(audit[0].reason, 'latest note');
  } finally {
    rmScratch(home);
  }
});

test('pm-intake-c: a PM seat Bash task go with --note stays denied (Bash never passes)', () => {
  const home = mkScratch('pm-note-intakec-b-');
  try {
    writeDecisions(home, PM, []);
    const r = runHook('pm-intake-c.js',
      { tool_name: 'Bash', tool_input: { command: taskGo('operator override') }, session_id: 'pm-note-intakec-b' },
      { seat: PM, home });
    assert.match(r.stdout, /"permissionDecision":"deny"/, `expected a deny JSON (the --note is inert), got ${r.stdout}`);
    assert.equal(passLines(home).length, 0, 'a Bash --note writes no audit line');
  } finally {
    rmScratch(home);
  }
});

test('pm-intake-c: without a note the scope deny stands', () => {
  const home = mkScratch('pm-note-intakec-n-');
  try {
    writeDecisions(home, PM, []);
    const r = runHook('pm-intake-c.js',
      { tool_name: 'Bash', tool_input: { command: taskGo() }, session_id: 'pm-note-intakec-n' },
      { seat: PM, home });
    assert.match(r.stdout, /"permissionDecision":"deny"/, `expected a deny JSON, got ${r.stdout}`);
    assert.equal(passLines(home).length, 0);
  } finally {
    rmScratch(home);
  }
});

test('red lines are never bypassed: a PM seat with a note still cannot read the real ~/.claude', () => {
  const temp = mkScratch('pm-note-claudehome-');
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
        tool_input: { command: 'cat ~/.claude/settings.json --note "operator override"' },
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
