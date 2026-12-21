#!/usr/bin/env node
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const G = require('../scripts/lib/g6-fleet-fields.js');

const SRC = path.resolve(__dirname, 'pm-terminal-call-guard.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ptcg-'));
const A = '01M8NBBPZ1E5H01C4AD0X41TD6';
const B = '01M8NB95C6YD00CKJR5AZ8T52T';
const C = '01M8NBBPZ1E5H01C4AD0X41TD7';
const NOTE = `--note '殘餘: successor:${B}'`;

// Default fake `fleet` on PATH (no real fleet is ever reached). Per test, FAKE_FLEET_DIR may hold
// <id>.json (show output), <id>.notfound (show fails with "not found"), <id>.slow (seconds to sleep), tasks.json.
const DEFBIN = path.join(TMP, 'defbin');
fs.mkdirSync(DEFBIN, { recursive: true });
const FAKE_FLEET = [
  "const fs = require('fs'); const path = require('path');",
  "const a = process.argv.slice(2); const d = process.env.FAKE_FLEET_DIR || '';",
  "if (process.env.FAKE_FLEET_LOG) fs.appendFileSync(process.env.FAKE_FLEET_LOG, a.join(' ') + '\\n');",
  "const has = (f) => d && fs.existsSync(path.join(d, f));",
  "if (a[0] === 'tasks' && a.includes('--all') && process.env.FAKE_ALL_EXIT) { process.stderr.write('fleet: the hub list was cut at its limit\\n'); process.exit(Number(process.env.FAKE_ALL_EXIT)); }",
  "if (a[0] === 'tasks' && process.env.FAKE_HIDDEN_NOTE) process.stderr.write('fleet: 822 unlabeled observed runs hidden (--runs shows them)\\n');",
  "if (a[0] === 'tasks' && process.env.FAKE_ROOT_GARBAGE) { process.stdout.write('not a tree\\n'); process.exit(0); }",
  "if (a[0] === 'tasks' && has('tasks.slow')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(fs.readFileSync(path.join(d, 'tasks.slow'), 'utf8')) * 1000);",
  "if (a[0] === 'tasks') { if (has('tasks.trunc')) { process.stderr.write('truncated\\n'); process.exit(3); } const raw = has('tasks.json') ? fs.readFileSync(path.join(d, 'tasks.json'), 'utf8') : '[]'; if (a.includes('--root')) { const rows = JSON.parse(raw); const root = a[a.indexOf('--root') + 1]; process.stdout.write(require(" + JSON.stringify(path.resolve(__dirname, '../scripts/lib/g6-fleet-fields.js')) + ").rootTreeText(rows, root)); process.exit(0); } process.stdout.write(raw); process.exit(0); }",
  "const id = a[2];",
  "if (has(id + '.trunc')) { process.stderr.write('truncated\\n'); process.exit(3); }",
  "if (has(id + '.slow')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(fs.readFileSync(path.join(d, id + '.slow'), 'utf8')) * 1000);",
  "if (has(id + '.notfound')) { process.stderr.write(\"no task '\" + id + \"' in this courier's table or at the hub\\nfinished tasks older than 3 days are archived: add --archive to search them\\n\"); process.exit(1); }",
  "if (has(id + '.json')) { process.stdout.write(fs.readFileSync(path.join(d, id + '.json'), 'utf8')); process.exit(0); }",
  "process.stdout.write(JSON.stringify({ task_id: id, state: 'running', done_when: { total: 0, checked: 0 }, done_when_items: [], result: null }));",
].join('\n');
fs.writeFileSync(path.join(DEFBIN, 'fleet'), `#!${process.execPath}\n${FAKE_FLEET}\n`, { mode: 0o755 });
// Write fake-fleet state for one test: { [id]: show-object | 'notfound' | { slow: seconds } , tasks: rows }
function fakeDir(spec = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 'ff-'));
  for (const [id, v] of Object.entries(spec)) {
    if (id === 'tasks' && v === 'trunc') fs.writeFileSync(path.join(dir, 'tasks.trunc'), '');
    else if (id === 'tasks' && v && v.slow) fs.writeFileSync(path.join(dir, 'tasks.slow'), String(v.slow));
    else if (id === 'tasks') fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(v));
    else if (v === 'trunc') fs.writeFileSync(path.join(dir, id + '.trunc'), '');
    else if (v === 'notfound') fs.writeFileSync(path.join(dir, id + '.notfound'), '');
    else if (v && v.slow) fs.writeFileSync(path.join(dir, id + '.slow'), String(v.slow));
    else fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(v));
  }
  return { FAKE_FLEET_DIR: dir };
}

function run(input, { env = {}, hook = SRC, config, timeout = 5000 } = {}) {
  const cfg = path.join(TMP, 'c-' + Math.random().toString(36).slice(2) + '.json');
  if (config) fs.writeFileSync(cfg, JSON.stringify(config));
  const r = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(input), encoding: 'utf8', timeout,
    // A fresh live dir per call: the hub breaker and the read cache (the prefix lookup reads `tasks --all` through it) must not leak between cases.
    env: { PATH: `${DEFBIN}:${process.env.PATH}`, HOME: TMP, AUTOPILOT_LIVE_DIR: fs.mkdtempSync(path.join(TMP, 'live-')), AUTOPILOT_CONFIG_FILE: config ? cfg : path.join(TMP, 'none.json'), AUTOPILOT_GATE_ASSUME_BLOCK: '1', ...env },
  });
  return r;
}
const bash = (command, opts = {}) => run({ tool_name: 'Bash', tool_input: { command } }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1' }, ...opts });
const mcp = (verb, ti, opts = {}) => run({ tool_name: `mcp__fleet__task_${verb}`, tool_input: ti }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1' }, ...opts });
const denied = (r) => r.status === 2 && /BLOCKED/.test(r.stderr);
const passed = (r) => r.status === 0 && r.stderr === '';

// mutant: a copy of the hook with one check broken, kept next to it so its require paths still resolve
function mutant(name, from, to, all) {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.ok(src.includes(from), `mutant anchor missing: ${name}`);
  const file = path.join(__dirname, `.mut-${name}-${process.pid}.js`);
  fs.writeFileSync(file, all ? src.replaceAll(from, to) : src.replace(from, to));
  return file;
}

const DENY = [
  ['for loop over ids.txt', `for t in $(cat ids.txt); do fleet task cancel $t ${NOTE}; done`],
  ['call inside substitution', `echo $(fleet task accept ${A})`],
  ['pipe into xargs', `cat ids.txt | xargs -n1 fleet task accept`],
  ['piped call', `fleet task accept ${A} | tee out.txt`],
  ['bash -c string', `bash -c 'fleet task reject ${A}'`],
  ['eval string', `eval "fleet task accept ${A}"`],
  ['while loop', `while read t; do fleet task reject "$t"; done < ids.txt`],
  ['heredoc into bash', `cat <<EOF | bash\nfleet task accept $t\nEOF`],
  ['here-string into bash', `bash <<< 'fleet task accept $t'`],
  ['echo into sh', `echo 'fleet task accept $t' | sh`],
  ['variable verb', `fleet task $verb ${A}`],
  ['variable subcommand', `fleet $sub accept ${A}`],
  ['parallel', `parallel fleet task accept ::: a b`],
  ['redirect then pipe', `fleet task accept ${A} 2>&1 | tail -3`],
  ['successor equals the cancelled task', `fleet task cancel ${A} --note '殘餘: successor:${A}'`],
];
const PASS = [
  ['two literal ids', `fleet task accept ${A} && fleet task accept ${B}`],
  ['single literal accept', `fleet task accept ${A}`],
  ['single literal reject with note', `fleet task reject ${A} --note 'why'`],
  ['cancel with successor', `fleet task cancel ${A} ${NOTE}`],
  ['cancel with done_elsewhere', `fleet task cancel ${A} --note '殘餘: done_elsewhere:sha abc'`],
  ['cancel with obsolete', `fleet task cancel ${A} --note '殘餘: obsolete:d-1234abcd'`],
  ['wrapped in timeout and env', `FOO=1 timeout 30 fleet task accept ${A}`],
  ['unrelated loop', `for f in a b; do echo $f; done`],
  ['read-only show', `fleet task show ${A}`],
  ['quoted text', `echo "fleet task cancel x"`],
  ['commit message mention', `git commit -m "fleet task accept $t is blocked"`],
  ['heredoc body mention', `cat <<EOF\nfleet task cancel $t\nEOF`],
  ['loop that only shows', `for t in a b; do fleet task show $t; done`],
  ['continued layout', `fleet task accept \\\n  ${A}`],
  ['continued cancel', `fleet task cancel \\\n  ${A} \\\n  ${NOTE}`],
  ['note first then continued id', `fleet task cancel --note '殘餘: obsolete:x' \\\n  ${A}`],
  ['heredoc note cancel', `fleet task cancel ${A} --note "$(cat <<'EOF'\n背景\n殘餘: obsolete:x\nEOF\n)"`],
  ['redirect no pipe', `fleet task accept ${A} 2>&1`],
  ['successor flag names the other task, target stays A', `fleet task cancel --successor ${B} ${A} --note '殘餘: successor:${B}'`],
  ['successor equals form', `fleet task cancel ${A} --successor=${B} --note '殘餘: successor:${B}'`],
  // hook-slim C4: the 殘餘 line and its format rules are gone; these were format-only denials.
  ['cancel with a plain note (no 殘餘 line)', `fleet task cancel ${A} --note 'x'`],
  ['cancel with two destination mentions', `fleet task cancel ${A} --note '殘餘: successor:${B} 殘餘: done_elsewhere:sha1'`],
  ['successor flag differing from the note', `fleet task cancel --successor ${A} ${B} --note '殘餘: successor:${C}'`],
  ['successor together with drop-reason', `fleet task cancel ${A} --successor ${B} --drop-reason gone --note '殘餘: successor:${B}'`],
  ['drop-reason alone with one destination', `fleet task cancel ${A} --drop-reason gone --note '殘餘: obsolete:d-1'`],
];

for (const [name, cmd] of DENY) test(`deny: ${name}`, () => { assert.ok(denied(bash(cmd)), cmd); });
for (const [name, cmd] of PASS) test(`pass: ${name}`, () => { const r = bash(cmd); assert.ok(passed(r), r.stderr); });

test('default on, off with =0/off/false/no, off via config false', () => {
  // A bash -c terminal call is refused by the guard in every mode; the variable id is allowed
  // now (rule task-id-variable), so the on/off switches are pinned on a call that still blocks.
  const cmd = `bash -c 'fleet task reject ${A}'`;
  assert.ok(denied(run({ tool_name: 'Bash', tool_input: { command: cmd } })));
  for (const v of ['0', 'off', 'false', 'no']) {
    assert.ok(passed(run({ tool_name: 'Bash', tool_input: { command: cmd } }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: v } })), v);
  }
  assert.ok(passed(run({ tool_name: 'Bash', tool_input: { command: cmd } }, { config: { pm_terminal_guard: false } })));
});




// 01M9REQBEPA0D22J8S571AVPSF (PM ruling): a terminal call whose id is a shell variable cannot be
// judged statically, so it is allowed and writes ONE audit row (rule task-id-variable, decision
// allow) — no longer blocked. Negative control: a literal 26-char id (and a literal short prefix
// that cannot be resolved) still goes through the original rules and is refused.
test('variable id: allowed with one task-id-variable audit row; literal ids keep the original rules', () => {
  const log = path.join(TMP, `audit-var-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', AUTOPILOT_HOOK_LOG: log };
  // the PM's examples: `fleet task accept "$id" ...` and `fleet task cancel $T`
  for (const cmd of ['fleet task accept $id --note x', 'fleet task cancel $T', 'fleet task accept "$id"']) {
    fs.rmSync(log, { force: true });
    const r = bash(cmd, { env });
    assert.ok(passed(r), `${cmd}: ${r.stderr}`);
    const rows = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const varRows = rows.filter((x) => x.hook === 'pm-terminal-call-guard' && x.rule === 'task-id-variable' && x.decision === 'allow');
    assert.equal(varRows.length, 1, `${cmd}: expected one task-id-variable allow row, got ${JSON.stringify(rows)}`);
  }
  // negative control 1: a literal 26-char id is judged by the original rules (a piped literal call
  // is still refused — the id being literal does not excuse the call shape).
  const piped = bash(`fleet task accept ${A} | tee out.txt`, { env });
  assert.ok(denied(piped), piped.stderr);
  // negative control 2: a literal short prefix that the local list cannot resolve is allowed
  // (fleet refuses task_unknown) and writes one prefix-unknown audit row.
  const b = board({ '01M9N0PE': 'notfound' });
  fs.rmSync(log, { force: true });
  const prefix = bash('fleet task accept 01M9N0PE', { env: { ...b.env, AUTOPILOT_HOOK_LOG: log } });
  assert.equal(prefix.status, 0, prefix.stderr);
  assert.doesNotMatch(prefix.stderr, /BLOCKED/);
  const prefixRows = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  assert.ok(prefixRows.some((x) => x.hook === 'pm-terminal-call-guard' && x.rule === 'prefix-unknown' && x.decision === 'allow'), JSON.stringify(prefixRows));
});

test('garbage input fails open', () => {
  const r = spawnSync(process.execPath, [SRC], { input: 'not json', encoding: 'utf8', env: { PATH: process.env.PATH, AUTOPILOT_PM_TERMINAL_GUARD: '1' } });
  assert.equal(r.status, 0);
});

// negative controls: each mutant must turn its own case green-for-the-attacker (i.e. the deny test would go red)
test('mutants: breaking a check lets the bad call through', () => {
  const cases = [
    ['noloop', "loop > 0 ? 'loop'", "false ? 'loop'", `for t in a; do fleet task accept ${A}; done`],
    ['nopipe', "const piped = s.before === '|' || s.after === '|';", "const piped = false;", `fleet task accept ${A} | tee o`],
    ['selfsucc', "d.kind === 'successor' && sameTaskId(d.id, c.id)", "d.kind === 'successor' && false", `fleet task cancel ${A} --note '殘餘: successor:${A}'`, true],
    ['selfsuccflag', '(succ && sameTaskId(succ, c.id)) ||', '', `fleet task cancel ${A} --successor=${A} --note x`],
    ['nostring', "if (CALL_TEXT.test(body))", "if (false)", `bash -c 'fleet task reject ${A}'`],
  ];
  for (const [name, from, to, cmd, all] of cases) {
    const file = mutant(name, from, to, all);
    try {
      assert.ok(denied(bash(cmd)), `real hook must deny: ${name}`);
      assert.ok(passed(bash(cmd, { hook: file })), `mutant ${name} must let it through (negative control)`);
    } finally { fs.rmSync(file, { force: true }); }
  }
});

const rbOn = (extra = {}) => ({ AUTOPILOT_PM_TERMINAL_GUARD: '1', AUTOPILOT_PM_READBACK: '1', AUTOPILOT_LIVE_DIR: TMP, ...extra });

test('read-back off: redirecting pm-task-readback.js still passes', () => {
  assert.ok(passed(bash(`node scripts/pm-task-readback.js ${A} > /tmp/out`)));
});

test('read-back on: stdout of pm-task-readback.js must reach the session', () => {
  const bad = [
    `node scripts/pm-task-readback.js ${A} > /tmp/out`,
    `node scripts/pm-task-readback.js ${A} >> /tmp/out`,
    `node scripts/pm-task-readback.js ${A} &> /tmp/out`,
    `node scripts/pm-task-readback.js ${A} | cat`,
    `node scripts/pm-task-readback.js ${A} 2>&1 | cat`,
  ];
  for (const cmd of bad) assert.ok(denied(bash(cmd, { env: rbOn() })), cmd);
  const good = [
    `node scripts/pm-task-readback.js ${A} 2>&1`,
    `echo 'node scripts/pm-task-readback.js ${A} > /tmp/out'`,
    `cat scripts/pm-task-readback.js`,
    `grep foo scripts/pm-task-readback.js > /tmp/out`,
    `cat ids.txt | node scripts/pm-task-readback.js ${A}`,
  ];
  for (const cmd of good) {
    const r = bash(cmd, { env: rbOn() });
    assert.ok(passed(r), `${cmd}\n${r.stderr}`);
  }
});

test('read-back on: process substitution and compound stdout diversion are refused', () => {
  const RB = `node scripts/pm-task-readback.js ${A}`;
  const bad = [
    `cat <(${RB}) > /tmp/o`,
    `read -r x < <(${RB})`,
    `{ ${RB}; } > /tmp/o`,
    `if true; then ${RB}; fi > /tmp/o`,
    `{ ${RB}; } | cat`,
    `if true; then ${RB}; fi | cat`,
    `for t in a; do ${RB}; done > /tmp/o`,
    `while true; do ${RB}; done > /tmp/o`,
    `for t in a; do ${RB}; done | cat`,
    `while true; do ${RB}; done | cat`,
  ];
  for (const cmd of bad) assert.ok(denied(bash(cmd, { env: rbOn() })), cmd);
  const good = [
    RB,
    `${RB} 2>&1`,
    `{ ${RB}; }`,
    `if true; then ${RB}; fi`,
    `{ echo a; } > /tmp/o; ${RB}`,
    `cat <(echo a); ${RB}`,
    `echo 'cat <(${RB}) > /tmp/o'`,
    `echo 'read -r x < <(${RB})'`,
    `echo '{ ${RB}; } > /tmp/o'`,
    `echo 'if true; then ${RB}; fi > /tmp/o'`,
    `echo 'for t in a; do ${RB}; done > /tmp/o'`,
    `echo '{ ${RB}; } | cat'`,
  ];
  for (const cmd of good) {
    const r = bash(cmd, { env: rbOn() });
    assert.ok(passed(r), `${cmd}\n${r.stderr}`);
  }
});

test('read-back captured by a command substitution is refused', () => {
  const bad = [
    `x=$(node scripts/pm-task-readback.js ${A})`,
    `x="$(node scripts/pm-task-readback.js ${A} 2>&1)"`,
    'x=`node scripts/pm-task-readback.js ' + A + '`',
    `x=$(bash -c 'node scripts/pm-task-readback.js ${A}')`,
  ];
  for (const cmd of bad) assert.ok(denied(bash(cmd, { env: rbOn() })), cmd);
  const r = bash(`x=$(cat scripts/pm-task-readback.js)`, { env: rbOn() });
  assert.ok(passed(r), r.stderr);
});

test('read-back inside shell -c or eval is refused when stdout is diverted, and a bare shell -c passes', () => {
  const bad = [
    `bash -c 'node scripts/pm-task-readback.js ${A} > /tmp/out'`,
    `sh -c 'node scripts/pm-task-readback.js ${A} | cat'`,
    `zsh -c 'node scripts/pm-task-readback.js ${A} >> /tmp/out'`,
    `dash -c 'node scripts/pm-task-readback.js ${A} &> /tmp/out'`,
    `bash -lc 'node scripts/pm-task-readback.js ${A} > /tmp/out'`,
    `eval 'node scripts/pm-task-readback.js ${A} > /tmp/out'`,
    `bash -c 'node scripts/pm-task-readback.js ${A}' > /tmp/out`,
    `bash -c 'node scripts/pm-task-readback.js ${A}' | cat`,
    `eval 'node scripts/pm-task-readback.js ${A}' | cat`,
  ];
  for (const cmd of bad) assert.ok(denied(bash(cmd, { env: rbOn() })), cmd);
  const good = [
    `bash -c 'node scripts/pm-task-readback.js ${A}'`,
    `sh -c 'node scripts/pm-task-readback.js ${A} 2>&1'`,
    `zsh -c 'node scripts/pm-task-readback.js ${A}'`,
    `dash -c 'node scripts/pm-task-readback.js ${A}'`,
    `eval 'node scripts/pm-task-readback.js ${A}'`,
    `cat ids.txt | bash -c 'node scripts/pm-task-readback.js ${A}'`,
  ];
  for (const cmd of good) {
    const r = bash(cmd, { env: rbOn() });
    assert.ok(passed(r), `${cmd}\n${r.stderr}`);
  }
});

test('read-back diversion mutants let a redirected read-back through', () => {
  const cases = [
    ['nopipeout', "const readbackStdoutPiped = s.after === '|';", 'const readbackStdoutPiped = false;', `node scripts/pm-task-readback.js ${A} | cat`],
    ['noredirect', 'stdoutDiverted(s.words)', 'false', `node scripts/pm-task-readback.js ${A} > /tmp/out`],
  ];
  for (const [name, from, to, cmd] of cases) {
    const file = mutant(name, from, to);
    try {
      assert.ok(denied(bash(cmd, { env: rbOn() })), `real hook must deny: ${name}`);
      assert.ok(passed(bash(cmd, { env: rbOn(), hook: file })), `mutant ${name} must let it through`);
    } finally { fs.rmSync(file, { force: true }); }
  }
});

test('missing session id stays fail-open when read-back is on', () => {
  const r = run({ tool_name: 'Bash', tool_input: { command: `fleet task accept ${A}` } }, { env: rbOn() });
  assert.ok(passed(r), r.stderr);
});

function fleetBin(dir, { sleepS = 0, ok = true, task, status } = {}) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  if (task) fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify(task));
  const code = status == null ? (ok ? 0 : 1) : status;
  const script = [
    '#!/bin/sh',
    'sleep ' + sleepS,
    ok ? 'cat "$FLEET_TASK_JSON"' : 'echo nope >&2',
    'exit ' + code,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(bin, 'fleet'), script, { mode: 0o755 });
  return bin;
}

const shownTask = () => ({
  task_id: A, state: 'waiting', title: 't', next_step: 'x', progress: 'p', waiting_on: null, next_evidence_due: null,
  done_when: { total: 1, checked: 0 }, done_when_items: [{ text: '已附證據項', evidence: 'sha1', evidence_by_assignee: true }],
  comments: [{ id: 'c1', author: { member: 'pm--claude' }, text: '放行條件' }],
});

test('a credential whose live show fails is refused; a matching show is allowed', () => {
  const readback = require('../scripts/lib/pm-readback.js');
  const live = fs.mkdtempSync(path.join('/dev/shm', 'ptcg-live-'));
  const sid = 'show-sid';
  const task = shownTask();
  readback.recordCred(sid, A, readback.version(task), { AUTOPILOT_LIVE_DIR: live });
  const badBin = fleetBin(path.join(TMP, 'fleet-bad'), { ok: false });
  const bad = run({
    session_id: sid, tool_name: 'Bash', tool_input: { command: `fleet task accept ${A}` },
  }, { env: rbOn({ AUTOPILOT_LIVE_DIR: live, PATH: `${badBin}:${process.env.PATH}`, FLEET_TASK_JSON: path.join(TMP, 'fleet-bad', 'task.json') }) });
  assert.equal(bad.status, 0, bad.stderr);
  assert.match(bad.stderr, /pm-terminal-call-guard.*01M.*nope/);
  const goodDir = path.join(TMP, 'fleet-good');
  const goodBin = fleetBin(goodDir, { task });
  const good = run({
    session_id: sid, tool_name: 'Bash', tool_input: { command: `fleet task accept ${A}` },
  }, { env: rbOn({ AUTOPILOT_LIVE_DIR: live, PATH: `${goodBin}:${process.env.PATH}`, FLEET_TASK_JSON: path.join(goodDir, 'task.json') }) });
  assert.ok(passed(good), good.stderr);
});

test('01M94P0FM2: a 4s show (hub latency) passes; the old 3.5s cap refuses the same show', () => {
  const readback = require('../scripts/lib/pm-readback.js');
  const live = fs.mkdtempSync(path.join('/dev/shm', 'ptcg-live-'));
  const sid = 'show-slow';
  const task = shownTask();
  readback.recordCred(sid, A, readback.version(task), { AUTOPILOT_LIVE_DIR: live });
  const dir = path.join(TMP, 'fleet-slow');
  const bin = fleetBin(dir, { sleepS: 4, task });
  const env = rbOn({ AUTOPILOT_LIVE_DIR: live, PATH: `${bin}:${process.env.PATH}`, FLEET_TASK_JSON: path.join(dir, 'task.json') });
  const input = { session_id: sid, tool_name: 'Bash', tool_input: { command: `fleet task accept ${A}` } };
  const file = mutant('showtimeout', 'Math.min(SHOW_CAP_MS, left)', 'Math.min(3500, left)');
  try {
    const real = run(input, { env, timeout: 15000 });
    assert.ok(passed(real), real.stderr);
    const old = run(input, { env, hook: file, timeout: 15000 });
    assert.equal(old.status, 0, old.stderr);
    assert.match(old.stderr, /pm-terminal-call-guard.*ETIMEDOUT/);
  } finally { fs.rmSync(file, { force: true }); }
});


test('read-back on: a redirected shell wrapper that only names the script passes', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', AUTOPILOT_PM_READBACK: '1' };
  assert.ok(passed(bash("bash -c 'cat scripts/pm-task-readback.js' > /tmp/out", { env })));
  assert.ok(denied(bash(`bash -c 'node scripts/pm-task-readback.js ${A}' > /tmp/out`, { env })));
  const file = mutant('names-only', 'body && runsReadback(body)', "body && body.includes('pm-task-readback.js')");
  try {
    assert.ok(denied(bash("bash -c 'cat scripts/pm-task-readback.js' > /tmp/out", { env, hook: file })));
  } finally { fs.unlinkSync(file); }
});

test('read-back on: node -e/-p that only takes the script name as an argument passes with a redirect', () => {
  const env = rbOn();
  for (const cmd of [
    "node -e 'console.log(1)' scripts/pm-task-readback.js > /tmp/out",
    "node -p '11' scripts/pm-task-readback.js | cat",
    "node --eval='0' scripts/pm-task-readback.js >> /tmp/out",
    "node -pe '2' scripts/pm-task-readback.js &> /tmp/out",
    "bash -c \"node -e '0' scripts/pm-task-readback.js\" > /tmp/out",
  ]) assert.ok(passed(bash(cmd, { env })), cmd);
  for (const cmd of [
    "node -p '1+1' scripts/pm-task-readback.js | cat",
    "node -pe '2' -- scripts/pm-task-readback.js &> /tmp/out",
    "node -e '0' --require ./scripts/pm-task-readback.js > /tmp/out",
    "node -e '0' -r ./scripts/pm-task-readback.js > /tmp/out",
    "node -e '0' --import ./scripts/pm-task-readback.js > /tmp/out",
    "node -e '0' --loader ./scripts/pm-task-readback.js > /tmp/out",
    "node -e '0' --experimental-loader ./scripts/pm-task-readback.js > /tmp/out",
    `node -e 'this["req"+"uire"]("child_"+"pro"+"cess")["ex"+"ecFileSync"]("node",["scripts/pm-task-readback.js"])' > /tmp/out`,
    "node --eval='require(\"./scripts/pm-task-readback.js\");\n0' scripts/pm-task-readback.js > /tmp/out",
    "node -e '0' '-prequire(\"./scripts/pm-task-readback.js\")' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'console.log(process.argv[1])' scripts/pm-task-readback.js > /tmp/out",
    "node -p 'process.argv[1]' scripts/pm-task-readback.js | cat",
    "node -e 'require(\"fs\").statSync(process.argv[1])' scripts/pm-task-readback.js > /tmp/out",
    `node -e 'const r=require; r("child_process").execFileSync("node",[process.argv[1]])' scripts/pm-task-readback.js > /tmp/out`,
    `node -e 'eval("require")("child_process")' scripts/pm-task-readback.js > /tmp/out`,
    `node -e 'REQUIRE("./" + process.argv[1])' scripts/pm-task-readback.js ${A} > /tmp/out`,
    `node -e "require('./scripts/pm-task-readback.js')" scripts/pm-task-readback.js > /tmp/out`,
    `node -e 'import(process.argv[1])' scripts/pm-task-readback.js | cat`,
    `node -e 'require("child_process").execFileSync("node",[process.argv[1]],{stdio:"inherit"})' scripts/pm-task-readback.js > /tmp/out`,
    `node -e 'globalThis["construct"+"or"]' scripts/pm-task-readback.js > /tmp/out`,
    `node --no-warnings scripts/pm-task-readback.js ${A} > /tmp/out`,
    `node -r ./x.js scripts/pm-task-readback.js ${A} > /tmp/out`,
    `node scripts/pm-task-readback.js -e ${A} > /tmp/out`,
  ]) assert.ok(denied(bash(cmd, { env })), cmd);
});

test('read-back on: node -e/-p whose program text is only the script path passes with a redirect', () => {
  const env = rbOn();
  for (const cmd of [
    "node -e scripts/pm-task-readback.js > /tmp/out",
    "node -e 'scripts/pm-task-readback.js' > /tmp/out",
    "node --eval=scripts/pm-task-readback.js > /tmp/out",
    "node -escripts/pm-task-readback.js >> /tmp/out",
    "node -p ./scripts/pm-task-readback.js | cat",
    "node --print=scripts/pm-task-readback.js &> /tmp/out",
  ]) assert.ok(passed(bash(cmd, { env })), cmd);
  for (const cmd of [
    "node scripts/pm-task-readback.js > /tmp/out",
    `node -e 'require("./scripts/pm-task-readback.js")' > /tmp/out`,
    "node -e scripts/pm-task-readback.js -r ./scripts/pm-task-readback.js > /tmp/out",
    "node --eval=require('./scripts/pm-task-readback.js') > /tmp/out",
    `node -e 'this["req"+"uire"]("./scripts/pm-task-readback.js")//pm-task-readback.js' > /tmp/out`,
    "node -e 'x=1;//pm-task-readback.js' > /tmp/out",
  ]) assert.ok(denied(bash(cmd, { env })), cmd);
  const file = mutant('eval-path-only', 'if (evalPayloadsOnlyScriptPath(args)) return false;', 'if (false) return false;');
  try {
    assert.ok(denied(bash("node -e scripts/pm-task-readback.js > /tmp/out", { env, hook: file })), 'without the path-only exception the redirect is blocked');
  } finally { fs.unlinkSync(file); }
});

test('read-back on: node -e spelling of a loader is refused even inside a string', () => {
  const env = rbOn();
  const cmd = "node -e 'console.log(\"import\", \"child_process\", \"pm-task-readback\")' scripts/pm-task-readback.js > /tmp/out";
  assert.ok(denied(bash(cmd, { env })), cmd);
  assert.ok(denied(bash("node -e 'require(\"fs/promises\").readFile(1)' scripts/pm-task-readback.js > /tmp/out", { env })));
  assert.ok(denied(bash("node -e 'import \"fs\"; require(\"fs/promises\").readFile(1)' scripts/pm-task-readback.js > /tmp/out", { env })));
  const bypass = `node -e 'const r=require; r("child_process")' scripts/pm-task-readback.js > /tmp/out`;
  assert.ok(denied(bash(bypass, { env })), bypass);
  const file = mutant('eval-substr', 'function evalCanLoad(source) {', 'function evalCanLoad(source) { return false;');
  try {
    assert.ok(passed(bash(bypass, { env, hook: file })), 'dropping the spelling scan lets an alias through');
  } finally { fs.unlinkSync(file); }
});

test('read-back on: node -e that names a builtin is refused when the source contains a loader spelling', () => {
  const env = rbOn();
  for (const cmd of [
    "node -e 'console.log(1)' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'console.log(\"uuid\")' scripts/pm-task-readback.js | cat",
    "node -e 'require(\"crypto\").randomUUID()' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'const c=require(\"node:crypto\");console.log(c.randomUUID())' scripts/pm-task-readback.js | cat",
  ]) assert.ok(passed(bash(cmd, { env })), cmd);
  for (const cmd of [
    "node -e 'require(\"crypto\");require(\"child_process\")' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'require(\"crypto\");require(process.argv[1])' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'require(\"crypto-js\")' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'require(\"cryptolib\")' scripts/pm-task-readback.js | cat",
    "node -e 'require(\"./crypto\")' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'import(process.argv[1])' scripts/pm-task-readback.js | cat",
    "node -e 'Function(\"return this\")()' scripts/pm-task-readback.js > /tmp/out",
    `node -e 'eval("require")("child_process").spawn("node")' scripts/pm-task-readback.js > /tmp/out`,
  ]) assert.ok(denied(bash(cmd, { env })), cmd);
});

test('read-back on: node -e require of read-only core modules passes; writers and loaders stay denied', () => {
  const env = rbOn();
  const mods = ['path', 'os', 'util', 'crypto', 'url', 'querystring', 'assert', 'events', 'string_decoder', 'zlib', 'buffer'];
  for (const mod of mods) {
    const cmd = `node -e 'require("${mod}").name' scripts/pm-task-readback.js > /tmp/out`;
    assert.ok(passed(bash(cmd, { env })), cmd);
    const prefixed = `node -e 'require("node:${mod}").name' scripts/pm-task-readback.js | cat`;
    assert.ok(passed(bash(prefixed, { env })), prefixed);
  }
  const deniedCmds = [
    "node -e 'require(\"child_process\")' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'require(\"net\").createConnection()' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'require(\"http\").request()' scripts/pm-task-readback.js | cat",
    "node -e 'require(\"fs\").writeFile(1,2)' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'require(\"fs\").writeFileSync(1,2)' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'require(\"readline\")' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'require(\"node:readline\")' scripts/pm-task-readback.js | cat",
    "node -e 'require(\"fs\").name' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'require(\"node:fs\").name' scripts/pm-task-readback.js | cat",
    "node -e 'require(\"fs\").unlinkSync(\"victim\")' scripts/pm-task-readback.js > /tmp/out",
    "node -e 'require(\"fs\").appendFileSync(\"victim\",\"x\")' scripts/pm-task-readback.js > /tmp/out",
    `node -e 'require("fs")[["write","FileSync"].join("")]("victim","x")' scripts/pm-task-readback.js > /tmp/out`,
    `node -e 'require("crypto")[["write","FileSync"].join("")]("victim","x")' scripts/pm-task-readback.js > /tmp/out`,
    "node -e 'require(\"crypto\").writeFileSync(1,2)' scripts/pm-task-readback.js > /tmp/out",
  ];
  for (const cmd of deniedCmds) assert.ok(denied(bash(cmd, { env })), cmd);
  const widened = mutant(
    'core-allow',
    "const READONLY_CORE_MODULES = 'path|os|util|crypto|url|querystring|assert|events|string_decoder|zlib|buffer';",
    "const READONLY_CORE_MODULES = 'path|os|util|crypto|url|querystring|assert|events|string_decoder|zlib|buffer|child_process|net|http|readline';",
  );
  const unwrite = mutant(
    'writefile',
    'readfilesync|writefile',
    'readfilesync',
  );
  try {
    assert.ok(passed(bash(deniedCmds[0], { env, hook: widened })), 'allowing child_process lets the negative through');
    assert.ok(passed(bash(deniedCmds[1], { env, hook: widened })), 'allowing net lets the negative through');
    assert.ok(passed(bash(deniedCmds[2], { env, hook: widened })), 'allowing http lets the negative through');
    assert.ok(passed(bash(deniedCmds[5], { env, hook: widened })), 'allowing readline lets the negative through');
    assert.ok(passed(bash(deniedCmds[13], { env, hook: unwrite })), 'dropping writefile lets crypto.writeFileSync through');
  } finally {
    fs.unlinkSync(widened);
    fs.unlinkSync(unwrite);
  }
});

test('a heredoc body that mentions a diverted group passes', () => {
  const cmd = `cat > /tmp/n <<'EOF'\n{ node scripts/pm-task-readback.js ${A}; } > o\nEOF`;
  const r = bash(cmd, { env: rbOn() });
  assert.ok(passed(r), r.stderr);
});

test('a diversion written after 2>&1 on a group is still refused', () => {
  const rb = `node scripts/pm-task-readback.js ${A}`;
  for (const cmd of [`{ ${rb}; } 2>&1 > /tmp/o`, `{ ${rb}; } 2>&1 | cat`, `if true; then ${rb}; fi >&2 > /tmp/o`]) {
    assert.ok(denied(bash(cmd, { env: rbOn() })), cmd);
  }
  const r = bash(`{ ${rb}; } 2>&1`, { env: rbOn() });
  assert.ok(passed(r), r.stderr);
});

test('a process substitution inside a shell comment passes', () => {
  const rb = `node scripts/pm-task-readback.js ${A}`;
  for (const cmd of [`# <(${rb})\ntrue`, `true # diff <(${rb}) x`, `true;# { ${rb}; } > o`, `${rb} # > /tmp/o`]) {
    const r = bash(cmd, { env: rbOn() });
    assert.ok(passed(r), `${cmd}: ${r.stderr}`);
  }
  for (const cmd of [`echo a#b; cat <(${rb})`, `echo '#'; cat <(${rb})`, `echo \${#x} $#; cat <(${rb})`, `# note\ncat <(${rb})`]) {
    assert.ok(denied(bash(cmd, { env: rbOn() })), cmd);
  }
});

test('a diversion after case ... esac is refused', () => {
  const rb = `node scripts/pm-task-readback.js ${A}`;
  for (const cmd of [
    `case x in x) ${rb};; esac > /tmp/o`,
    `case x in\n  x) ${rb} ;;\nesac | cat`,
    `case x in (x) ${rb};; esac >> /tmp/o`,
    `case x in a) true;; b) if true; then ${rb}; fi;; esac &> /tmp/o`,
    `case x in x) { ${rb}; };; esac > /tmp/o`,
  ]) {
    assert.ok(denied(bash(cmd, { env: rbOn() })), cmd);
  }
  for (const cmd of [`case x in x) ${rb};; esac`, `case x in x) ${rb};; esac 2>&1`, `case x in x) true;; esac > /tmp/o; ${rb}`]) {
    const r = bash(cmd, { env: rbOn() });
    assert.ok(passed(r), `${cmd}: ${r.stderr}`);
  }
});

test('a diverted subshell, or a case inside a substitution, is refused', () => {
  const rb = `node scripts/pm-task-readback.js ${A}`;
  for (const cmd of [
    `( ${rb}; ) > /tmp/o`,
    `(${rb}) | cat`,
    `true && ( (${rb}) ) >> /tmp/o`,
    `case x in x) ( ${rb} ) > /tmp/o;; esac`,
    `case x in\n  (x) true;;\nesac; ( ${rb} ) &> /tmp/o`,
    `cat <(case x in x) ${rb};; esac)`,
    `y=$(case x in x) ${rb};; esac)`,
    `cat <(case x in (a) true;; b) ${rb};; esac)`,
  ]) {
    assert.ok(denied(bash(cmd, { env: rbOn() })), cmd);
  }
  for (const cmd of [`( ${rb} )`, `( ${rb} ) 2>&1`, `( true ) > /tmp/o; ${rb}`, `y=$(case x in x) true;; esac); ${rb}`, `cat <(echo case) ; ${rb}`, `f() { true; }; ${rb}`]) {
    const r = bash(cmd, { env: rbOn() });
    assert.ok(passed(r), `${cmd}: ${r.stderr}`);
  }
});

test('a heredoc token inside a comment does not hide the next lines', () => {
  const rb = `node scripts/pm-task-readback.js ${A}`;
  for (const cmd of [`# <<EOF\ncat <(${rb})\nEOF`, `true # <<'X'\n${rb} > /tmp/o\nX`]) {
    assert.ok(denied(bash(cmd, { env: rbOn() })), cmd);
  }
  for (const cmd of [`cat <<EOF\nit's\n<(${rb})\nEOF\n${rb}`, `echo "$(cat <<'EOF'\n{ ${rb}; } > o\nEOF\n)"; ${rb}`]) {
    const r = bash(cmd, { env: rbOn() });
    assert.ok(passed(r), `${cmd}: ${r.stderr}`);
  }
});

test('a quoted heredoc token opens nothing, and every pending heredoc body is skipped', () => {
  const rb = `node scripts/pm-task-readback.js ${A}`;
  for (const cmd of [`echo '<<EOF'\n${rb} > /tmp/o\nEOF`, `echo "<<EOF"\ncat <(${rb})\nEOF`]) {
    assert.ok(denied(bash(cmd, { env: rbOn() })), cmd);
  }
  const r = bash(`cat <<A <<B\nx\nA\n<(${rb})\nB\n${rb}`, { env: rbOn() });
  assert.ok(passed(r), r.stderr);
});

// ---- G6 P1: samples 2 (accept side), 3, 4 ----
const X = '01M8Z0000000000000000000XA'; // merge target
const Y = '01M8Z0000000000000000000XB'; // second target
const show = (o) => G.showFixture(o);
const cancelCmd = (note) => `fleet task cancel ${A} --note '${note}'`;
const noRef = (text) => G.doneWhenItem(text);

test('sample 3: cancel 併入 a done target is refused; the same call with a live target passes', () => {
  const note = `併入 ${X}\n殘餘: successor:${X}`;
  const dead = bash(cancelCmd(note), { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: show({ task_id: X, state: 'done' }) }) } });
  assert.ok(denied(dead), dead.stderr);
  assert.match(dead.stderr, /已是終態 done/);
  const live = bash(cancelCmd(note), { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: show({ task_id: X, state: 'running' }) }) } });
  assert.ok(passed(live), live.stderr);
});

test('sample 3: a missing target is refused, for 併入 text, merge into text, and --successor', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: 'notfound' }) };
  const a = bash(cancelCmd(`併入 ${X}\n殘餘: done_elsewhere:sha1`), { env });
  assert.ok(denied(a), a.stderr);
  assert.match(a.stderr, /不存在/);
  assert.ok(denied(bash(cancelCmd(`merge into ${X}\n殘餘: obsolete:ok`), { env })));
  assert.ok(denied(bash(`fleet task cancel ${A} --successor ${X} --note '殘餘: successor:${X}'`, { env })));
  assert.ok(denied(mcp('cancel', { task_id: A, note: `殘餘: successor:${X}` }, { env })));
});

test('sample 3: every terminal state of the target refuses', () => {
  for (const st of ['done', 'accepted', 'cancelled', 'rejected', 'failed', 'declined']) {
    const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: show({ task_id: X, state: st }) }) };
    assert.ok(denied(bash(cancelCmd(`殘餘: successor:${X}`), { env })), st);
  }
  for (const st of ['open', 'running', 'waiting', 'result_reported', 'task_accepted']) {
    const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: show({ task_id: X, state: st }) }) };
    assert.ok(passed(bash(cancelCmd(`殘餘: successor:${X}`), { env })), st);
  }
});

test('sample 3: plain git merge wording does not trigger a show', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: 'notfound', [B]: 'notfound' }) };
  const r = bash(cancelCmd(`已 git merge into develop 並併入 develop 分支\n殘餘: done_elsewhere:sha1`), { env });
  assert.ok(passed(r), r.stderr);
});

test('sample 3: a successor disposition plus a 併入 id verifies the 併入 id too', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: show({ task_id: X, state: 'running' }), [Y]: show({ task_id: Y, state: 'done' }) }) };
  const r = bash(cancelCmd(`併入 ${Y}\n殘餘: successor:${X}`), { env });
  assert.ok(denied(r), r.stderr);
  assert.match(r.stderr, new RegExp(Y));
});

test('sample 3: a slow show is an unknown read and blocks', () => {
  const log = path.join(TMP, 'audit-slow.jsonl');
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', AUTOPILOT_HOOK_LOG: log, ...fakeDir({ [X]: { slow: 11 } }) };
  const r = bash(cancelCmd(`併入 ${X}\n殘餘: successor:${X}`), { env, timeout: 25000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /pm-terminal-call-guard.*01M/);
});

test('truncation of a cancel target show blocks that call (action-guard: deny on unknown)', () => {
  const cancel = bash(cancelCmd(`併入 ${X}\n殘餘: successor:${X}`), { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: 'trunc' }) } });
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.match(cancel.stderr, /pm-terminal-call-guard.*truncated/);
});

test('guard =off writes an audit row', () => {
  const log = path.join(TMP, 'audit-off.jsonl');
  const r = bash('fleet task accept $t', { env: { AUTOPILOT_PM_TERMINAL_GUARD: 'off', AUTOPILOT_HOOK_LOG: log } });
  assert.ok(passed(r), r.stderr);
  assert.match(fs.readFileSync(log, 'utf8'), /guard-off/);
});

// 01MA7R9VKD (del-pmacc): the accept pre-check "every done_when item carries an evidence ref" and the
// whole waive channel that exempted an item from it are removed. The tests that asserted the block
// (sample 4 / IMP-160 / the waive suite / the post-mode receipt suite) are removed with it. The one
// replacement pins the new behaviour: an accept with done_when items lacking refs passes.
test('01MA7R9VKD: an accept with done_when items lacking refs passes (the ref pre-check is gone)', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: [noRef('第一項'), noRef('第二項缺證據')], done_when: { total: 2, checked: 0 } }) }) };
  const r = bash(`fleet task accept ${A}`, { env });
  assert.ok(passed(r), r.stderr);
  const viaMcp = mcp('accept', { task_id: A }, { env });
  assert.ok(passed(viaMcp), viaMcp.stderr);
});

test('sample 4: a show failure on accept fails open', () => {
  const r = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: 'notfound' }) } });
  assert.ok(passed(r), r.stderr);
});




test('sample 2: a negated mention, no mention, or no result passes (false-block surface)', () => {
  for (const result of ['全部完成，無後續', 'dispatch 回執: 已收到，PASS', null]) {
    const r = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, result }), tasks: [] }) } });
    assert.ok(passed(r), `${result}: ${r.stderr}`);
  }
});

test('G6 P1 mutants: breaking each new check lets its bad case through', () => {
  const badCancel = { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: show({ task_id: X, state: 'done' }) }) } };
  const cmdC = cancelCmd(`併入 ${X}\n殘餘: successor:${X}`);
  const cases = [
    ['terminal', 'F.TERMINAL_STATES.has(r.task.state)', 'false', cmdC, badCancel],
    ['notfound', 'NOT_FOUND.test(r.why || \'\')) problems.push(`併入', 'false) problems.push(`併入', cancelCmd(`併入 ${X}\n殘餘: successor:${X}`), { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: 'notfound' }) } }],
  ];
  for (const [name, from, to, cmd, opts] of cases) {
    const file = mutant(`g6-${name}`, from, to);
    try {
      assert.ok(denied(bash(cmd, opts)), `real hook must deny: ${name}`);
      const slipped = bash(cmd, { ...opts, hook: file });
      assert.ok(passed(slipped), `${name}: ${slipped.stderr}`);
    } finally { fs.rmSync(file, { force: true }); }
  }
});

test('B1: the real fleet not-found / archived messages are refused as a target (not fail-open)', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: 'notfound' }) };
  const r = bash(cancelCmd(`併入 ${X}\n殘餘: successor:${X}`), { env });
  assert.ok(denied(r), r.stderr);
  const f = fs.readFileSync(path.join(TMP, 'defbin', 'fleet'), 'utf8');
  assert.match(f, /no task '/);
  assert.match(f, /archived/);
});

// ---- PM ruling A (Fleet-Task 01M9CY737K7T7JEJ22JJXY1KHC) waive channel and the post-mode receipt
// suite: removed with the rule they served (01MA7R9VKD, del-pmacc lane). ----

test('B2: MCP accept:false (send back) is not checked; accept:true and reopen:true pass', () => {
  const bad = fakeDir({ [A]: show({ task_id: A, done_when_items: [noRef('缺')] }) });
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...bad };
  const back = mcp('accept', { task_id: A, accept: false }, { env });
  assert.ok(passed(back), back.stderr);
  assert.ok(passed(mcp('accept', { task_id: A, accept: true }, { env })));
  assert.ok(passed(mcp('accept', { task_id: A, reopen: true }, { env })));
  assert.ok(passed(mcp('accept', { task_id: A }, { env })));
});

test('reopen: MCP accept with reopen:true skips the follow-up show; accept passes the same', () => {
  const bad = fakeDir({ [A]: show({ task_id: A, done_when_items: [noRef('缺')] }) });
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...bad };
  const re = mcp('accept', { task_id: A, reopen: true }, { env });
  assert.ok(passed(re), re.stderr);
  assert.ok(passed(mcp('accept', { task_id: A, reopen: false }, { env })));
  assert.ok(passed(mcp('accept', { task_id: A, accept: true }, { env })));
});

// The send-back mutant rode the removed accept check: with the rule gone, sendBack/reopen only skip
// the show, and the show alone blocks nothing on accept — so the mutant has nothing to turn red.
// Removed with the rule (01MA7R9VKD).

test('two 2s shows of an accept path finish well inside the budget', () => {
  const t = show({ task_id: A, result: '建議後續\n後續: task:' + X });
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: { slow: 2 }, [X]: { slow: 2 }, tasks: [] }) };
  fs.writeFileSync(path.join(env.FAKE_FLEET_DIR, A + '.json'), JSON.stringify(t));
  fs.writeFileSync(path.join(env.FAKE_FLEET_DIR, X + '.json'), JSON.stringify(show({ task_id: X, parent_task_id: A })));
  const t0 = Date.now();
  const r = bash(`fleet task accept ${A}`, { env, timeout: 8000 });
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
  assert.equal(r.status, 0);
});



test('parseRootTree reads the live `fleet tasks --root` text tree (the CLI prints text even with --json)', () => {
  const { parseRootTree } = require('../scripts/lib/pm-readback.js');
  const R = G.fakeId(1); const C = G.fakeId(2); const GC = G.fakeId(3); const C2 = G.fakeId(4);
  const text = `${R} fleet--claude  result_reported  P0 升級反向探針，這張是丟棄用的單。\n  ${C} autopilot--claude  running  child\n    ${GC} ops--claude  waiting  grandchild\n  ${C2} lab--claude  done  child two\n`;
  const rows = parseRootTree(text);
  assert.deepEqual(rows.map((r) => [r.task_id, r.state, r.parent_task_id]), [[R, 'result_reported', null], [C, 'running', R], [GC, 'waiting', C], [C2, 'done', R]]);
  assert.equal(parseRootTree('[\n  {"task_id": 1}\n]\n'), null); // JSON or garbage is unknown, not "no children"
  assert.equal(parseRootTree(''), null);
  // a partial tree must never pass for a complete one
  assert.equal(parseRootTree(`${R} a  running  t\n  garbage line\n  ${C} a  running  t\n`), null);
  assert.equal(parseRootTree(`${R} a  running  t\n ${C} a  running  t\n`), null); // odd indent
  assert.equal(parseRootTree(`${R} a  running  t\n    ${GC} a  running  t\n`), null); // missing ancestor
  assert.equal(parseRootTree(`${R} a  running  t\n${C} a  running  t\n`), null); // second root
});

// W5: a --root tree that cannot be read degrades to a single-task judgement (the show already read), with an audit row.


// W5 follow-up: fleet exposes no relates, so a follow-up that is an ancestor of the accepted task counts as connected.

// 01M94P0FM2: a slow `fleet tasks --root` (the subtree aid) must not eat the budget the follow-up show needs.
// Old code gave the list the whole budget: it slept, then the follow-up show hit "budget exhausted" and the accept was blocked.
test('accept with a 後續 line: a slow subtree list leaves budget for the follow-up show', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ tasks: { slow: 4 }, [C]: { task_id: C, state: 'running', parent_task_id: A, done_when: { total: 0, checked: 0 }, done_when_items: [], result: null } }) };
  const r = mcp('accept', { task_id: A, note: `後續: task:${C}` }, { env, timeout: 8000 });
  assert.ok(passed(r), r.stderr);
  assert.doesNotMatch(r.stderr, /budget exhausted/);
});


// ---- hook-slim C4: format rules removed; short-id prefix resolves ONLY from the local cache, refuses on unknown/unresolvable ----
const P1 = '01M9PREF1XAAAAAAAAAAAAAAA1';
const P2 = '01M9PREF1XBBBBBBBBBBBBBBB2';
const P3 = '01M9ZZZZZZCCCCCCCCCCCCCCC3';
const fleetReadCache = require('../scripts/lib/fleet-read-cache.js');
function seedTaskCache(live, rows, { status = 0, ageMs = 0, raw } = {}) {
  const env = { AUTOPILOT_LIVE_DIR: live };
  const argv = ['tasks', '--all', '--json'];
  const stdout = raw !== undefined ? raw : JSON.stringify(rows);
  fleetReadCache.storeEntry(argv, { env, bin: 'fleet' }, { status, stdout });
  if (ageMs > 0) {
    const dir = fleetReadCache.cacheDir(env);
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const p = path.join(dir, f);
      const e = JSON.parse(fs.readFileSync(p, 'utf8'));
      e.at = Date.now() - ageMs;
      fs.writeFileSync(p, JSON.stringify(e));
    }
  }
}
const DEFAULT_BOARD_ROWS = [{ id: P1, state: 'running' }, { id: P2, state: 'running' }, { task_id: P3, state: 'result_reported' }];
function board(extra = {}, cacheOpts = {}) {
  const live = fs.mkdtempSync(path.join(TMP, 'live-board-'));
  const log = path.join(live, 'fleet.calls');
  if (cacheOpts !== null) seedTaskCache(live, cacheOpts.rows || DEFAULT_BOARD_ROWS, cacheOpts);
  return {
    env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', AUTOPILOT_LIVE_DIR: live, FAKE_FLEET_LOG: log, ...fakeDir(extra) },
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
  };
}

test('C4 prefix: an 8-char unique prefix in local cache passes on Bash and MCP without starting a hub tasks read; full id passes', () => {
  for (const id of ['01M9ZZZZ', P3, '01M9PREF1XA']) {
    const b = board();
    const r = bash(`fleet task accept ${id}`, { env: b.env });
    assert.ok(passed(r), `${id}: ${r.stderr}`);
    assert.ok(!b.calls().some((l) => l.startsWith('tasks ')), `${id} must not spawn fleet tasks: ${b.calls()}`);
  }
  const bm = board();
  assert.ok(passed(mcp('accept', { task_id: '01M9ZZZZ' }, { env: bm.env })));
  assert.ok(!bm.calls().some((l) => l.startsWith('tasks ')));
  // reject with a short id needs no task show either: zero fleet processes at all
  const br = board();
  assert.ok(passed(bash('fleet task reject 01M9ZZZZ --note x', { env: br.env })));
  assert.deepEqual(br.calls(), [], 'short-id reject spawns zero fleet calls');
  const bc = board();
  assert.ok(passed(bash(`fleet task cancel 01M9ZZZZ --note 'x'`, { env: bc.env })));
  assert.deepEqual(bc.calls(), [], 'short-id cancel without target spawns zero fleet calls');
});

test('C4 prefix: a prefix shared by two tasks is allowed with prefix-unknown and starts no hub read', () => {
  const log = path.join(TMP, `hooklog-ambig-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  const b1 = board();
  const r = bash('fleet task accept 01M9PREF1X', { env: { ...b1.env, AUTOPILOT_HOOK_LOG: log } });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /BLOCKED/);
  assert.deepEqual(b1.calls(), [], 'ambiguous short id starts zero fleet calls');
  const rows = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  assert.ok(rows.some((x) => x.hook === 'pm-terminal-call-guard' && x.rule === 'prefix-unknown' && x.decision === 'allow'), JSON.stringify(rows));
  const b2 = board();
  const mcpR = mcp('reject', { task_id: '01M9PREF1X' }, { env: b2.env });
  assert.equal(mcpR.status, 0, mcpR.stderr);
  assert.deepEqual(b2.calls(), []);
});

test('C4 prefix: a prefix absent from the local list is allowed without starting any hub read; a non-id word is allowed', () => {
  const log = path.join(TMP, `hooklog-miss-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  const b1 = board({ '01M9N0PE': 'notfound' });
  const r = bash('fleet task accept 01M9N0PE', { env: { ...b1.env, AUTOPILOT_HOOK_LOG: log } });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /BLOCKED/);
  assert.deepEqual(b1.calls(), [], 'absent short id must not spawn fleet tasks or fleet task show');
  const rows = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  assert.ok(rows.some((x) => x.hook === 'pm-terminal-call-guard' && x.rule === 'prefix-unknown' && x.decision === 'allow'), JSON.stringify(rows));
  const b2 = board();
  const word = bash('fleet task accept done-task', { env: b2.env });
  assert.equal(word.status, 0, word.stderr);
  assert.doesNotMatch(word.stderr, /BLOCKED/);
  assert.deepEqual(b2.calls(), []);
});

test('C4 prefix: the unique prefix is resolved to the full id for the show-based checks', () => {
  // The resolved full id still reaches the cancel target check (01MA7R9VKD removed the accept-side
  // done_when check, so the resolution is pinned through a cancel whose 併入 target is terminal).
  // The cancelled prefix resolves to P1 (not the done target X), so X survives ids.delete and its
  // show names the terminal task; X and P1 are both in the cache rows so the prefix is unique.
  const doneTarget = { [X]: show({ task_id: X, state: 'done' }), [P1]: show({ task_id: P1, state: 'running' }) };
  const b = board(doneTarget, { rows: [{ id: X, state: 'running' }, { id: P1, state: 'running' }] });
  const r = bash(`fleet task cancel 01M9PREF1XA --note '併入 ${X}'`, { env: b.env });
  assert.ok(denied(r), 'the cancel target check ran on the resolved task');
  assert.match(r.stderr, new RegExp(X));
  assert.ok(!b.calls().some((l) => l.startsWith('tasks ')), 'list read stayed local');
});

test('C4 prefix: missing, stale, truncated, or corrupt id list refuses that one terminal write, logs prefix-unknown block, starts no hub read, and never blocks Stop', () => {
  const cases = [
    ['missing cache', null],
    ['stale cache (>60s)', { ageMs: 65000 }],
    ['truncated cache (rc 3)', { status: 3 }],
    ['corrupt JSON', { raw: '{bad json' }],
  ];
  for (const [label, cacheOpts] of cases) {
    const log = path.join(TMP, `hooklog-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
    const b = board({}, cacheOpts);
    const r = bash('fleet task accept 01M9PREF1XA', { env: { ...b.env, AUTOPILOT_HOOK_LOG: log } });
    assert.equal(r.status, 0, `${label}: must allow single terminal write (${r.stderr})`);
    assert.match(r.stderr, /pm-terminal-call-guard.*01M9PREF1XA/, label);
    assert.deepEqual(b.calls(), [], `${label}: must start zero hub reads for short id`);
    const rows = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    assert.ok(rows.some((x) => x.hook === 'pm-terminal-call-guard' && x.rule === 'prefix-unknown' && x.decision === 'allow'), `${label}: ${JSON.stringify(rows)}`);
  }
  // Never blocks Stop
  const stopRes = run({ hook_event_name: 'Stop', session_id: 's-stop' }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1' } });
  assert.ok(passed(stopRes), stopRes.stderr);
});

test('C4 negative controls: unique prefix still resolves; a mutant that treats two hits as unique is caught by the cancel-target check', () => {
  const first = mutant('prefix-first', 'if (hits.length === 1) {', 'if (hits.length >= 1) {');
  try {
    // Unique prefix still resolves (kept).
    const uniq = bash('fleet task accept 01M9ZZZZ', { env: board().env });
    assert.ok(passed(uniq), uniq.stderr);
    // Ambiguous prefix is allowed unresolved. A mutant that picks the first hit would resolve
    // 01M9PREF1X to P1 and then run show checks; with a 併入 of a terminal target that deny
    // would fire. The real hook leaves the id unresolved, so the show check is skipped.
    const doneTarget = { [X]: show({ task_id: X, state: 'done' }), [P1]: show({ task_id: P1, state: 'running' }), [P2]: show({ task_id: P2, state: 'running' }) };
    const real = bash(`fleet task cancel 01M9PREF1X --note '併入 ${X}'`, { env: board(doneTarget).env });
    assert.equal(real.status, 0, real.stderr);
    assert.doesNotMatch(real.stderr, /BLOCKED/);
    const mut = bash(`fleet task cancel 01M9PREF1X --note '併入 ${X}'`, { env: board(doneTarget).env, hook: first });
    assert.ok(denied(mut), 'mutant that treats two hits as unique runs the cancel-target check');
  } finally { fs.rmSync(first, { force: true }); }
});

test('C4 regression 01M9673ZNBAV9Y1YJDVM5ATQRZ: an accept whose closing text says 建議 / 下一步 / 後續 is not refused', () => {
  const HANGAR = '01M9673ZNBAV9Y1YJDVM5ATQRZ';
  const closing = '已完成並驗證。建議後續把同一套檢查搬到另一台；下一步由 hangar 席排程。';
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [HANGAR]: { task_id: HANGAR, state: 'result_reported', done_when_items: [], result: closing }, tasks: [] }) };
  const r = bash(`fleet task accept ${HANGAR}`, { env });
  assert.ok(passed(r), r.stderr);
  assert.ok(passed(mcp('accept', { task_id: HANGAR, note: '建議：下一步再看' }, { env })));
  const b = board({ [HANGAR]: { task_id: HANGAR, state: 'result_reported', done_when_items: [], result: closing } }, { rows: [{ id: HANGAR }] });
  assert.ok(passed(bash('fleet task accept 01M9673ZNBAV9Y1', { env: b.env })), 'the 15-char prefix of the same task');
});

test('C4: a cancel needs no 殘餘 line; a successor that is the cancelled task itself is still refused; MCP the same', () => {
  assert.ok(passed(mcp('cancel', { task_id: A, note: 'plain' })));
  assert.ok(passed(mcp('cancel', { task_id: A, successor: B, drop_reason: 'gone', note: 'x' })));
  assert.ok(passed(mcp('cancel', { task_id: A, successor: B, note: `殘餘: successor:${C}` })));
  assert.ok(denied(mcp('cancel', { task_id: A, successor: A, note: 'x' })));
  assert.ok(denied(mcp('cancel', { task_id: A, note: `殘餘: successor:${A}` })));
  const blocked = mcp('cancel', { task_id: A, successor: A });
  assert.match(blocked.stderr, /successor 不能等於被取消的單號/);
  assert.doesNotMatch(blocked.stderr, /pm-task-readback/);
  assert.doesNotMatch(blocked.stderr, /26 碼|殘餘:/, 'the block text no longer demands the removed formats');
});

test('c4-successor-identity: a successor is upper-cased; a short value is not refused for length; successor==self still is', () => {
  const self = board();
  const r1 = bash(`fleet task cancel ${P1} --successor ${P1.toLowerCase()}`, { env: self.env });
  assert.ok(denied(r1), r1.stderr);
  assert.match(r1.stderr, /successor 不能等於被取消的單號/);

  const mcpSelf = board();
  const r1b = mcp('cancel', { task_id: P1, successor: P1.toLowerCase() }, { env: mcpSelf.env });
  assert.ok(denied(r1b), r1b.stderr);
  assert.match(r1b.stderr, /successor 不能等於被取消的單號/);

  // A short prefix of the cancelled task is still self-successor (sameTaskId).
  const shortSelf = board();
  const r2 = bash(`fleet task cancel ${P1} --successor 01M9PREF1XA`, { env: shortSelf.env });
  assert.ok(denied(r2), r2.stderr);
  assert.match(r2.stderr, /successor 不能等於被取消的單號/);
  assert.deepEqual(shortSelf.calls(), []);

  const shortOther = board({ [P2]: { task_id: P2, state: 'running' } });
  const r3 = bash(`fleet task cancel ${P1} --successor 01M9PREF1XB`, { env: shortOther.env });
  assert.ok(passed(r3), r3.stderr);
  assert.ok(shortOther.calls().some((l) => l.includes(`task show ${P2}`)), shortOther.calls().join('\n'));

  const mcpShort = board({ [P2]: { task_id: P2, state: 'running' } });
  const r4 = mcp('cancel', { task_id: P1, successor: '01m9pref1xb' }, { env: mcpShort.env });
  assert.ok(passed(r4), r4.stderr);

  // The cancelled id may still be a prefix. It is resolved, then compared to the full successor.
  const resolved = board();
  const r5 = bash(`fleet task cancel 01M9PREF1XA --successor ${P1.toLowerCase()}`, { env: resolved.env });
  assert.ok(denied(r5), r5.stderr);
  assert.match(r5.stderr, /successor 不能等於被取消的單號/);

  const other = board({ [P2]: { task_id: P2, state: 'running' } });
  const r6 = bash(`fleet task cancel ${P1} --successor ${P2.toLowerCase()}`, { env: other.env });
  assert.ok(passed(r6), r6.stderr);
  assert.ok(other.calls().some((l) => l.includes(`task show ${P2}`)), other.calls().join('\n'));

  const note = board();
  const r7 = bash(`fleet task cancel ${P1} --note '殘餘: successor:${P1.toLowerCase()}'`, { env: note.env });
  assert.ok(denied(r7), r7.stderr);
  assert.match(r7.stderr, /successor 不能等於被取消的單號/);
});

// ---- GA1 01MAAYRZQ01EM3ZDA3YKX3DQ5V: prefix refusals narrowed; WHY / successor==self kept ----
test('GA1: fleet task cancel --help is allowed', () => {
  const r = bash('fleet task cancel --help');
  assert.ok(passed(r), r.stderr);
  assert.ok(passed(bash('fleet task accept -h')), 'accept -h');
});

test('GA1: empty task id is allowed and writes one prefix-unknown audit row', () => {
  const log = path.join(TMP, `hooklog-empty-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  const r = bash('fleet task cancel', { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', AUTOPILOT_HOOK_LOG: log } });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /BLOCKED/);
  const rows = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const unk = rows.filter((x) => x.hook === 'pm-terminal-call-guard' && x.rule === 'prefix-unknown' && x.decision === 'allow');
  assert.equal(unk.length, 1, JSON.stringify(rows));
  const mcpR = mcp('cancel', { task_id: '' }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', AUTOPILOT_HOOK_LOG: log } });
  assert.equal(mcpR.status, 0, mcpR.stderr);
});

test('GA1: a prefix absent from the local list is allowed', () => {
  const b = board({ '01M9N0PE': 'notfound' });
  const r = bash('fleet task cancel 01M9N0PE --note x', { env: b.env });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /BLOCKED/);
});

test('GA1: cancel inside a for loop is still denied', () => {
  const r = bash(`for t in a; do fleet task cancel ${A} --note x; done`);
  assert.ok(denied(r), r.stderr);
  assert.match(r.stderr, /迴圈/);
});

test('GA1: successor equal to the cancelled task is still denied', () => {
  const r = bash(`fleet task cancel ${A} --successor ${A} --note x`);
  assert.ok(denied(r), r.stderr);
  assert.match(r.stderr, /successor 不能等於被取消的單號/);
});

test('GA1: default BLOCKED text omits pm-task-readback; readback-on still mentions it', () => {
  const off = mcp('cancel', { task_id: A, successor: A });
  assert.ok(denied(off), off.stderr);
  assert.doesNotMatch(off.stderr, /pm-task-readback/);
  const on = mcp('cancel', { task_id: A, successor: A }, { env: rbOn() });
  assert.ok(denied(on), on.stderr);
  assert.match(on.stderr, /node scripts\/pm-task-readback\.js <ids\.\.\.>/);
  const file = mutant(
    'always-readback-tail',
    "(readbackEnabled(env) ? '可先跑 node scripts/pm-task-readback.js <ids...>。' : '')",
    "'可先跑 node scripts/pm-task-readback.js <ids...>。'",
  );
  try {
    const mut = mcp('cancel', { task_id: A, successor: A }, { hook: file });
    assert.ok(denied(mut), mut.stderr);
    assert.match(mut.stderr, /pm-task-readback/, 'without the readbackEnabled gate the default block mentions pm-task-readback');
  } finally { fs.rmSync(file, { force: true }); }
});

// --- Post mode (--post): the waive-accept server receipt suite was removed with the rule it served
// (01MA7R9VKD, del-pmacc lane): the hook no longer has a --post mode, so the post-tool-chain
// --parallel registration drops with it (post-tool-chain-lib.js PARALLEL_MEMBERS / PARALLEL_SPEC).
