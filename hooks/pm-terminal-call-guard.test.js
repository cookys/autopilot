#!/usr/bin/env node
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
    env: { PATH: `${DEFBIN}:${process.env.PATH}`, HOME: TMP, AUTOPILOT_CONFIG_FILE: config ? cfg : path.join(TMP, 'none.json'), ...env },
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
  ['short code', `fleet task accept 01M895DH0Z`],
  ['two literal ids', `fleet task accept ${A} && fleet task accept ${B}`],
  ['bash -c string', `bash -c 'fleet task reject ${A}'`],
  ['eval string', `eval "fleet task accept ${A}"`],
  ['while loop', `while read t; do fleet task reject "$t"; done < ids.txt`],
  ['cancel without 殘餘', `fleet task cancel ${A} --note 'x'`],
  ['cancel with empty disposition', `fleet task cancel ${A} --note '殘餘: none'`],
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
  ['two destinations in one note', `fleet task cancel ${A} --note '殘餘: successor:${B} 殘餘: done_elsewhere:sha1'`],
  ['two successors', `fleet task cancel ${A} --note '殘餘: successor:${B} 殘餘: successor:${C}'`],
  ['successor equals the cancelled task', `fleet task cancel ${A} --note '殘餘: successor:${A}'`],
  ['successor flag does not match the note', `fleet task cancel --successor ${A} ${B} --note '殘餘: successor:${C}'`],
  ['successor together with drop-reason', `fleet task cancel ${A} --successor ${B} --drop-reason gone --note '殘餘: successor:${B}'`],
  ['successor plus another destination kind', `fleet task cancel ${A} --successor ${B} --note '殘餘: successor:${B} 殘餘: obsolete:d-1'`],
  ['successor flag is not a 26-char id', `fleet task cancel ${A} --successor short --note '殘餘: successor:short'`],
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

test('mcp: short id denied, full id passes, cancel needs 殘餘', () => {
  assert.ok(denied(mcp('accept', { task_id: '01M895DH0Z' })));
  assert.ok(passed(mcp('accept', { task_id: A })));
  assert.ok(denied(mcp('cancel', { task_id: A, note: 'plain' })));
  assert.ok(passed(mcp('cancel', { task_id: A, note: `背景\n殘餘: successor:${B}` })));
});

test('cancel destination is one own-line 殘餘, and a 26-char successor id must end there', () => {
  const bad = [
    `fleet task cancel ${A} --note '見殘餘: successor:${B} 於正文'`,
    `fleet task cancel ${A} --note '殘餘: successor:${B}X'`,
    `fleet task cancel ${A} --successor ${B} --note '殘餘: successor:${B}X'`,
    `fleet task cancel ${A} --note '殘餘: successor:${B} obsolete:x'`,
  ];
  for (const cmd of bad) assert.ok(denied(bash(cmd)), cmd);
  const good = [
    `fleet task cancel ${A} --note '背景\n  殘餘: successor:${B}'`,
    `fleet task cancel ${A} --note '殘餘: successor:${B};'`,
    `fleet task cancel ${A} --note '殘餘: successor:${B}。'`,
    `fleet task cancel ${A} --note "$(cat <<'EOF'\n背景\n殘餘: obsolete:x\nEOF\n)"`,
  ];
  for (const cmd of good) {
    const r = bash(cmd);
    assert.ok(passed(r), `${cmd}\n${r.stderr}`);
  }
});

test('mcp cancel: one successor destination passes, a second destination or a mismatched field is refused', () => {
  assert.ok(passed(mcp('cancel', { task_id: A, successor: B, note: `殘餘: successor:${B}` })));
  assert.ok(denied(mcp('cancel', { task_id: A, successor: B, drop_reason: 'gone', note: `殘餘: successor:${B}` })));
  assert.ok(denied(mcp('cancel', { task_id: A, successor: A, note: `殘餘: successor:${A}` })));
  assert.ok(denied(mcp('cancel', { task_id: A, successor: B, note: `殘餘: done_elsewhere:ev` })));
  assert.ok(denied(mcp('cancel', { task_id: A, successor: B, note: `殘餘: successor:${C}` })));
  assert.ok(denied(mcp('cancel', { task_id: A, successor: 'short', note: '殘餘: successor:short' })));
  assert.ok(denied(mcp('cancel', { task_id: A, note: `殘餘: successor:${B}\n殘餘: obsolete:x` })));
  const blockedNote = mcp('cancel', { task_id: A, note: 'plain' });
  assert.match(blockedNote.stderr, /node scripts\/pm-task-readback\.js <ids\.\.\.>/);
});

test('garbage input fails open', () => {
  const r = spawnSync(process.execPath, [SRC], { input: 'not json', encoding: 'utf8', env: { PATH: process.env.PATH, AUTOPILOT_PM_TERMINAL_GUARD: '1' } });
  assert.equal(r.status, 0);
});

// negative controls: each mutant must turn its own case green-for-the-attacker (i.e. the deny test would go red)
test('mutants: breaking a check lets the bad call through', () => {
  const cases = [
    ['noloop', "loop > 0 ? 'loop'", "false ? 'loop'", `for t in a; do fleet task accept ${A}; done`],
    ['noid', "(c.idDyn || !ID26.test(c.id))", "(false)", 'fleet task accept 01M895DH0Z'],
    ['nopipe', "const piped = s.before === '|' || s.after === '|';", "const piped = false;", `fleet task accept ${A} | tee o`],
    ['nonote', 'if (!dests.length) problems.push(MISSING_DEST);', 'if (false) problems.push(MISSING_DEST);', `fleet task cancel ${A} --note x`],
    ['multidest', 'if (mentionCount(text) > 1)', 'if (false)', `fleet task cancel ${A} --note '殘餘: successor:${B} 殘餘: obsolete:x'`],
    ['selfsucc', "d.kind === 'successor' && d.id === c.id", "d.kind === 'successor' && false", `fleet task cancel ${A} --successor=${A} --note '殘餘: successor:${A}'`, true],
    ['succdrop', 'if (hasSucc && hasDrop)', 'if (false)', `fleet task cancel ${A} --successor ${B} --drop-reason gone --note '殘餘: successor:${B}'`],
    ['succnote', 'if (tokens.length !== 1 || tokens[0] !== succ)', 'if (false)', `fleet task cancel --successor ${B} ${A} --note '殘餘: successor:${C}'`],
    ['succkind', 'if (mentionCount(text) > 1)', 'if (false)', `fleet task cancel ${A} --successor ${B} --note '殘餘: successor:${B} 殘餘: obsolete:d-1'`],
    ['succid', 'if (hasSucc && !ID26.test(succ))', 'if (false)', `fleet task cancel ${A} --successor short --note '殘餘: successor:short'`],
    ['succflag', "t === '--successor' || t.startsWith('--successor=')", 'false', `fleet task cancel --successor ${A} ${B} --note '殘餘: successor:${C}'`],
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
  assert.ok(denied(bad), bad.stderr);
  assert.match(bad.stderr, /狀態未知/);
  const goodDir = path.join(TMP, 'fleet-good');
  const goodBin = fleetBin(goodDir, { task });
  const good = run({
    session_id: sid, tool_name: 'Bash', tool_input: { command: `fleet task accept ${A}` },
  }, { env: rbOn({ AUTOPILOT_LIVE_DIR: live, PATH: `${goodBin}:${process.env.PATH}`, FLEET_TASK_JSON: path.join(goodDir, 'task.json') }) });
  assert.ok(passed(good), good.stderr);
});

test('show-failure mutant allows a credential when fleet task show fails', () => {
  const readback = require('../scripts/lib/pm-readback.js');
  const live = fs.mkdtempSync(path.join('/dev/shm', 'ptcg-live-'));
  const sid = 'show-mut';
  readback.recordCred(sid, A, 'stale', { AUTOPILOT_LIVE_DIR: live });
  // Exit 3 is an incomplete read. The action gate must block; removing that one line must let it through.
  const bin = fleetBin(path.join(TMP, 'fleet-mut'), { ok: false, status: 3 });
  const env = rbOn({ AUTOPILOT_LIVE_DIR: live, PATH: `${bin}:${process.env.PATH}` });
  const input = { session_id: sid, tool_name: 'Bash', tool_input: { command: `fleet task accept ${A}` } };
  const file = mutant('showfail', "if (readKind(r) === 'unknown') problems.push(unknownProblem('fleet task show', c.id, r && r.why));", 'if (false) problems.push(unknownProblem(\'fleet task show\', c.id, r && r.why));');
  const both = path.join(__dirname, `.mut-showfail-both-${process.pid}.js`);
  fs.writeFileSync(both, fs.readFileSync(file, 'utf8').replace("problems.push(unknownProblem('fleet task show', id, shown && shown.why));", '/* dropped unknown */'));
  try {
    const real = run(input, { env });
    assert.ok(denied(real), real.stderr);
    assert.match(real.stderr, /狀態未知/);
    const onlyAction = run(input, { env, hook: file });
    assert.ok(denied(onlyAction), onlyAction.stderr);
    const slipped = run(input, { env, hook: both });
    assert.ok(passed(slipped), slipped.stderr);
  } finally { fs.rmSync(file, { force: true }); fs.rmSync(both, { force: true }); }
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
    assert.ok(denied(old), old.stderr);
  } finally { fs.rmSync(file, { force: true }); }
});

test('01M94P0FM2: two 3s shows (accept + cross-courier follow-up) both fit; the old 4.2s budget refuses', () => {
  const t = show({ task_id: A, result: '建議後續\n後續: task:' + X });
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: { slow: 3 }, [X]: { slow: 3 }, tasks: [] }) };
  fs.writeFileSync(path.join(env.FAKE_FLEET_DIR, A + '.json'), JSON.stringify(t));
  fs.writeFileSync(path.join(env.FAKE_FLEET_DIR, X + '.json'), JSON.stringify(show({ task_id: X, parent_task_id: A })));
  const r = bash(`fleet task accept ${A}`, { env, timeout: 25000 });
  assert.equal(r.status, 0, r.stderr);
  const file = mutant('budget42', 'const CHECK_BUDGET_MS = 20000;', 'const CHECK_BUDGET_MS = 4200;');
  try {
    const old = bash(`fleet task accept ${A}`, { env, hook: file, timeout: 25000 });
    assert.ok(denied(old), old.stderr);
    assert.match(old.stderr, /狀態未知|ETIMEDOUT/);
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
  assert.ok(denied(r), r.stderr);
  assert.match(r.stderr, /狀態未知/);
});

test('truncation of a cancel target show or the accept task list blocks', () => {
  const cancel = bash(cancelCmd(`併入 ${X}\n殘餘: successor:${X}`), { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: 'trunc' }) } });
  assert.ok(denied(cancel), cancel.stderr);
  assert.match(cancel.stderr, /狀態未知/);
  const t = show({ task_id: A, result: { text: '做完了，建議下一步另開單處理 X' } });
  const accept = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: t, tasks: 'trunc' }) } });
  assert.ok(denied(accept), accept.stderr);
  // W5: the cut task list degrades to the single-task judgement, which still refuses a dangling result (as 建議／下一步, not 狀態未知)
  assert.match(accept.stderr, /建議／下一步/);
  assert.doesNotMatch(accept.stderr, /failed-open/);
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
  assert.ok(bad.stderr.includes(`fleet task done-when ${A} attach <n> <ref>`), bad.stderr);
  const ok = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, done_when_items: [ref('第一項'), ref('第二項缺證據')] }) }) } });
  assert.ok(passed(ok), ok.stderr);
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

test('sample 2: accept whose result says 建議/下一步 with no child and no 後續 line is refused', () => {
  const t = show({ task_id: A, result: { text: '做完了，建議下一步另開單處理 X' } });
  const r = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: t, tasks: [] }) } });
  assert.ok(denied(r), r.stderr);
  assert.match(r.stderr, /建議／下一步/);
});

test('sample 2: a live child (A1) or a 後續 line to a live related task (A2) lets the accept pass', () => {
  const t = show({ task_id: A, result: { text: '做完了，建議下一步另開單處理 X' } });
  const child = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: t, tasks: [G.tasksRow(X, 'running', A)] }) } });
  assert.ok(passed(child), child.stderr);
  const t2 = show({ task_id: A, result: `做完了，建議下一步另開單\n後續: task:${X}` });
  const a2 = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: t2, tasks: [], [X]: show({ task_id: X, state: 'running', parent_task_id: A }) }) } });
  assert.ok(passed(a2), a2.stderr);
  const dead = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: t2, tasks: [], [X]: show({ task_id: X, state: 'cancelled', parent_task_id: A }) }) } });
  assert.ok(denied(dead), dead.stderr);
  // PM 裁定 B：連到本單且已 done 的後續單算有後續；沒連到本單的 done 單仍擋
  const finished = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: t2, tasks: [], [X]: show({ task_id: X, state: 'done', parent_task_id: A }) }) } });
  assert.ok(passed(finished), finished.stderr);
  const unlinked = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: t2, tasks: [], [X]: show({ task_id: X, state: 'done' }) }) } });
  assert.ok(denied(unlinked), unlinked.stderr);
});

test('sample 2: an accept note that carries 後續: task:<26> lets a suggestive result through; a note that only says 後續 does not', () => {
  const t = show({ task_id: A, result: { text: '做完了，建議下一步另開單處理 X' } });
  const live = { [A]: t, tasks: [], [X]: show({ task_id: X, state: 'running', parent_task_id: A }) };
  const note = `驗收通過\n後續: task:${X}`;
  const ok = bash(`fleet task accept ${A} --note '${note}'`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir(live) } });
  assert.ok(passed(ok), ok.stderr);
  const mcpOk = mcp('accept', { task_id: A, note }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir(live) } });
  assert.ok(passed(mcpOk), mcpOk.stderr);
  const bare = bash(`fleet task accept ${A} --note '還有後續，但沒寫單號'`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir(live) } });
  assert.ok(denied(bare), bare.stderr);
  assert.match(bare.stderr, /建議／下一步/);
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
  const badClose = { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: show({ task_id: A, result: '建議另開單' }), tasks: [] }) } };
  const cases = [
    ['terminal', 'F.TERMINAL_STATES.has(r.task.state)', 'false', cmdC, badCancel],
    ['notfound', 'NOT_FOUND.test(r.why || \'\')) problems.push(`併入', 'false) problems.push(`併入', cancelCmd(`併入 ${X}\n殘餘: successor:${X}`), { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [X]: 'notfound' }) } }],
    ['hasref', 'F.itemsOf(r.task).filter((it) => !F.hasRef(it))', '[]', `fleet task accept ${A}`, badAccept],
    ['dangling', 'if (!res.ok) problems.push', 'if (false) problems.push', `fleet task accept ${A}`, badClose],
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

test('the "N unlabeled observed runs hidden" stderr note on an exit-0 read is not a truncation: accept passes; a real exit-3 truncation still blocks', () => {
  const t = show({ task_id: A, result: { text: '做完了，建議下一步另開單處理 X' } });
  const withChild = fakeDir({ [A]: t, tasks: [G.tasksRow(X, 'running', A)] });
  const ok = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', FAKE_HIDDEN_NOTE: '1', ...withChild } });
  assert.ok(passed(ok), ok.stderr);
  const trunc = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', FAKE_HIDDEN_NOTE: '1', ...fakeDir({ [A]: t, tasks: 'trunc' }) } });
  assert.ok(denied(trunc), 'exit 3 with the hidden note is still unknown and blocks');
});

test('a whole-board list cut at the hub limit (--all exit 3) does not block one accept: only this task tree is read', () => {
  const t = show({ task_id: A, result: { text: '做完了，建議下一步另開單處理 X' } });
  const withChild = fakeDir({ [A]: t, tasks: [G.tasksRow(X, 'running', A)] });
  const ok = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', FAKE_ALL_EXIT: '3', ...withChild } });
  assert.ok(passed(ok), ok.stderr);
  const noChild = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', FAKE_ALL_EXIT: '3', ...fakeDir({ [A]: t, tasks: [] }) } });
  assert.ok(denied(noChild), 'a real dangling accept still blocks');
  const showFail = bash(`fleet task accept ${A}`, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', FAKE_ALL_EXIT: '3', ...fakeDir({ [A]: 'trunc' }) } });
  assert.ok(denied(showFail), 'the single task show failing still blocks');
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
test('W5: truncated or unparseable --root tree falls back to the single-task judgement and audits; both reads failing, or a missing read-back, still blocks', () => {
  const t = show({ task_id: A, result: `做完了，建議下一步另開單\n後續: task:${X}` });
  const x = show({ task_id: X, state: 'running', parent_task_id: A });
  const log = path.join(TMP, 'audit-w5.jsonl');
  const env = (extra) => ({ AUTOPILOT_PM_TERMINAL_GUARD: '1', AUTOPILOT_HOOK_LOG: log, ...extra });
  const lastRule = () => JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()).rule;
  fs.rmSync(log, { force: true });
  const trunc = bash(`fleet task accept ${A}`, { env: env(fakeDir({ [A]: t, [X]: x, tasks: 'trunc' })) });
  assert.ok(passed(trunc), trunc.stderr);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1);
  assert.equal(lastRule(), 'tree-degraded-single');
  // unparseable: FAKE_ROOT_GARBAGE makes the fake print non-tree text for --root
  const garbage = bash(`fleet task accept ${A}`, { env: env({ ...fakeDir({ [A]: t, [X]: x, tasks: [] }), FAKE_ROOT_GARBAGE: '1' }) });
  assert.ok(passed(garbage), garbage.stderr);
  assert.equal(lastRule(), 'tree-degraded-single');
  // a dangling result with no 後續 line is still refused in single mode
  const dang = show({ task_id: A, result: { text: '做完了，建議下一步另開單處理 X' } });
  assert.ok(denied(bash(`fleet task accept ${A}`, { env: env(fakeDir({ [A]: dang, tasks: 'trunc' })) })));
  // single read also fails -> unknown, blocked
  const both = bash(`fleet task accept ${A}`, { env: env(fakeDir({ [A]: 'trunc', tasks: 'trunc' })) });
  assert.ok(denied(both), both.stderr);
  assert.match(both.stderr, /狀態未知/);
  // a task with no read-back credential still blocks even when the tree read degrades
  const noCred = run({ session_id: 'w5-nocred', tool_name: 'Bash', tool_input: { command: `fleet task accept ${A}` } }, { env: rbOn(env({ AUTOPILOT_LIVE_DIR: fs.mkdtempSync(path.join('/dev/shm', 'w5-live-')), ...fakeDir({ [A]: t, [X]: x, tasks: 'trunc' }) })) });
  assert.ok(denied(noCred), noCred.stderr);
  assert.match(noCred.stderr, /尚未讀回/);
});

test('W5 mutant: removing the degrade branch turns the truncated-tree accept red', () => {
  const t = show({ task_id: A, result: `做完了，建議下一步另開單\n後續: task:${X}` });
  const x = show({ task_id: X, state: 'running', parent_task_id: A });
  const file = mutant('w5', "else audit('tree-degraded-single', 'degrade', false, env);", "else { problems.push(unknownProblem('fleet tasks --root', c.id, listed && listed.why)); return; }");
  try {
    const r = bash(`fleet task accept ${A}`, { hook: file, env: { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ [A]: t, [X]: x, tasks: 'trunc' }) } });
    assert.ok(denied(r), 'mutant blocks where the real hook degrades and passes');
  } finally { fs.rmSync(file, { force: true }); }
});

// W5 follow-up: fleet exposes no relates, so a follow-up that is an ancestor of the accepted task counts as connected.
test('W5 follow-up: accept passes when the 後續 task is a live ancestor; unrelated, cancelled or unreadable-chain ancestors still block', () => {
  const P = G.fakeId(31); const Y = G.fakeId(32);
  const t = show({ task_id: A, parent_task_id: P, result: `做完了，建議下一步另開單\n後續: task:${P}` });
  const env = (spec) => ({ AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir(spec) });
  const ok = bash(`fleet task accept ${A}`, { env: env({ [A]: t, [P]: show({ task_id: P, state: 'running' }), tasks: [] }) });
  assert.ok(passed(ok), ok.stderr);
  const ancTrunc = bash(`fleet task accept ${A}`, { env: env({ [A]: t, [P]: show({ task_id: P, state: 'running' }), tasks: 'trunc' }) });
  assert.ok(passed(ancTrunc), ancTrunc.stderr);
  const unrelated = show({ task_id: A, parent_task_id: P, result: `做完了，建議下一步另開單\n後續: task:${Y}` });
  assert.ok(denied(bash(`fleet task accept ${A}`, { env: env({ [A]: unrelated, [P]: show({ task_id: P }), [Y]: show({ task_id: Y, state: 'running' }), tasks: [] }) })), 'a live non-ancestor is refused');
  assert.ok(denied(bash(`fleet task accept ${A}`, { env: env({ [A]: t, [P]: show({ task_id: P, state: 'cancelled' }), tasks: [] }) })), 'a cancelled ancestor is refused');
  const noParent = show({ task_id: A, result: `做完了，建議下一步另開單\n後續: task:${P}` });
  assert.ok(denied(bash(`fleet task accept ${A}`, { env: env({ [A]: noParent, [P]: show({ task_id: P, state: 'running' }), tasks: [] }) })), 'a task with no parent chain has no ancestor to name');
});

// 01M94P0FM2: a slow `fleet tasks --root` (the subtree aid) must not eat the budget the follow-up show needs.
// Old code gave the list the whole budget: it slept, then the follow-up show hit "budget exhausted" and the accept was blocked.
test('accept with a 後續 line: a slow subtree list leaves budget for the follow-up show', () => {
  const env = { AUTOPILOT_PM_TERMINAL_GUARD: '1', ...fakeDir({ tasks: { slow: 4 }, [C]: { task_id: C, state: 'running', parent_task_id: A, done_when: { total: 0, checked: 0 }, done_when_items: [], result: null } }) };
  const r = mcp('accept', { task_id: A, note: `後續: task:${C}` }, { env, timeout: 8000 });
  assert.ok(passed(r), r.stderr);
  assert.doesNotMatch(r.stderr, /budget exhausted/);
});
