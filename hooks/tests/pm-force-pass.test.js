'use strict';
// pm-force-pass (autopilot side, fleet decisions.toml alignment): the PM-seat note-based
// force-pass of the four guard hooks — the PM seat (per courier decisions.toml
// `decision_pm_seat` / `decision_pm_legacy_seats`, AUTOPILOT_PM_SEAT_CONFIG override, fail
// closed) plus a non-empty note (CLI `--note`, MCP `note`) lets a blocked call through and
// appends ONE audit line to <fleet state dir>/pm-force-pass.jsonl:
// {at, seat, task_id, hook, rule, reason}. Unwritable audit keeps the block (fail closed).
// Never bypassed even with note: tier-2 destructive ops, credentials/keys, ~/.claude,
// fleet approve (lib/pm-seat.js isNeverBypass).
//
// Fleet-Task 01M9REQBEPA0D22J8S571AVPSF.
//
// Cases: PM seat + note -> pass + one audit line (one per each of the four hooks); PM seat
// without note -> blocked; non-PM seat + note -> blocked; decisions.toml absent -> blocked
// (fail closed); audit unwritable -> blocked; PM seat + note on a red-line rule -> never
// bypassed (lib never-bypass list) and claude-home-read-guard (a red-line guard that never
// calls pm-seat) still denies a PM seat reading the real ~/.claude with a note.
// Negative control: making the PM decision always false (no decisions.toml / seat not in the
// list) turns every pass case red (a block exit / deny JSON where exit 0 is asserted and the
// audit line the assertions count never appears).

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
// one command (a deterministic red case). The note rides the second call.
function twoCalls(note) {
  const suffix = note ? ` --note "${note}"` : '';
  return `fleet task accept ${ID26}; fleet task reject ${ID26}${suffix}`;
}

// A Bash poll loop foreman-guard denies for ANY session (poll_scope=all, enforce-from in the
// past); the note rides on the echo.
const POLL_CMD = 'echo hi --note "operator override"; until test -f /tmp/pm-note-never-ready; do sleep 5; done';
const POLL_CMD_BARE = 'echo hi; until test -f /tmp/pm-note-never-ready; do sleep 5; done';

// A `fleet task go` whose --scope lacks the compliance line: pm-intake-c denies it, no
// external files needed.
function taskGo(note) {
  const suffix = note ? ` --note "${note}"` : '';
  return `fleet task go ${ID26} --scope "裸 sha 而已"${suffix}`;
}

// A two-turn Stop transcript: the current turn's assistant message carries a Bash tool_use
// with a non-empty --note, plus an advice reply (建議 + 選項) that needs an intake verdict.
function currentNoteTranscript(home, note) {
  const p = path.join(home, 'current.jsonl');
  const suffix = note ? ` --note "${note}"` : '';
  const lines = [
    { type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'turn1 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'turn1 done' }] } },
    { type: 'user', timestamp: '2026-12-01T10:05:00.000Z', message: { role: 'user', content: 'turn2 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'Bash', input: { command: `fleet task accept ${ID26}${suffix}` } },
      { type: 'text', text: '建議改用目錄打包。選項 A) 打包 B) vzdump' },
    ] } },
  ];
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

test('lib: isPmSeat reads only decision_pm_seat / decision_pm_legacy_seats and fails closed', () => {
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
      fs.writeFileSync(path.join(dir, 'decisions.toml'), 'decision_mirror = true\n');
      assert.equal(pmSeat.isPmSeat({ FLEET_ADDRESS: PM, HOME: empty }), false, 'a keyless file is not the PM');
      // a malformed entry is dropped (never matches), a good one still counts
      fs.writeFileSync(path.join(dir, 'decisions.toml'),
        `decision_pm_seat = "bad"\ndecision_pm_legacy_seats = ["${PM}", "also-bad", ""]\n`);
      assert.equal(pmSeat.isPmSeat({ FLEET_ADDRESS: PM, HOME: empty }), true, 'a well-formed legacy entry still counts');
    } finally {
      rmScratch(empty);
    }
  } finally {
    rmScratch(home);
  }
});

test('lib: a commented-out seat in a multiline legacy array is not authorized (TOML semantics)', () => {
  const home = mkScratch('pm-note-toml-');
  try {
    const dir = path.join(home, '.config', 'fleet');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'decisions.toml');
    const RETIRED = 'ns/retired/retired--claude';
    const env = (seat) => ({ FLEET_ADDRESS: seat, HOME: home });
    // Commenting out a retired seat in a multiline array must drop it from the authorized list.
    fs.writeFileSync(file,
      `decision_pm_seat = "${PM}"\n`
      + `decision_pm_legacy_seats = [\n`
      + `  "${PM_LEGACY}",\n`
      + `  # "${RETIRED}"\n`
      + `]\n`);
    assert.equal(pmSeat.isPmSeat(env(PM)), true, 'the primary seat is the PM');
    assert.equal(pmSeat.isPmSeat(env(PM_LEGACY)), true, 'the live legacy seat is the PM');
    assert.equal(pmSeat.isPmSeat(env(RETIRED)), false, 'a commented-out seat is NOT the PM');

    // A # inside a string is literal text, not a comment (and a trailing comment is dropped).
    fs.writeFileSync(file, `decision_pm_seat = "ns/pm/pm--x#1" # trailing comment\n`);
    assert.deepEqual(pmSeat.pmSeats(env(PM)), ['ns/pm/pm--x#1'], 'a # inside the string stays part of the value');

    // A malformed config is rejected before any pass: the whole file means "not the PM".
    const malformed = [
      `decision_pm_seat = "${PM}"\ndecision_pm_legacy_seats = [\n  "${PM_LEGACY}"\n`, // unclosed array
      `decision_pm_seat = "${PM}"\ndecision_pm_legacy_seats = ["${PM}", 42]\n`, // a non-string element
      `decision_pm_seat = "${PM}" extra\n`, // trailing garbage on the key line
      `decision_pm_seat = "ns/pm/pm--\\x"\n`, // an invalid escape
      `decision_pm_seat = "${PM}\n`, // an unterminated string
    ];
    for (const cfg of malformed) {
      fs.writeFileSync(file, cfg);
      assert.equal(pmSeat.isPmSeat(env(PM)), false, `malformed config is not the PM: ${JSON.stringify(cfg)}`);
    }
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

test('lib: noteOf reads the MCP note field and the Bash --note / --note= forms', () => {
  assert.equal(pmSeat.noteOf('mcp__fleet__task_cancel', { task_id: ID26, note: '  operator override ' }), 'operator override');
  assert.equal(pmSeat.noteOf('mcp__fleet__task_cancel', { task_id: ID26, note: '   ' }), '', 'a blank MCP note is absent');
  assert.equal(pmSeat.noteOf('mcp__fleet__task_cancel', { task_id: ID26 }), '', 'no MCP note field is absent');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26} --note "a b"` }), 'a b');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26} --note=glued` }), 'glued');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26}` }), '', 'no --note is absent');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26} --note "$REASON"` }), '', 'a dynamic value is unreadable: absent');
  assert.equal(pmSeat.noteOf('Bash', { command: 'echo "--note=x"' }), '', 'a quoted flag-looking word is message text');
});

test('lib: bashNote excludes heredoc bodies and reads the whole shell word', () => {
  // Heredoc bodies are text, never a note: a --note in a body must not release a call that
  // carries no statically established reason.
  assert.equal(pmSeat.noteOf('Bash', { command: 'cat <<EOF\n--note bogus\nEOF\n' }), '', 'a --note inside a heredoc body is text, not a note');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26}\ncat <<'EOF'\n--note bogus\nEOF\n` }), '', 'a heredoc note does not stand for the real call');
  const home = mkScratch('pm-note-heredoc-');
  try {
    writeDecisions(home, PM, []);
    const env = { FLEET_ADDRESS: PM, HOME: home, AUTOPILOT_FLEET_STATE_DIR: path.join(home, 'fleet-state') };
    assert.deepEqual(
      pmSeat.notePass({ toolName: 'Bash', toolInput: { command: `fleet task accept ${ID26}\ncat <<EOF\n--note bogus\nEOF\n` }, hook: 'h', rule: 'terminal-call', env }),
      { ok: false, why: 'no-note' },
      'a heredoc-only note keeps the block',
    );
    assert.equal(passLines(home).length, 0, 'no audit line for a heredoc-only note');
  } finally {
    rmScratch(home);
  }
  // The value is the COMPLETE shell word: the part after a quoted prefix is checked too. A word
  // that still expands (a $ or backtick raw or inside "…") is unreadable and counts as NO note.
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26} --note "a"$(date)` }), '', 'a word that expands after its quoted prefix is unreadable');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26} --note "a"\`id\`` }), '', 'a backtick after the quoted prefix is unreadable');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26} --note="a"b` }), 'ab', 'the = form reads the whole word');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26} --note "a"b` }), 'ab', 'the bare form reads the whole word');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26} --note "a $HOME b"` }), '', 'a $ inside double quotes expands: unreadable');
  assert.equal(pmSeat.noteOf('Bash', { command: `fleet task accept ${ID26} --note 'a $HOME b'` }), 'a $HOME b', 'a $ inside single quotes is literal');
});

test('lib: taskIdOf takes only the call\'s own task id (note / successor text never wins)', () => {
  const OTHER = '01M9REQBEPA0D22J8S571AVPSF';
  // MCP: a short task_id is unresolved -> null, never the full id sitting in note / successor.
  assert.equal(pmSeat.taskIdOf('mcp__fleet__task_cancel', { task_id: '01M9', note: `併入 ${OTHER}` }), null, 'a short id is unresolved and the note id is not the subject');
  assert.equal(pmSeat.taskIdOf('mcp__fleet__task_cancel', { task_id: '01M9', successor: OTHER }), null, 'the successor id is not the subject');
  assert.equal(pmSeat.taskIdOf('mcp__fleet__task_cancel', { task_id: ID26, note: `see ${OTHER}` }), ID26, 'the full task_id field is the subject');
  // Bash: the positional id of the task subcommand itself.
  assert.equal(pmSeat.taskIdOf('Bash', { command: `fleet task cancel 01M9 --note "併入 ${OTHER}"` }), null, 'a short positional id is unresolved, the note id does not fill it in');
  assert.equal(pmSeat.taskIdOf('Bash', { command: `fleet task cancel ${ID26} --note "併入 ${OTHER}"` }), ID26, 'the full positional id is the subject');
  assert.equal(pmSeat.taskIdOf('Bash', { command: `fleet task go ${ID26} --scope "x" --note "see ${OTHER}"` }), ID26, 'the go call\'s own positional id');
  assert.equal(pmSeat.taskIdOf('Bash', { command: `fleet task cancel ${ID26}; fleet task reject ${ID26}` }), ID26, 'one distinct id across the calls');
  assert.equal(pmSeat.taskIdOf('Bash', { command: `fleet task cancel ${ID26}; fleet task reject ${OTHER}` }), null, 'two distinct ids: no single subject');
  assert.equal(pmSeat.taskIdOf('Bash', { command: `fleet task cancel 01M9; fleet task reject ${ID26}` }), null, 'one unresolved id in the command: no subject');
  assert.equal(pmSeat.taskIdOf('Bash', { command: `echo ${OTHER}` }), null, 'an id in plain text is not a subject');
});

test('pm-terminal-call-guard: an override of a short-id call audits null, not the note id', () => {
  const home = mkScratch('pm-note-term-subj-');
  try {
    writeDecisions(home, PM, []);
    // One short id on the first call, a full id only in the second call's position: the
    // override's subject is unresolved and the audit row must carry null.
    const command = `fleet task accept 01M7RS; fleet task reject ${ID26} --note "operator override"`;
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command }, session_id: 'pm-note-term-subj' },
      { seat: PM, home });
    assert.equal(r.status, 0, `expected allow (exit 0), got ${r.status}: ${r.stderr}`);
    const lines = passLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].task_id, null, `the subject is the guarded operation's own id, unresolved here; got ${lines[0].task_id}`);
    assert.equal(lines[0].reason, 'operator override');
  } finally {
    rmScratch(home);
  }
});

test('lib: notePass passes a PM seat with a note, writes the one audit line, fails closed otherwise', () => {
  const home = mkScratch('pm-note-pass-');
  try {
    writeDecisions(home, PM, [PM_LEGACY]);
    const env = {
      FLEET_ADDRESS: PM,
      HOME: home,
      AUTOPILOT_FLEET_STATE_DIR: path.join(home, 'fleet-state'),
    };
    const r = pmSeat.notePass({
      toolName: 'Bash',
      toolInput: { command: twoCalls('operator override') },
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

    // PM seat without a note: no pass, no audit line
    assert.deepEqual(pmSeat.notePass({ toolName: 'Bash', toolInput: { command: twoCalls() }, hook: 'h', rule: 'r', env }), { ok: false, why: 'no-note' });
    // non-PM seat with a note: no pass
    assert.deepEqual(pmSeat.notePass({ toolName: 'Bash', toolInput: { command: twoCalls('x') }, hook: 'h', rule: 'r', env: { ...env, FLEET_ADDRESS: WORKER } }), { ok: false, why: 'not-pm' });
    // no config file: fail closed even for a name-PM seat
    assert.deepEqual(pmSeat.notePass({ toolName: 'Bash', toolInput: { command: twoCalls('x') }, hook: 'h', rule: 'r', env: { ...env, HOME: path.join(home, 'no-home') } }), { ok: false, why: 'not-pm' });
    // a never-bypass rule: refused before seat/note even matter, and nothing is written
    assert.deepEqual(pmSeat.notePass({ toolName: 'Bash', toolInput: { command: twoCalls('x') }, hook: 'h', rule: 'fleet-approve', env }), { ok: false, why: 'never-bypass' });
    assert.equal(passLines(home).length, 1, 'the refused cases wrote no audit line');

    // an unwritable audit file (state dir under a plain file): fail closed, no pass
    const blockedBase = path.join(home, 'blocked-fsd');
    fs.writeFileSync(blockedBase, 'x');
    assert.deepEqual(
      pmSeat.notePass({ toolName: 'Bash', toolInput: { command: twoCalls('x') }, hook: 'h', rule: 'r', env: { ...env, AUTOPILOT_FLEET_STATE_DIR: path.join(blockedBase, 'state') } }),
      { ok: false, why: 'audit-failed' },
    );

    // the AUTOPILOT_PM_SEAT_CONFIG override names the config file (the test seam)
    const alt = path.join(home, 'alt-decisions.toml');
    fs.writeFileSync(alt, `decision_pm_seat = "${WORKER}"\n`);
    assert.equal(pmSeat.notePass({ toolName: 'Bash', toolInput: { command: twoCalls('x') }, hook: 'h', rule: 'r', env: { ...env, FLEET_ADDRESS: WORKER, AUTOPILOT_PM_SEAT_CONFIG: alt } }).ok, true, 'the override path is authoritative');
  } finally {
    rmScratch(home);
  }
});

test('pm-terminal-call-guard: PM seat with a note passes a blocked terminal call and writes one audit line', () => {
  const home = mkScratch('pm-note-term-');
  try {
    writeDecisions(home, PM, []);
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: twoCalls('operator override') }, session_id: 'pm-note-term' },
      { seat: PM, home });
    assert.equal(r.status, 0, `expected allow (exit 0), got ${r.status}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /BLOCKED/, `expected no block line, got ${r.stderr}`);
    assert.match(r.stderr, /PM 席帶 note 放行/);
    const lines = passLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].seat, PM);
    assert.equal(lines[0].task_id, ID26);
    assert.equal(lines[0].hook, 'pm-terminal-call-guard');
    assert.equal(lines[0].rule, 'terminal-call');
    assert.equal(lines[0].reason, 'operator override');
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
      { tool_name: 'Bash', tool_input: { command: twoCalls() }, session_id: 'pm-note-term-n' },
      { seat: PM, home: h1 });
    assert.equal(r.status, 2, `expected block (exit 2), got ${r.status}`);
    assert.equal(passLines(h1).length, 0);
  } finally {
    rmScratch(h1);
  }
  // non-PM seat with a note: blocked, no audit
  const h2 = mkScratch('pm-note-term-w-');
  try {
    writeDecisions(h2, PM, []);
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: twoCalls('operator override') }, session_id: 'pm-note-term-w' },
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
      { tool_name: 'Bash', tool_input: { command: twoCalls('operator override') }, session_id: 'pm-note-term-x' },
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
      { tool_name: 'Bash', tool_input: { command: twoCalls('operator override') }, session_id: 'pm-note-term-a' },
      { seat: PM, home, extra: { AUTOPILOT_FLEET_STATE_DIR: path.join(blockedBase, 'state') } });
    assert.equal(r.status, 2, `expected block (exit 2) when the audit is unwritable, got ${r.status}`);
    assert.equal(passLines(home).length, 0);
  } finally {
    rmScratch(home);
  }
});

test('foreman-guard: PM seat with a note passes a denied poll loop and writes one audit line', () => {
  const home = mkScratch('pm-note-fg-');
  try {
    writeDecisions(home, PM, []);
    const r = runHook('foreman-guard.js',
      { tool_name: 'Bash', tool_input: { command: POLL_CMD }, session_id: 'pm-note-fg', cwd: home },
      {
        seat: PM,
        home,
        extra: {
          AUTOPILOT_FOREMAN_GUARD_POLL_ENFORCE_FROM: '2000-01-01T00:00:00Z',
          AUTOPILOT_GATE_ASSUME_BLOCK: '1',
        },
      });
    assert.equal(r.status, 0, `expected allow (exit 0), got ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, '', `expected no deny JSON on the pass, got ${r.stdout}`);
    assert.match(r.stderr, /PM 席帶 note 放行/);
    const lines = passLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].seat, PM);
    assert.equal(lines[0].hook, 'foreman-guard');
    assert.equal(lines[0].rule, 'bash-poll-loop', `the skipped poll rule is named, got ${lines[0].rule}`);
    assert.equal(lines[0].reason, 'operator override');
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

test('pm-intake-b: PM seat note on the current turn passes the intake block and writes one audit line', () => {
  const home = mkScratch('pm-note-intakeb-');
  try {
    writeDecisions(home, PM, []);
    const tp = currentNoteTranscript(home, 'current turn note');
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
    assert.equal(lines[0].task_id, ID26);
    assert.equal(lines[0].hook, 'pm-intake-b');
    assert.equal(lines[0].rule, 'intake-verdict');
    assert.equal(lines[0].reason, 'current turn note');
  } finally {
    rmScratch(home);
  }
});

test('pm-intake-b: the same transcript without a note still blocks', () => {
  const home = mkScratch('pm-note-intakeb-n-');
  try {
    writeDecisions(home, PM, []);
    const tp = currentNoteTranscript(home, '');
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
        { type: 'tool_use', name: 'Bash', input: { command: `fleet task accept ${ID26} --note "stale note"` } },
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
        { type: 'tool_use', name: 'Bash', input: { command: `fleet task accept ${ID26} --note "latest note"` } },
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
    assert.equal(audit[0].task_id, ID26, 'the subject is the latest call\'s own task id');
    assert.equal(audit[0].reason, 'latest note');
  } finally {
    rmScratch(home);
  }
});

test('pm-intake-c: PM seat with a note passes a scope-denied task go and writes one audit line', () => {
  const home = mkScratch('pm-note-intakec-');
  try {
    writeDecisions(home, PM, []);
    const r = runHook('pm-intake-c.js',
      { tool_name: 'Bash', tool_input: { command: taskGo('operator override') }, session_id: 'pm-note-intakec-test' },
      { seat: PM, home });
    assert.equal(r.status, 0, `expected allow (exit 0), got ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, '', `expected no deny JSON on the pass, got ${r.stdout}`);
    const lines = passLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].seat, PM);
    assert.equal(lines[0].task_id, ID26);
    assert.equal(lines[0].hook, 'pm-intake-c');
    assert.equal(lines[0].rule, 'constraint-compliance');
    assert.equal(lines[0].reason, 'operator override');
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
