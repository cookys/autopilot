#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SRC = path.resolve(__dirname, 'pm-terminal-call-guard.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ptcg-'));
const A = '01M8NBBPZ1E5H01C4AD0X41TD6';
const B = '01M8NB95C6YD00CKJR5AZ8T52T';
const NOTE = `--note '殘餘: successor:${B}'`;

function run(input, { env = {}, hook = SRC, config } = {}) {
  const cfg = path.join(TMP, 'c-' + Math.random().toString(36).slice(2) + '.json');
  if (config) fs.writeFileSync(cfg, JSON.stringify(config));
  const r = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 5000,
    env: { PATH: process.env.PATH, HOME: TMP, AUTOPILOT_CONFIG_FILE: config ? cfg : path.join(TMP, 'none.json'), ...env },
  });
  return r;
}
const bash = (command, opts = {}) => run({ tool_name: 'Bash', tool_input: { command } }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1' }, ...opts });
const mcp = (verb, ti, opts = {}) => run({ tool_name: `mcp__fleet__task_${verb}`, tool_input: ti }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '1' }, ...opts });
const denied = (r) => r.status === 2 && /BLOCKED/.test(r.stderr);
const passed = (r) => r.status === 0 && r.stderr === '';

// mutant: a copy of the hook with one check broken, kept next to it so its require paths still resolve
function mutant(name, from, to) {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.ok(src.includes(from), `mutant anchor missing: ${name}`);
  const file = path.join(__dirname, `.mut-${name}-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, to));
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
];

for (const [name, cmd] of DENY) test(`deny: ${name}`, () => { assert.ok(denied(bash(cmd)), cmd); });
for (const [name, cmd] of PASS) test(`pass: ${name}`, () => { const r = bash(cmd); assert.ok(passed(r), r.stderr); });

test('inert by default, off with =0, on via config key', () => {
  const cmd = 'fleet task accept $t';
  assert.ok(passed(run({ tool_name: 'Bash', tool_input: { command: cmd } })));
  assert.ok(passed(run({ tool_name: 'Bash', tool_input: { command: cmd } }, { env: { AUTOPILOT_PM_TERMINAL_GUARD: '0' }, config: { pm_terminal_guard: true } })));
  assert.ok(denied(run({ tool_name: 'Bash', tool_input: { command: cmd } }, { config: { pm_terminal_guard: true } })));
});

test('mcp: short id denied, full id passes, cancel needs 殘餘', () => {
  assert.ok(denied(mcp('accept', { task_id: '01M895DH0Z' })));
  assert.ok(passed(mcp('accept', { task_id: A })));
  assert.ok(denied(mcp('cancel', { task_id: A, note: 'plain' })));
  assert.ok(passed(mcp('cancel', { task_id: A, note: `背景\n殘餘: successor:${B}` })));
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
    ['nonote', "!DISPOSITION.test(c.note || '')", "false", `fleet task cancel ${A} --note x`],
    ['nostring', "if (CALL_TEXT.test(body))", "if (false)", `bash -c 'fleet task reject ${A}'`],
    ['nomulti', "if (found.length > 1)", "if (false)", `fleet task accept ${A}; fleet task accept ${B}`],
  ];
  for (const [name, from, to, cmd] of cases) {
    const file = mutant(name, from, to);
    try {
      assert.ok(denied(bash(cmd)), `real hook must deny: ${name}`);
      assert.ok(passed(bash(cmd, { hook: file })), `mutant ${name} must let it through (negative control)`);
    } finally { fs.rmSync(file, { force: true }); }
  }
});
