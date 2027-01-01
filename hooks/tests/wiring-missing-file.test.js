/**
 * wiring-missing-file.test.js — a Stop/SubagentStop wiring that launches a hooks/*.sh file
 * directly must let the stop through when the file is missing on disk (Fleet task
 * 01MAKP7V4X40WFAHKSXPHECZT1).
 *
 * Incident pinned here: a seat reloaded a newer hooks.json that adds
 * `sh ${CLAUDE_PLUGIN_ROOT}/hooks/per-turn-gate-subagent.sh` on SubagentStop while the plugin
 * checkout on disk was still the older version without that file. Plain `sh <missing>` exits
 * non-zero, the harness reads that as "block", and the subagent could never stop.
 *
 * Required behaviour, for every Stop/SubagentStop command in hooks/hooks.json that runs a
 * hooks/*.sh file (bare `sh <file> [args…]` or the guarded `f=<file>;…;exec sh "$f" [args…]`):
 *   1. file missing  → exit 0, exactly one stderr line `hook 檔不存在，已放行：<檔名>`, and exactly
 *                      one hook-log.jsonl row {at, event, file, result: "missing_file"} in the
 *                      state dir (AUTOPILOT_HOOK_LOG else ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/);
 *   2. state dir read-only → still exit 0 (a log that cannot be written never blocks the stop);
 *   3. file present  → execs the file with the original argv and stdin: same behaviour, same exit
 *                      code, no extra process — a file that exits 2 must still block
 *                      (negative control: the let-through must not swallow a real block);
 *   4. PreToolUse guard wiring is deliberately untouched: a missing gate file must NOT become a
 *                      let-through, so no PreToolUse command carries the 已放行 marker — with ONE
 *                      deliberate exception (單 01MA6CR59EE13MR5XBR6A7CWF4): the
 *                      operator-quote-source-guard.sh wrapper, because that guard is a
 *                      reminder-only advisory whose own contract is fail-open ("any error exits
 *                      0, no stdout"), so a missing advisory file letting the call through matches
 *                      the advisory's contract instead of silently disabling a gate. The second
 *                      member of that class is knowledge-start.sh (單 01MB001WDZ2GFREYMG8AYNV0H9).
 *                      The members are listed by name in ADVISORY_WRAPPERS; there is no pattern.
 *
 * The check lives in the wiring command string itself (the wrapper file may be missing too, so no
 * helper script may host it). Hermetic: temp plugin root with no hooks dir, temp HOME, temp
 * XDG_STATE_HOME; command strings are executed with `sh -c` exactly as the harness would.
 * Run: node --test hooks/tests/wiring-missing-file.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const HOOKS = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
const MARK = 'hook 檔不存在，已放行:';
const LOG_REL = path.join('autopilot', 'hook-log.jsonl');

// A Stop/SubagentStop command that runs a hooks/*.sh file directly, in either shape:
//   bare   `sh <file> [args…]`
//   guard  `f=<file>;…;exec sh "$f" [args…]` — the missing-file let-through inline (the fix)
function shTarget(command) {
  const s = String(command || '');
  const g = s.match(/^f=([^\s;]+\.sh);[\s\S]*; exec sh "\$f"([\s\S]*)$/);
  if (g) return { file: g[1], args: (g[2] || '').trim(), command: s };
  const b = s.match(/^sh\s+([^\s]+\.sh)(?:\s+([\s\S]*))?$/);
  if (b) return { file: b[1], args: (b[2] || '').trim(), command: s };
  return null;
}

function wiringFor(event) {
  const out = [];
  for (const group of HOOKS[event] || [])
    for (const hook of group.hooks || []) {
      const t = shTarget(hook.command);
      if (t) out.push({ event, ...t });
    }
  return out;
}

const TARGETS = [...wiringFor('Stop'), ...wiringFor('SubagentStop')];

function sandbox() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-missing-file-'));
  const home = path.join(d, 'home');
  const state = path.join(d, 'state');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  return { d, plugin: path.join(d, 'plugin'), home, state }; // plugin/ deliberately has no hooks/
}

function run(command, s, over = {}, input = '') {
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: s.home,
    XDG_STATE_HOME: s.state,
    CLAUDE_PLUGIN_ROOT: s.plugin,
    ...over,
  };
  return spawnSync('sh', ['-c', command], { encoding: 'utf8', env, input });
}

test('every Stop/SubagentStop .sh wiring is present', () => {
  const names = TARGETS.map((t) => t.file.split('/').pop());
  for (const want of ['dirty-protected-paths.sh', 'stop-aggregator-prefilter.sh', 'per-turn-gate-subagent.sh']) {
    assert.ok(names.includes(want), `missing wiring for ${want}; found: ${names.join(', ')}`);
  }
});

for (const t of TARGETS) {
  const name = t.file.split('/').pop();

  test(`${t.event}: missing ${name} lets the stop through (exit 0, one stderr line, one log row)`, () => {
    const s = sandbox();
    const r = run(t.command, s);
    assert.equal(r.status, 0, `missing file must let through, got exit ${r.status}: ${r.stderr}`);
    assert.match(r.stderr.trim(), new RegExp(`^${MARK} ${name}$`), 'the 已放行 line names the file');
    assert.equal(r.stderr.trim().split('\n').length, 1, 'exactly one line on stderr');
    const rows = fs.readFileSync(path.join(s.state, LOG_REL), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1, `exactly one hook-log row expected, got ${rows.length}`);
    assert.equal(rows[0].event, t.event);
    assert.equal(rows[0].file, name);
    assert.equal(rows[0].result, 'missing_file');
    assert.ok(Date.parse(rows[0].at) > 0, 'row carries a parseable time');
    fs.rmSync(s.d, { recursive: true, force: true });
  });

  test(`${t.event}: read-only state dir still lets the stop through (exit 0)`, () => {
    const s = sandbox();
    fs.chmodSync(s.state, 0o555);
    const r = run(t.command, s);
    fs.chmodSync(s.state, 0o755);
    assert.equal(r.status, 0, `an unwritable log must not block the stop: ${r.stderr}`);
    fs.rmSync(s.d, { recursive: true, force: true });
  });

  test(`${t.event}: present file keeps its exit code and stdin (exit 2 still blocks)`, () => {
    const s = sandbox();
    fs.mkdirSync(path.join(s.plugin, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(s.plugin, 'hooks', name), 'cat\nexit 2\n');
    const payload = '{"session_id":"s1"}';
    const r = run(t.command, s, {}, payload);
    assert.equal(r.status, 2, `a blocking file must still block (exit 2), got ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, payload, 'stdin is handed to the file untouched');
    assert.ok(!fs.existsSync(path.join(s.state, LOG_REL)), 'no missing_file row when the file is present');
    fs.rmSync(s.d, { recursive: true, force: true });
  });
}

// Reminder-only PreToolUse wrappers, by exact name. Adding one is a ruling, not a convenience.
//   operator-quote-source-guard.sh  reminder only, fail-open by its own contract
//   knowledge-start.sh              只提醒、從不擋、缺檔會擋下所有工具: it only hands a sub-agent the
//     notes matching its task, never denies, always exits 0; it is registered on `.*`, so a plain
//     `sh` of a missing file would block every tool call.
const ADVISORY_WRAPPERS = ['operator-quote-source-guard.sh', 'knowledge-start.sh'];

function assertPreToolUseWiring(cmds) {
  for (const c of cmds) {
    if (ADVISORY_WRAPPERS.some((n) => c.startsWith(`f=\${CLAUDE_PLUGIN_ROOT}/hooks/${n};`))) {
      assert.match(c, /已放行/, 'the advisory wrapper carries the deliberate let-through marker');
    } else {
      assert.doesNotMatch(c, /已放行/, `a missing gate file must not become a let-through: ${c.slice(0, 100)}`);
    }
  }
}

const preToolUseCommands = () => (HOOKS.PreToolUse || []).flatMap((g) => (g.hooks || []).map((h) => String(h.command || '')));

test('PreToolUse guard wiring is untouched: no let-through marker in any PreToolUse command', () => {
  const cmds = preToolUseCommands();
  assert.ok(cmds.length > 0, 'PreToolUse wiring expected');
  assertPreToolUseWiring(cmds);
});

test('negative control: a blocking guard rewired to let a missing file through still turns the check red', () => {
  const cmds = preToolUseCommands();
  const advisory = cmds.find((c) => c.includes('hooks/knowledge-start.sh'));
  assert.ok(advisory, 'knowledge-start wrapper expected');
  const gates = cmds.filter((c) => /hooks\/fleet-hook-run\.sh/.test(c));
  assert.ok(gates.length > 0, 'a blocking PreToolUse guard expected');
  for (const gate of gates) {
    const file = gate.match(/hooks\/([A-Za-z0-9_.-]+\.(?:sh|js))/)[1];
    const letThrough = advisory.split('knowledge-start.sh').join(file);
    assert.throws(() => assertPreToolUseWiring([...cmds.filter((c) => c !== gate), letThrough]), /must not become a let-through/);
    // Naming an advisory file in the arguments or the message does not buy the exception.
    assert.throws(() => assertPreToolUseWiring([`${letThrough} # hooks/knowledge-start.sh`]), /must not become a let-through/);
  }
});

test('PreToolUse advisory wrapper: missing operator-quote-source-guard.sh lets the call through (exit 0, one stderr line, one log row)', () => {
  const cmd = (HOOKS.PreToolUse || []).flatMap((g) => (g.hooks || []).map((h) => String(h.command || '')))
    .find((c) => c.includes('hooks/operator-quote-source-guard.sh'));
  assert.ok(cmd, 'advisory wrapper expected in PreToolUse wiring');
  const s = sandbox();
  const r = run(cmd, s);
  assert.equal(r.status, 0, `missing advisory file must let through, got exit ${r.status}: ${r.stderr}`);
  assert.match(r.stderr.trim(), new RegExp(`^${MARK} operator-quote-source-guard.sh$`), 'the 已放行 line names the file');
  assert.equal(r.stderr.trim().split('\n').length, 1, 'exactly one line on stderr');
  const rows = fs.readFileSync(path.join(s.state, LOG_REL), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1, 'exactly one hook-log row expected');
  assert.equal(rows[0].event, 'PreToolUse');
  assert.equal(rows[0].file, 'operator-quote-source-guard.sh');
  assert.equal(rows[0].result, 'missing_file');
  fs.rmSync(s.d, { recursive: true, force: true });
});

test('PreToolUse advisory wrapper: present file keeps its exit code and stdin (exit 2 still blocks)', () => {
  const cmd = (HOOKS.PreToolUse || []).flatMap((g) => (g.hooks || []).map((h) => String(h.command || '')))
    .find((c) => c.includes('hooks/operator-quote-source-guard.sh'));
  assert.ok(cmd, 'advisory wrapper expected in PreToolUse wiring');
  const s = sandbox();
  fs.mkdirSync(path.join(s.plugin, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(s.plugin, 'hooks', 'operator-quote-source-guard.sh'), 'cat\nexit 2\n');
  const payload = '{"session_id":"s1"}';
  const r = run(cmd, s, {}, payload);
  assert.equal(r.status, 2, `a blocking file must still block (exit 2), got ${r.status}: ${r.stderr}`);
  assert.equal(r.stdout, payload, 'stdin is handed to the file untouched');
  assert.ok(!fs.existsSync(path.join(s.state, LOG_REL)), 'no missing_file row when the file is present');
  fs.rmSync(s.d, { recursive: true, force: true });
});
