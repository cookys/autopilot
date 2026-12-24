#!/usr/bin/env node
'use strict';
// hooks/tests/guard-resend.test.js — a command that was just blocked and comes back unchanged is blocked again without
// judging it (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q; hooks/_shared/guard-resend.js), and the class recorded with a block.
//
// The real read guard runs through the registered entry. "Did not finish" is a member limit of 1 ms, or a stub member that
// kills the chain. Temp HOME with fake words only; negative controls run the same checks on broken copies.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const GUARD = 'claude-home-read-guard';
const REASON = '檢查逾時，請把命令拆短或寫明確路徑再跑';
const RESENT = '這條命令剛被擋過，命令和腳本都沒變，不再重新檢查。照上次的說明改，或把命令拆短、寫明確路徑再跑';
const COVER = '輸出遮罩沒有完成，這次的輸出不顯示。命令已經跑過；要看結果，請縮小輸出再查一次。';
const CONF = '.claude';
const CLASSES = ['not_parsed', 'general', 'unresolved', 'ancestor', 'session', 'seat_config', 'operator_config', 'card_file', 'key_file'];

function withBox(fn, root = ROOT) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-resend-')));
  try {
    for (const d of ['tmp', 'state', 'work', `${CONF}/projects/p`]) fs.mkdirSync(path.join(base, d), { recursive: true });
    fs.writeFileSync(path.join(base, CONF, 'settings.json'), '{"fake":1}');
    fs.writeFileSync(path.join(base, CONF, 'projects', 'p', 's.jsonl'), 'fake\n');
    return fn({ base, root, work: path.join(base, 'work'), store: path.join(base, 'state', 'autopilot', 'guard-resend') });
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
}
// The environment a run sees. The resend key hashes the guard's env keys, so every run in one box (which guard,
// which event) must start from the same values or the same command would hash differently.
function envOf(b, seat, extra = {}) {
  const env = { ...process.env, HOME: b.base, XDG_STATE_HOME: path.join(b.base, 'state'), TMPDIR: path.join(b.base, 'tmp'), CLAUDE_PLUGIN_ROOT: b.root };
  for (const k of Object.keys(env)) if (/^(AUTOPILOT_|FLEET_|NODE_OPTIONS|CLAUDE_(?!PLUGIN_ROOT))/.test(k)) delete env[k];
  return { ...env, AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(b.base), AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', FLEET_SEAT: seat, FLEET_HOOK_OFF: '1', ...extra };
}
function run(b, command, extra = {}, seat = 'stub-seat', guard = GUARD) {
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's', cwd: b.work, tool_input: { command } });
  const r = spawnSync('sh', [path.join(b.root, 'hooks', 'fleet-hook-run.sh'), 'post-tool-chain', '--pre', guard],
    { input, env: envOf(b, seat, extra), cwd: b.work, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r.status, 0, `${r.signal} ${r.stderr}`);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : {};
}
const rows = (b) => fs.readFileSync(path.join(b.base, 'state', 'autopilot', 'gate-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const CUT = { AUTOPILOT_PTC_TIMEOUT_MS: '1' };
const denied = (r, reason, what) => assert.deepStrictEqual([r.permissionDecision, r.permissionDecisionReason], ['deny', reason], what);
const passes = (r, what) => assert.strictEqual(r.permissionDecision, undefined, `${what}: ${r.permissionDecisionReason}`);
const judgedDeny = (r, what) => { assert.strictEqual(r.permissionDecision, 'deny', what); assert.ok(![REASON, RESENT].includes(r.permissionDecisionReason), `${what}: ${r.permissionDecisionReason}`); };
const entries = (b) => fs.readdirSync(b.store).map((n) => path.join(b.store, n));

function resendIsBlocked(root) {
  withBox((b) => {
    denied(run(b, 'echo one two', CUT), REASON, 'not finished');
    denied(run(b, 'echo one two'), RESENT, 'resent');
    assert.ok(rows(b).some((x) => x.result === 'resend_blocked'), 'a row for it');
    // Changed, or from elsewhere: judged.
    passes(run(b, 'echo one'), 'changed command');
    passes(run(b, 'echo one two', {}, 'other-seat'), 'another seat');
    // Changed and still too slow: blocked for that, not as a resend.
    denied(run(b, 'echo one two three', CUT), REASON, 'changed, not finished either');
  }, root);
}
test('an unfinished command is blocked when it comes back unchanged; a changed one is judged', () => resendIsBlocked(ROOT));

test('the same in the one-process-per-member mode', () => withBox((b) => {
  denied(run(b, 'echo one two', { ...CUT, AUTOPILOT_HOOK_CHAIN: '0' }), REASON, 'not finished');
  denied(run(b, 'echo one two', { AUTOPILOT_HOOK_CHAIN: '0' }), RESENT, 'resent');
}));

test('the chain was killed: the shell remembers the command', () => withBox((b) => {
  const dir = path.join(b.base, 'members');
  fs.mkdirSync(dir);
  for (const f of ['gates-registry.tsv', 'gates-nongate.txt']) fs.copyFileSync(path.join(ROOT, 'hooks', f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, `${GUARD}.js`), "process.kill(process.pid, 'SIGKILL'); for (;;) {}\n");
  denied(run(b, 'echo one two', { AUTOPILOT_PTC_DIR: dir }), REASON, 'killed');
  denied(run(b, 'echo one two'), RESENT, 'resent');
}));

// Every member that blocks a call it did not finish to judge (guard-progress.js: INCOMPLETE_DENIES and the bash
// umbrella) remembers the command, so the unchanged resend is stopped by the existing check instead of re-judged.
function remembersWhenNotFinished(stem, root = ROOT) {
  withBox((b) => {
    denied(run(b, 'echo one two', CUT, 'stub-seat', stem), REASON, `${stem} not finished`);
    denied(run(b, 'echo one two'), RESENT, `${stem}: resent`);
    assert.ok(rows(b).some((x) => x.result === 'resend_blocked'), `${stem}: a row for it`);
    // Changed: judged, not a resend.
    passes(run(b, 'echo one'), `${stem}: changed command is judged`);
  }, root);
}
test('cn-cli-outbound-guard not finishing is remembered; the unchanged resend is stopped', () => remembersWhenNotFinished('cn-cli-outbound-guard'));
test('depth0-delegate-gate not finishing is remembered; the unchanged resend is stopped', () => remembersWhenNotFinished('depth0-delegate-gate'));

function umbrellaRemembers(root = ROOT) {
  withBox((b) => {
    const dir = path.join(b.base, 'members');
    fs.mkdirSync(dir);
    for (const f of ['gates-registry.tsv', 'gates-nongate.txt']) fs.copyFileSync(path.join(b.root, 'hooks', f), path.join(dir, f));
    fs.writeFileSync(path.join(dir, 'secret-output-redact.js'), 'for (;;);\n');
    const input = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', session_id: 's', cwd: b.work,
      tool_input: { command: 'echo one two' }, tool_response: { stdout: 'raw', stderr: '', interrupted: false, isImage: false } });
    const r = spawnSync('sh', [path.join(b.root, 'hooks', 'fleet-hook-run.sh'), 'post-tool-chain', '--parallel', 'secret-output-redact'],
      { input, env: envOf(b, 'stub-seat', { AUTOPILOT_PTC_DIR: dir, AUTOPILOT_PTC_TIMEOUT_MS: '1' }), cwd: b.work, encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(r.status, 0, `${r.signal} ${r.stderr}`);
    assert.ok(r.stdout.includes(COVER), 'the output was replaced, not shown');
    denied(run(b, 'echo one two'), RESENT, 'resent');
    assert.ok(rows(b).some((x) => x.result === 'resend_blocked'), 'a row for it');
    // Changed: judged, not a resend.
    passes(run(b, 'echo one'), 'changed command is judged');
  }, root);
}
test('the bash umbrella check not finishing is remembered; the unchanged resend is stopped', () => umbrellaRemembers(ROOT));

function chainKilledOnNewGuard(root = ROOT) {
  withBox((b) => {
    const dir = path.join(b.base, 'members');
    fs.mkdirSync(dir);
    for (const f of ['gates-registry.tsv', 'gates-nongate.txt']) fs.copyFileSync(path.join(b.root, 'hooks', f), path.join(dir, f));
    fs.writeFileSync(path.join(dir, 'cn-cli-outbound-guard.js'), "process.kill(process.pid, 'SIGKILL'); for (;;) {}\n");
    denied(run(b, 'echo one two', { AUTOPILOT_PTC_DIR: dir }, 'stub-seat', 'cn-cli-outbound-guard'), REASON, 'killed');
    denied(run(b, 'echo one two'), RESENT, 'resent');
    assert.ok(rows(b).some((x) => x.result === 'resend_blocked'), 'a row for it');
  }, root);
}
test('the chain was killed on another guard that must finish: the shell remembers it too', () => chainKilledOnNewGuard(ROOT));

function repairedScriptPasses(root) {
  withBox((b) => {
    const script = path.join(b.work, 'job.sh');
    fs.writeFileSync(script, `cat ${b.base}/${CONF}/settings.json\n`);
    judgedDeny(run(b, 'sh job.sh'), 'the script reads it');
    denied(run(b, 'sh job.sh'), RESENT, 'unchanged');
    fs.writeFileSync(script, 'echo repaired\n');
    passes(run(b, 'sh job.sh'), 'repaired');
  }, root);
}
test('a repaired script is judged at once', () => repairedScriptPasses(ROOT));

test('a script the body calls counts as well', () => withBox((b) => {
  fs.writeFileSync(path.join(b.work, 'inner.sh'), `cat ${b.base}/${CONF}/settings.json\n`);
  fs.writeFileSync(path.join(b.work, 'job.sh'), 'sh inner.sh\n');
  assert.strictEqual(run(b, 'sh job.sh').permissionDecision, 'deny');
  fs.writeFileSync(path.join(b.work, 'inner.sh'), 'echo repaired\n');
  passes(run(b, 'sh job.sh'), 'inner script repaired');
}));

function windowEnds(root) {
  withBox((b) => {
    denied(run(b, 'echo one two', CUT), REASON, 'not finished');
    const [file] = entries(b);
    const early = Date.now() - 100000;
    fs.writeFileSync(file, String(early));
    denied(run(b, 'echo one two'), RESENT, 'inside the window');
    denied(run(b, 'echo one two', CUT), REASON, 'not finished again');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), String(early), 'the window starts at the first block');
    fs.writeFileSync(file, String(Date.now() - 121000));
    passes(run(b, 'echo one two'), 'after the window');
  }, root);
}
test('120 seconds from the first block, not extended by a resend', () => windowEnds(ROOT));

test('only a hash and a time are stored', () => withBox((b) => {
  run(b, 'echo one two', CUT);
  const all = entries(b);
  assert.strictEqual(all.length, 1);
  assert.match(path.basename(all[0]), /^[0-9a-f]{64}$/);
  assert.match(fs.readFileSync(all[0], 'utf8'), /^\d{13}$/);
  assert.strictEqual(fs.statSync(all[0]).mode & 0o077, 0);
}));

test('a store that cannot be written or read: judged as usual', () => {
  withBox((b) => {
    fs.mkdirSync(path.dirname(b.store), { recursive: true });
    fs.writeFileSync(b.store, 'not a directory');
    denied(run(b, 'echo one two', CUT), REASON, 'not finished');
    passes(run(b, 'echo one two'), 'judged');
    judgedDeny(run(b, `cat ${b.base}/${CONF}/settings.json`), 'still blocked');
    judgedDeny(run(b, `cat ${b.base}/${CONF}/settings.json`), 'blocked by judging, not as a resend');
  });
  withBox((b) => {
    denied(run(b, 'echo one two', CUT), REASON, 'not finished');
    fs.writeFileSync(entries(b)[0], 'garbage');
    passes(run(b, 'echo one two'), 'an unreadable entry');
  });
});

test('a block names the class of the path, never the path', () => withBox((b) => {
  const cases = {
    [`cat ${b.base}/${CONF}/settings.json`]: ['seat_config', 'operator_config'],
    [`cat ${b.base}/${CONF}/projects/p/s.jsonl`]: ['session', 'operator_config'],
    [`cat ${b.base}/${CONF}/.credentials.json`]: ['key_file'],
    [`grep -r fake ${b.base}`]: ['ancestor', 'seat_config', 'session', 'operator_config'],
  };
  for (const [command, want] of Object.entries(cases)) {
    judgedDeny(run(b, command), command);
    const row = rows(b).filter((x) => x.gate === GUARD && x.result === 'deny').at(-1);
    assert.ok(want.includes(row?.path_class), `${command}: ${row?.path_class}`);
  }
  run(b, 'echo one two', CUT);
  const cut = rows(b).filter((x) => x.result === 'guard_incomplete').at(-1);
  assert.deepStrictEqual([cut.why, CLASSES.includes(cut.path_class)], ['timeout', true]);
}));

test('negative controls: broken copies are red on the same checks', () => {
  const lib = 'hooks/_shared/guard-resend.js';
  const cases = [
    ['const isResend = (key) => fresh(savedAt(key));', 'const isResend = () => false;', resendIsBlocked],
    ['      parts.push(id(p, target));\n      // Only', '      // Only', repairedScriptPasses],
    ['    if (isResend(key)) return;\n', '', windowEnds],
    ['age < WINDOW_MS', 'age < WINDOW_MS * 100', windowEnds],
  ];
  for (const [from, to, check] of cases) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-resend-tree-'));
    try {
      for (const d of ['hooks', 'scripts/lib']) fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true, filter: (f) => !/\.test\.|\/tests(\/|$)/.test(f) });
      const text = fs.readFileSync(path.join(root, lib), 'utf8');
      assert.ok(text.includes(from), from);
      fs.writeFileSync(path.join(root, lib), text.replace(from, () => to));
      assert.throws(() => check(root), assert.AssertionError, from);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('negative controls: only-must-finish remembering is red when one condition is restored to the old guard name', () => {
  const cases = [
    // The member did not finish in the chain: back to the old single-guard condition, a new member no longer remembers.
    ['hooks/post-tool-chain-lib.js', '      if (mustFinish(stem)) {', "      if (stem === 'claude-home-read-guard') {",
      (root) => { remembersWhenNotFinished('cn-cli-outbound-guard', root); umbrellaRemembers(root); }],
    // The chain died: back to the old single-guard condition, the shell only remembers the read guard.
    ['hooks/_shared/gate-registry.js', '    if (INCOMPLETE_DENIES.has(guard) || guard === INCOMPLETE_COVERS) {', "    if (guard === 'claude-home-read-guard') {",
      (root) => chainKilledOnNewGuard(root)],
  ];
  for (const [file, from, to, check] of cases) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-resend-tree-'));
    try {
      for (const d of ['hooks', 'scripts/lib']) fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true, filter: (f) => !/\.test\.|\/tests(\/|$)/.test(f) });
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      assert.ok(text.includes(from), from);
      fs.writeFileSync(path.join(root, file), text.replace(from, () => to));
      assert.throws(() => check(root), assert.AssertionError, from);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});
