'use strict';
// pm-force (autopilot side, fleet slice H counterpart): the PM-seat forced bypass of the four
// guard hooks — one-line reason of at most 300 chars, seat via the shared resolver, one audit
// line per bypass at ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/pm-force-audit.jsonl (the
// persistent state home; AUTOPILOT_LIVE_DIR keeps its test-isolation override) with the fleet
// field set {namespace, atMs, actor, target, op, skipped, reason}.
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

function mkScratch(prefix) {
  return fs.mkdtempSync(path.join(scratchBase(), prefix));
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

// The e2e cases read the audit where runHook's AUTOPILOT_LIVE_DIR override puts it: the sandboxed
// live dir. (The default persistent home — XDG_STATE_HOME — is pinned by the lib audit test below.)
function auditLines(home) {
  const file = path.join(home, 'live', 'pm-force-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

// A Bash command pm-terminal-call-guard refuses regardless of task state or gate mode: a terminal
// call on the side of a pipe. Both ids are canonical 26-char, so no prefix resolve or task read
// happens before the pipe problem is raised — a deterministic red case. (Two plain calls in one
// command no longer block — 2e21ee6edf dropped the multi-call rule — so the pipe side is the
// blocking shape these e2e cases pin; pm-force's reason/target extraction treats it exactly like
// the old two-call form. The pipe rule is retired-log-only, so the cases that expect a BLOCK set
// AUTOPILOT_GATE_ASSUME_BLOCK=1 — the same knob the guard's own suite uses.)
function twoCalls(force) {
  const suffix = force ? ` --force --reason "${force}"` : '';
  return `fleet task accept ${ID26}; fleet task reject ${ID26}${suffix} | tee out.txt`;
}

// A Bash poll loop foreman-guard denies for ANY session (poll_scope=all, enforce-from in the
// past): the pm-force flag rides on the echo, the loop stays intact for the poll detector.
const POLL_CMD = 'echo --force --reason "operator override"; until test -f /tmp/pm-force-never-ready; do sleep 5; done';

// A `fleet task go` whose --scope lacks the compliance line: pm-intake-c denies it, no external
// files needed.
function taskGo(force) {
  const suffix = force ? ` --force --reason "${force}"` : '';
  return `fleet task go ${ID26} --scope "裸 sha 而已"${suffix}`;
}

// A two-turn Stop transcript: the current turn's assistant message carries a Bash tool_use with a
// non-empty --force --reason, plus an advice reply (建議 + 選項) that needs an intake verdict.
function currentForceTranscript(home) {
  const p = path.join(home, 'current.jsonl');
  const lines = [
    { type: 'user', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: 'turn1 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'turn1 done' }] } },
    { type: 'user', timestamp: '2026-12-01T10:05:00.000Z', message: { role: 'user', content: 'turn2 ask' } },
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'Bash', input: { command: `fleet task accept ${ID26} --force --reason "current turn reason"` } },
      { type: 'text', text: '建議改用目錄打包。選項 A) 打包 B) vzdump' },
    ] } },
  ];
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

test('lib: the reason is one line of at most 300 chars; empty, multi-line or over-long counts as absent', () => {
  const bash = (r) => pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --force --reason "${r}"` });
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
  assert.equal(b(`fleet task accept ${ID26} --force --reason "reason with spaces"`), 'reason with spaces');
  assert.equal(b(`fleet task accept ${ID26} --force --reason=glued`), 'glued');
  assert.equal(b(`fleet task accept ${ID26} --force --reason bareword`), 'bareword');
  assert.equal(b(`fleet task accept ${ID26} --force --reason ""`), '');
  assert.equal(b(`fleet task accept ${ID26} --force --reason=`), '');
  assert.equal(b(`fleet task accept ${ID26} --force --reason= nextarg`), ''); // must not steal nextarg
  assert.equal(b(`fleet task accept ${ID26} --force --reason=\tnextarg`), ''); // tab-separated empty glued value too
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

// Regression: the seat must resolve from the ALTERNATE env var (not only FLEET_ADDRESS) and a
// host suffix (@host) on the member address must be stripped — the same assertions the pre-migration
// suite carried, re-expressed through the withEnv helper against the shared resolver.
test('lib: seat resolution accepts the alternate env var and strips a host suffix', () => {
  withEnv({ FLEET_ADDRESS: undefined, AUTOPILOT_FLEET_ADDRESS: PM, CLAUDE_CODE_SESSION_ID: undefined }, () => {
    assert.equal(pmForce.isPmSeat(), true, 'alternate env var (no FLEET_ADDRESS) must still be PM');
  });
  withEnv({ FLEET_ADDRESS: 'x/y/pm--claude@host', AUTOPILOT_FLEET_ADDRESS: 'x/y/pm--claude@host', CLAUDE_CODE_SESSION_ID: undefined }, () => {
    assert.equal(pmForce.isPmSeat(), true, 'host suffix must be stripped before the member check');
  });
  withEnv({ FLEET_ADDRESS: 'x/y/pm--claude@host', AUTOPILOT_FLEET_ADDRESS: undefined, CLAUDE_CODE_SESSION_ID: undefined }, () => {
    assert.equal(pmForce.isPmSeat(), true);
  });
  withEnv({ FLEET_ADDRESS: undefined, AUTOPILOT_FLEET_ADDRESS: undefined, CLAUDE_CODE_SESSION_ID: undefined }, () => {
    assert.equal(pmForce.isPmSeat(), false, 'no seat env at all is not a PM seat');
  });
});

test('lib: target is the task id, else a seat address, else null', () => {
  assert.equal(pmForce.targetOf('Bash', { command: `fleet task accept ${ID26}` }), ID26);
  assert.equal(pmForce.targetOf('mcp__fleet__send', { to: 'ns/host/gpu-lead--claude', content: '請回報 run id' }), 'ns/host/gpu-lead--claude');
  assert.equal(pmForce.targetOf('Bash', { command: 'ls /tmp' }), null);
  // a task id in the same call wins over a seat
  assert.equal(pmForce.targetOf('Bash', { command: `fleet send ns/pm/pm--claude re ${ID26}` }), ID26);
});

// Review MUST-FIX (audit-reason-target): a task id mentioned ONLY in the force reason must not
// replace the real destination in the audit target. Red before the fix: targetOf scanned the raw
// Bash command including the --force --reason value, so an unrelated id in the reason won the target.
test('lib: an id in the force reason does not become the audit target of a seat-bound call', () => {
  const UNRELATED = '01M9REQBEPA0D22J8S571AVPSF'; // 26-char Crockford, unrelated to the destination
  const cmd = `fleet send ns/host/worker--claude 請回報 --force --reason "關於 ${UNRELATED} 的裁示"`;
  assert.equal(pmForce.forceReason('Bash', { command: cmd }), `關於 ${UNRELATED} 的裁示`);
  assert.equal(pmForce.targetOf('Bash', { command: cmd }), 'ns/host/worker--claude');
  // the real destination id still wins when present, and the reason's id never leaks into it
  const cmd2 = `fleet task accept ${ID26} --force --reason "關於 ${UNRELATED} 的裁示"`;
  assert.equal(pmForce.targetOf('Bash', { command: cmd2 }), ID26);
  withEnv({ FLEET_ADDRESS: PM, AUTOPILOT_FLEET_ADDRESS: PM }, () => {
    assert.equal(pmForce.decision('Bash', { command: cmd }, process.env).target, 'ns/host/worker--claude');
  });
  // the reason itself is untouched: the audit row still carries it
  const home = mkScratch('pm-force-target-');
  try {
    const env = { ...process.env, HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live'), FLEET_ADDRESS: PM, AUTOPILOT_FLEET_ADDRESS: PM };
    const d = pmForce.decision('Bash', { command: cmd }, env);
    assert.equal(d.reason, `關於 ${UNRELATED} 的裁示`);
    const file = pmForce.audit({ op: d.op, target: d.target, skipped: ['pm-terminal-call-guard'], reason: d.reason }, env);
    const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
    assert.equal(row.target, 'ns/host/worker--claude');
    assert.equal(row.reason, `關於 ${UNRELATED} 的裁示`);
  } finally {
    rmScratch(home);
  }
});

// Review MUST-FIX (force-value-rescan): a REJECTED value is consumed, so flag-looking text inside
// a rejected multi-line or over-long reason is never re-read as another --force --reason. Red before the
// fix: the scanner cursor sat right after the flag, so the embedded occurrence matched and its
// value leaked out as a valid reason.
test('lib: flag text inside a rejected reason is not re-scanned as a new force', () => {
  const b = (c) => pmForce.forceReason('Bash', { command: c });
  const EMBED = `leaked ${ID26}`;
  // multi-line rejected reason embedding a valid flag: nothing leaks
  assert.equal(b(`fleet task accept ${ID26} --force --reason "line1\nline2 --force --reason ${EMBED}"`), '');
  // over-long (335 > 300 chars) rejected reason embedding a valid flag: nothing leaks
  const over = `'${'x'.repeat(284)} --force --reason ${EMBED}'`;
  assert.equal(over.length - 2, 335);
  assert.equal(b(`fleet task accept ${ID26} --force --reason ${over}`), '');
  // a genuinely valid second occurrence (after a fully consumed, rejected first one) still wins
  assert.equal(b(`fleet task accept ${ID26} --force --reason "a\nb" --force --reason ok`), 'ok');
});

// Review MUST-FIX (force-token-boundary): the flag is only a standalone option token — at the
// start of the command or after whitespace, and NOT inside a quoted string. A flag suffix inside
// an ordinary argument (worker--claude, fix--force --reason) or the whole thing inside the quoted
// message body is message text, not a force. Red before the fix: the scrubber matched the quoted
// `fix--force --reason 01M9…` occurrence and blanked the task id in the message, so the audit target
// fell back to the seat address instead of the id (the id must win — task id first).
test('lib: the flag must be a standalone unquoted token; a quoted fix--force --reason is message text', () => {
  const TID = '01M9REQBEPA0D22J8S571AVPSF';
  const cmd = `fleet send ns/host/worker--claude --force --reason ok "review fix--force --reason ${TID}"`;
  assert.equal(pmForce.forceReason('Bash', { command: cmd }), 'ok');
  assert.equal(pmForce.targetOf('Bash', { command: cmd }), TID);
  withEnv({ FLEET_ADDRESS: PM, AUTOPILOT_FLEET_ADDRESS: PM }, () => {
    assert.equal(pmForce.decision('Bash', { command: cmd }, process.env).target, TID);
  });
  // a flag suffix inside an ordinary argument is never a flag
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet send ns/host/worker--force --reason hi' }), '');
  // the flag inside the quoted message body is message text, not a force
  assert.equal(pmForce.forceReason('Bash', { command: `fleet send ns/host/worker--claude "review fix--force --reason ${TID}"` }), '');
});

// Review PMF3: the scanner used to track quote state with its own guess instead of bash's word
// rules. Red before the fix: (1) the apostrophe in `# don't retry` opened a phantom single
// quote that swallowed the real flag on the next line; (2) the escaped space in
// `review\ --force --reason=ok` did not glue the flag into the message word, so it wrongly counted;
// (3) the escaped apostrophe in `don\'t` opened a phantom quote that swallowed the real flag.
test('lib: the scanner follows bash word rules (comments, backslash escapes, command segments)', () => {
  const b = (c) => pmForce.forceReason('Bash', { command: c });
  // a # at the start of a word comments out the rest of the line: the apostrophe inside is inert
  assert.equal(b(`# don't retry\nfleet send ns/host/worker--claude --force --reason ok hi`), 'ok');
  // an escaped space glues the following text into the current word: message text, not a force
  assert.equal(b(`fleet send ns/host/worker--claude review\\ --force --reason=ok`), '');
  // an escaped quote does not open a quote: the flag after it is a standalone word
  assert.equal(b(`fleet send ns/host/worker--claude don\\'t --force --reason ok`), 'ok');
  // a flag at the end of one command never steals a word from the next command
  assert.equal(b(`fleet task accept ${ID26} --force --reason\necho ok`), '');
  // a mid-line comment after the value does not eat it
  assert.equal(b(`fleet task accept ${ID26} --force --reason ok # don't retry`), 'ok');
});

// Review PMF4 (quoted-source): a word only counts as the flag when its leading --force --reason chars
// sit OUTSIDE quotes and unescaped. A quoted word that merely RESOLVES to --force --reason=… is
// message text — in the reason extraction AND in the audit-target scrub (a quoted
// flag-prefixed word the scrubber would otherwise blank keeps its id findable). Red before the
// fix: the tokenizer dropped the quote provenance, so "--force --reason=please review" (a message
// argument) counted as a flag and the scrubber blanked quoted flag-prefixed words.
test('lib: a flag word that opens inside a quote (or under a backslash) is message text', () => {
  const b = (c) => pmForce.forceReason('Bash', { command: c });
  const TID = '01M7RSNEWJ85N4906CNC4Z3QFX';
  // the PMF4 example: the quoted word resolves to --force --reason=please review but is a message argument
  assert.equal(b(`fleet send ns/host/worker--claude "--force --reason=please review"`), '');
  assert.equal(b(`fleet send ns/host/worker--claude '--force --reason=please review'`), '');
  assert.equal(b(`fleet send ns/host/worker--claude "--force --reason please review"`), '');
  // an escaped head resolves to the flag too, but the head chars are not raw
  assert.equal(b(`fleet task accept ${TID} \\-\\-pm-force ok`), '');
  // an empty quoted segment before the head keeps the head raw: bash sees the same option
  assert.equal(b(`fleet send ns/host/worker--claude ""--force --reason=hi`), 'hi');
  // a raw head with a quoted VALUE still counts (the value is literal text)
  assert.equal(b(`fleet task accept ${TID} --force --reason="a b"`), 'a b');
  // the audit target: a quoted flag-prefixed word stays put, so the id in it is still findable
  const cmd = `fleet send ns/host/worker--claude "--force --reason=review ${TID}"`;
  assert.equal(pmForce.forceReason('Bash', { command: cmd }), '');
  assert.equal(pmForce.targetOf('Bash', { command: cmd }), TID);
  withEnv({ FLEET_ADDRESS: WORKER, AUTOPILOT_FLEET_ADDRESS: WORKER }, () => {
    // no valid flag -> no notPm tag either
    assert.equal(pmForce.decision('Bash', { command: cmd }, process.env).notPm, false);
  });
});

// Review PMF4 (reason-char-limits): a value carrying an UNQUOTED shell operator or expansion is
// not a reason: the flag counts as carrying none. Raw > < | & ; or a backtick anywhere, a $ at
// the value's head, or a raw $ followed by a raw ( or {; the same chars inside quotes or
// backslash-escaped are literal text and stay reason material. Red before the fix: >out and
// $(:) were accepted as reasons.
test('lib: a reason with raw shell operators or expansions counts as no reason', () => {
  const b = (c) => pmForce.forceReason('Bash', { command: c });
  // the PMF4 examples
  assert.equal(b('fleet send ns/host/worker--claude --force --reason >out'), '');
  assert.equal(b('fleet send ns/host/worker--claude --force --reason=$(:)'), '');
  assert.equal(b('fleet send ns/host/worker--claude --force --reason "a > b"'), 'a > b');
  // the other raw operators and expansions
  assert.equal(b(`fleet task accept ${ID26} --force --reason <in`), '');
  assert.equal(b(`fleet task accept ${ID26} --force --reason=$(date)`), '');
  assert.equal(b(`fleet task accept ${ID26} --force --reason \$HOME`), '');
  assert.equal(b(`fleet task accept ${ID26} --force --reason=\${HOME}`), '');
  assert.equal(b(`fleet task accept ${ID26} --force --reason \`touch x\``), '');
  // the same >/< chars quoted or escaped are literal text: accepted — but an escaped $ outside
  // '…' still taints the whole command (PMF6: only single-quoted literals are exempt)
  assert.equal(b(`fleet task accept ${ID26} --force --reason "a>b c<d"`), 'a>b c<d');
  assert.equal(b(`fleet task accept ${ID26} --force --reason a\\>b`), 'a>b');
  assert.equal(b(`fleet task accept ${ID26} --force --reason "a\\$b"`), '');
  assert.equal(b(`fleet task accept ${ID26} --force --reason 'a$b'`), 'a$b');
  withEnv({ FLEET_ADDRESS: WORKER, AUTOPILOT_FLEET_ADDRESS: WORKER }, () => {
    // a raw-operator value is NO flag at all: no bypass, no notPm tag, no target
    const d = pmForce.decision('Bash', { command: `fleet task accept ${ID26} --force --reason >out` }, process.env);
    assert.equal(d.bypass, false);
    assert.equal(d.notPm, false);
    assert.equal(d.reason, '');
    assert.equal(d.target, null);
  });
});

// Review PMF5 (expansion-taint) / PMF6 (whole-command): a Bash command carrying a shell
// expansion ANYWHERE outside single quotes — $(…), ${…}, a $ followed by a letter or digit, or
// a backtick, raw, in "…", or escaped — does not recognize --force --reason AT ALL, no matter which
// segment the flag sits in, because bash expands it before the fleet CLI ever parses a word
// (the inner `--force --reason=ok` of `--force --reason=$(true --force --reason=ok )` used to read as a flag of
// its own; the pipe in $(date | cat) split the segment so the flag after the ) read as real).
// Only single-quoted literals are unaffected. Red before the fix: the unquoted and "…" cases
// returned 'ok' (the embedded/spliced flag read as real).
test('lib: a command with an expansion anywhere outside single quotes does not recognize --force --reason', () => {
  const b = (c) => pmForce.forceReason('Bash', { command: c });
  // the PMF5 case: the inner --force --reason=ok is spliced in by $(…) and must not read as a flag
  assert.equal(b(`fleet send ns/host/worker--claude --force --reason=$(true --force --reason=ok )`), '');
  // a "…" expansion in a SEPARATE word taints the whole command, even though the flag itself is clean
  assert.equal(b(`fleet send ns/host/worker--claude "$(date)" --force --reason ok`), '');
  // the SAME word single-quoted is a literal: the flag is still recognized
  assert.equal(b(`fleet send ns/host/worker--claude '$(date)' --force --reason ok`), 'ok');
  // a ${…} parameter expansion, raw or "…", taints
  assert.equal(b(`fleet send ns/host/worker--claude --force --reason=\${HOME}`), '');
  assert.equal(b(`fleet send ns/host/worker--claude --force --reason "\${HOME}"`), '');
  // a $name / $1 expansion (a $ followed by a letter or a digit) taints
  assert.equal(b(`fleet send ns/host/worker--claude "$1" --force --reason ok`), '');
  assert.equal(b(`fleet send ns/host/worker--claude $HOME --force --reason ok`), '');
  // a raw or "…" backtick taints
  assert.equal(b('fleet send ns/host/worker--claude `date` --force --reason ok'), '');
  assert.equal(b('fleet send ns/host/worker--claude "`date`" --force --reason ok'), '');
  // the taint is per WHOLE COMMAND: even a clean sibling segment of a ; list no longer recognizes its own flag
  assert.equal(b(`fleet send ns/host/worker--claude --force --reason ok; echo $(date)`), '');
  // an escaped \$ outside '…' still taints (kind 2 is not a single-quoted literal)
  assert.equal(b(`fleet send ns/host/worker--claude "\\$HOME" --force --reason ok`), '');
  // a tainted flag is NO flag at all: no bypass (PM) and no notPm tag (non-PM), and no target
  const cmd = `fleet send ns/host/worker--claude "$(date)" --force --reason ok`;
  withEnv({ FLEET_ADDRESS: PM, AUTOPILOT_FLEET_ADDRESS: PM }, () => {
    const d = pmForce.decision('Bash', { command: cmd }, process.env);
    assert.equal(d.bypass, false);
    assert.equal(d.notPm, false);
    assert.equal(d.reason, '');
    assert.equal(d.target, null);
  });
  withEnv({ FLEET_ADDRESS: WORKER, AUTOPILOT_FLEET_ADDRESS: WORKER }, () => {
    const d = pmForce.decision('Bash', { command: cmd }, process.env);
    assert.equal(d.notPm, false, 'a tainted flag must not carry the notPm tag either');
  });
});

// Review PMF6 (whole-command-expansion): the pipe in $(date | cat) ends a command segment, so
// the expansion and the --force --reason landed in DIFFERENT segments and the per-segment taint let
// the flag after the closing ) read as real. The rule is now per WHOLE command. Red before the
// fix: both no-flag cases returned 'ok'.
test('lib: an expansion in another segment does not recognize --force --reason (PMF6 pipe case)', () => {
  const b = (c) => pmForce.forceReason('Bash', { command: c });
  // the PMF6 case: $(date | cat) splits the segment; the flag after the ) must not count
  assert.equal(b('fleet send ns/host/worker--claude $(date | cat) --force --reason ok'), '');
  // an expansion in the SIBLING command of a ; list taints the whole command too
  assert.equal(b('echo $(date); fleet send ns/host/worker--claude --force --reason ok hi'), '');
  // the same words single-quoted are a literal: the flag is still recognized, reason ok
  assert.equal(b("fleet send ns/host/worker--claude '$(date | cat)' --force --reason ok"), 'ok');
  // the tainted flag is NO flag at all: no bypass (PM) and no notPm tag (non-PM), and no target
  const cmd = 'fleet send ns/host/worker--claude $(date | cat) --force --reason ok';
  withEnv({ FLEET_ADDRESS: PM, AUTOPILOT_FLEET_ADDRESS: PM }, () => {
    const d = pmForce.decision('Bash', { command: cmd }, process.env);
    assert.equal(d.bypass, false);
    assert.equal(d.notPm, false);
    assert.equal(d.reason, '');
    assert.equal(d.target, null);
  });
  withEnv({ FLEET_ADDRESS: WORKER, AUTOPILOT_FLEET_ADDRESS: WORKER }, () => {
    assert.equal(pmForce.decision('Bash', { command: cmd }, process.env).notPm, false);
  });
});

// Review PMF4 (consumed-value-rescan): the value word of a bare --force --reason is CONSUMED whether
// it is accepted or rejected — an over-long value is not re-read as a --force --reason= of its own, in
// the reason loop NOR in the audit-target scrubber. Red before the fix: --force --reason followed by
// --force --reason= + 300 x's accepted the 300 x's (the 311-char value was rejected, then its interior
// was re-parsed as a new flag).
test('lib: a consumed value word is never re-scanned as a new force', () => {
  const b = (c) => pmForce.forceReason('Bash', { command: c });
  const big = `'--force --reason=${'x'.repeat(294)}'`; // quoted, 17 + 294 = 311 chars: over MAX_REASON
  assert.equal(big.length, 313);
  // the PMF4 example: the over-long value is consumed, the 300 x's do not leak out
  const cmd = `fleet send ns/host/worker--claude --force --reason ${big}`;
  assert.equal(b(cmd), '');
  withEnv({ FLEET_ADDRESS: PM, AUTOPILOT_FLEET_ADDRESS: PM }, () => {
    const d = pmForce.decision('Bash', { command: cmd }, process.env);
    assert.equal(d.bypass, false);
    assert.equal(d.notPm, false);
    assert.equal(d.reason, '');
    assert.equal(d.target, null);
  });
  // a rejected value is skipped, so a genuinely valid second occurrence still wins
  assert.equal(b(`fleet task accept ${ID26} --force --reason "a\nb" --force --reason=ok`), 'ok');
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
    // An explicit AUTOPILOT_LIVE_DIR override keeps its test-isolation behaviour: the audit lands
    // in the override directory even without XDG_STATE_HOME (01M9REQBEPA0D22J8S571AVPSF).
    const noState = { ...env, XDG_STATE_HOME: undefined };
    assert.equal(pmForce.auditFile(noState), path.join(home, 'live', 'pm-force-audit.jsonl'));
    // A refused AUTOPILOT_LIVE_DIR override (a plain file) must never break the caller: the audit
    // falls back to the persistent state home instead of throwing or returning null. env carries
    // no XDG_STATE_HOME, so the fallback is $HOME/.local/state (sandboxed home).
    const blocked = path.join(home, 'blocked-file');
    fs.writeFileSync(blocked, 'x');
    const refused = pmForce.audit({ op: 'Bash', skipped: [], reason: 'r' }, { ...env, AUTOPILOT_LIVE_DIR: blocked });
    assert.equal(refused, path.join(home, '.local', 'state', 'autopilot', 'pm-force-audit.jsonl'));
    assert.ok(fs.existsSync(refused), 'the fallback file must have been written');
    // The persistent default (01M9REQBEPA0D22J8S571AVPSF): with no AUTOPILOT_LIVE_DIR the audit
    // goes to ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/ — dir 0700, file 0600 — NOT the
    // RAM-backed live-state base. A sandbox HOME only; the real directories are never touched.
    const home2 = mkScratch('pm-force-audit-state-');
    try {
      const stateEnv = { HOME: home2, XDG_STATE_HOME: path.join(home2, 'xdg-state') };
      const f = pmForce.audit({ op: 'Bash', target: ID26, skipped: ['pm-terminal-call-guard'], reason: 'r' }, stateEnv);
      assert.equal(f, path.join(home2, 'xdg-state', 'autopilot', 'pm-force-audit.jsonl'));
      assert.equal(pmForce.auditFile(stateEnv), f);
      assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700, 'audit dir must be 0700');
      assert.equal(fs.statSync(f).mode & 0o777, 0o600, 'audit file must be 0600');
      // no XDG_STATE_HOME -> $HOME/.local/state
      const bare = { HOME: home2 };
      assert.equal(pmForce.auditFile(bare), path.join(home2, '.local', 'state', 'autopilot', 'pm-force-audit.jsonl'));
      // AUTOPILOT_PM_FORCE_AUDIT replaces the whole file path
      const ovr = path.join(home2, 'custom-audit.jsonl');
      assert.equal(pmForce.auditFile({ ...stateEnv, AUTOPILOT_PM_FORCE_AUDIT: ovr }), ovr);
      assert.equal(pmForce.audit({ op: 'Bash', skipped: [], reason: 'r' }, { ...stateEnv, AUTOPILOT_PM_FORCE_AUDIT: ovr }), ovr);
      assert.ok(fs.existsSync(ovr), 'the override file must have been written');
    } finally {
      rmScratch(home2);
    }
  } finally {
    rmScratch(home);
  }
});

function writeFakeFleet(home, { addr, exitCode = 0, sleepSec = 0 } = {}) {
  const fleet = path.join(home, 'fleet');
  const calls = path.join(home, 'fleet-calls.log');
  fs.writeFileSync(calls, '');
  let body = `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(calls)}\n`;
  if (sleepSec) body += `exec sleep ${sleepSec}\n`;
  else if (addr !== undefined) body += `printf '%s\\n' ${JSON.stringify(addr)}\n`;
  body += `exit ${exitCode}\n`;
  fs.writeFileSync(fleet, body, { mode: 0o755 });
  return { fleet, calls };
}

function actorEnv(home, fleet, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: path.join(home, 'state'),
    AUTOPILOT_LIVE_DIR: path.join(home, 'live'),
    FLEET_BIN: fleet,
    AUTOPILOT_IDENTITY_CACHE: '0',
    ...extra,
  };
}

function lastAuditRow(home) {
  const file = path.join(home, 'live', 'pm-force-audit.jsonl');
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return rows[rows.length - 1];
}

test('lib: audit actor resolves from whoamiSession when no address env is set', () => {
  const home = mkScratch('pm-force-actor-whoami-');
  try {
    const { fleet, calls } = writeFakeFleet(home, { addr: 'ns/ctl/pm--claude@abc' });
    const env = actorEnv(home, fleet, { CLAUDE_CODE_SESSION_ID: 'sess-actor-whoami' });
    pmForce.audit({ op: 'Bash', skipped: [], reason: 'r' }, env);
    assert.equal(lastAuditRow(home).actor, 'ns/ctl/pm--claude');
    assert.match(fs.readFileSync(calls, 'utf8'), /whoami --session sess-actor-whoami/);
  } finally {
    rmScratch(home);
  }
});

test('lib: audit actor replaces a fleet-cli whoami address with FLEET_SEAT, else unknown', () => {
  const home = mkScratch('pm-force-actor-seat-');
  try {
    const { fleet } = writeFakeFleet(home, { addr: 'ns/ctl/fleet-cli' });
    const withSeat = actorEnv(home, fleet, { CLAUDE_CODE_SESSION_ID: 'sess-actor-seat-1', FLEET_SEAT: 'pm--claude' });
    pmForce.audit({ op: 'Bash', skipped: [], reason: 'r' }, withSeat);
    assert.equal(lastAuditRow(home).actor, 'ns/ctl/pm--claude');
    const noSeat = actorEnv(home, fleet, { CLAUDE_CODE_SESSION_ID: 'sess-actor-seat-2' });
    pmForce.audit({ op: 'Bash', skipped: [], reason: 'r' }, noSeat);
    assert.equal(lastAuditRow(home).actor, 'unknown');
  } finally {
    rmScratch(home);
  }
});

test('lib: whoami failure or timeout leaves actor unknown and still writes the audit row', () => {
  const failHome = mkScratch('pm-force-actor-fail-');
  try {
    const { fleet } = writeFakeFleet(failHome, { exitCode: 3 });
    const env = actorEnv(failHome, fleet, { CLAUDE_CODE_SESSION_ID: 'sess-actor-fail' });
    const file = pmForce.audit({ op: 'Bash', target: ID26, skipped: [], reason: 'r' }, env);
    assert.equal(file, path.join(failHome, 'live', 'pm-force-audit.jsonl'));
    const row = lastAuditRow(failHome);
    assert.equal(row.actor, 'unknown');
    assert.equal(row.target, ID26);
  } finally {
    rmScratch(failHome);
  }
  const timeoutHome = mkScratch('pm-force-actor-timeout-');
  try {
    const { fleet } = writeFakeFleet(timeoutHome, { addr: 'ns/ctl/pm--claude', sleepSec: 5 });
    const env = actorEnv(timeoutHome, fleet, { CLAUDE_CODE_SESSION_ID: 'sess-actor-timeout' });
    const file = pmForce.audit({ op: 'Bash', target: ID26, skipped: [], reason: 'r' }, env);
    assert.equal(file, path.join(timeoutHome, 'live', 'pm-force-audit.jsonl'));
    const row = lastAuditRow(timeoutHome);
    assert.equal(row.actor, 'unknown');
    assert.equal(row.target, ID26);
  } finally {
    rmScratch(timeoutHome);
  }
});

test('lib: an address env skips the whoami lookup entirely', () => {
  const home = mkScratch('pm-force-actor-env-');
  try {
    const { fleet, calls } = writeFakeFleet(home, { addr: 'ns/ctl/should-not-be-used' });
    const env = actorEnv(home, fleet, {
      FLEET_ADDRESS: 'ns/ctl/pm--claude@host',
      CLAUDE_CODE_SESSION_ID: 'sess-actor-env',
    });
    pmForce.audit({ op: 'Bash', skipped: [], reason: 'r' }, env);
    assert.equal(lastAuditRow(home).actor, 'ns/ctl/pm--claude');
    assert.equal(fs.readFileSync(calls, 'utf8'), '');
  } finally {
    rmScratch(home);
  }
});

test('lib negative control: removing the whoami lookup makes the session actor case fail', () => {
  const home = mkScratch('pm-force-actor-mutant-');
  const srcPath = path.join(__dirname, 'pm-force.js');
  const mutantPath = path.join(__dirname, `.pm-force-mutant-${process.pid}-${Date.now()}.js`);
  try {
    const src = fs.readFileSync(srcPath, 'utf8');
    const needle = '    const res = whoamiSession(sid, { timeoutMs: 1500, env: e, binPath: fleetBin(e) });';
    const mutated = src.replace(needle, '    const res = { ok: false, address: null };');
    assert.notEqual(mutated, src, 'mutation anchor must hit');
    fs.writeFileSync(mutantPath, mutated);
    const mutant = require(mutantPath);
    const { fleet } = writeFakeFleet(home, { addr: 'ns/ctl/pm--claude@abc' });
    const env = actorEnv(home, fleet, { CLAUDE_CODE_SESSION_ID: 'sess-actor-mutant' });
    const realFile = pmForce.audit({ op: 'Bash', skipped: [], reason: 'r' }, env);
    assert.equal(JSON.parse(fs.readFileSync(realFile, 'utf8').trim()).actor, 'ns/ctl/pm--claude');
    mutant.audit({ op: 'Bash', skipped: [], reason: 'r' }, env);
    assert.equal(lastAuditRow(home).actor, 'unknown');
  } finally {
    rmScratch(home);
    fs.rmSync(mutantPath, { force: true });
  }
});

test('structural: exactly the three guard hooks call lib/pm-force.js (red-line guards do not)', () => {
  const target = path.join(HOOKS, 'lib', 'pm-force.js');
  const callers = new Set();
  // Recursively enumerate every production JavaScript file under hooks/ (subdirectories such as
  // _shared and lib included); test files and the module itself are not callers.
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(p); continue; }
      if (!entry.name.endsWith('.js') || entry.name.endsWith('.test.js')) continue;
      if (path.resolve(p) === target) continue;
      // Static require of a relative specifier: resolve it against the requiring file and see
      // whether it lands on lib/pm-force.js, whatever the spelling ('./lib/…', '../lib/…').
      const text = fs.readFileSync(p, 'utf8');
      const requireRe = /require\(\s*(['"])(\.[^'"]*)\1\s*\)/g;
      let m;
      while ((m = requireRe.exec(text)) !== null) {
        if (path.resolve(path.dirname(p), m[2]) === target) callers.add(path.relative(HOOKS, p));
      }
    }
  };
  walk(HOOKS);
  assert.deepEqual([...callers].sort(), [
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
      { seat: PM, home, extra: { AUTOPILOT_GATE_ASSUME_BLOCK: '1' } });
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
    // Regression: the bypass still announces itself on stderr (pre-migration assertion, kept).
    assert.match(r.stderr, /pm-force 放行/);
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
      { seat: WORKER, home: h1, extra: { AUTOPILOT_GATE_ASSUME_BLOCK: '1' } });
    assert.equal(r.status, 2, `expected block (exit 2), got ${r.status}`);
    assert.match(r.stderr, /pm_force_not_pm/);
    assert.equal(auditLines(h1).length, 0, 'no audit line for a non-PM');
  } finally {
    rmScratch(h1);
  }

});

test('PM seat without a valid flag is still blocked, with no audit line and no notPm tag', () => {
  // no flag at all
  const h1 = mkScratch('pm-force-noflag1-');
  try {
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: twoCalls() }, session_id: 'pm-force-noflag' },
      { seat: PM, home: h1, extra: { AUTOPILOT_GATE_ASSUME_BLOCK: '1' } });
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
      { seat: PM, home: h2, extra: { AUTOPILOT_GATE_ASSUME_BLOCK: '1' } });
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
      { seat: PM, home: h3, extra: { AUTOPILOT_GATE_ASSUME_BLOCK: '1' } });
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
  // Negative control (force-value-rescan): a multi-line reason that EMBEDS a valid-looking
  // `--force --reason` must not leak the embedded value through a real guard.
  const h5 = mkScratch('pm-force-noflag5-');
  try {
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: twoCalls(`line1\nline2 --force --reason embedded ${ID26}`) }, session_id: 'pm-force-embed' },
      { seat: PM, home: h5, extra: { AUTOPILOT_GATE_ASSUME_BLOCK: '1' } });
    assert.equal(r.status, 2, `expected block (exit 2) for flag text inside a rejected reason, got ${r.status}: ${r.stderr}`);
    assert.equal(auditLines(h5).length, 0, 'an embedded flag in a rejected reason must not bypass or audit');
  } finally {
    rmScratch(h5);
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
        tool_input: { command: 'cat ~/.claude/settings.json --force --reason "operator override"' },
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

// ---- CLI-native `--force --reason <x>` (the fleet CLI has no --force --reason flag) ----

function cliTwoCalls(tail) {
  return `fleet task accept ${ID26}; fleet task reject ${ID26}${tail} | tee out.txt`;
}

test('lib: the CLI-native --force --reason is read as a force reason (bare, quoted, = form)', () => {
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet task accept X --force --reason "readback probe"' }), 'readback probe');
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet task accept X --reason ok --force' }), 'ok');
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet task accept X --force --reason=ok' }), 'ok');
  // negative controls: --force alone, --reason alone, empty, other segment, quoted flag
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet task accept X --force' }), '');
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet task accept X --reason ok' }), '');
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet task accept X --force --reason ""' }), '');
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet a --force; fleet b --reason ok' }), '');
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet a "--force" --reason ok' }), '');
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet a --force --reason "x" > out' }), 'x');
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet a --force --reason x>y' }), '');
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet a --force --reason "$(date)"' }), '');
  // an id mentioned only in the CLI reason is not the audit target
  const other = '01M9AAAAAAAAAAAAAAAAAAAAAA';
  assert.equal(pmForce.targetOf('Bash', { command: `fleet task accept ${ID26} --force --reason "see ${other}"` }), ID26);
});

test('pm-terminal-call-guard: PM seat with --force --reason passes a blocked call and writes one audit line', () => {
  const home = mkScratch('pm-force-cli-');
  try {
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: cliTwoCalls(' --force --reason "readback probe"') }, session_id: 'pm-force-cli' },
      { seat: PM, home, extra: { AUTOPILOT_GATE_ASSUME_BLOCK: '1' } });
    assert.equal(r.status, 0, `expected allow (exit 0), got ${r.status}: ${r.stderr}`);
    const lines = auditLines(home);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].actor, PM);
    assert.equal(lines[0].target, ID26);
    assert.deepEqual(lines[0].skipped, ['pm-terminal-call-guard']);
    assert.equal(lines[0].reason, 'readback probe');
  } finally {
    rmScratch(home);
  }
});

test('pm-terminal-call-guard: --force --reason from a non-PM seat is blocked + pm_force_not_pm; PM with --force only is blocked', () => {
  const h1 = mkScratch('pm-force-cli-notpm-');
  try {
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: cliTwoCalls(' --force --reason "readback probe"') }, session_id: 'pm-force-cli-notpm' },
      { seat: WORKER, home: h1, extra: { AUTOPILOT_GATE_ASSUME_BLOCK: '1' } });
    assert.equal(r.status, 2, `expected block, got ${r.status}`);
    assert.match(r.stderr, /pm_force_not_pm/);
    assert.equal(auditLines(h1).length, 0);
  } finally {
    rmScratch(h1);
  }
  const h2 = mkScratch('pm-force-cli-noreason-');
  try {
    const r = runHook('pm-terminal-call-guard.js',
      { tool_name: 'Bash', tool_input: { command: cliTwoCalls(' --force') }, session_id: 'pm-force-cli-noreason' },
      { seat: PM, home: h2, extra: { AUTOPILOT_GATE_ASSUME_BLOCK: '1' } });
    assert.equal(r.status, 2, `expected block, got ${r.status}`);
    assert.doesNotMatch(r.stderr, /pm_force_not_pm/);
    assert.equal(auditLines(h2).length, 0);
    assert.match(r.stderr, /--force --reason/); // the block message names the CLI-runnable form
  } finally {
    rmScratch(h2);
  }
});

// Review fix (grok g1): every --reason value span in a --force segment is scrubbed from the audit
// target, union-merged. Negative control: without --force the reason text is NOT scrubbed.
test('pm-force: targetOf ignores ids in every --reason span (invalid first, valid later)', () => {
  const idB = '01M7RSNEWJ85N4906CNC4Z3QFZ';
  const t = (c) => pmForce.targetOf('Bash', { command: c });
  assert.equal(t(`fleet task accept --force --reason "a\nb ${idB}" --reason "ok ${idB}" --reason=x${idB}`), null);
  assert.equal(t(`fleet task accept --force --reason ok --reason "ok ${idB}"`), null);
  // the legacy Bash --pm-force is gone: it is neither a force reason nor scrubbed from the target
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet task accept X --pm-force "ok"' }), '');
  assert.equal(pmForce.forceReason('Bash', { command: 'fleet task accept X --force --pm-force=ok' }), '');
  assert.equal(t(`fleet task accept --pm-force "r ${idB}"`), idB);
  // negative control: no raw --force -> the --reason text stays put
  assert.equal(t(`fleet task accept --reason "ok ${idB}"`), idB);
});
