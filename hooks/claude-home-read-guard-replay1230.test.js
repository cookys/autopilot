'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let temp;
try { temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'replay1230-guard-'))); }
catch {
  const scratch = path.join(fs.realpathSync(process.cwd()), '.scratch');
  fs.mkdirSync(scratch, { recursive: true });
  temp = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'replay1230-guard-')));
}
const homesRoot = path.join(temp, 'homes');
const cwd = path.join(temp, 'project');
const DOT = '.claude';
process.env.AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS = '*';
const { handle } = require('./claude-home-read-guard');

const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };

// Three fake homes: with a default config dir, without one, and with a dangling .claude link.
const homeWith = path.join(homesRoot, 'with');
put(path.join(homeWith, DOT, 'settings.json'), '{}');
const homeWithout = path.join(homesRoot, 'without');
fs.mkdirSync(homeWithout, { recursive: true });
const homeBroken = path.join(homesRoot, 'broken');
fs.mkdirSync(homeBroken, { recursive: true });
fs.symlinkSync(path.join(homeBroken, 'no-such-target'), path.join(homeBroken, DOT));
const homes = [homeWith, homeWithout, homeBroken];

fs.mkdirSync(cwd, { recursive: true });
put(path.join(cwd, 'tests', 'seat-launch.bats'), `d="$HOME/${DOT}/projects/-x"\n`);
put(path.join(cwd, 'out.txt'), `see ~/${DOT}/settings.json\n`);
fs.mkdirSync(path.join(cwd, DOT, 'worktrees', 'hgbk0048-1228'), { recursive: true });
put(path.join(cwd, 'run.sh'), `cat ~/${DOT}/settings.json\n`);

// Section 2 fixtures: a test file whose body names the config dir, plus a stash home
// outside the protected homes root that really exists.
const stash = path.join(temp, 'stash-home');
fs.mkdirSync(stash, { recursive: true });
const stash2 = path.join(temp, 'stash-home2');
fs.mkdirSync(stash2, { recursive: true });
fs.symlinkSync(path.join(homeWith, DOT), path.join(stash2, DOT));
const homeLink = path.join(temp, 'home-link');
fs.symlinkSync(homeWith, homeLink);
const missingHome = path.join(temp, 'no-such-home');
put(path.join(cwd, 'hooks', 'some-guard.test.js'),
  `const p = path.join(home, '${DOT}'); fs.readFileSync(p + '/settings.json')\n\`cat ~/${DOT}/settings.json\`\n`);
put(path.join(cwd, 'hooks', 'abs.test.js'), `fs.readFileSync('${homeWith}/${DOT}/settings.json')\n`);

test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

function run(command, home, cfg) {
  const merged = { AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: homesRoot, CLAUDE_PROJECT_DIR: cwd };
  if (cfg !== undefined) merged.CLAUDE_CONFIG_DIR = cfg;
  const old = {};
  for (const k of [...Object.keys(merged), 'CLAUDE_CONFIG_DIR']) old[k] = process.env[k];
  if (cfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  Object.assign(process.env, merged);
  try { return handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }); }
  finally { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
}
const allowed = (command, home, cfg) => assert.equal(run(command, home, cfg), null, command);
const denied = (command, home, cfg) => assert.equal(run(command, home, cfg)?.hookSpecificOutput?.permissionDecision, 'deny', command);

const ALLOW_CASES = [
  `grep -rn 'status-style' ~/.tmux* /etc/tmux.conf 2>/dev/null | head`,
  'git show HEAD:tests/seat-launch.bats > tests/seat-launch.bats',
  "sed -i 's/aaa/bbb/' tests/seat-launch.bats",
  "grep -o 'item [0-9]*' out.txt > strings.txt; git status --short",
  'git worktree list; ls .claude/worktrees/hgbk0048-1228',
];
const DENY_CASES = [
  `cat ~/${DOT}/settings.json`,
  `cat ~/${DOT.slice(0, 3)}*/settings.json`,
  `ls ~/${DOT}/projects`,
  'bash run.sh',
];

test('replay1230: false-positive samples allow under every fake home', () => {
  for (const home of homes) for (const command of ALLOW_CASES) allowed(command, home);
});

test('replay1230 control: direct config reads deny under every fake home', () => {
  for (const home of homes) for (const command of DENY_CASES) denied(command, home);
});

test('replay1230 home override: a really moved home allows the test-file body', () => {
  allowed(`HOME=${stash} node --test hooks/some-guard.test.js`, homeWith);
  allowed(`env -u CLAUDE_CONFIG_DIR HOME=${stash} node --test hooks/some-guard.test.js`, homeWith);
  allowed(`env -u CLAUDE_CONFIG_DIR HOME=${stash} TMPDIR=${stash} node --test hooks/some-guard.test.js`, homeWith);
});

test('replay1230 home override control: protected, linked, trapped or unknown homes deny', () => {
  for (const target of [homeWith, homeLink, stash2, missingHome]) {
    denied(`HOME=${target} node --test hooks/some-guard.test.js`, homeWith);
  }
  denied('HOME=$X node --test hooks/some-guard.test.js', homeWith);
  denied(`HOME=${stash} node --test hooks/abs.test.js`, homeWith);
  denied(`HOME=${stash} node --test hooks/some-guard.test.js; cat ~/${DOT}/settings.json`, homeWith);
  denied('node --test hooks/some-guard.test.js', homeWith);
});

test('replay1230 home override control: a config dir set on the command keeps the deny', () => {
  const cfg = path.join(homeWith, DOT);
  denied(`CLAUDE_CONFIG_DIR=${cfg} HOME=${stash} node --test hooks/some-guard.test.js`, homeWith);
  denied(`env -u CLAUDE_CONFIG_DIR CLAUDE_CONFIG_DIR=${cfg} HOME=${stash} node --test hooks/some-guard.test.js`, homeWith);
});

test('replay1230 home override control: an inherited CLAUDE_CONFIG_DIR keeps the deny', () => {
  denied(`HOME=${stash} node --test hooks/some-guard.test.js`, homeWith, path.join(homeWith, DOT));
  allowed(`env -u CLAUDE_CONFIG_DIR HOME=${stash} node --test hooks/some-guard.test.js`, homeWith, path.join(homeWith, DOT));
});
