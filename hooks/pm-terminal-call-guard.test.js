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
  ['variable id', `fleet task accept $t`],
  ['command substitution id', `fleet task accept $(head -1 ids.txt)`],
  ['call inside substitution', `echo $(fleet task accept ${A})`],
  ['pipe into xargs', `cat ids.txt | xargs -n1 fleet task accept`],
  ['piped call', `fleet task accept ${A} | tee out.txt`],
  ['two literal ids', `fleet task accept ${A} && fleet task accept ${B}`],
  ['bash -c string', `bash -c 'fleet task reject ${A}'`],
  ['eval string', `eval "fleet task accept ${A}"`],
  ['while loop', `while read t; do fleet task reject "$t"; done < ids.txt`],
  ['backslash-newline split', `fleet task \\\n accept $t`],
  ['heredoc into bash', `cat <<EOF | bash\nfleet task accept $t\nEOF`],
  ['here-string into bash', `bash <<< 'fleet task accept $t'`],
  ['echo into sh', `echo 'fleet task accept $t' | sh`],
  ['path-qualified fleet', `/usr/local/bin/fleet task accept $t`],
  ['variable command name', `f=fleet; $f task accept $t`],
  ['variable verb', `fleet task $verb ${A}`],
  ['variable subcommand', `fleet $sub accept ${A}`],
  ['nohup wrapper', `nohup fleet task accept $t`],
  ['sudo -u wrapper', `sudo -u x fleet task accept $t`],
  ['parallel', `parallel fleet task accept ::: a b`],
  ['function body', `x() { fleet task accept $1; }; x $t`],
  ['case arm', `case $x in a) fleet task accept $t;; esac`],
  ['redirect then pipe', `fleet task accept ${A} 2>&1 | tail -3`],
  ['successor equals the cancelled task', `fleet task cancel ${A} --note '殘餘: successor:${A}'`],
];
const PASS = [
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
  const cmd = 'fleet task accept $t';
  assert.ok(denied(run({ tool_name: 'Bash', tool_input: { command: cmd } })));
  for (const v of ['0', 'off', 'false', 'no']) {
    assert.ok(passed(run({ tool_name: 'Bash', tool_input: { command: cmd } }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: v } })), v);
  }
  assert.ok(passed(run({ tool_name: 'Bash', tool_input: { command: cmd } }, { config: { pm_terminal_guard: false } })));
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
    ['selfsucc', "d.kind === 'successor' && d.id === c.id", "d.kind === 'successor' && false", `fleet task cancel ${A} --note '殘餘: successor:${A}'`, true],
    ['selfsuccflag', '(succ && succ === c.id) ||', '', `fleet task cancel ${A} --successor=${A} --note x`],
    ['nostring', "if (CALL_TEXT.test(body))", "if (false)", `bash -c 'fleet task reject ${A}'`],
    ['nomulti', "if (found.length > 1)", "if (false)", `fleet task accept ${A}; fleet task accept ${B}`],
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
const ref = (text) => G.doneWhenItem(text, 'sha-abc');
const noRef = (text) => G.doneWhenItem(text);
// IMP-160: the ref slot the refusal command leaves for the reader (the hook never reads a delivery
// record, so it cannot know a real ref — it pins the item number and names the item text instead).
const REF_SLOT = '<ref：sha 或證據檔路徑>';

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

test('sample 4: accept with a done_when item lacking a ref is refused and names it; with all refs it passes', () => {
  const items = [ref('第一項'), noRef('第二項缺證據')];
  const bad = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: items, done_when: { total: 2, checked: 2 } }) }) } });
  assert.ok(denied(bad), bad.stderr);
  assert.match(bad.stderr, /第二項缺證據/);
  assert.doesNotMatch(bad.stderr, /第一項/);
  assert.ok(bad.stderr.includes(`fleet task done-when ${A} attach 2 ${REF_SLOT}`), bad.stderr);
  const ok = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: [ref('第一項'), ref('第二項缺證據')] }) }) } });
  assert.ok(passed(ok), ok.stderr);
});

// IMP-160: the missing item is named by its 1-based done_when number AND its text, and the remedy is
// one copy-pasteable command per item (the number already substituted in). A lone `<n>`/`<ref>` pair
// left the reader to count items again to build the command.
test('IMP-160: an accept missing done_when item 1 names the item number, the item text and the attach command', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: [noRef('判準一：讀回通過')], done_when: { total: 1, checked: 0 } }) }) };
  const bad = bash(`fleet task accept ${A}`, { env });
  assert.ok(denied(bad), bad.stderr);
  assert.ok(bad.stderr.includes('第 1 項「判準一：讀回通過」'), bad.stderr);
  assert.ok(bad.stderr.includes(`fleet task done-when ${A} attach 1 ${REF_SLOT}`), bad.stderr);
  // The item text is what the reader matches against the checklist; a bare count is not enough.
  assert.match(bad.stderr, /done_when 有 1 項沒有 ref/, bad.stderr);
  // The MCP path carries the same message (it is the same decide()).
  const viaMcp = mcp('accept', { task_id: A }, { env });
  assert.ok(denied(viaMcp), viaMcp.stderr);
  assert.ok(viaMcp.stderr.includes(`fleet task done-when ${A} attach 1 ${REF_SLOT}`), viaMcp.stderr);
});

test('IMP-160: every missing item gets its own numbered command, and the ref slot is never a literal number', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: [ref('第一項'), noRef('第二項'), noRef('第三項')], done_when: { total: 3, checked: 1 } }) }) };
  const bad = bash(`fleet task accept ${A}`, { env });
  assert.ok(denied(bad), bad.stderr);
  assert.ok(bad.stderr.includes(`fleet task done-when ${A} attach 2 ${REF_SLOT}`), bad.stderr);
  assert.ok(bad.stderr.includes(`fleet task done-when ${A} attach 3 ${REF_SLOT}`), bad.stderr);
  assert.ok(!bad.stderr.includes(`attach 1 ${REF_SLOT}`), bad.stderr); // item 1 already has a ref
  assert.ok(bad.stderr.includes('第 2 項「第二項」') && bad.stderr.includes('第 3 項「第三項」'), bad.stderr);
});

test('IMP-160: a multi-line item text is flattened, and a very long one is clipped rather than dropped', () => {
  // The refusal is ONE line, so a checklist item that wraps must not break the line apart.
  const wrapped = '判準一\n\t讀回通過';
  const env1 = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: [noRef(wrapped)], done_when: { total: 1, checked: 0 } }) }) };
  const flat = bash(`fleet task accept ${A}`, { env: env1 });
  assert.ok(denied(flat), flat.stderr);
  assert.ok(flat.stderr.includes('第 1 項「判準一 讀回通過」'), flat.stderr);
  // A long item keeps its head and is marked clipped: the number and the command still ride along.
  const long = `判準${'長'.repeat(200)}`;
  const env2 = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: [noRef(long)], done_when: { total: 1, checked: 0 } }) }) };
  const clipped = bash(`fleet task accept ${A}`, { env: env2 });
  assert.ok(denied(clipped), clipped.stderr);
  assert.ok(clipped.stderr.includes(`第 1 項「${long.slice(0, 80)}…」`), clipped.stderr);
  assert.ok(clipped.stderr.includes(`fleet task done-when ${A} attach 1 ${REF_SLOT}`), clipped.stderr);
  // An item with no text at all still names its number and gets its command (never an empty 「」).
  const bare = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: [{}], done_when: { total: 1, checked: 0 } }) }) } });
  assert.ok(denied(bare), bare.stderr);
  assert.ok(bare.stderr.includes('第 1 項「{}」'), bare.stderr);
  assert.ok(bare.stderr.includes(`fleet task done-when ${A} attach 1 ${REF_SLOT}`), bare.stderr);
});

test('sample 4: a blank ref does not count, the MCP accept path checks too, and a task with no items passes', () => {
  const blank = show({ task_id: A, done_when_items: [{ text: '空白', evidence: '   ' }] });
  assert.ok(denied(mcp('accept', { task_id: A }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: blank }) } })));
  assert.ok(passed(mcp('accept', { task_id: A }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A }) }) } })));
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
  const badAccept = { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: [noRef('缺')] }) }) } };
  const cases = [
    ['terminal', 'F.TERMINAL_STATES.has(r.task.state)', 'false', cmdC, badCancel],
    ['notfound', 'NOT_FOUND.test(r.why || \'\')) problems.push(`併入', 'false) problems.push(`併入', cancelCmd(`併入 ${X}\n殘餘: successor:${X}`), { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: 'notfound' }) } }],
    ['hasref', '.filter(({ it, n }) => !F.hasRef(it) && !waived.has(n))', '.filter(() => false)', `fleet task accept ${A}`, badAccept],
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

// ---- PM ruling A (Fleet-Task 01M9CY737K7T7JEJ22JJXY1KHC): the server-side waive channel on task_accept ----
// One waive entry is "<n>:<reason>": n is the 1-based done_when item number (F.itemsOf order).
const WAIVE_SHOW = () => show({ task_id: A, done_when_items: [ref('一'), ref('二'), ref('三'), noRef('四')], done_when: { total: 4, checked: 3 } });
const WAIVE_ENV = () => ({ AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: WAIVE_SHOW() }) });

test('waive red-before-green: item 4 waived with a non-blank reason passes while the other items keep their refs', () => {
  const env = WAIVE_ENV();
  const ok = mcp('accept', { task_id: A, waive: ['4:PM 裁定 A，理由已錄'] }, { env });
  assert.ok(passed(ok), ok.stderr);
  const bashOk = bash(`fleet task accept ${A} --waive '4:PM 裁定 A'`, { env });
  assert.ok(passed(bashOk), bashOk.stderr);
});

test('waive red-before-green: the same accept without waive is still denied', () => {
  const env = WAIVE_ENV();
  assert.ok(denied(mcp('accept', { task_id: A }, { env })));
  assert.ok(denied(bash(`fleet task accept ${A}`, { env })));
});

test('waive: a blank reason is refused and names the entry', () => {
  const env = WAIVE_ENV();
  const bad = mcp('accept', { task_id: A, waive: ['4:   '] }, { env });
  assert.ok(denied(bad), bad.stderr);
  assert.match(bad.stderr, /waive 第 1 條/);
  assert.ok(denied(bash(`fleet task accept ${A} --waive '4:'`, { env })));
});

test('waive: an out-of-range number and a malformed entry are refused, naming the entry', () => {
  const env = WAIVE_ENV();
  for (const w of ['5:理由', '0:理由', 'abc', '4']) {
    const bad = mcp('accept', { task_id: A, waive: [w] }, { env });
    assert.ok(denied(bad), `${w}: ${bad.stderr}`);
    assert.match(bad.stderr, /waive 第 1 條/);
  }
});

test('waive: item 4 waived but item 2 without a ref is refused and names item 2 only', () => {
  const items = [ref('一'), noRef('二缺'), ref('三'), noRef('四')];
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: items, done_when: { total: 4, checked: 1 } }) }) };
  const bad = mcp('accept', { task_id: A, waive: ['4:PM 裁定 A'] }, { env });
  assert.ok(denied(bad), bad.stderr);
  assert.match(bad.stderr, /二缺/);
  assert.doesNotMatch(bad.stderr, /四/);
});

test('waive: two waived items are both exempted', () => {
  const items = [ref('一'), noRef('二'), ref('三'), noRef('四')];
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: items, done_when: { total: 4, checked: 1 } }) }) };
  const ok = mcp('accept', { task_id: A, waive: ['2:ok', '4:also ok'] }, { env });
  assert.ok(passed(ok), ok.stderr);
});

test('waive: a variable reason on Bash cannot be read statically and is refused', () => {
  const env = WAIVE_ENV();
  assert.ok(denied(bash(`fleet task accept ${A} --waive "$REASON"`, { env })));
  assert.ok(denied(bash(`fleet task accept ${A} --waive $REASON`, { env })));
});

test('waive: a passed waive writes one audit row with the task id and the waived numbers', () => {
  const log = path.join(TMP, 'waive-audit.jsonl');
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', AUTOPILOT_HOOK_LOG: log, ...fakeDir({ [A]: WAIVE_SHOW() }) };
  const ok = mcp('accept', { task_id: A, waive: ['4:PM 裁定 A'] }, { env });
  assert.ok(passed(ok), ok.stderr);
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const row = rows.find((r) => r.rule === 'waive_accept');
  assert.ok(row, JSON.stringify(rows));
  assert.equal(row.decision, 'allow');
  assert.equal(row.task_id, A);
  assert.deepEqual(row.waived, [4]);
});

test('waive: the waive audit row carries the seat — FLEET_MEMBER first, then AUTOPILOT_SEAT, else unknown', () => {
  const log = path.join(TMP, 'waive-audit-seat.jsonl');
  const base = { AUTOPILOT_PM_TERMINAL_GUARD: '1', AUTOPILOT_HOOK_LOG: log, ...fakeDir({ [A]: WAIVE_SHOW() }) };
  assert.ok(passed(mcp('accept', { task_id: A, waive: ['4:one'] }, { env: { ...base, FLEET_MEMBER: 'alpha/one' } })));
  assert.ok(passed(mcp('accept', { task_id: A, waive: ['4:two'] }, { env: { ...base, AUTOPILOT_SEAT: 'alpha/two' } })));
  assert.ok(passed(mcp('accept', { task_id: A, waive: ['4:none'] }, { env: { ...base } })));
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.rule === 'waive_accept');
  assert.deepEqual(rows.map((r) => r.seat), ['alpha/one', 'alpha/two', 'unknown']);
});

test('waive: a blocked waive accept writes no waive_accept audit row', () => {
  const log = path.join(TMP, 'waive-audit-blocked.jsonl');
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', AUTOPILOT_HOOK_LOG: log, ...fakeDir({ [A]: WAIVE_SHOW() }) };
  const badBash = bash(`fleet task accept ${A} --waive '9:ok'`, { env });
  assert.ok(denied(badBash), badBash.stderr);
  const rows = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  assert.ok(!rows.some((r) => r.rule === 'waive_accept'), JSON.stringify(rows));
});

test('B2: MCP accept:false (send back) is not checked; accept:true and accept+waive still are', () => {
  const bad = fakeDir({ [A]: show({ task_id: A, done_when_items: [noRef('缺')] }) });
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...bad };
  const back = mcp('accept', { task_id: A, accept: false }, { env });
  assert.ok(passed(back), back.stderr);
  assert.ok(denied(mcp('accept', { task_id: A, accept: true }, { env })));
  assert.ok(denied(mcp('accept', { task_id: A, accept: true, waive: true }, { env })));
  assert.ok(denied(mcp('accept', { task_id: A }, { env })));
});

test('reopen: MCP accept with reopen:true skips the done_when check; accept without reopen is still blocked', () => {
  const bad = fakeDir({ [A]: show({ task_id: A, done_when_items: [noRef('缺')] }) });
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...bad };
  const re = mcp('accept', { task_id: A, reopen: true }, { env });
  assert.ok(passed(re), re.stderr);
  assert.ok(denied(mcp('accept', { task_id: A, reopen: false }, { env })));
  assert.ok(denied(mcp('accept', { task_id: A, accept: true }, { env })));
});

test('reopen mutant: dropping the reopen exemption blocks the reopen call', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: [noRef('缺')] }) }) };
  const input = { tool_name: 'mcp__fleet__task_accept', tool_input: { task_id: A, reopen: true } };
  const file = mutant('reopen', "verb === 'accept' && ti.reopen === true", 'false');
  try {
    assert.ok(passed(run(input, { env })));
    assert.ok(denied(run(input, { env, hook: file })));
  } finally { fs.rmSync(file, { force: true }); }
});

test('B2 mutant: ignoring accept:false blocks the send-back', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: [noRef('缺')] }) }) };
  const input = { tool_name: 'mcp__fleet__task_accept', tool_input: { task_id: A, accept: false } };
  const file = mutant('b2', "verb === 'accept' && ti.accept === false", 'false');
  try {
    assert.ok(passed(run(input, { env })));
    assert.ok(denied(run(input, { env, hook: file })));
  } finally { fs.rmSync(file, { force: true }); }
});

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

test('C4 prefix: a prefix shared by two tasks is refused with both listed and starts no hub read', () => {
  const b1 = board();
  const r = bash('fleet task accept 01M9PREF1X', { env: b1.env });
  assert.ok(denied(r), r.stderr);
  assert.match(r.stderr, /單號前綴「01M9PREF1X」不唯一，有 2 張/);
  assert.ok(r.stderr.includes(P1) && r.stderr.includes(P2));
  assert.deepEqual(b1.calls(), [], 'ambiguous short id starts zero fleet calls');
  const b2 = board();
  assert.ok(denied(mcp('reject', { task_id: '01M9PREF1X' }, { env: b2.env })));
  assert.deepEqual(b2.calls(), []);
});

test('C4 prefix: a prefix absent from the local list is refused without starting any hub read; a non-id word is refused', () => {
  const b1 = board({ '01M9N0PE': 'notfound' });
  const r = bash('fleet task accept 01M9N0PE', { env: b1.env });
  assert.ok(denied(r), r.stderr);
  assert.match(r.stderr, /單號前綴「01M9N0PE」查不到任何單/);
  assert.deepEqual(b1.calls(), [], 'absent short id must not spawn fleet tasks or fleet task show');
  const b2 = board();
  const word = bash('fleet task accept done-task', { env: b2.env });
  assert.ok(denied(word), word.stderr);
  assert.match(word.stderr, /查不到/);
  assert.deepEqual(b2.calls(), []);
});

test('C4 prefix: the unique prefix is resolved to the full id for the show-based checks', () => {
  const noRefItem = { [P3]: { task_id: P3, state: 'result_reported', done_when_items: [{ text: '第二項缺證據', checked: false }] } };
  const b = board(noRefItem);
  const r = bash('fleet task accept 01M9ZZZZ', { env: b.env });
  assert.ok(denied(r), 'the done_when check ran on the resolved task');
  assert.match(r.stderr, new RegExp(`fleet task done-when ${P3} attach`));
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

test('C4 negative controls: a prefix check that allows unreadable/unresolved prefixes, or ignores ambiguity, is caught', () => {
  const any = mutant('prefix-any', 'else problems.push(r.refuse);', 'else { /* dropped refuse */ }');
  const first = mutant('prefix-first', 'if (hits.length === 1) {', 'if (hits.length >= 1) {');
  try {
    assert.ok(denied(bash('fleet task accept 01M9N0PE', { env: board().env })));
    assert.ok(passed(bash('fleet task accept 01M9N0PE', { env: board().env, hook: any })), 'mutant lets a missing prefix through');
    assert.ok(denied(bash('fleet task accept 01M9PREF1X', { env: board().env })));
    assert.ok(passed(bash('fleet task accept 01M9PREF1X', { env: board().env, hook: any })), 'mutant lets an ambiguous prefix through');
    assert.ok(passed(bash('fleet task accept 01M9PREF1X', { env: board().env, hook: first })), 'mutant picks the first of two');
  } finally { fs.rmSync(any, { force: true }); fs.rmSync(first, { force: true }); }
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
  assert.match(blocked.stderr, /node scripts\/pm-task-readback\.js <ids\.\.\.>/);
  assert.doesNotMatch(blocked.stderr, /26 碼|殘餘:/, 'the block text no longer demands the removed formats');
});

test('c4-successor-identity: a successor is upper-cased and must already be the full 26 characters', () => {
  const self = board();
  const r1 = bash(`fleet task cancel ${P1} --successor ${P1.toLowerCase()}`, { env: self.env });
  assert.ok(denied(r1), r1.stderr);
  assert.match(r1.stderr, /successor 不能等於被取消的單號/);

  const mcpSelf = board();
  const r1b = mcp('cancel', { task_id: P1, successor: P1.toLowerCase() }, { env: mcpSelf.env });
  assert.ok(denied(r1b), r1b.stderr);
  assert.match(r1b.stderr, /successor 不能等於被取消的單號/);

  // A short prefix of the cancelled task is not resolved. Retry with the full id.
  const shortSelf = board();
  const r2 = bash(`fleet task cancel ${P1} --successor 01M9PREF1XA`, { env: shortSelf.env });
  assert.ok(denied(r2), r2.stderr);
  assert.match(r2.stderr, /完整 26 碼/);
  assert.doesNotMatch(r2.stderr, /不能等於/);
  assert.deepEqual(shortSelf.calls(), []);

  const shortOther = board();
  const r3 = bash(`fleet task cancel ${P1} --successor 01M9PREF1XB`, { env: shortOther.env });
  assert.ok(denied(r3), r3.stderr);
  assert.match(r3.stderr, /完整 26 碼/);
  assert.ok(!shortOther.calls().some((l) => l.includes('task show')), shortOther.calls().join('\n'));

  const mcpShort = board();
  const r4 = mcp('cancel', { task_id: P1, successor: '01m9pref1xb' }, { env: mcpShort.env });
  assert.ok(denied(r4), r4.stderr);
  assert.match(r4.stderr, /完整 26 碼/);
  assert.deepEqual(mcpShort.calls(), []);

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

// --- Post mode (--post): the server receipt of a waive accept (ported from pm-waive-receipt) ---

function postRun(log, toolInput, toolResponse) {
  return spawnSync(process.execPath, [SRC, '--post'], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse', tool_name: 'mcp__fleet__task_accept',
      tool_input: toolInput, tool_response: toolResponse,
    }),
    encoding: 'utf8', timeout: 5000,
    env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_HOOK_LOG: log },
  });
}
const postRows = (log) => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

test('post: a successful response without a follow-up id stays quiet and writes waive_followup_missing', () => {
  const log = path.join(TMP, 'post-missing.jsonl');
  const r = postRun(log, { task_id: A, waive: ['4:PM 裁定 A'] }, { content: [{ type: 'text', text: 'accepted' }] });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /後續單號/);
  const row = postRows(log).find((x) => x.rule === 'waive_followup_missing');
  assert.ok(row, JSON.stringify(postRows(log)));
  assert.equal(row.hook, 'pm-terminal-call-guard');
  assert.equal(row.decision, 'allow');
  assert.equal(row.task_id, A);
  assert.deepEqual(row.waived, [4]);
});

test('post: a response naming the follow-up id audits it and stays silent; the accepted id itself does not count', () => {
  const log = path.join(TMP, 'post-found.jsonl');
  const followup = G.fakeId(9);
  const r = postRun(log, { task_id: A, waive: ['4:PM 裁定 A'] }, `accepted ${A}，後續 ${followup}`);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  const row = postRows(log).find((x) => x.rule === 'waive_followup');
  assert.ok(row, JSON.stringify(postRows(log)));
  assert.equal(row.followup, followup);
  assert.equal(row.task_id, A);
  assert.deepEqual(row.waived, [4]);
});

test('post: a structured follow-up field wins over the text scan; the parent id alone still falls back to the scan', () => {
  const log = path.join(TMP, 'post-structured.jsonl');
  const parent = G.fakeId(2);
  const followup = G.fakeId(9);
  // the response names a parent task id in its text AND the follow-up in a structured field:
  // the structured one is the follow-up, the scan would stop at the first unrelated id instead
  const r = postRun(log, { task_id: A, waive: ['4:PM 裁定 A'] }, { content: [{ type: 'text', text: `accepted ${A}（parent ${parent}）` }], follow_up: followup });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  const row = postRows(log).find((x) => x.rule === 'waive_followup');
  assert.ok(row, JSON.stringify(postRows(log)));
  assert.equal(row.followup, followup);
  assert.equal(row.task_id, A);
  // no structured field: only the accepted task's own id in the text — the scan excludes it and writes missing, as before
  const log2 = path.join(TMP, 'post-structured-fallback.jsonl');
  const r2 = postRun(log2, { task_id: A, waive: ['4:PM 裁定 A'] }, { content: [{ type: 'text', text: `accepted ${A}` }] });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stderr, '');
  assert.ok(postRows(log2).some((x) => x.rule === 'waive_followup_missing'), JSON.stringify(postRows(log2)));
});

test('post: negative control — a mutant that ignores the structured field takes the first unrelated id instead', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  const from = 'let followup = structuredFollowup(resp);';
  const file = mutant('guard-post-structured', from, 'let followup = null;');
  const parent = G.fakeId(2);
  const followup = G.fakeId(9);
  const payload = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'mcp__fleet__task_accept',
    tool_input: { task_id: A, waive: ['4:PM 裁定 A'] },
    tool_response: { content: [{ type: 'text', text: `accepted ${A}（parent ${parent}）` }], follow_up: followup } });
  const log = path.join(TMP, 'post-mutant-structured.jsonl');
  const real = spawnSync(process.execPath, [SRC, '--post'], {
    input: payload, encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_HOOK_LOG: log },
  });
  assert.equal(real.status, 0);
  assert.equal(real.stderr, '');
  assert.ok(postRows(log).some((x) => x.rule === 'waive_followup' && x.followup === followup));
  const mutantLog = path.join(TMP, 'post-mutant-structured-2.jsonl');
  const broken = spawnSync(process.execPath, [file, '--post'], {
    input: payload, encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_HOOK_LOG: mutantLog },
  });
  assert.equal(broken.status, 0);
  assert.ok(postRows(mutantLog).some((x) => x.rule === 'waive_followup' && x.followup === parent), 'the mutant takes the scanned parent id');
  fs.rmSync(file, { force: true });
});

test('post: a failed response, a non-waive accept and garbage input write nothing', () => {
  const log = path.join(TMP, 'post-none.jsonl');
  postRun(log, { task_id: A, waive: ['4:x'] }, { is_error: true, content: 'x' });
  postRun(log, { task_id: A, waive: ['4:x'] }, { exit_code: 1, content: 'x' });
  postRun(log, { task_id: A }, 'ok');
  postRun(log, { task_id: A, waive: [] }, 'ok');
  assert.ok(!fs.existsSync(log), 'no audit rows expected');
  const r = spawnSync(process.execPath, [SRC, '--post'], { input: 'not json', encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, HOME: TMP } });
  assert.equal(r.status, 0);
});

test('post: negative control — a mutant that drops the follow-up branch records missing on a receipt the real hook accepts', () => {
  const log = path.join(TMP, 'post-mutant.jsonl');
  const src = fs.readFileSync(SRC, 'utf8');
  const from = "if (followup) audit('waive_followup',";
  assert.ok(src.includes(from));
  // kept next to the source so its relative requires still resolve
  const file = path.join(__dirname, `.mut-guard-post-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, "if (false) audit('waive_followup',"));
  const followup = G.fakeId(9);
  const payload = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'mcp__fleet__task_accept',
    tool_input: { task_id: A, waive: ['4:PM 裁定 A'] }, tool_response: `accepted，後續 ${followup}` });
  const real = spawnSync(process.execPath, [SRC, '--post'], {
    input: payload, encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_HOOK_LOG: log },
  });
  assert.equal(real.status, 0);
  assert.equal(real.stderr, '');
  assert.ok(postRows(log).some((x) => x.rule === 'waive_followup' && x.followup === followup));
  const mutant = spawnSync(process.execPath, [file, '--post'], {
    input: payload, encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_HOOK_LOG: log },
  });
  assert.equal(mutant.status, 0);
  assert.ok(postRows(log).some((x) => x.rule === 'waive_followup_missing'), 'the mutant treats a found receipt as missing');
  fs.rmSync(file, { force: true });
});
